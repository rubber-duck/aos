import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runSession } from "./benchmark-session.mjs";
import { connect, host } from "./semantic-transport.mjs";

test("Failed launch grants remove the actor and partial assignments", {
  timeout: 90000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-role-startup-"));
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
    ]);
    client = await connect(runtime.endpoint);
    const before = await client.call("/js/_auth", "auth.catalog");
    await assert.rejects(
      client.call("/js/_packages", "packages.spawn", {
        name: "@aos/counter",
        version: "^1.0.0",
        address: "/js/rejected",
        authority: "scoped",
        grants: [
          { role: "$host::administrator", scope: { kind: "all" } },
          { role: "missing-role", scope: { kind: "all" } },
        ],
      }),
      /role has no active revision/,
    );
    const after = await client.call("/js/_auth", "auth.catalog");
    assert.deepEqual(after.bindings, before.bindings);
    const listing = await client.call("/js/_registry", "registry.list");
    assert.ok(
      !listing.actors.some((actor) => actor.address === "/remote/rejected"),
    );
  } finally {
    client?.close();
    if (runtime) await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Scoped review roles control discovery, child access and actual denied calls", {
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-role-fixture-"));
  const output = await mkdtemp(join(tmpdir(), "aos-role-evidence-"));
  let passed = false;
  try {
    await writeFile(
      join(root, "main.ts"),
      "export function answer(): number { return 42; }\n",
    );
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true },
        include: ["*.ts"],
      }),
    );
    const reports = [];
    for (const profile of ["fs", "language"]) {
      const report = await runSession({
        root,
        output: join(output, profile),
        profile,
        fixture: true,
        roleScoped: true,
        prompt: "role-review-fixture",
      });
      assert.equal(report.status, "completed", JSON.stringify(report));
      assert.equal(report.authorization.administrator, false);
      const discovery = report.trace.find(
        (t) => t.kind === "tool_result" && t.tool === "aos_discover",
      );
      assert.equal(
        discovery.result.actors.some((a) => a.address.endsWith("/typescript")),
        profile === "language",
      );
      reports.push(report);
    }
    assert.deepEqual(reports[0].config.tools, reports[1].config.tools);
    assert.equal(
      reports[0].config.instructions,
      reports[1].config.instructions,
    );
    assert.deepEqual(reports[0].environment, reports[1].environment);
    passed = true;
  } finally {
    await rm(root, { recursive: true, force: true });
    if (passed) await rm(output, { recursive: true, force: true });
    else console.error(`Role review evidence: ${output}`);
  }
});
