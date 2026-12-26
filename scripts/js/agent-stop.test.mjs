import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { publishWorker } from "./agent-worker-fixture.mjs";
import { connect, host } from "./semantic-transport.mjs";

// All of this runs against fixtures of the four command line tools. It checks
// the runtime and its use of each protocol, not a signed-in provider.
const registry = "/js/_packages";
let root, runtime, client;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "aos-stop-"));
  runtime = await host([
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
  ]);
  client = await connect(runtime.endpoint);
  await publishWorker(client);
  for (const name of ["worker", "jobs"])
    await client.call(registry, "packages.spawn", {
      name: "@test/inbox-worker",
      version: "1.0.0",
      address: `/js/${name}`,
    });
});
after(async () => {
  client?.close();
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
});

async function until(check, what) {
  for (let i = 0; i < 1000; i++) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error(`Missing: ${what}`);
}
async function agent(provider, name, options = {}) {
  const address = `/js/${provider}-${name}`;
  await client.call(registry, "packages.spawn", {
    name: `@aos/${provider}`,
    version: "^1.0.0",
    address,
    options: {
      filesystem: "/js/filesystem",
      processService: "/js/os/process",
      ...options,
    },
  });
  await client.call(`${address}/_events`, "subscribe");
  const phases = (request, kind) =>
    client.events.filter(
      (e) =>
        e.causation === request &&
        e.message.payload.phase === `${provider}.${kind}`,
    );
  const outcomes = (request) =>
    client.events.filter(
      (e) =>
        e.message.type === "review-complete" &&
        e.message.payload.request === request,
    );
  return {
    address,
    phases,
    outcomes,
    send: async (prompt) =>
      (await client.call(address, "review", { prompt })).request,
    stop: (request) => client.call(address, "review.stop", { request }),
    outcome: async (request) =>
      (await until(() => outcomes(request)[0], `outcome of ${request}`)).message
        .payload,
    text: (request) =>
      phases(request, "output")
        .map((e) => e.message.payload.data.text)
        .join(""),
    state: async () => (await client.call(address, "get-state")).state,
  };
}
const streams = (provider) => provider !== "agy";

for (const provider of ["codex", "claude", "muse", "agy"]) {
  test(`${provider}: a stop ends one turn and the next one knows about it`, {
    timeout: 120000,
  }, async () => {
    const a = await agent(provider, "talk", { nativeStorage: true });
    const first = await a.send("stop-fixture: talk");
    await until(
      () =>
        streams(provider)
          ? a.text(first)
          : a.phases(first, "turn-started").length,
      "the turn",
    );
    // Pressed twice, and once more after the end.
    const [one, two] = await Promise.all([a.stop(first), a.stop(first)]);
    assert.equal(one.status, "stopping");
    assert.ok(["stopping", "ended"].includes(two.status));
    const done = await a.outcome(first);
    assert.equal(done.status, "cancelled");
    assert.equal(done.stopped, true);
    assert.equal(done.error, null);
    if (streams(provider)) assert.equal(done.text, "Half an answer. ");
    assert.equal((await a.stop(first)).status, "ended");
    assert.equal(a.outcomes(first).length, 1);
    assert.equal((await a.state()).phase, "idle");
    assert.equal(
      (await client.call(a.address, "work.get", { id: first })).status,
      "cancelled",
    );

    const next = await a.outcome(await a.send("stop-fixture: context"));
    assert.equal(next.status, "completed", next.error);
    const { resumed, known, quoted } = JSON.parse(next.text);
    if (streams(provider)) {
      // The process went on, so it still has the turn itself.
      assert.deepEqual(known, ["stop-fixture: talk"]);
      assert.deepEqual(quoted, []);
    } else {
      // This one ended with the turn. The stopped turn is quoted instead.
      assert.deepEqual(known, []);
      assert.equal(quoted[0].prompt, "stop-fixture: talk");
    }
    assert.equal(resumed, false);

    // From here on the conversation has an exchange, so it is resumed.
    const third = await a.send("stop-fixture: talk");
    await until(() => a.phases(third, "turn-started").length, "the third turn");
    await a.stop(third);
    assert.equal((await a.outcome(third)).stopped, true);
    const last = JSON.parse(
      (await a.outcome(await a.send("stop-fixture: context"))).text,
    );
    assert.equal(last.resumed, provider === "agy");
    assert.equal(last.quoted.length, provider === "agy" ? 1 : 0);
  });

  test(`${provider}: a stop does not wait for a tool call or a delegated job`, {
    timeout: 120000,
  }, async () => {
    const chat = await agent(provider, "call", { toolProfile: "chat" });
    const call = await chat.send(
      'stop-fixture: call /js/jobs block {"token":"sk-live-hunter2"}',
    );
    await until(
      async () => (await client.call("/js/jobs", "get-state")).state.blocked,
      "the call",
    );
    const started = Date.now();
    await chat.stop(call);
    assert.equal((await chat.outcome(call)).stopped, true);
    assert.ok(Date.now() - started < 6000, "It waited for the call");
    const [step] = chat.phases(call, "tool-request");
    assert.deepEqual(step.message.payload.data.step, {
      kind: "ask",
      now: "Asks Jobs to hold a tool response",
      did: "Asked Jobs to hold a tool response",
    });
    // The receiver goes on. Its late answer cannot complete the stopped request again.
    await client.call("/js/jobs", "unblock", { answer: "late" });
    const after = await chat.outcome(await chat.send("stop-fixture: context"));
    assert.equal(after.status, "completed", after.error);
    const seen = client.events.filter((e) => e.causation === call);
    assert.ok(seen.length > 3);
    assert.ok(!JSON.stringify(seen).includes("hunter2"));

    const full = await agent(provider, "job");
    const count = (await client.call("/js/worker", "get-state")).state.count;
    const job = await full.send("delegate-idle");
    await until(() => full.phases(job, "waiting").length, "the delegated job");
    await full.stop(job);
    assert.equal((await full.outcome(job)).stopped, true);
    assert.equal(
      (await client.call("/js/worker", "get-state")).state.count,
      count + 1,
    );
    await client.call("/js/worker", "release", { answer: "late" });
    assert.equal(
      (await full.outcome(await full.send("stop-fixture: context"))).status,
      "completed",
    );
    assert.equal(full.outcomes(job).length, 1);
  });
}

test("A turn that finishes at the moment of the stop is complete", {
  timeout: 60000,
}, async () => {
  const a = await agent("codex", "late");
  const request = await a.send("stop-fixture: late");
  await until(() => a.text(request), "the turn");
  await a.stop(request);
  const done = await a.outcome(request);
  assert.equal(done.status, "completed");
  assert.equal(done.text, "The whole answer.");
  assert.equal(done.stopped, undefined);
});

test("A provider that ignores the stop loses its process and keeps its conversation", {
  timeout: 60000,
}, async () => {
  const a = await agent("claude", "deaf", { nativeStorage: true });
  // One finished exchange first, so there is a conversation to resume.
  await a.outcome(await a.send("stop-fixture: context"));
  const request = await a.send("stop-fixture: deaf");
  await until(() => a.text(request), "the turn");
  await a.stop(request);
  const done = await a.outcome(request);
  assert.equal(done.stopped, true);
  assert.equal(done.text, "Half an answer. ");
  const { resumed, quoted } = JSON.parse(
    (await a.outcome(await a.send("stop-fixture: context"))).text,
  );
  assert.equal(resumed, true);
  assert.deepEqual(quoted, [
    { prompt: "stop-fixture: deaf", reply: "Half an answer. " },
  ]);
});

test("A stop reaches a turn that has not started, and only its own turn", {
  timeout: 60000,
}, async () => {
  const a = await agent("codex", "own");
  const running = await a.send("stop-fixture: talk");
  const waiting = await a.send("stop-fixture: talk");
  await until(() => a.text(running), "the turn");
  await a.stop(waiting);
  assert.equal((await a.outcome(waiting)).stopped, true);
  assert.equal(a.outcomes(running).length, 0);
  assert.equal((await a.state()).phase, "running");

  // Another actor may send the message and still not end this turn.
  await client.call(registry, "packages.publish", {
    package: {
      manifest: {
        manifestVersion: 1,
        name: "@test/stopper",
        version: "1.0.0",
        description: "Tries to stop a turn it did not start",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^1.0.0" },
      },
      modules: {
        "./index.ts": `import { defineActor, message } from "@aos";
          export default defineActor({
            description: { actorType: "stopper", description: "Stops", messages: {
              try: message(["incoming"], "Try to stop a turn"),
              tried: message(["outgoing"], "What came of it") } },
            initialState: {},
            async receive(request, ctx) {
              const { to, id } = request.message.payload;
              const outcome = await ctx.call(String(to), "review.stop", { request: String(id) })
                .then((reply) => String(reply.status), String);
              await ctx.reply(request, "tried", { outcome });
            },
          });`,
      },
    },
  });
  await client.call(registry, "packages.spawn", {
    name: "@test/stopper",
    version: "1.0.0",
    address: "/js/stopper",
  });
  assert.match(
    (await client.call("/js/stopper", "try", { to: a.address, id: running }))
      .outcome,
    /Only the actor that started a task can stop it/,
  );
  assert.equal(a.outcomes(running).length, 0);
  await a.stop(running);
  assert.equal((await a.outcome(running)).stopped, true);
});
