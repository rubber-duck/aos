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
    const auth = (op, args = {}) =>
      client.call("/js/_auth", "auth." + op, args);
    const { resource } = (
      await client.call("/js/_registry", "registry.describe", {
        address: "/js/_registry",
      })
    ).authorization;
    const publish = (expectedRevision, actions) =>
      auth("roles.publish", {
        name: "launch-revision",
        expectedRevision,
        permissions: actions.map((action) => ({
          action,
          resourceType: resource.resourceType,
        })),
      });
    const { id: role } = await publish(0, ["describe"]);
    await auth("roles.activate", { role, revision: 1 });
    const grant = {
      role,
      scope: { kind: "resource", id: resource.id, descendants: false },
    };
    const reviewed = { ...grant, expectedRevision: 1 };
    await publish(1, ["describe", "discover"]);
    await auth("roles.activate", {
      role,
      revision: 2,
      expectedActiveRevision: 1,
    });
    const before = await auth("catalog");
    const launch = (grants) =>
      client.call("/js/_packages", "packages.spawn", {
        name: "@aos/counter",
        version: "^1.0.0",
        address: "/js/rejected",
        authority: "scoped",
        grants,
      });
    await assert.rejects(launch([grant]), /expectedRevision/);
    await assert.rejects(
      launch([{ ...grant, expectedRevision: 2 }, reviewed]),
      /revision conflict/,
    );
    await assert.rejects(
      client.call("/js/_packages", "packages.spawn", {
        name: "@aos/counter",
        version: "^1.0.0",
        address: "/js/rejected",
        authority: "scoped",
        grants: [
          {
            role: "$host::administrator",
            expectedRevision: 1,
            scope: { kind: "all" },
          },
          { role: "missing-role", expectedRevision: 1, scope: { kind: "all" } },
        ],
      }),
      /role has no active revision/,
    );
    const after = await client.call("/js/_auth", "auth.catalog");
    assert.deepEqual(after.bindings, before.bindings);
    const listing = await client.call("/js/_registry", "registry.list");
    assert.ok(
      !listing.actors.some((actor) => actor.address.endsWith("/rejected")),
    );
    const { actor } = await launch([{ ...grant, expectedRevision: 2 }]);
    const { bindings } = await auth("catalog", { subject: actor.id });
    assert.equal(bindings.find((b) => b.role === role).roleRevision, 2);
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

test("chat rechecks the server's publish grant inside a read-only provider sandbox", {
  timeout: 120000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-chat-grant-"));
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
        "@rust",
        "@python",
        "@ipp",
        "@typescript",
        "@aos/voice",
        "@aos/claude",
        "@aos/agy",
        "@aos/muse",
      ].flatMap((name) => ["--exclude-package", name]),
    ]);
    client = await connect(runtime.endpoint);
    const auth = (action, data) =>
      client.call("/js/_auth", "auth." + action, data);
    const resource = async (address) =>
      (await client.call("/js/_registry", "registry.describe", { address }))
        .authorization.resource;
    const permissions = (target, ...actions) =>
      actions.map((action) => ({ resourceType: target.resourceType, action }));
    async function role(name, permissions) {
      const { id } = await auth("roles.publish", {
        name,
        permissions,
        expectedRevision: 0,
      });
      await auth("roles.activate", { role: id, revision: 1 });
      return id;
    }
    const server = (await auth("catalog", {})).resources.find(
      (r) => r.owner === "$host" && r.key === "host",
    );
    const packages = await resource("/js/_packages");
    const backend = await role("chat-runtime", [
      ...permissions(server, "stream.transfer", "peer.send"),
      ...permissions(await resource("/js/os/process"), "process.open"),
      ...permissions(await resource("/js/_streams"), "resolve"),
      ...permissions(await resource("/js/_registry"), "registry.describe"),
      ...permissions(packages, "describe", "packages.list"),
    ]);
    const publisher = await role(
      "chat-publish",
      permissions(packages, "packages.publish"),
    );
    const address = "/js/codex/chat";
    const { actor } = await client.call("/js/_packages", "packages.spawn", {
      name: "@aos/codex",
      version: "^1.0.0",
      address,
      authority: "scoped",
      grants: [{ role: backend, expectedRevision: 1, scope: { kind: "all" } }],
      options: {
        processService: "/js/os/process",
        toolProfile: "chat",
        readOnly: true,
        fixture: true,
      },
    });
    async function attempt() {
      const { request } = await client.call(address, "review", {
        prompt: "chat-fixture: publish",
      });
      for (let i = 0; i < 600; i++) {
        const outcome = client.events.find(
          (e) =>
            e.message.type === "review-complete" &&
            e.message.payload.request === request,
        )?.message.payload;
        if (outcome) {
          assert.equal(outcome.status, "completed", JSON.stringify(outcome));
          return JSON.parse(outcome.text.slice("Codex received ".length));
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      assert.fail("Missing chat completion");
    }
    const denied = { allowed: false, denied: true };
    assert.deepEqual(await attempt(), denied);
    const binding = await auth("roles.assign", {
      expectedRevision: 1,
      role: publisher,
      subject: actor.id,
      scope: { kind: "resource", id: packages.id, descendants: false },
    });
    assert.deepEqual(await attempt(), {
      allowed: true,
      denied: false,
      published: "@chat-fixture@1.0.0",
    });
    await auth("roles.revoke", { binding: binding.id });
    assert.deepEqual(await attempt(), denied);
    const listing = await client.call("/js/_packages", "packages.list");
    assert.ok(listing.packages.some((p) => p.name === "@chat-fixture"));
  } finally {
    client?.close();
    if (runtime) await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
