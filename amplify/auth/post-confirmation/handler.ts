import type { PostConfirmationTriggerEvent } from "aws-lambda";
import {
  AdminAddUserToGroupCommand,
  AdminListGroupsForUserCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const cognito = new CognitoIdentityProviderClient({});
const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});

export async function handler(event: PostConfirmationTriggerEvent) {
  // Cognito also invokes post-confirmation for password resets.
  if (event.triggerSource !== "PostConfirmation_ConfirmSignUp") return event;

  const attrs = event.request.userAttributes;
  const email = attrs.email?.trim().toLowerCase();
  if (!email || String(attrs.email_verified) !== "true") return event;

  const user = { UserPoolId: event.userPoolId, Username: event.userName };
  const [{ Groups }, { Parameter }] = await Promise.all([
    cognito.send(new AdminListGroupsForUserCommand(user)),
    ssm.send(new GetParameterCommand({ Name: process.env.PROFILE_TABLE_PARAMETER })),
  ]);
  if (Groups?.some((group) => group.GroupName === "Coaches")) return event;
  if (!Parameter?.Value) throw new Error("Missing athlete profile table");

  // The coach sees all profiles. Keep any profile they prepared in advance,
  // including its name, notes and goal race, even if Cognito retries this event.
  const now = new Date().toISOString();
  try {
    await dynamo.send(new PutCommand({
      TableName: Parameter.Value,
      Item: {
        email,
        name: attrs.name?.trim() || email,
        createdAt: now,
        updatedAt: now,
        __typename: "Profile",
      },
      ConditionExpression: "attribute_not_exists(email)",
    }));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }

  if (!Groups?.some((group) => group.GroupName === "Athletes")) {
    await cognito.send(new AdminAddUserToGroupCommand({ ...user, GroupName: "Athletes" }));
  }
  return event;
}
