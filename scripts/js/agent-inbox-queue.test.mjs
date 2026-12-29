import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: ["packages/agent-runtime/inbox.ts"],
  alias: {
    "@aos/agent-tools": "./packages/agent-tools/actor.ts",
    "@aos/process": "./packages/os-process/index.ts",
  },
  bundle: true,
  format: "esm",
  write: false,
});
const { ReplyInbox } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);
function envelope(id, address = "/h/worker", request = null) {
  return {
    id,
    from: { id: "actor:" + address, address },
    to: "/h/agent",
    reply_to: request,
    correlation: "root",
    causation: request,
    message: {
      type: "review-complete",
      payload: { text: id, priority: "urgent" },
    },
  };
}
test("Dispatch keeps an early reply until the receipt is known, and preserves envelope metadata", async () => {
  const inbox = new ReplyInbox(),
    receipt = Promise.withResolvers();
  const ctx = { address: "/h/agent", sendTracked: () => receipt.promise };
  inbox.begin(ctx);
  const sent = inbox.call(ctx, "aos_send", {
    to: "/h/worker",
    type: "review",
    payload: {},
    expectReply: true,
    priority: "urgent",
  });
  const msg = envelope("answer", "/h/worker", "request-1");
  inbox.receive(msg);
  inbox.receive(envelope("duplicate", "/h/worker", "request-1"));
  assert.deepEqual(inbox.take(), []);
  receipt.resolve("request-1");
  assert.deepEqual(await sent, { enqueued: true, messageId: "request-1" });
  assert.ok(inbox.hasUrgent);
  const batch = inbox.take();
  assert.equal(batch.length, 1);
  const [block] = batch;
  const { from, ...rest } = msg;
  assert.deepEqual(JSON.parse(block.text), {
    sender: from,
    ...rest,
    priority: "urgent",
  });
  assert.equal(inbox.hasPending, false);
  inbox.receive(msg);
  assert.deepEqual(inbox.take(), []);
});

test("Early replies displace ordinary messages from the same worker but ambiguous overflow fails the review", async () => {
  for (const ambiguous of [false, true]) {
    const inbox = new ReplyInbox();
    const ctx = { address: "/h/agent", sendTracked: async () => "request" };
    inbox.begin(ctx);
    const sent = inbox.call(ctx, "aos_send", {
      to: "/h/worker",
      type: "review",
      payload: {},
      priority: "urgent",
    });
    for (let i = 0; i < 128; i++)
      inbox.receive(
        envelope("note" + i, "/h/worker", ambiguous ? "other-" + i : null),
      );
    inbox.receive(envelope("answer", "/h/worker", "request"));
    await sent;
    if (ambiguous) {
      assert.throws(() => inbox.take(), /overflowed/);
    } else {
      const reply = JSON.parse(inbox.take()[0].text);
      assert.equal(reply.id, "answer");
      assert.equal(reply.inboxDropped, 1);
      assert.equal(inbox.hasPending, false);
    }
  }
});

test("One-way sends never park and correlated host failures settle tracked reviews", async () => {
  const inbox = new ReplyInbox();
  const ctx = { address: "/h/agent", sendTracked: async (_, type) => type };
  inbox.begin(ctx);
  const to = "/h/worker";
  await inbox.call(ctx, "aos_send", {
    to,
    type: "signal",
    payload: {},
    expectReply: false,
  });
  assert.equal(inbox.hasPending, false);
  await inbox.call(ctx, "aos_send", { to, type: "review", payload: {} });
  assert.equal(inbox.hasPending, true);
  inbox.receive({
    ...envelope("failed", "/h/_registry", "review"),
    message: { type: "error", payload: { origin: "host" } },
  });
  assert.equal(JSON.parse(inbox.take()[0].text).message.type, "error");
  assert.equal(inbox.hasPending, false);
});

test("The host's notice that a dispatch ended without a reply settles its job", async () => {
  const inbox = new ReplyInbox();
  const ctx = {
    address: "/h/agent",
    describe: async (address) => ({ actor: { id: "w", address } }),
    dispatch: async (_, type) => type,
  };
  inbox.begin(ctx);
  const type = "_observe.state";
  await inbox.call(ctx, "aos_send", { to: "/h/worker", type, payload: {} });
  assert.equal(inbox.hasPending, true);
  const notice = {
    ...envelope("ended", "/h/_registry", type),
    message: { type: "_ended", payload: { outcome: "actor-gone" } },
  };
  inbox.receive(notice);
  assert.equal(JSON.parse(inbox.take()[0].text).message.type, "_ended");
  assert.equal(inbox.hasPending, false);
  inbox.receive(notice);
  assert.deepEqual(inbox.take(), []);
});

test("Only a matching urgent reply interrupts; equal priorities keep arrival order", async () => {
  const inbox = new ReplyInbox();
  const ctx = { address: "/h/agent", sendTracked: async (to) => to };
  inbox.begin(ctx);
  for (const [to, priority] of [
    ["/h/normal", "normal"],
    ["/h/urgent", "urgent"],
  ])
    await inbox.call(ctx, "aos_send", {
      to,
      type: "review",
      payload: {},
      priority,
    });
  inbox.receive(envelope("unsolicited", "/h/other", "/h/urgent"));
  inbox.receive(envelope("normal", "/h/normal", "/h/normal"));
  assert.equal(inbox.hasUrgent, false);
  inbox.receive(envelope("urgent", "/h/urgent", "/h/urgent"));
  assert.equal(inbox.hasUrgent, true);
  assert.deepEqual(
    inbox.take().map((b) => JSON.parse(b.text).id),
    ["urgent", "unsolicited", "normal"],
  );
});

test("Late replies from retired jobs are discarded and bounded queues protect tracked results", async () => {
  const inbox = new ReplyInbox(),
    ctx = { address: "/h/agent", sendTracked: async (to) => to };
  inbox.begin(ctx);
  for (const to of ["/h/one", "/h/two"])
    await inbox.call(ctx, "aos_send", { to, type: "review", payload: {} });
  inbox.receive(envelope("first", "/h/one", "/h/one"));
  for (let i = 0; i < 130; i++) inbox.receive(envelope("note" + i));
  const batch = inbox.take().map((b) => JSON.parse(b.text));
  assert.equal(batch.length, 8);
  assert.equal(batch[0].id, "first");
  assert.equal(batch[0].inboxDropped, 3);
  assert.equal(batch[1].reply_to, null);
  inbox.end();
  inbox.begin(ctx);
  assert.equal(inbox.receive(envelope("late", "/h/two", "/h/two")), undefined);
});
test("an observation of a completed command survives retirement of its opening reply", async () => {
  const inbox = new ReplyInbox(),
    ctx = {
      address: "/h/agent",
      describe: async () => ({
        actor: { id: "actor:/h/worker", address: "/h/worker" },
      }),
      dispatch: async () => "open",
    };
  inbox.begin(ctx);
  await inbox.call(ctx, "aos_send", {
    to: "/h/worker",
    type: "_observe.activity",
  });
  inbox.receive({
    ...envelope("reply", "/h/worker", "open"),
    message: { type: "_observed", payload: { watch: "w" } },
  });
  assert.equal(inbox.take().length, 1);
  inbox.receive({
    ...envelope("n"),
    message: {
      type: "_observation",
      payload: { request: "open", watch: "w", record: { type: "activity" } },
    },
  });
  assert.equal(JSON.parse(inbox.take()[0].text).message.type, "_observation");
});
