// How messages between actors get to the World and what they look like there.
import assert from "node:assert/strict";
import test from "node:test";
import { isBlocked, tileOf, wayOf } from "../../apps/ipp/grid/ways.js";
import { partyOf, watchTraffic } from "../../apps/ipp/web/traffic.mjs";
import { openWorld } from "./world-bench.mjs";

const area = (id, x, z, width, depth) => ({
  ...{ id, x, z, width, depth },
  elevation: 0.75,
});
/** The legs of a way over the ground, as [x, z] of both ends. */
function legsOf({ alongZ, from, to, turn, last, left, aside, right }) {
  const at = (main, side) => (alongZ ? [side, main] : [main, side]);
  const points = [
    at(from, left),
    at(turn, left),
    at(turn, aside),
    at(last, aside),
    at(last, right),
    at(to, right),
  ];
  return points.slice(1).map((point, i) => [points[i], point]);
}
/** For how many cells two ways run on top of each other. */
function covered(one, other) {
  let cells = 0;
  for (const a of legsOf(one))
    for (const b of legsOf(other))
      for (const [along, across] of [
        [0, 1],
        [1, 0],
      ]) {
        const flat = [a, b].every(([p, q]) => p[across] === q[across]);
        if (!flat || a[0][across] !== b[0][across]) continue;
        const [m, n] = [a, b].map((leg) =>
          leg.map((p) => p[along]).sort((p, q) => p - q),
        );
        cells += Math.max(0, Math.min(m[1], n[1]) - Math.max(m[0], n[0]));
      }
  return cells;
}

test("a way joins the fronts of two floors and goes around every other one", () => {
  // Three rows of floors, so many of them stand in front of others.
  const floors = Array.from({ length: 18 }, (_, i) =>
    area(`${i}`, (i % 6) * 12, Math.floor(i / 6) * 9, 9, 6),
  );
  for (const from of floors)
    for (const to of floors) {
      if (from === to) continue;
      const way = wayOf({ from, to }, floors);
      const name = `${from.id} to ${to.id}`;
      assert.equal(isBlocked(way, floors), false, name);
      assert.deepEqual([way.start.edge, way.end.edge], ["front", "front"]);
      // It arrives at the door in the middle.
      const door = to.x + 4;
      assert.ok(way.right >= door && way.right <= door + 1, name);
    }
});

test("a floor without free ground in front of it is left at its side", () => {
  const from = area("a", 0, 0, 6, 4);
  const wall = area("wall", -1, 4, 8, 3);
  const to = area("b", 12, 0, 6, 4);
  const way = wayOf({ from, to }, [from, wall, to]);
  assert.equal(isBlocked(way, [from, wall, to]), false);
  assert.notEqual(way.start.edge, "front");
});

test("ways that are in use at the same time do not cover each other", () => {
  const [a, b] = [area("a", 0, 0, 10, 5), area("b", 13, -3, 6, 4)];
  const open = [];
  for (let i = 0; i < 4; i++) {
    const way = wayOf({ from: a, to: b, stream: i === 3 }, [a, b], open);
    for (const other of open) assert.equal(covered(way, other), 0);
    const tiles = open.map(({ start }) => start.tile);
    assert.ok(!tiles.includes(way.start.tile), "each has a tile of its own");
    open.push(way);
  }
});

test("an actor without a floor has one place for as long as that is free", () => {
  const chat = area("chat", 0, 0, 10, 5);
  const tile = tileOf("demo/worker", chat, [chat]);
  assert.deepEqual(tileOf("demo/worker", chat, [chat]), tile);
  // In front it would be under the message line when Chat fills the screen.
  assert.ok([-2, 11].includes(tile.x), `it is beside the floor: ${tile.x}`);
  assert.ok(tile.z >= chat.z && tile.z < chat.z + chat.depth / 2);
  const crowd = [chat];
  for (let i = 0; i < 60; i++) crowd.push(tileOf(`demo/${i}`, chat, crowd));
  const places = new Set(crowd.map(({ x, z }) => `${x} ${z}`));
  assert.equal(places.size, crowd.length);
});

test("only actors that somebody works with take part", () => {
  for (const [address, path] of [
    ["/apps/chat", "/apps/chat"],
    ["/apps/chat/_view", undefined],
    ["/server/codex/1", "codex/1"],
    ["/server/_registry", undefined],
    ["/server/os/process", undefined],
    ["/server/session", undefined],
    ["/local/shell", undefined],
  ])
    assert.equal(partyOf(address, "/server"), path, address);
});

/** A host that says whatever a test wants, and what the World gets of it. */
function fixture(t, { placeOf = (path) => path } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const shown = [];
  const waits = new Set();
  let listener, options;
  const traffic = watchTraffic(
    {
      watchRouting(given, more) {
        listener = given;
        options = more;
      },
      awaits: (id) => waits.has(id),
    },
    "/server",
    {
      isAgent: (path) => path.startsWith("codex/"),
      placeOf,
      show: (signals) => shown.push(...signals),
    },
  );
  return {
    traffic,
    ask(id, { waiting = true } = {}) {
      const [from, to] = ["/apps/a", "/apps/b"];
      if (waiting) waits.add(id);
      listener({ type: "route.accepted", messageId: id, from, to, asks: true });
    },
    tell: (from = "/apps/a", to = "/apps/b") =>
      listener({ type: "route.accepted", messageId: "t", from, to }),
    settle(id, outcome) {
      waits.delete(id);
      listener({ type: "route.settled", messageId: id, outcome });
      options.onWaits();
    },
    /** Its receiver stops, or the report of its end gets lost. */
    drop(id) {
      waits.delete(id);
      options.onWaits();
    },
    /** What the World has got after some milliseconds. */
    after(ms) {
      for (let i = 0; i < ms; i += 10) {
        now += 10;
        t.mock.timers.tick(10);
      }
      return shown.splice(0);
    },
  };
}

test("a question stays open until its host says what became of it", (t) => {
  const host = fixture(t);
  for (const [outcome, kind] of [
    ["answered", "answer"],
    ["failed", "failed"],
    ["unknown", "lost"],
  ]) {
    host.ask(outcome);
    const [begins, ...more] = host.after(300);
    assert.deepEqual(more, []);
    const { id, ...rest } = begins;
    assert.deepEqual(rest, {
      ...{ kind: "ask", by: "agent", from: "/apps/a", to: "/apps/b" },
      count: 1,
    });
    assert.ok(!id.includes(outcome), "the ID says nothing about the message");
    assert.deepEqual(host.after(5000), [], "it is still waiting");
    host.settle(outcome, outcome);
    assert.deepEqual(host.after(300), [{ id, kind }]);
  }
  host.tell();
  assert.equal(host.after(300)[0].kind, "tell");
});

test("a question does not stay open when nobody reports its end", (t) => {
  const host = fixture(t);
  host.ask("1");
  const [{ id }] = host.after(300);
  host.drop("1");
  assert.deepEqual(host.after(600), [], "the report may be late");
  assert.deepEqual(host.after(1200), [{ id, kind: "lost" }]);
  host.settle("1", "answered");
  assert.deepEqual(host.after(2000), [], "it has ended once");
  // It was over before this report came, and the one of its end is lost.
  host.ask("2", { waiting: false });
  host.ask("3", { waiting: false });
  assert.deepEqual(
    host.after(2000).map(({ kind }) => kind),
    ["ask", "ask", "lost", "lost"],
  );
});

test("messages that follow each other within a moment are one light", (t) => {
  const host = fixture(t);
  for (let i = 0; i < 500; i++) host.tell();
  for (let i = 0; i < 30; i++) {
    host.ask(`${i}`);
    host.settle(`${i}`, i % 3 ? "answered" : "failed");
  }
  host.tell("/apps/b", "/apps/a");
  const shown = host.after(60);
  assert.deepEqual(
    shown.map(({ kind, from, count }) => [kind, from, count]),
    [
      ["tell", "/apps/a", 500],
      ["ask", "/apps/a", 10],
      ["failed", undefined, undefined],
      ["ask", "/apps/a", 20],
      ["answer", undefined, undefined],
      ["tell", "/apps/b", 1],
    ],
  );
});

test("a screen that connects again shows what is open and nothing else", (t) => {
  const host = fixture(t);
  const ask = (id) => ({
    ...{ id, kind: "ask", from: "codex/1", to: "importer", by: "agent" },
    resting: true,
  });
  host.traffic.reported({ all: true, messages: [ask("a"), ask("b")] });
  assert.deepEqual(
    host.after(300).map(({ id, resting }) => [id, resting]),
    [
      ["a", true],
      ["b", true],
    ],
  );
  host.ask("own");
  host.after(300);
  // "a" was answered while nobody was connected, and "c" is new.
  host.traffic.reported({ all: true, messages: [ask("b"), ask("c")] });
  assert.deepEqual(
    host.after(300).map(({ id, kind }) => [id, kind]),
    [
      ["a", "close"],
      ["c", "ask"],
    ],
  );
});

test("a question goes along when its agent gets another place", (t) => {
  let front = "codex/1";
  const host = fixture(t, {
    placeOf: (path) => (path === front ? "/apps/chat" : path),
  });
  const messages = [{ id: "a", kind: "ask", from: "codex/1", to: "importer" }];
  host.traffic.reported({ messages });
  assert.equal(host.after(300)[0].from, "/apps/chat");
  host.traffic.placed();
  assert.deepEqual(host.after(300), []);
  front = "codex/2";
  host.traffic.placed();
  const [moved] = host.after(300);
  assert.deepEqual([moved.id, moved.from], ["a", "codex/1"]);
  assert.equal(moved.resting, true, "no light runs again");
  // What Chat and its conversations tell each other is no news.
  host.tell("/apps/chat", "/server/codex/2");
  assert.deepEqual(host.after(300), []);
});

/** One number of a part, such as "run.y". */
function numberAt(values, path) {
  const [parameter, part] = path.split(".");
  const value = values?.[parameter];
  return part ? value?.["xyzw".indexOf(part)] : value;
}
/** Waits for numbers that a part has at rest. */
async function settles(world, id, expected, name) {
  let last;
  for (let i = 0; i < 60; i++) {
    const values = await world.values(id).catch(() => undefined);
    last = values;
    const near = Object.entries(expected).every(
      ([path, n]) => Math.abs(numberAt(values, path) - n) < 0.03,
    );
    if (values && near) return values;
    await world.wait(0.05);
  }
  assert.fail(`${name}: ${JSON.stringify({ expected, last })}`);
}
test("a message looks like what became of it, in the numbers it is drawn with", async (t) => {
  const world = await openWorld({
    ...{ width: 640, height: 400 },
    areas: [
      { id: "a", x: -8, z: 0, width: 6, depth: 4 },
      { id: "b", x: 4, z: 0, width: 6, depth: 4 },
    ],
    settings: { active: "/world/a" },
  });
  t.after(() => world.close());
  await world.wait(1);
  // From the top of one floor to the top of the other.
  const [start, end] = [-0.75, 10.75];
  const looks = {
    // The line goes back with the answer, and the mark is filled.
    answer: {
      line: { "run.y": start, "run.z": 0, "run.w": 0, "stop.x": 0 },
      from: { "drawn.y": 0, "drawn.z": 0, "drawn.w": 0, "fill.x": 1 },
    },
    // A bar closes the way, and the mark is crossed out.
    failed: {
      line: { "run.y": start, "stop.x": 0.95, "stop.y": 0.42 },
      from: { "drawn.y": 0, "drawn.z": 0, "drawn.w": 1, "fill.x": 0 },
    },
    // Line and mark come apart where they are.
    lost: {
      line: { "run.z": 0.6, "run.w": 0.62, "stop.x": 0 },
      from: { "drawn.y": 0, "drawn.z": 1, "drawn.w": 0, "fill.x": 0 },
    },
  };
  let n = 0;
  for (const [kind, { line, from }] of Object.entries(looks)) {
    const id = `message-${++n}`;
    const ask = { id: kind, kind: "ask", from: "/world/a", to: "/world/b" };
    await world.signal(ask);
    await settles(
      world,
      id,
      { "run.y": end, "run.z": 0, "run.w": 0.3, "stop.x": 0, "stop.y": 0 },
      `${kind}: open`,
    );
    await settles(
      world,
      `${id}-from`,
      { "drawn.x": 1, "drawn.y": 1 },
      "its mark",
    );
    await world.signal({ id: kind, kind });
    if (kind === "answer") {
      // It gets no brighter when the answer sets off.
      await world.wait(0.15);
      const strong = numberAt(await world.values(id), "run.w");
      assert.ok(strong < 0.33, `the line stays calm: ${strong}`);
    }
    await settles(world, `${id}-from`, from, `${kind}: mark`);
    await settles(world, id, line, `${kind}: line`);
  }
  assert.deepEqual(world.errors, []);
});

test("questions between the same floors share a line until the last answer", async (t) => {
  const world = await openWorld({
    ...{ width: 640, height: 400 },
    areas: [
      { id: "a", x: -8, z: 0, width: 6, depth: 4 },
      { id: "b", x: 4, z: 0, width: 6, depth: 4 },
    ],
    settings: { active: "/world/a" },
  });
  t.after(() => world.close());
  await world.wait(1);
  const ask = (id) => ({ id, kind: "ask", from: "/world/a", to: "/world/b" });
  const has = async (id) => (await world.values(id)) !== undefined;
  const open = { "run.y": 10.75, "run.w": 0.3, "stop.x": 0 };
  await world.signal(ask("1"), ask("2"));
  await world.signal(ask("3"));
  await settles(world, "message-1", open, "the line is there");
  assert.equal(await has("message-2"), false, "there is one line");
  await world.signal({ id: "1", kind: "answer" });
  await world.wait(1.5);
  await settles(world, "message-1", open, "the others are still open");
  // An answer that comes before its question has arrived waits for it. The
  // native Shell draws for as long as the World says, so that has to count.
  const out = await world.signal(ask("4"));
  assert.ok((await world.signal({ id: "4", kind: "answer" })) > out / 2);
  assert.equal(await world.signal({ id: "none", kind: "answer" }), 0);
  await world.wait(3);
  // One that fails takes a way of its own, and the others keep the line.
  await world.signal({ id: "2", kind: "failed" });
  await settles(world, "message-2", { "stop.x": 0.95 }, "it has failed");
  await settles(world, "message-1", open, "the last one is still open");
  await world.signal({ id: "3", kind: "answer" });
  await settles(world, "message-1", { "run.w": 0 }, "the line has gone");
  assert.deepEqual(world.errors, []);
});

test("what stays on the ground goes dark and wakes up with it, and a tile comes back when it is needed again", async (t) => {
  const areas = [{ id: "a", x: -8, z: 0, width: 6, depth: 4 }];
  const world = await openWorld({
    ...{ width: 640, height: 400, areas },
    settings: { active: "/world/a" },
  });
  t.after(() => world.close());
  const ask = (id, name) => ({
    ...{ id, kind: "ask", from: "/world/a", to: `/server/${name}` },
  });
  const tile = "tile//server/x";
  await world.signal(ask("1", "x"));
  await settles(world, tile, { appear: 1, lost: 0 }, "its tile");
  await settles(world, "message-1", { "run.w": 0.3, lost: 0 }, "its line");
  await world.render(areas, { lost: true });
  for (const id of ["ground", tile, "message-1"])
    await settles(world, id, { lost: 1 }, `${id} without a connection`);
  await world.render(areas, { lost: false });
  for (const id of ["ground", tile, "message-1"])
    await settles(world, id, { lost: 2 }, `${id} is awake again`);
  // Whatever comes later is as awake as the ground.
  await world.signal(ask("2", "y"));
  for (const id of ["tile//server/y", "message-2"])
    await settles(world, id, { lost: 2 }, `${id} after that`);

  await world.signal({ id: "1", kind: "answer" });
  let gone = false;
  for (let i = 0; i < 400 && !gone; i++) {
    const { appear } = (await world.values(tile)) ?? {};
    gone = appear < 0.95;
  }
  assert.ok(gone, "the tile closes");
  await world.signal(ask("3", "x"));
  await settles(world, tile, { appear: 1 }, "it is needed again");
  await world.wait(2);
  assert.equal(numberAt(await world.values(tile), "appear"), 1);
  assert.deepEqual(world.errors, []);
});

test("a line that stays goes around a floor that comes later", async (t) => {
  const own = [
    { id: "a", x: -10, z: 0, width: 6, depth: 4 },
    { id: "b", x: 6, z: 0, width: 6, depth: 4, connectTo: "/world/a" },
  ];
  const world = await openWorld({
    ...{ width: 640, height: 400, areas: own },
    settings: { active: "/world/b" },
  });
  t.after(() => world.close());
  const line = (n) => `b-owner-6_0_6_4_-10_0_6_4-${n}`;
  await settles(world, line(1), { "run.w": 0.62 }, "the line to its owner");
  const { way } = await world.values(line(1));
  // It stands where the line is, in front of both.
  const third = { id: "c", x: -2, z: 3, width: 4, depth: 6 };
  await world.render([...own, third]);
  await settles(world, line(2), { "run.w": 0.62 }, "it goes around");
  assert.equal(await world.values(line(1)), undefined);
  assert.notDeepEqual((await world.values(line(2))).lane, way);
  // One that is carried over it does not move it.
  await world.render([...own, { ...third, x: 0, held: true }]);
  await world.wait(0.3);
  assert.ok(await world.values(line(2)));
  assert.deepEqual(world.errors, []);
});
