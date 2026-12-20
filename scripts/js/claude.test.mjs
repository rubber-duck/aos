import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runSession } from "./benchmark-session.mjs";
import { reviewRoles } from "./review-roles.mjs";
import { connect, host } from "./semantic-transport.mjs";

async function scenario(prompt, profile = "fs") {
  const root = await mkdtemp(join(tmpdir(), "aos-claude-root-"));
  const output = await mkdtemp(join(tmpdir(), "aos-claude-evidence-"));
  let passed = false;
  try {
    await writeFile(
      join(root, "main.ts"),
      "export function answer(): number { return 42; }\n",
    );
    await writeFile(
      join(root, "tsconfig.json"),
      '{"compilerOptions":{"strict":true},"include":["*.ts"]}',
    );
    await writeFile(
      join(root, "image.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const report = await runSession({
      root,
      output,
      prompt,
      profile,
      provider: "claude",
      fixture: true,
      roleScoped: true,
      prebindLanguages: true,
    });
    const events = await readFile(join(output, "events.json"), "utf8");
    passed = true;
    return {
      report,
      events,
      source: await readFile(join(root, "main.ts"), "utf8"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
    if (passed) await rm(output, { recursive: true, force: true });
    else console.error(`Claude failure evidence: ${output}`);
  }
}
for (const profile of ["fs", "language"])
  test(`Native Claude protocol uses only AOS tools with RBAC (${profile})`, {
    timeout: 180000,
  }, async () => {
    const { report, events, source } = await scenario(
      "claude-fixture",
      profile,
    );
    assert.equal(
      report.status,
      "completed",
      JSON.stringify({ error: report.error, trace: report.trace.slice(-2) }),
    );
    assert.equal(report.config.permissionMode, "bypassPermissions");
    assert.equal(report.config.toolBoundaryVerified, true);
    assert.equal(report.config.auth.type, "subscription");
    assert.equal(report.authorization.administrator, false);
    assert.equal(report.metrics.tokens.totalTokens, 375);
    assert.equal(report.metrics.tokens.inputTokens, 325);
    assert.equal(report.metrics.tokens.cacheCreationInputTokens, 25);
    assert.equal(report.metrics.toolErrors, 2);
    assert.ok(
      report.trace.some((t) => t.kind === "tool_result" && t.imageBytes > 0),
    );
    assert.match(events, /claude\.tool-request/);
    assert.match(events, /claude\.output/);
    assert.match(events, /state-changed/);
    assert.doesNotMatch(events, /PRIVATE_FIXTURE_REASONING/);
    assert.match(source, /return 42/);
    const denial = report.trace.filter(
      (t) => t.kind === "tool_result" && !t.success,
    );
    assert.equal(denial.length, 2);
    for (const item of denial)
      assert.match(
        JSON.stringify(item.result),
        /denied|not allowed|permission/i,
      );
  });
for (const [prompt, expected] of [
  ["expired-auth-fixture", /Subscription sign-in expired/],
  ["wrong-model-fixture", /Unexpected Claude model/],
  ["forbidden-tool-fixture", /Unexpected non-AOS tool/],
  ["forbidden-call-fixture", /Unexpected Claude control request/],
])
  test(`Claude fails closed: ${prompt}`, { timeout: 120000 }, async () => {
    const { report } = await scenario(prompt);
    assert.equal(report.status, "failed");
    assert.match(report.error, expected);
    assert.equal(report.metrics.toolCalls, 0);
  });

test("Revocation cancels retained Claude tasks and reaps the backend", {
  timeout: 120000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-claude-cancel-"));
  let runtime, client;
  try {
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      join(root, "state"),
      "--mode",
      "serve-fixture",
      ...[
        "@aos/voice",
        "@aos/codex",
        "@aos/agy",
        "@aos/muse",
        "@rust",
        "@python",
        "@ipp",
      ].flatMap((name) => ["--exclude-package", name]),
    ]);
    client = await connect(runtime.endpoint);
    const roles = await reviewRoles(client, "fs");
    await client.call("/js/_packages", "packages.spawn", {
      name: "@aos/claude",
      version: "^1.0.0",
      address: "/js/claude",
      authority: roles.authority,
      grants: roles.grants,
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
      },
    });
    const { authorization } = await client.call(
      "/js/_registry",
      "registry.describe",
      { address: "/js/claude" },
    );
    const role = await client.call("/js/_auth", "auth.roles.publish", {
      name: "claude-task",
      permissions: [
        { resourceType: authorization.resource.resourceType, action: "review" },
      ],
      expectedRevision: 0,
    });
    await client.call("/js/_auth", "auth.roles.activate", {
      role: role.id,
      revision: 1,
      expectedActiveRevision: null,
    });
    const binding = await client.call("/js/_auth", "auth.roles.assign", {
      expectedRevision: 1,
      role: role.id,
      subject: "semantic-test:1",
      scope: { kind: "all" },
    });
    const listing = await client.call("/js/_registry", "registry.list");
    const backends = listing.actors.filter((actor) =>
      /\/os\/process\/p\d+$/.test(actor.address),
    );
    assert.equal(backends.length, 1, "auth probe was reaped; backend remains");
    const processState = await client.call(backends[0].address, "get-state");
    const pid = processState.state.pid;
    assert.ok(pid > 0);
    const active = await client.call("/js/claude", "review", {
      prompt: "cancel-fixture",
    });
    const queued = await client.call("/js/claude", "review", {
      prompt: "must never start",
    });
    const revoked = await client.call("/js/_auth", "auth.roles.revoke", {
      binding: binding.id,
      mode: "running",
    });
    assert.ok(revoked.cancellationRequested > 0, JSON.stringify(revoked));
    for (let i = 0; i < 100; i++) {
      if (
        client.events.filter((e) => e.message?.type === "review-complete")
          .length === 2
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const completions = client.events
      .filter((e) => e.message?.type === "review-complete")
      .map((e) => e.message.payload);
    assert.deepEqual(
      completions.map((c) => c.request).sort(),
      [active.request, queued.request].sort(),
    );
    for (const completion of completions)
      assert.equal(completion.status, "cancelled");
    for (const id of [active.request, queued.request]) {
      const work = await client.call("/js/claude", "work.get", { id });
      assert.equal(work.status, "cancelled");
      assert.ok(work.completedAt);
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(
      (await client.call("/js/claude", "get-state")).state.phase,
      "cancelled",
    );
  } finally {
    client?.close();
    if (runtime) await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
