import assert from "node:assert/strict";
import { test } from "node:test";
import {
  groundOf,
  schedule,
  spotOf,
  timesOf,
  wayOf,
} from "../../apps/ipp/grid/signal-path.js";
import { partyOf, watchTraffic } from "../../apps/ipp/web/traffic.mjs";

const area = (id, x, z, width = 6, depth = 4) => ({
  id,
  x,
  z,
  width,
  depth,
  elevation: 1,
});
const chat = area("chat", -3, -2);
const map = area("map", 8, -6);
const far = area("far", -20, 12, 3, 9);
const all = [chat, map, far];
const whole = (way) =>
  ["from", "to", "turn", "left", "right"].every((k) =>
    Number.isInteger(way[k]),
  );

test("a light runs from the edge of one floor to the edge of the other, in the gaps", () => {
  for (const from of all)
    for (const to of all) {
      if (from === to) continue;
      const way = wayOf({ from, to }, all);
      assert.ok(whole(way), JSON.stringify(way));
      const [main, size, side, across] = way.alongZ
        ? ["z", "depth", "x", "width"]
        : ["x", "width", "z", "depth"];
      const edges = (a) => [a[main], a[main] + a[size]];
      assert.ok(edges(from).includes(way.from));
      assert.ok(edges(to).includes(way.to));
      assert.ok(
        way.left >= from[side] && way.left <= from[side] + from[across],
      );
      assert.ok(way.right >= to[side] && way.right <= to[side] + to[across]);
      // Nothing it lights lies outside of its ground.
      const { at, width, depth } = groundOf(way);
      const [low, span] = way.alongZ ? [at[2], depth] : [at[0], width];
      for (const n of [way.from, way.to, way.turn])
        assert.ok(n > low && n < low + span);
    }
});

test("an actor without a floor keeps its spot, clear of every floor", () => {
  const spot = (way) =>
    way.alongZ ? [way.right, way.to] : [way.to, way.right];
  const spots = new Set();
  for (let n = 0; n < 60; n++) {
    const name = `demo/${n}`;
    const way = wayOf({ from: chat, name }, all);
    assert.deepEqual(way, spotOf(chat, name, all));
    const [x, z] = spot(way);
    for (const a of all)
      assert.ok(
        x < a.x || x > a.x + a.width || z < a.z || z > a.z + a.depth,
        `${name} is under ${a.id}`,
      );
    spots.add(`${x},${z}`);
    // What it sends comes back from there, on the same way.
    const back = wayOf({ to: chat, name }, all);
    assert.equal(back.from, way.to);
    assert.equal(back.left, way.right);
    assert.deepEqual(back.end, way.start);
    assert.equal(back.start, undefined);
  }
  assert.ok(spots.size > 20, `${spots.size} spots for 60 actors`);
  // With one window in front only the ground beside it is on screen.
  for (let n = 0; n < 60; n++) {
    const [x] = spot(wayOf({ from: chat, name: `demo/${n}` }, [chat]));
    const beside = Math.max(chat.x - x, x - chat.x - chat.width);
    assert.ok(beside >= 3 && beside <= 5, `${beside} cells beside it`);
  }
});

test("a light takes about as long as it is far, and never much longer than a second and a half", () => {
  const near = timesOf(wayOf({ from: chat, to: map }, all));
  const long = timesOf(
    wayOf({ from: area("a", -30, -30), to: area("b", 24, 26) }, []),
  );
  assert.ok(near.there < long.there && long.there < 1.7);
  assert.ok(near.seconds > near.there && long.seconds < 3.3);
});

test("an answer waits for its question, and a burst is one light", () => {
  const plan = schedule();
  const ask = { from: "chat", to: "map", there: 1 };
  const answer = { from: "map", to: "chat", there: 1, reply: true };
  assert.equal(plan(ask, 10), 0);
  // The actor answered in no time.
  assert.ok(Math.abs(plan(answer, 10.01) - 0.99) < 1e-9);
  assert.equal(plan(ask, 10.1), undefined);
  assert.equal(plan(answer, 10.1), undefined);
  // Another way has nothing to do with it.
  assert.equal(plan({ from: "chat", to: "far", there: 1 }, 10.1), 0);
  // Nor does the next question wait for anything.
  assert.equal(plan(ask, 10.5), 0);
  assert.equal(plan(ask, 20), 0);
  // A queue of questions and answers does not run on after the fact.
  let latest = 0;
  for (let n = 0; n < 200; n++)
    latest = Math.max(latest, plan(n % 2 ? answer : ask, 20.5 + n / 100) ?? 0);
  assert.ok(latest <= 2.5);
  // And neither does a crowd.
  const crowd = schedule();
  const shown = Array.from({ length: 50 }, (_, n) =>
    crowd({ from: "chat", to: `demo/${n}`, there: 1 }, 1),
  );
  assert.equal(shown.filter((wait) => wait === 0).length, 12);
});

test("the parts of a host take no part", () => {
  for (const [address, path] of [
    ["/apps/chat", "/apps/chat"],
    ["/apps/infra/child", "/apps/infra/child"],
    ["/server/codex/7", "codex/7"],
    ["/server/codex/7/_private", undefined],
    ["/server/_registry", undefined],
    ["/server/session", undefined],
    ["/server/os/process", undefined],
    ["/local/shell", undefined],
    ["/local/_auth", undefined],
    ["/world", undefined],
    ["/world/3", undefined],
  ])
    assert.equal(partyOf(address, "/server"), path, address);
});

test("what a host accepted becomes light, without its type or content", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let route;
  const host = {
      watchRouting(fn, { excludeOperations }) {
        route = (event) => {
          if (!excludeOperations.includes(event.kind)) fn(event);
        };
      },
    },
    shown = [];
  let front = "codex/7";
  const traffic = watchTraffic(host, "/server", {
    isAgent: (path) => path.startsWith("codex/"),
    inFront: () => front,
    show: (signals) => shown.push(signals),
  });
  const send = (from, to, type, reply_to) =>
    route({ from, to, kind: type, reply: !!reply_to });
  send("/apps/infra", "/server/demo/health", "health.report");
  send("/server/demo/health", "/apps/infra", "error", "m1");
  // An actor may call a message of its own "error".
  send("/apps/infra", "/apps/tests", "error");
  // Chat follows its conversations all the time.
  send("/apps/chat", "/server/codex/7", "chat.send");
  send("/server/codex/8", "/apps/chat", "chat.event");
  send("/apps/infra", "/server/demo/health", "get-state");
  send("/local/controller", "/world", "screen.signals");
  traffic.reported([
    { from: "codex/7", to: "demo/health", reply: false, failed: false },
    { from: "codex/7", to: "codex/8", reply: false, failed: false },
  ]);
  assert.deepEqual(shown, []);
  t.mock.timers.tick(100);
  assert.deepEqual(shown, [
    [
      { from: "/apps/infra", to: "demo/health", reply: false, failed: false },
      { from: "demo/health", to: "/apps/infra", reply: true, failed: true },
      { from: "/apps/infra", to: "/apps/tests", reply: false, failed: false },
      // Only the conversation on screen is at the Chat window.
      { from: "/apps/chat", to: "demo/health", reply: false, failed: false },
      { from: "/apps/chat", to: "codex/8", reply: false, failed: false },
    ],
  ]);
  front = undefined;
  traffic.reported([{ from: "codex/7", to: "/apps/infra" }]);
  t.mock.timers.tick(100);
  assert.equal(shown.pop()[0].from, "codex/7");
  // A flood is cut off instead of piling up.
  for (let n = 0; n < 500; n++) send("/apps/infra", "/apps/tests", "tick");
  t.mock.timers.tick(100);
  assert.equal(shown[1].length, 24);
});
