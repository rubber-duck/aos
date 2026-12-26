import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { argumentsFor } from "../../packages/claude/policy.ts";
import { connect, host } from "./semantic-transport.mjs";

const profiles = [
  "codex",
  "codex-voice",
  "claude",
  "claude-stream",
  "agy",
  "agy-models",
  "muse",
];
const live = process.env.AOS_AGENT_LIVE === "1";
test(`AGY and Muse complete ${live ? "live" : "fixture"} reviews through the sandboxed AOS MCP bridge`, {
  timeout: live ? 420000 : 120000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "aos-agent-"));
  let runtime, client;
  try {
    const canary = join(directory, "canary.txt");
    const token = randomUUID();
    await writeFile(canary, token);
    runtime = await host([
      "js",
      "--root",
      directory,
      "--state",
      join(directory, "state"),
      "--mode",
      live ? "serve" : "serve-fixture",
      ...["@rust", "@python", "@ipp", "@typescript", "@aos/voice"].flatMap(
        (n) => ["--exclude-package", n],
      ),
    ]);
    client = await connect(runtime.endpoint);
    const caps = await client.call("/js/os/process", "process.capabilities");
    for (const name of profiles) {
      assert.equal(caps.profiles[name].required, true);
      assert.equal(caps.profiles[name].network.mode, live ? "https" : "denied");
    }
    for (const provider of ["agy", "muse"]) {
      const address = "/js/" + provider;
      await client.call("/js/_packages", "packages.spawn", {
        name: "@aos/" + provider,
        version: "^1.0.0",
        address,
        options: {
          processService: "/js/os/process",
          filesystem: "/js/filesystem",
        },
      });
      await client.call(address + "/_events", "subscribe");
      const requests = [];
      const prompts = live
        ? [
            "Use the aos MCP read_file tool (file_path: canary.txt). Return its exact contents.",
          ]
        : [canary, "fail", canary];
      for (const prompt of prompts) {
        requests.push(
          (await client.call(address, "review", { prompt })).request,
        );
      }
      for (const [index, id] of requests.entries()) {
        let done;
        for (let i = 0; i < (live ? 6200 : 500) && !done; i++) {
          done = client.events.find(
            (e) =>
              e.message.type === "review-complete" &&
              e.message.payload.request === id,
          )?.message.payload;
          if (!done) await new Promise((resolve) => setTimeout(resolve, 30));
        }
        assert.ok(done, "missing " + provider + " outcome");
        assert.equal(
          done.status,
          index === 1 ? "failed" : "completed",
          JSON.stringify(done),
        );
        if (index !== 1) {
          if (live)
            assert.ok(
              done.text.includes(token),
              "provider did not return the canary",
            );
          else assert.equal(done.text, `1: ${token}`);
          assert.ok(
            client.events.some(
              (e) =>
                e.causation === id &&
                e.message.payload.phase === provider + ".tool-request" &&
                e.message.payload.data.tool === "read_file",
            ),
            "missing AOS file operation",
          );
        }
        assert.equal(
          (await client.call(address, "work.get", { id })).status,
          done.status,
        );
      }
    }
  } finally {
    client?.close();
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("every agent process profile requires isolation at launch", {
  skip: process.platform !== "linux",
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-provider-sandbox-"));
  const args = [
    "js",
    "--root",
    root,
    "--state",
    join(root, "state"),
    "--mode",
    "serve-fixture",
    ...["@rust", "@python", "@ipp", "@typescript", "@aos/voice"].flatMap(
      (n) => ["--exclude-package", n],
    ),
  ];
  try {
    for (const available of [true, false]) {
      const runtime = await host(
        args,
        available
          ? undefined
          : { ...process.env, PATH: "/aos-missing-backend" },
      );
      let client;
      try {
        client = await connect(runtime.endpoint);
        for (const profile of profiles) {
          const open = () =>
            client.call("/js/os/process", "process.open", {
              profile,
              args:
                profile === "claude-stream"
                  ? argumentsFor(
                      "Sandbox test",
                      new Set(["mcp__aos__aos_update_work"]),
                    )
                  : profile === "claude"
                    ? ["auth", "status"]
                    : [],
            });
          if (!available) {
            await assert.rejects(open, /Executable not found: bwrap/, profile);
            continue;
          }
          const { address } = await open();
          try {
            const { state } = await client.call(address, "get-state");
            assert.equal(state.isolation.enforced, true, profile);
            assert.equal(state.isolation.backend, "bubblewrap", profile);
          } finally {
            await client.call(address, "process.close");
          }
        }
      } finally {
        client?.close();
        await runtime.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function delegatedReview(client, root) {
  await writeFile(
    join(root, "main.ts"),
    "export function answer() { return 42; }\n",
  );
  const name = "@test/delegating-assistant";
  const version = "1.0.0";
  const address = "/js/assistant";
  await client.call("/js/_packages", "packages.publish", {
    package: {
      manifest: {
        manifestVersion: 1,
        name,
        version,
        description: "Delegating assistant",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^1.9.0" },
      },
      modules: {
        "./index.ts": await readFile(
          "crates/aos-native/tests/fixtures/delegating-assistant.ts",
          "utf8",
        ),
      },
    },
  });
  const { actor } = await client.call("/js/_packages", "packages.spawn", {
    name,
    version,
    address,
    authority: "scoped",
  });
  const auth = (op, data) => client.call("/js/_auth", "auth." + op, data);
  async function assign(target, actions, delegable = false) {
    const {
      authorization: { resource },
    } = await client.call("/js/_registry", "registry.describe", {
      address: "/js/" + target,
    });
    const role = await auth("roles.publish", {
      name: "assistant-" + target,
      expectedRevision: 0,
      permissions: actions.map((action) => ({
        resourceType: resource.resourceType,
        action,
      })),
    });
    await auth("roles.activate", { role: role.id, revision: 1 });
    const binding = await auth("roles.assign", {
      expectedRevision: 1,
      subject: actor.id,
      role: role.id,
      scope: { kind: "resource", id: resource.id },
      delegable,
    });
    return { binding, resource };
  }
  await assign("_auth", ["auth.delegable-grants", "auth.delegate"]);
  await assign("codex", ["session.open"]);
  const { binding, resource } = await assign(
    "filesystem",
    ["read-lines", "grep"],
    true,
  );
  const { worker, grant, outcome } = await client.call(address, "start");
  try {
    assert.equal(outcome.status, "completed", JSON.stringify(outcome));
    const { bindings } = await auth("catalog", { subject: worker.id });
    assert.equal(
      bindings.find((b) => b.id === grant).delegation.parent,
      binding.id,
    );
    const check = async (action) =>
      (
        await auth("check", {
          resource: resource.id,
          action,
          subject: worker.id,
        })
      ).status;
    assert.equal(await check("read-lines"), "allowed");
    assert.equal(await check("grep"), "denied");
    const { stream } = await client.call(worker.address, "session-report", {
      offset: 0,
    });
    const { trace } = JSON.parse(await client.stream(stream));
    const read = trace.find(
      (t) => t.kind === "tool_result" && t.tool === "read_file",
    );
    assert.match(read.result.text, /return 42/);
    await auth("roles.revoke", { binding: binding.id });
    assert.equal(await check("read-lines"), "denied");
  } finally {
    await client.call(worker.address, "session.close");
  }
}

test("Session children keep native context across reviews and isolate sibling conversations", {
  timeout: process.env.AOS_SESSION_LIVE ? 720000 : 180000,
}, async () => {
  const providers = ["agy", "muse", "codex", "claude"];
  const selected = process.env.AOS_SESSION_LIVE?.split(",") ?? providers;
  assert.ok(selected.every((p) => providers.includes(p)));
  const real = !!process.env.AOS_SESSION_LIVE;
  const root = await mkdtemp(join(tmpdir(), "aos-sessions-"));
  let runtime, client;
  try {
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      join(root, "state"),
      "--mode",
      real ? "serve" : "serve-fixture",
      ...[
        "@rust",
        "@python",
        "@ipp",
        "@typescript",
        "@aos/voice",
        ...providers
          .filter((p) => !selected.includes(p))
          .map((p) => "@aos/" + p),
      ].flatMap((n) => ["--exclude-package", n]),
    ]);
    client = await connect(runtime.endpoint);
    async function prompt(address, text) {
      const { request } = await client.call(address, "review", {
        prompt: text,
      });
      const deadline = Date.now() + (real ? 120000 : 10000);
      while (client.connected && Date.now() < deadline) {
        const done = client.events.find(
          (e) =>
            e.message.type === "review-complete" &&
            e.message.payload.request === request,
        );
        if (done) {
          assert.equal(
            done.from.address.replace(/^\/remote\//, "/js/"),
            address,
          );
          const outcome = done.message.payload;
          assert.equal(outcome.status, "completed", outcome.error);
          return outcome.text.trim();
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail("Missing completion on " + address);
    }
    const remember = (value) =>
      real
        ? "Remember this exact UUID for this conversation only. Reply only with saved. UUID is " +
          value
        : "session-fixture: remember " + value;
    const recall = real
      ? "Return only the UUID I asked you to remember earlier in this conversation. No other words or formatting."
      : "session-fixture: recall";
    for (const provider of selected) {
      const parent = "/js/" + provider;
      await client.call("/js/_packages", "packages.spawn", {
        name: "@aos/agent-runtime",
        version: "^1.1.0",
        export: "./factory",
        address: parent,
        options: {
          provider,
          processService: "/js/os/process",
          fixture: !real,
          ...(!real && provider === "codex"
            ? { filesystem: "/js/filesystem", captureTrace: true }
            : {}),
        },
      });
      const open = async () => {
        const child = await client.call(parent, "session.open");
        const address = child.address.replace(/^\/remote\//, "/js/");
        assert.match(address, new RegExp("^" + parent + "/session-[0-9]+$"));
        const { actor } = await client.call(
          "/js/_registry",
          "registry.describe",
          { address },
        );
        assert.deepEqual(child, actor);
        const { bindings } = await client.call("/js/_auth", "auth.catalog", {
          subject: child.id,
        });
        assert.ok(bindings.length > 0);
        assert.ok(!bindings.some((b) => b.role === "$host::administrator"));
        assert.equal(
          (await client.call(address, "get-state")).state.persistent,
          true,
        );
        return address;
      };
      const a = await open(),
        b = await open();
      assert.notEqual(a, b);
      async function expectSessions(expected, processCount) {
        const deadline = Date.now() + 6000;
        for (;;) {
          const { actors } = await client.call(
            "/js/_registry",
            "registry.list",
          );
          const addresses = actors.map((entry) =>
            entry.address.replace(/^\/remote\//, "/js/"),
          );
          const children = addresses
            .filter((address) => [a, b].includes(address))
            .sort();
          const processes = addresses.filter((address) =>
            /^\/js\/os\/process\/p\d+$/.test(address),
          );
          if (
            Date.now() >= deadline ||
            (children.length === expected.length &&
              processes.length === processCount)
          ) {
            assert.deepEqual(children, expected);
            assert.equal(processes.length, processCount);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      }
      const left = randomUUID(),
        right = randomUUID();
      await prompt(a, remember(left));
      if (!real) assert.equal(await prompt(b, recall), "empty");
      await prompt(b, remember(right));
      assert.equal(await prompt(a, recall), left);
      await expectSessions([a, b].sort(), 2);
      assert.equal((await client.call(a, "session.close")).accepted, true);
      await expectSessions([b], 1);
      assert.equal(await prompt(b, recall), right);
      assert.equal((await client.call(b, "session.close")).accepted, true);
      await expectSessions([], 0);
      if (!real && provider === "codex") await delegatedReview(client, root);
      if (real)
        console.log(provider + " verified independent native session recall");
    }
    if (!real) {
      const address = "/js/single";
      await client.call("/js/_packages", "packages.spawn", {
        address,
        name: "@aos/agy",
        version: "^1.0.0",
        options: { processService: "/js/os/process", persistent: false },
      });
      assert.equal(await prompt(address, remember(randomUUID())), "saved");
      assert.equal(await prompt(address, recall), "empty");
    }
  } finally {
    client?.close();
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
