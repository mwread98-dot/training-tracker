import { defineBackend } from "@aws-amplify/backend";
import { Duration, Stack } from "aws-cdk-lib";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import { Policy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { FunctionUrlAuthType } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { auth } from "./auth/resource";
import { postConfirmation } from "./auth/post-confirmation/resource";
import { data } from "./data/resource";
import { stravaCallback } from "./functions/strava-callback/resource";
import { stravaSync } from "./functions/strava-sync/resource";
import { stravaWebhook } from "./functions/strava-webhook/resource";
import { calendarFeed } from "./functions/calendar-feed/resource";
import { stravaDisconnect } from "./functions/strava-disconnect/resource";

const backend = defineBackend({
  auth,
  postConfirmation,
  data,
  stravaCallback,
  stravaSync,
  stravaWebhook,
  calendarFeed,
  stravaDisconnect,
});

// ─── 1. Setup Amazon SQS Queue Infrastructure ────────────────────────────────
const syncLambda = backend.stravaSync.resources.lambda;
const syncStack = Stack.of(syncLambda);

// FIX: Increased visibilityTimeout to 30 minutes (1800s) to be 6x the 5-minute (300s) Lambda timeout.
const queue = new sqs.Queue(syncStack, "StravaWebhookQueue", {
  visibilityTimeout: Duration.seconds(1800), 
});

// ─── 2. Connect Webhook Function to Queue ───────────────────────────────────
const webhookLambda = backend.stravaWebhook.resources.lambda;
queue.grantSendMessages(webhookLambda);
backend.stravaWebhook.addEnvironment("SQS_QUEUE_URL", queue.queueUrl);

// Expose public HTTPS endpoint for Strava to send webhook payloads to
const url = webhookLambda.addFunctionUrl({
  authType: FunctionUrlAuthType.NONE,
});

// Public endpoint phone calendar apps subscribe to. Access is gated by the
// secret token in the path (see functions/calendar-feed/handler.ts).
const calendarFeedUrl = backend.calendarFeed.resources.lambda.addFunctionUrl({
  authType: FunctionUrlAuthType.NONE,
});

// Prints your URLs during deployment logs; the frontend reads calendarFeedUrl
// from amplify_outputs.json to build each athlete's subscribe link.
backend.addOutput({
  custom: {
    stravaWebhookUrl: url.url,
    calendarFeedUrl: calendarFeedUrl.url,
  },
});

// ─── 3. Connect SQS Queue to Ingestion Worker (stravaSync) ──────────────────
syncLambda.addEventSource(
  new SqsEventSource(queue, {
    batchSize: 1, // Processes runs 1-by-1 to isolate DB locks & avoid rate spikes
  })
);

// ─── 4. Give Lambdas DynamoDB Table Access ───────────────────────────────────
const workoutTable = backend.data.resources.tables["Workout"];
const tokenTable = backend.data.resources.tables["StravaToken"];

// Data already depends on auth. Publish the table name and attach the policy
// from the data stack so the Cognito trigger doesn't create a reverse dependency.
const profileTable = backend.data.resources.tables["Profile"];
const dataStack = Stack.of(profileTable);
const profileTablePath = `/training-tracker/${backend.stack.stackName}/profile-table`;
const profileTableParameter = new StringParameter(dataStack, "ProfileTableName", {
  parameterName: profileTablePath,
  stringValue: profileTable.tableName,
});
backend.postConfirmation.addEnvironment("PROFILE_TABLE_PARAMETER", profileTablePath);
new Policy(dataStack, "CreateAthleteProfile", {
  roles: [backend.postConfirmation.resources.lambda.role!],
  statements: [
    new PolicyStatement({ actions: ["ssm:GetParameter"], resources: [profileTableParameter.parameterArn] }),
    new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [profileTable.tableArn] }),
  ],
});

// strava-callback database wiring
tokenTable.grantReadWriteData(backend.stravaCallback.resources.lambda);
backend.stravaCallback.addEnvironment("STRAVA_TOKEN_TABLE", tokenTable.tableName);

// strava-sync database wiring
tokenTable.grantReadWriteData(backend.stravaSync.resources.lambda);
workoutTable.grantReadWriteData(backend.stravaSync.resources.lambda);
backend.stravaSync.addEnvironment("STRAVA_TOKEN_TABLE", tokenTable.tableName);
backend.stravaSync.addEnvironment("WORKOUT_TABLE", workoutTable.tableName);

// strava-disconnect database wiring
tokenTable.grantReadWriteData(backend.stravaDisconnect.resources.lambda);
backend.stravaDisconnect.addEnvironment("STRAVA_TOKEN_TABLE", tokenTable.tableName);

// calendar-feed stamps lastFetchedAt when a calendar app fetches a feed
const calendarFeedTable = backend.data.resources.tables["CalendarFeed"];
calendarFeedTable.grantWriteData(backend.calendarFeed.resources.lambda);
backend.calendarFeed.addEnvironment("CALENDAR_FEED_TABLE", calendarFeedTable.tableName);

// ─── 5. EventBridge Fallback Sweep (Every 6 Hours) ───────────────────────────
const rule = new events.Rule(syncStack, "StravaSyncSchedule", {
  schedule: events.Schedule.rate(Duration.hours(6)),
  description: "Trigger backup fallback full sync for all athletes via SQS",
});

rule.addTarget(
  new targets.SqsQueue(queue, {
    message: events.RuleTargetInput.fromObject({
      object_type: "activity",
      aspect_type: "fallback_sync_all",
    }),
  })
);
