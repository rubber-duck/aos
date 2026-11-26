import assert from "node:assert/strict";
import { test } from "node:test";
import {
  verifyAccount,
  verifyAuthStatus,
} from "../../packages/claude/policy.ts";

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

test("Signed-in initialize may omit tokenSource but cannot override subscription auth", () => {
  const initialized = {
    account: { apiProvider: "firstParty", subscriptionType: "Claude Max" },
    current_permission_mode: "bypassPermissions",
    hooks_applied: true,
    models: [{ resolvedModel: "claude-opus-5-5" }],
  };
  assert.equal(verifyAccount(initialized).type, "subscription");
  for (const change of [
    { tokenSource: "none" },
    { apiKeySource: "ANTHROPIC_API_KEY" },
    { apiProvider: "vertex" },
    { subscriptionType: null },
  ])
    assert.throws(() =>
      verifyAccount({
        ...initialized,
        account: { ...initialized.account, ...change },
      }),
    );
});
