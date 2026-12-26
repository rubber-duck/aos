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

test("only an exact watched event wakes Chat and expiry removes the subscription", async (t) => {
  const { root, wakes, inbox } = setup(t);
  const outbox = { address: "/h/worker/_events", id: "events" };
  const calls = [];
  root.call = async (...args) => calls.push(args);
  await inbox.dispatch(
    root,
    outbox,
    {
      type: "subscribe",
      watch: { duration: "1s", task: "import", event: "activity" },
    },
    worker,
  );
  inbox.end();
  const event = { from: worker, message: { type: "activity", payload: {} } };
  assert.equal(
    inbox.receive({ ...event, from: { ...worker, id: "other" } }),
    false,
  );
  assert.equal(
    inbox.receive({ ...event, message: { type: "state-changed" } }),
    false,
  );
  assert.equal(inbox.receive(event), true);
  t.mock.timers.tick(1000);
  assert.equal(inbox.receive(event), false);
  assert.deepEqual(wakes, [["request", "activity"]]);
  assert.deepEqual(calls, [[outbox, "unsubscribe"]]);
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
