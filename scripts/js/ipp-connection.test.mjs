import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { connection, setConnection } from "../../apps/ipp/web/connection.mjs";
import { serverLink } from "../../apps/ipp/web/server-link.mjs";
import { shellSession } from "../../apps/ipp/web/shell-session.mjs";

/** Let everything that is ready run. */
const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

/** A server whose link can fail in every way, and the host that has it. */
async function linked(t) {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  setConnection({ state: "connected" });
  const server = {
    /** What a request for a file gets. An Error fails, nothing hangs. */
    answer: 200,
    refuses: false,
    state: { world: "one", apps: { chat: "one" }, access: true },
    instance: "server",
    asked: 0,
    links: 0,
    calls: [],
  };
  const { fetch } = globalThis;
  globalThis.fetch = (url, { signal }) => {
    server.asked++;
    assert.equal(url.pathname, "/connection.mjs");
    return new Promise((resolve, reject) => {
      signal.onabort = () => reject(Error("Aborted"));
      if (server.answer instanceof Error) reject(server.answer);
      else if (server.answer)
        resolve(
          new Response("", {
            status: server.answer === 204 ? 200 : server.answer,
          }),
        );
    });
  };
  t.after(() => {
    globalThis.fetch = fetch;
    mock.timers.reset();
  });
  const peers = new Map();
  const pending = new Set();
  const host = {
    driver: { actor: { id: "browser-1:1" } },
    auth: { actor: { id: "browser-1:2" } },
    peers,
    async connect(url, alias) {
      server.links++;
      assert.match(
        url,
        /^ws:.*\/aos\?controller=browser-1:1&auth=browser-1:2$/,
      );
      assert.ok(!peers.has(alias), "The old link is still there");
      const ws = { close() {} };
      const peer = { ws, instance: server.instance };
      peers.set(alias, peer);
      ws.onclose = () => {
        peers.delete(alias);
        for (const reject of pending) reject(Error("Peer disconnected"));
        pending.clear();
      };
      await null;
      if (server.refuses) {
        ws.onclose();
        throw Error("Refused");
      }
    },
    async call(_to, type, payload) {
      if (!peers.has("/server")) throw Error("No route");
      server.calls.push(type);
      if (type === "get-state") return { state: structuredClone(server.state) };
      return new Promise((resolve, reject) => {
        pending.add(reject);
        const answer = server.reply?.(type, payload);
        if (answer !== undefined) resolve(answer);
      });
    },
  };
  const ended = [];
  const link = await serverLink(host, "http://127.0.0.1:1/", (text) =>
    ended.push(text),
  );
  return {
    server,
    host,
    link,
    ended,
    drop: () => peers.get("/server").ws.onclose(),
    snapshot: () => peers.get("/server").onSnapshot(),
    async pass(ms) {
      await settle();
      mock.timers.tick(ms);
      await settle();
    },
  };
}

test("the state of the connection reaches each listener now and with each change", async (t) => {
  const { link, drop, pass } = await linked(t);
  link.keep();
  const seen = [];
  const stop = connection.subscribe((value) => seen.push(value));
  const other = [];
  connection.subscribe((value) => other.push(value.state))();
  assert.deepEqual(seen, [{ state: "connected" }]);
  const since = Date.now();
  drop();
  assert.deepEqual(connection.current, { state: "lost", since });
  await pass(500);
  assert.deepEqual(seen, [
    { state: "connected" },
    { state: "lost", since },
    { state: "connected" },
  ]);
  stop();
  drop();
  assert.equal(seen.length, 3);
  assert.deepEqual(other, ["connected"]);
  await pass(500);
});

test("a lost link is tried again, later each time, and at once when it helps", async (t) => {
  const { server, link, ended, drop, snapshot, pass } = await linked(t);
  let caught = 0;
  await link.follow(async () => {
    caught++;
  });
  link.keep();
  server.answer = Error("Refused");
  drop();
  await assert.rejects(link.call("stages.act", {}), /This was not sent/);
  const waits = [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000];
  for (const [i, wait] of waits.entries()) {
    await pass(wait - 1);
    assert.equal(server.asked, i, `Before ${wait}`);
    await pass(1);
    assert.equal(server.asked, i + 1, `After ${wait}`);
  }
  // It is there, but it still has the old link.
  Object.assign(server, { answer: 200, refuses: true });
  link.wake();
  await pass(0);
  assert.equal(server.asked, waits.length + 1);
  assert.equal(server.links, 2);
  assert.equal(connection.current.state, "lost");
  server.refuses = false;
  await pass(500);
  assert.equal(connection.current.state, "connected");
  assert.equal(caught, 2);
  // Nothing asks while it works.
  const { asked } = server;
  link.wake();
  for (let i = 0; i < 60; i++) {
    await pass(2000);
    snapshot();
  }
  assert.equal(server.asked, asked);
  assert.deepEqual(ended, []);
});

test("silence counts as a loss, and a question without an answer does not hold up the next", async (t) => {
  const { server, link, drop, snapshot, pass } = await linked(t);
  link.keep();
  await pass(14999);
  snapshot();
  await pass(14999);
  assert.equal(connection.current.state, "connected");
  const call = assert.rejects(link.call("stages.act"), /may not have arrived/);
  await pass(1);
  assert.equal(connection.current.state, "lost");
  await call;
  // The network swallows what is sent.
  server.answer = undefined;
  await pass(500);
  await pass(14999);
  assert.equal(server.asked, 1);
  await pass(1);
  await pass(1000);
  assert.equal(server.asked, 2);
  // It is back, but not for the question from before.
  server.answer = 200;
  link.wake();
  await pass(0);
  assert.equal(connection.current.state, "connected");
  // A machine that slept did not hear anything. It need not wait to notice.
  drop();
  await pass(500);
  mock.timers.setTime(Date.now() + 3_600_000);
  link.wake();
  assert.equal(connection.current.state, "lost");
  await pass(500);
  assert.equal(connection.current.state, "connected");
});

test("a login that ended and another build are not tried again", async (t) => {
  for (const [change, expected] of [
    [{ answer: 401 }, "Your login has ended. Sign in again."],
    [
      { state: { world: "two", apps: { chat: "one" } } },
      "AOS was updated. Reload to go on with the new version.",
    ],
    [
      { state: { world: "one", apps: { chat: "two" } } },
      "AOS was updated. Reload to go on with the new version.",
    ],
  ]) {
    const { server, link, ended, drop, pass, host } = await linked(t);
    link.keep();
    Object.assign(server, change);
    drop();
    await pass(500);
    assert.deepEqual(ended, [expected]);
    assert.equal(host.peers.size, 0);
    await pass(3_600_000);
    link.wake();
    await pass(0);
    assert.equal(server.asked, 1);
    mock.timers.reset();
  }
});

test("a layout that changed while the link was lost is saved afterwards", async (t) => {
  const { server, host, link, drop, pass } = await linked(t);
  let version = 3;
  let saved = { format: 1, apps: [] };
  let silent = false;
  server.reply = (type, payload) => {
    if (type === "shell.load") return { version, data: structuredClone(saved) };
    if (payload.version !== version) throw Error("Conflict");
    version++;
    // The server sorts the keys.
    saved = Object.fromEntries(Object.entries(payload.data).sort());
    return silent ? undefined : { version };
  };
  host.entries = new Map();
  const session = await shellSession(host, link);
  link.keep();
  session.opened();
  const show = async (x) => {
    session.record({ areas: [], grid: { view: "world", pose: [x], bloom: 1 } });
    await pass(0);
  };
  const warn = t.mock.method(console, "warn", () => {});
  await show(0);
  await show(1);
  assert.deepEqual([version, saved.pose], [4, [1]]);
  // This one arrives, but the answer does not.
  silent = true;
  await show(2);
  assert.deepEqual([version, saved.pose], [5, [2]]);
  silent = false;
  drop();
  await show(3);
  await show(4);
  assert.equal(version, 5);
  await pass(500);
  assert.deepEqual([version, saved.pose], [6, [4]]);
  await show(5);
  assert.deepEqual([version, saved.pose], [7, [5]]);
  assert.equal(warn.mock.callCount(), 0);
  // Another screen of the same user saves. The two do not take turns.
  version = 9;
  drop();
  await show(6);
  await pass(500);
  assert.deepEqual([version, saved.pose], [9, [5]]);
  assert.equal(warn.mock.callCount(), 1);
});
