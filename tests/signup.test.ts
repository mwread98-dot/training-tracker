import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import type { PostConfirmationTriggerEvent } from "aws-lambda";
import {
  AdminAddUserToGroupCommand,
  AdminListGroupsForUserCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, type PutCommand } from "@aws-sdk/lib-dynamodb";
import { SSMClient } from "@aws-sdk/client-ssm";
import { handler } from "../amplify/auth/post-confirmation/handler";

function signup(): PostConfirmationTriggerEvent {
  return {
    version: "1",
    triggerSource: "PostConfirmation_ConfirmSignUp",
    region: "eu-west-2",
    userPoolId: "pool",
    userName: "user-id",
    callerContext: { clientId: "app", awsSdkVersion: "test" },
    request: {
      userAttributes: { email: "Sam@Example.com", email_verified: "true", name: " Sam Smith " },
      clientMetadata: { group: "Coaches", email: "another@example.com" },
    },
    response: {},
  };
}

function mockAws(t: TestContext, groups: string[] = []) {
  const additions: AdminAddUserToGroupCommand["input"][] = [];
  const profiles = new Map<string, Record<string, unknown>>();
  const lookup = t.mock.method(SSMClient.prototype, "send", async () => ({
    Parameter: { Value: "ProfileTable" },
  }));
  const cognito = t.mock.method(CognitoIdentityProviderClient.prototype, "send", async (command: unknown) => {
    if (command instanceof AdminListGroupsForUserCommand) {
      return { Groups: groups.map((GroupName) => ({ GroupName })) };
    }
    assert.ok(command instanceof AdminAddUserToGroupCommand);
    additions.push(command.input);
    groups.push(command.input.GroupName!);
    return {};
  });
  const put = t.mock.method(DynamoDBDocumentClient.prototype, "send", async (command: PutCommand) => {
    const { TableName, Item, ConditionExpression } = command.input;
    assert.equal(TableName, "ProfileTable");
    assert.equal(ConditionExpression, "attribute_not_exists(email)");
    assert.ok(Item);
    if (profiles.has(Item.email)) {
      throw new ConditionalCheckFailedException({ message: "Already exists", $metadata: {} });
    }
    profiles.set(Item.email, Item);
    return {};
  });
  return { profiles, additions, lookup, cognito, put };
}

test("a verified signup creates one roster entry and only grants the athlete role", async (t) => {
  const { profiles, additions } = mockAws(t);
  const event = signup();
  assert.equal(await handler(event), event);
  await handler(event);
  assert.deepEqual(additions, [{ Username: "user-id", UserPoolId: "pool", GroupName: "Athletes" }]);
  assert.equal(profiles.size, 1);
  const profile = profiles.get("sam@example.com");
  assert.equal(profile?.name, "Sam Smith");
  assert.ok(profile?.createdAt);
  assert.equal(profile.createdAt, profile.updatedAt);
});

test("signup links a pre-planned profile without replacing the coach's work", async (t) => {
  const { profiles, additions } = mockAws(t);
  const existing = { name: "Sam", notes: "Keep", goalRaceName: "10K" };
  profiles.set("sam@example.com", existing);
  await handler(signup());
  assert.equal(profiles.get("sam@example.com"), existing);
  assert.equal(additions[0]?.GroupName, "Athletes");
});

test("signups without a name still appear under their verified email", async (t) => {
  const { profiles } = mockAws(t);
  const event = signup();
  delete event.request.userAttributes.name;
  await handler(event);
  assert.equal(profiles.get("sam@example.com")?.name, "sam@example.com");
});

test("coaches never appear on the athlete roster", async (t) => {
  const { profiles, additions } = mockAws(t, ["Coaches"]);
  await handler(signup());
  assert.equal(profiles.size, 0);
  assert.equal(additions.length, 0);
});

test("password resets and missing or unverified emails do nothing", async (t) => {
  const { cognito, lookup, put } = mockAws(t);
  await handler({ ...signup(), triggerSource: "PostConfirmation_ConfirmForgotPassword" });
  const event = signup();
  event.request.userAttributes.email_verified = "false";
  await handler(event);
  event.request.userAttributes = { email_verified: "true" };
  await handler(event);
  for (const client of [cognito, lookup, put]) assert.equal(client.mock.callCount(), 0);
});

test("a database error is surfaced before group assignment", async (t) => {
  const { put, additions } = mockAws(t);
  put.mock.mockImplementationOnce(async () => { throw new Error("Write failed"); });
  await assert.rejects(handler(signup()), /Write failed/);
  assert.equal(additions.length, 0);
});

test("a retry after a Cognito error completes assignment without replacing the profile", async (t) => {
  const { cognito, profiles, additions } = mockAws(t);
  cognito.mock.mockImplementationOnce(async () => { throw new Error("Group unavailable"); }, 1);
  await assert.rejects(handler(signup()), /Group unavailable/);
  const original = profiles.get("sam@example.com");
  assert.ok(original);
  await handler(signup());
  assert.equal(profiles.get("sam@example.com"), original);
  assert.equal(additions[0]?.GroupName, "Athletes");
});
