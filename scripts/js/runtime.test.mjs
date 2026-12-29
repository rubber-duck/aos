import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { connect, host } from "./semantic-transport.mjs";

const exec = promisify(execFile);
async function scenario(mode, root = process.cwd()) {
  const state = await mkdtemp(join(tmpdir(), `aos-js-${mode}-`));
  const result = await exec(
    "target/debug/aos-native",
    ["js", "--root", root, "--state", state, "--mode", mode],
    { timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
  );
  return JSON.parse(
    result.stdout.split("\n").find((line) => line.includes('"event":"result"')),
  ).result;
}
/** A host with only the packages that a test publishes. */
async function actors(t) {
  const root = await mkdtemp(join(tmpdir(), "aos-js-actors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await host([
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
      "@aos/codex",
      "@aos/agent-runtime",
      "@aos/agent-tools",
    ].flatMap((name) => ["--exclude-package", name]),
  ]);
  t.after(() => runtime.close());
  const client = await connect(runtime.endpoint);
  t.after(() => client.close());
  const packages = (type, payload) =>
    client.call("/js/_packages", `packages.${type}`, payload);
  return {
    runtime,
    call: client.call,
    async publish(name, messages, body) {
      const definitions = Object.entries(messages).map(
        ([type, direction]) =>
          `${JSON.stringify(type)}: message([${JSON.stringify(direction)}], "Test message")`,
      );
      const contents = `
        import {type ActorRef, defineActor, message} from "@aos";
        declare function setTimeout(callback: () => void, delay: number): number;
        const description = {actorType: "${name}", description: "Test actor", messages: {${definitions}}};
        ${body}`;
      await packages("publish", {
        package: {
          manifest: {
            manifestVersion: 1,
            name: `@test/${name}`,
            version: "1.0.0",
            description: "Test actor",
            exports: { ".": "./index.ts" },
            dependencies: { "@aos": "^2.0.0" },
          },
          modules: { "./index.ts": contents },
        },
      });
    },
    async spawn(name, options = {}) {
      const { actor } = await packages("spawn", {
        name: `@test/${name}`,
        version: "1.0.0",
        address: `/js/${name}`,
        options,
      });
      return actor;
    },
  };
}
test("actor handles sustained messages then chooses a restart with saved state", {
  timeout: 120000,
}, async () => {
  const result = await scenario("packages");
  assert.equal(result.messages, 1100);
  assert.equal(result.restored.count, result.first.count + 1);
  assert.deepEqual(result.generated, {
    pinned: { value: 1, reads: 1 },
    upgraded: { value: 2, reads: 2 },
  });
});
test("JS LSP factory drives real rust-analyzer through a separate process actor", {
  timeout: 120000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-js-rust-"));
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "Cargo.toml"),
    '[package]\nname="js_lsp_fixture"\nversion="0.1.0"\nedition="2024"\n',
  );
  await writeFile(join(root, "src/lib.rs"), "pub fn answer() -> u32 { 42 }\n");
  await writeFile(
    join(root, "rust-toolchain.toml"),
    '[toolchain]\nchannel="1.98.1"\n',
  );
  const result = await scenario("lsp", root);
  assert.equal(result.initialized, true);
  assert.equal(result.closed.forced, false);
});
test("JS LSP carries large Unicode frames in both directions", {
  timeout: 120000,
}, async () => {
  const result = await scenario("lsp-fixture");
  assert.equal(result.closed.forced, false);
});
for (const fileTools of [false, true])
  test(`JS Codex two-process fixture (${fileTools ? "file tools" : "discovery"})`, {
    timeout: 120000,
  }, async () => {
    const output = await mkdtemp(join(tmpdir(), "aos-js-codex-"));
    await exec(
      "node",
      [
        "scripts/js-demo.mjs",
        "--fixture",
        "--output",
        output,
        ...(fileTools ? ["--file-tools"] : []),
      ],
      { timeout: 115000, maxBuffer: 4 * 1024 * 1024 },
    );
    const report = JSON.parse(
      await readFile(join(output, "report.json"), "utf8"),
    );
    assert.equal(report.result.status, "completed");
    assert.match(report.result.text, /nested\/review.rs/);
    assert.ok(report.observations > 10);
    const log = await readFile(join(output, "javascript.log"), "utf8");
    assert.match(log, /codex.tool-request/);
    assert.match(log, /state-changed/);
    assert.match(log, /codex.output/);
  });

test("JS Codex reports provider exit and closes its process session", {
  timeout: 120000,
}, async () => {
  const result = await scenario("fixture-failure");
  assert.equal(result.status, "failed");
  assert.match(result.error, /Process (exited|stdout closed)/);
});

test("a dispatch always settles, with the reply or with how the work ended", {
  timeout: 120000,
}, async (t) => {
  const { call, publish, spawn } = await actors(t);
  await publish(
    "worker",
    {
      note: "incoming",
      fail: "incoming",
      later: "incoming",
      leak: "incoming",
      sync: "incoming",
      done: "outgoing",
    },
    `export default defineActor({
      description,
      initialState: {},
      async receive(m, ctx) {
        const type = m.message.type;
        if (type === "fail") throw Error("broken");
        if (type === "later") {
          await ctx.retain();
          setTimeout(() => void ctx.reply(m, "done", {}).then(() => ctx.release()), 200);
        }
        if (type === "leak") for (const all: unknown[] = []; ; ) all.push(new Array(100000).fill(1.5));
        if (type === "sync") await ctx.reply(m, "done", {});
      },
    });`,
  );
  await publish(
    "sender",
    { send: "incoming", replies: "incoming", result: "outgoing" },
    `const replies: unknown[] = [];
    export default defineActor({
      description,
      initialState: {},
      receiveReply(m) {
        const {type, payload} = m.message;
        replies.push([m.reply_to, m.from.address, type, payload.outcome ?? null]);
      },
      async receive(m, ctx) {
        const p = m.message.payload;
        const ids: string[] = [];
        if (m.message.type === "replies")
          await ctx.reply(m, "result", {replies: replies.splice(0, 100) as never});
        else {
          for (let i = 0; i < Number(p.count ?? 1); i++) {
            ids.push(await ctx.dispatch(p.to as unknown as ActorRef, p.type as string));
            // Keep within the mailbox of the worker.
            if (i % 50 === 49) await ctx.call(p.to as unknown as ActorRef, "sync");
          }
          await ctx.reply(m, "result", {ids});
        }
      },
    });`,
  );
  const worker = await spawn("worker");
  await spawn("sender");
  const send = async (type, count) =>
    (await call("/js/sender", "send", { to: worker, type, count })).ids;
  const settled = async (count) => {
    const all = [];
    const end = Date.now() + 20000;
    while (all.length < count && Date.now() < end) {
      all.push(...(await call("/js/sender", "replies")).replies);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return all;
  };
  const registry = "/js/_registry";
  // More messages than a sender can have outstanding.
  const notes = await send("note", 600);
  assert.deepEqual(
    await settled(600),
    notes.map((id) => [id, registry, "_ended", "completed"]),
  );
  const [failed] = await send("fail");
  assert.deepEqual(await settled(1), [[failed, "/js/worker", "error", null]]);
  // The reply comes after the handler has returned.
  const [later] = await send("later");
  assert.deepEqual(await settled(1), [[later, "/js/worker", "done", null]]);
  // One message runs and one waits when the actor ends.
  const [running] = await send("leak");
  const [queued] = await send("note");
  assert.deepEqual(
    await settled(2),
    [queued, running].map((id) => [id, registry, "_ended", "actor-gone"]),
  );
});

test("a failed handler or reply is reported and leaves the actor working", {
  timeout: 120000,
}, async (t) => {
  const { call, publish, spawn } = await actors(t);
  await publish(
    "busy",
    {
      flood: "incoming",
      strange: "incoming",
      unsendable: "incoming",
      echo: "incoming",
      done: "outgoing",
    },
    `export default defineActor({
      description,
      initialState: {},
      async receive(m, ctx) {
        if (m.message.type === "flood") {
          for (let i = 0; i < 200; i++) ctx.sleep(3000).catch(() => {});
          throw Error("flooded");
        }
        if (m.message.type === "strange") throw Object.create(null);
        await ctx.reply(m, "done", m.message.type === "unsendable" ? {big: 1n as never} : {});
      },
    });`,
  );
  const busy = await spawn("busy");
  await assert.rejects(call(busy, "flood"), /flooded/);
  await new Promise((resolve) => setTimeout(resolve, 3500));
  await assert.rejects(call(busy, "strange"), /without a description/);
  await assert.rejects(call(busy, "unsendable"), /BigInt/);
  assert.deepEqual(await call(busy, "echo"), {});
});

test("an actor that runs out of heap ends alone and says why", {
  timeout: 120000,
}, async (t) => {
  const { runtime, call, publish, spawn } = await actors(t);
  await publish(
    "bystander",
    { echo: "incoming", done: "outgoing" },
    `export default defineActor({
      description,
      initialState: {},
      async receive(m, ctx) { await ctx.reply(m, "done", {}); },
    });`,
  );
  const leak = `const all: unknown[] = [];
    const leak = () => { for (;;) all.push(new Array(100000).fill(1.5)); };`;
  const actor = (start, receive) =>
    `export default defineActor({
      description,
      initialState: {},
      async start() { ${start} },
      async receive() { ${receive} },
    });`;
  const messages = { go: "incoming" };
  await publish("loop", messages, leak + actor("", "leak();"));
  await publish("timer", messages, leak + actor("", "setTimeout(leak, 0);"));
  await publish("start", messages, leak + actor("leak();", ""));
  await publish("module", messages, `${leak}leak();${actor("", "")}`);
  const bystander = await spawn("bystander");
  const gone = async (address) => {
    const { actors } = await call("/js/_registry", "registry.list");
    return !actors.some((actor) => actor.address === address);
  };
  for (const name of ["loop", "timer"]) {
    // Nobody can answer this message any more.
    call(await spawn(name), "go").catch(() => {});
    const cause = `/js/${name} ended: JavaScript ran out of heap memory`;
    const end = Date.now() + 30000;
    while (!runtime.errors.includes(cause)) {
      assert.ok(Date.now() < end, `${name} still runs`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(await gone(`/js/${name}`));
    assert.deepEqual(await call(bystander, "echo"), {});
  }
  for (const name of ["start", "module"]) {
    await assert.rejects(spawn(name), /ran out of heap memory/);
    assert.ok(await gone(`/js/${name}`));
    assert.deepEqual(await call(bystander, "echo"), {});
  }
});
