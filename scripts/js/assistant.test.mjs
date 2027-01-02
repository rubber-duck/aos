// The assistant: what the Shell says of it, where the World puts it, and that
// the real IPP can take it from any of its states to any other.
import assert from "node:assert/strict";
import { test } from "node:test";
import { moodsOf, poseWith } from "../../apps/ipp/web/assistant.ts";
import { boxProjection } from "../../apps/ipp/web/projection.mjs";
import { openWorld, worldManager } from "./world-bench.mjs";

const works = { status: "streaming" };

test("whatever the assistant does at the same time is said at the same time", () => {
  const cases = [
    [{}, []],
    [{ turn: "connecting" }, ["connecting"]],
    [{ turn: "listening", hears: true }, ["listening"]],
    // While the agent has the words, the microphone is still open.
    [{ turn: "thinking", hears: true }, ["listening", "thinking"]],
    [{ turn: "thinking", hears: false }, ["thinking"]],
    [
      { turn: "speaking", hears: true, asks: true },
      ["speaking", "listening", "waits"],
    ],
    // Between two steps it thinks, and what it has done stays.
    [{ row: works }, ["thinking"]],
    [{ row: works, work: { done: 0, running: true } }, ["working"]],
    [{ row: works, work: { done: 3, running: true } }, ["working"]],
    [{ row: works, work: { done: 3 } }, ["working", "thinking"]],
    [
      {
        turn: "listening",
        hears: true,
        row: works,
        work: { done: 3, running: true },
        asks: true,
      },
      ["listening", "working", "waits"],
    ],
    // Steps of a turn that is over say nothing about now.
    [
      { row: { status: "completed" }, work: { done: 3 }, outcome: "done" },
      ["done"],
    ],
    // Nobody hears the user without the server.
    [
      { turn: "listening", hears: true, row: works, asks: true, lost: true },
      ["asleep"],
    ],
  ];
  for (const [now, moods] of cases)
    assert.deepEqual(moodsOf(now), moods, JSON.stringify(now));
});

test("the camera has the assistant in the picture, if that costs little", () => {
  const floor = { address: "/world/1", x: -5, z: 3, elevation: 1.25 };
  const berth = { x: 7, z: 4, elevation: 1.25, of: "/world/1" };
  const pane = { x: 1, y: 0.2, z: 1, width: 8, height: 6 };
  const pose = [0, 4.45, 5, 5, 6, 8.25];
  const view = (width, height, covers = 0) => ({
    ...{ berth, floor, pane, covers, viewport: { width, height } },
  });
  for (const [width, height, covers] of [
    [1280, 800, 0],
    [1920, 1080, 0],
    [1920, 1080, 420],
  ]) {
    const now = view(width, height, covers);
    const next = poseWith(pose, now);
    const project = boxProjection(width, height, next);
    const cube = project([7, 4.25, 4], [4, 4, 4]);
    const page = project([0, 4.45, 4], [8, 6, 0]);
    const name = `${width} by ${height}, ${covers} covered`;
    assert.ok(page.x >= covers, `${name}: ${page.x}`);
    assert.ok(cube.x + cube.width <= width, `${name}: ${cube.x + cube.width}`);
    assert.ok(next[5] <= 1.2 * pose[5], name);
  }
  // On a phone, the page would get too small to read.
  assert.deepEqual(poseWith(pose, view(390, 844)), pose);
  const away = { ...view(1280, 800), berth: { ...berth, of: "/world/2" } };
  assert.deepEqual(poseWith(pose, away), pose);
});

const manager = async (...floors) => {
  const { WorldManager } = await worldManager();
  const manager = new WorldManager({ build: () => 0, grow: () => 0, fold: 0 });
  const areas = floors.map(([x, z, width, depth], i) => ({
    ...{ address: `/world/${i + 1}`, x, z, width, depth, elevation: 1.25 },
  }));
  return { manager, areas };
};

test("the assistant gets tiles beside a floor, and never stands in another one", async () => {
  const { manager: world, areas } = await manager([-5, 3, 10, 3]);
  const [chat] = areas;
  assert.equal(world.berthIn(areas), undefined);
  world.invite({ floor: chat.address, near: [0, 0] });
  assert.deepEqual(world.berthIn(areas), {
    ...{ x: 7, z: 4, elevation: 1.25, of: chat.address },
    pad: { x: 5, z: 2, width: 4, depth: 4, elevation: 1.25 },
  });
  // Another floor takes that place, so it goes to the other side and stays
  // there, also when the first side is free again.
  const other = { ...chat, address: "/world/2", x: 6, z: 2, width: 3 };
  assert.equal(world.berthIn([chat, other]).pad.x, -9);
  assert.equal(world.berthIn(areas).pad.x, -9);
  // In the hand of the user the floor has no tiles for it.
  const held = world.berthIn([{ ...chat, x: -4, held: true }]);
  assert.deepEqual([held.x, held.pad], [-6, undefined]);
  // With floors on both sides it floats over the nearest free ground.
  const left = { ...other, address: "/world/3", x: -8 };
  const full = [chat, other, left];
  const free = world.berthIn(full);
  assert.deepEqual([free.pad, free.elevation], [undefined, 0]);
  for (const { x, z, width, depth } of full)
    assert.ok(
      free.x + 2 <= x ||
        free.x - 2 >= x + width ||
        free.z + 2 <= z ||
        free.z - 2 >= z + depth,
      JSON.stringify(free),
    );
  assert.deepEqual(world.berthIn(full), free, "it stays there");
  world.invite();
  assert.equal(world.berthIn(full), undefined);
});

test("a floor that opens beside another one leaves the assistant its place", async () => {
  const { manager: world } = await manager();
  const render = async (areas) => {
    for (const { ref } of areas) ref.current ??= { attachment: { id: 1n } };
  };
  const open = (id, payload) =>
    world.apply(
      {
        from: { id, address: `/apps/${id}` },
        message: {
          type: "world.allocate",
          payload: { depth: 3, elevation: 1.25, color: "#75dfff", ...payload },
        },
      },
      { address: "/world", options: {}, call: async () => ({ id }) },
      render,
    );
  const chat = await open("chat", { x: -5, z: 3, width: 10 });
  const beside = { x: 6, z: 3, width: 8, allowFallback: true };
  world.invite({ floor: chat.address, near: [0, 0] });
  const berth = world.berthIn(world.areas);
  const next = await open("next", beside);
  assert.deepEqual([next.x, next.z], [9, 3]);
  assert.deepEqual(world.berthIn(world.areas), berth);
  // One without a wish of its own does not take it either, but one that says
  // where it has to be does.
  const free = await open("free", { width: 6 });
  assert.ok(free.x + 6 <= 5 || free.x >= 9 || free.z + 3 <= 2 || free.z >= 6);
  const exact = await open("exact", { x: 5, z: 2, width: 2, depth: 1 });
  assert.deepEqual([exact.x, exact.z], [5, 2]);
  assert.notDeepEqual(world.berthIn(world.areas), berth);
});

test("without a floor the assistant is where the user looks", async () => {
  const { manager: world } = await manager();
  world.invite({ near: [3.2, -1.4] });
  const { x, z, elevation, pad } = world.berthIn([]);
  assert.ok(Math.hypot(x - 3.2, z + 1.4) < 1, `${x} ${z}`);
  assert.deepEqual([x % 1, z % 1, elevation, pad], [0, -0, 0, undefined]);
});

const moods = [
  ...["listening", "thinking", "speaking", "working"],
  ...["waits", "failed", "done", "asleep"],
];
/** What of these can be seen, in the order of the parameters. */
function seen(names) {
  const now = new Set(names);
  const busy = now.has("thinking") || now.has("working");
  if (busy) now.delete("failed");
  if (busy || now.has("waits")) now.delete("done");
  if (now.size > 1) now.delete("asleep");
  return moods.map((mood) => (now.has(mood) ? 1 : 0));
}
for (const reduced of [false, true])
  test(`the assistant goes from any state to any other${reduced ? " without motion" : ""}, and leaves nothing behind`, {
    timeout: 120000,
  }, async (t) => {
    const berth = { x: 7, z: 4, elevation: 0.75, of: "/world/chat" };
    const pad = { x: 5, z: 2, width: 4, depth: 4, elevation: 0.75 };
    const areas = [{ id: "chat", x: -5, z: 3, width: 10, depth: 3 }];
    const world = await openWorld({ reduced, areas });
    t.after(() => world.close());
    await world.sense("assistant", { moods: [] });
    await world.render(areas, { berth: { ...berth, pad } });
    const cube = () => world.values("cube");
    const close = (a, b) => Math.abs(a - b) < 0.02;
    const until = async (what, good) => {
      let now;
      for (let n = 0; n < 90; n++) {
        now = await cube();
        if (good(now)) return now;
        await world.page.waitForTimeout(reduced ? 10 : 50);
      }
      assert.fail(`${what}: ${JSON.stringify(now)}`);
    };
    // Two or three at once, one after the other, so each follows another one.
    const all = [
      ["listening"],
      ["listening", "thinking"],
      ["speaking", "thinking", "waits"],
      ["listening", "working", "waits"],
      ["speaking", "done"],
      ["failed", "listening"],
      ["failed", "waits"],
      ["asleep"],
      ["asleep", "listening"],
      ["done", "waits"],
      ["thinking", "failed"],
      [],
    ];
    for (const names of all) {
      await world.sense("assistant", {
        moods: names,
        steps: { done: names.includes("working") ? 5 : 0 },
      });
      await world.sense("level", { who: "you", level: 0.5 });
      const wanted = seen(names);
      await until(names.join(), (now) =>
        [...now.moods1, ...now.moods2].every((n, i) => close(n, wanted[i])),
      );
    }
    // It flies to another floor, and its tiles go back into the ground.
    await world.render(areas, { berth: { ...berth, x: -3, z: -8 } });
    await until("at its next place", ({ place }) => close(place.x, -3));
    const pads = async () =>
      (await world.ids()).filter((id) => /^cube/.test(id));
    for (let n = 0; n < 60 && (await pads()).includes("cube-pad-1"); n++)
      await world.page.waitForTimeout(50);
    assert.ok(!(await pads()).includes("cube-pad-1"), String(await pads()));
    await world.sense("assistant", { moods: null });
    await world.render(areas, { berth: undefined });
    for (let n = 0; n < 60 && (await pads()).length; n++)
      await world.page.waitForTimeout(50);
    // What the springs share stays, as for everything else.
    assert.deepEqual(await pads(), []);
    assert.deepEqual(world.errors, []);
  });
