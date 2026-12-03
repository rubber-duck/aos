import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyAuthStatus } from "../../packages/claude/policy.ts";

test("Native subscription status excludes API and third-party authentication", () => {
  const native = {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    subscriptionType: "max",
    email: "private@example.invalid",
  };
  assert.deepEqual(verifyAuthStatus(native), {
    type: "subscription",
    subscriptionType: "max",
  });
  for (const change of [
    { loggedIn: false },
    { authMethod: "api_key" },
    { authMethod: "api_key_helper" },
    { authMethod: "oauth_token" },
    { apiProvider: "bedrock" },
    { subscriptionType: null },
  ])
    assert.throws(() => verifyAuthStatus({ ...native, ...change }));
});
