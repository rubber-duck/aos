import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents:
      'export {Conversation} from "./packages/agent-runtime/conversation";export {chatTool,chatTools,chatInstructions} from "./packages/agent-runtime/chat";',
    resolveDir: process.cwd(),
  },
  alias: { "@aos/agent-tools": "./packages/agent-tools/images.ts" },
  bundle: true,
  format: "esm",
  write: false,
});
const { Conversation, chatTool, chatTools, chatInstructions } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);
const self = { id: "agent:1", address: "/h/agent" };
const worker = { id: "worker:1", address: "/h/worker" };
function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const wakes = [],
    sent = [];
  const root = {
    address: self.address,
    options: {},
    async dispatch(...args) {
      sent.push(args);
      return "job-" + sent.length;
    },
  };
  const inbox = new Conversation(root, self, (...args) => wakes.push(args));
  inbox.begin("request");
  const send = (options = {}) =>
    inbox.dispatch(root, worker, { type: "work", payload: {}, ...options });
  const take = async () =>
    (await inbox.take(root)).map((b) => JSON.parse(b.text));
  const reply = (
    id = "job-1",
    from = worker,
    type = "started",
    payload = { priority: "urgent" },
  ) =>
    inbox.reply({
      id: id + "-reply",
      reply_to: id,
      from,
      to: self.address,
      correlation: "request",
      causation: id,
      message: { type, payload },
    });
  t.after(() => inbox.close());
  return { root, wakes, sent, inbox, send, take, reply };
}

test("Chat dispatch returns only acceptance and a late reply wakes once after one local reminder", async (t) => {
  const { wakes, sent, inbox, send, take, reply } = setup(t);
  assert.deepEqual(await send({ replyDeadline: "30s" }), {
    enqueued: true,
    messageId: "job-1",
  });
  assert.deepEqual(sent, [[worker, "work", {}]]);
  inbox.end();
  t.mock.timers.tick(29999);
  assert.deepEqual(wakes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(wakes, [["request", "reply.timeout"]]);
  inbox.begin("wake", "request");
  const [notice] = await take();
  assert.equal(notice.message.type, "reply.timeout");
  assert.deepEqual(notice.message.payload, {
    messageId: "job-1",
    target: worker,
    replyDeadline: "30s",
    dueAt: 31000,
  });
  inbox.end();
  t.mock.timers.tick(100000);
  reply();
  assert.equal(wakes.length, 2);
  inbox.begin("later", "request");
  assert.equal((await take())[0].message.type, "started");
  assert.equal(sent.length, 1);
});

test("rejection, invalid deadlines and no deadline leave no timer", async (t) => {
  const { root, send, wakes, inbox } = setup(t);
  await assert.rejects(send({ replyDeadline: "0s" }));
  await assert.rejects(send({ replyDeadline: "61m" }));
  await send();
  root.dispatch = async () => {
    throw Error("ActorGone");
  };
  await assert.rejects(send({ replyDeadline: "1s" }), /ActorGone/);
  inbox.end();
  t.mock.timers.tick(100000);
  assert.deepEqual(wakes, []);
});

test("authenticated direct replies clear deadlines on arrival, including before receipt and during generation", async (t) => {
  const { root, send, take, inbox, reply } = setup(t);
  await send({ replyDeadline: "1s" });
  await send({ replyDeadline: "1s", priority: "urgent" });
  root.dispatch = async () => {
    reply("job-3");
    return "job-3";
  };
  await send({ replyDeadline: "1s" });
  assert.equal(inbox.hasUrgent, false);
  reply("job-1", { address: "/h/_registry", id: "reg" }, "error", {
    origin: "host",
  });
  reply("job-2");
  assert.equal(inbox.hasUrgent, true);
  t.mock.timers.tick(1000);
  assert.deepEqual(
    (await take()).map((m) => [m.reply_to, m.priority]),
    [
      ["job-2", "urgent"],
      ["job-3", "normal"],
      ["job-1", "normal"],
    ],
  );
});

test("same-address replacements, progress, untrusted priority and unrelated traffic cannot satisfy a deadline", async (t) => {
  const { send, take, inbox, reply, wakes } = setup(t);
  await send({ replyDeadline: "100ms" });
  reply("job-1", { ...worker, id: "worker:2" });
  reply("job-1", { address: "/h/other", id: "worker:1" });
  const progress = {
    from: worker,
    causation: "job-1",
    message: {
      type: "progress",
      payload: { request: "job-1", priority: "urgent" },
    },
  };
  assert.equal(inbox.receive(progress), false);
  inbox.reply(progress);
  inbox.end();
  inbox.begin("unrelated");
  t.mock.timers.tick(100);
  assert.deepEqual(await take(), []);
  assert.deepEqual(wakes, [["request", "reply.timeout"]]);
  inbox.end();
  inbox.begin("wake", "request");
  reply();
  assert.deepEqual(
    (await take()).map((m) => m.message.type),
    ["reply.timeout", "started"],
  );
});

test("a host notice settles a message without a reply and wakes only where a reply was expected", async (t) => {
  const { root, send, take, inbox, reply, wakes } = setup(t);
  const registry = { address: "/h/_registry", id: "reg" };
  const ended = (id, outcome) =>
    reply(id, registry, "_ended", { outcome, actor: worker });
  await send();
  await send({ replyDeadline: "1s" });
  await send({ priority: "urgent" });
  await send();
  root.dispatch = async () => {
    ended("early", "completed");
    return "early";
  };
  await send({ replyDeadline: "1s" });
  inbox.end();
  assert.deepEqual(wakes, [["request", "_ended"]]);
  ended("job-1", "completed");
  assert.equal(wakes.length, 1);
  ended("job-2", "completed");
  ended("job-3", "completed");
  ended("job-4", "actor-gone");
  // All jobs are settled, so neither a reminder nor a second message follows.
  t.mock.timers.tick(100000);
  for (const id of ["job-1", "job-2", "job-3", "job-4", "early"]) reply(id);
  inbox.begin("wake", "request");
  assert.deepEqual(
    (await take()).map((m) => [m.reply_to, m.message, m.priority]),
    [
      ["job-3", "completed", "urgent"],
      ["early", "completed", "normal"],
      ["job-2", "completed", "normal"],
      ["job-4", "actor-gone", "normal"],
    ].map(([id, outcome, priority]) => [
      id,
      { type: "_ended", payload: { outcome, actor: worker } },
      priority,
    ]),
  );
});

test("state and activity on one registration release independently", async (t) => {
  const { root, inbox, reply } = setup(t);
  const calls = [];
  root.call = async (...args) => calls.push(args);
  for (const [i, signal] of ["state", "activity"].entries()) {
    await inbox.dispatch(
      root,
      worker,
      {
        type: "_observe." + signal,
        watch: {
          task: "import",
          event: i ? "activity" : "state-changed",
          duration: "1s",
          once: !i,
        },
      },
      worker,
    );
    const request = "job-" + (i + 1);
    reply(request, worker, "_observed", {
      request,
      watch: "w" + i,
      signal,
      source: worker,
    });
  }
  inbox.end();
  const event = (i, sequence = 1) => ({
    from: worker,
    message: {
      type: "_observation",
      payload: {
        watch: "w" + i,
        request: "job-" + (i + 1),
        sequence,
        signal: i ? "activity" : "state",
        record: { type: i ? "activity" : "state-changed", payload: {} },
      },
    },
  });
  assert.equal(
    inbox.receive({ ...event(0), from: { ...worker, id: "other" } }),
    false,
  );
  assert.equal(inbox.receive(event(0)), true);
  assert.equal(inbox.receive(event(0, 2)), false);
  assert.equal(inbox.receive(event(1)), true);
  assert.equal(inbox.receive(event(1)), false);
  assert.deepEqual(calls, [[worker, "_unobserve", { watch: "w0" }]]);
  t.mock.timers.tick(1000);
  assert.equal(inbox.receive(event(1, 2)), false);
  assert.deepEqual(calls.at(-1), [worker, "_unobserve", { watch: "w1" }]);
});

test("a known Stage needs no directory call and the sender pins the observed registration", async (t) => {
  const { root, inbox, sent } = setup(t);
  const stage = { address: "/h/stages/a", id: "stage:1" };
  inbox.event({
    from: stage,
    message: {
      type: "stage.event",
      payload: { id: "map/parser", event: "open", revision: 9 },
    },
  });
  assert.equal(inbox.context().stage.element, "map/parser");
  const args = {
    to: stage.address,
    type: "stage.update",
    payload: { base: 9, set: [{ id: "map/parser", size: "large" }] },
  };
  await chatTool(root, "aos_send", args, inbox);
  assert.deepEqual(sent, [[stage, args.type, args.payload]]);
  root.dispatch = async () => {
    throw Error("ActorGone");
  };
  await assert.rejects(chatTool(root, "aos_send", args, inbox), /ActorGone/);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(chatInstructions(root), /then with host|expectReply/);
  const { inputSchema } = chatTools(root).find((t) => t.name === "aos_send");
  assert.equal(inputSchema.properties.expectReply, undefined);
  assert.ok(inputSchema.properties.replyDeadline);
});

test("late urgent replies can interrupt another turn on the same controller only", async (t) => {
  const { inbox, send, reply, wakes, take } = setup(t);
  inbox.begin("first", undefined, "one");
  await send({ priority: "urgent" });
  await send({ priority: "urgent" });
  inbox.end();
  inbox.begin("second", undefined, "one");
  reply("job-1");
  assert.equal(inbox.hasUrgent, true);
  assert.equal((await take())[0].reply_to, "job-1");
  inbox.end();
  inbox.begin("third", undefined, "two");
  reply("job-2");
  assert.equal(inbox.hasUrgent, false);
  assert.deepEqual(await take(), []);
  assert.deepEqual(wakes, [["first", "started"]]);
});

test("a burst coalesces into one wake and reports a gap before bounded batches", async (t) => {
  const { inbox, send, reply, wakes, take } = setup(t);
  for (let i = 1; i <= 130; ++i)
    await send({ priority: i === 129 ? "urgent" : "normal" });
  inbox.end();
  for (let i = 1; i <= 130; ++i) reply("job-" + i);
  assert.deepEqual(wakes, [["request", "started"]]);
  inbox.begin("wake", "request");
  const first = await take();
  assert.equal(first.length, 8);
  assert.equal(first[0].inboxDropped, 2);
  assert.equal(first[0].reply_to, "job-129");
  assert.equal(first[1].reply_to, "job-3");
  const rest = [];
  for (let batch = await take(); batch.length; batch = await take()) {
    assert.ok(batch.length <= 8);
    rest.push(...batch);
  }
  assert.equal(rest.length, 120);
  assert.ok(rest.every((m) => !("inboxDropped" in m)));
  assert.equal(rest.at(-1).reply_to, "job-130");
});
test("an observation can arrive before the opening reply and still close a one-shot watch", async (t) => {
  const { root, inbox, take, reply } = setup(t);
  const calls = [];
  root.call = async (...args) => calls.push(args);
  await inbox.dispatch(
    root,
    worker,
    {
      type: "_observe.activity",
      watch: { duration: "1s", event: "activity", once: true },
    },
    worker,
  );
  const p = {
    source: worker,
    signal: "activity",
    request: "job-1",
    watch: "w",
  };
  const message = {
    from: worker,
    message: {
      type: "_observation",
      payload: { ...p, sequence: 1, record: { type: "activity", payload: {} } },
    },
  };
  assert.equal(inbox.receive(message), true);
  reply("job-1", worker, "_observed", p);
  assert.equal(inbox.receive(message), false);
  assert.equal(
    (await take()).filter((e) => e.message.type === "_observation").length,
    1,
  );
  assert.deepEqual(calls[0], [worker, "_unobserve", { watch: "w" }]);
});
