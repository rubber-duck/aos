// What a person sees of the flat parts of AOS: windows, Chat, Stages and the
// Shell draw their controls with the parts below, and native controls stand
// beside them. See docs/architecture/visual-language.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentList } from "../../apps/ipp/web/agents.mjs";
import { openFlat } from "./flat-bench.mjs";
import { picture } from "./picture.mjs";

const grounds = [
  ..."key primary selected row current field composer".split(" "),
  ..."flag attention strong".split(" "),
];
const presses = [undefined, "held", "done", "failed", "unknown"];
const size = { width: 120, height: 34 };
const margin = 14;

async function shown({ page }) {
  await page.evaluate(() => window.flat.drawn());
  return picture(page);
}
/** The pixels around the rectangle `at`, as rows of [red, green, blue]. */
async function pixels(bench, at) {
  const clip = {
    x: at.x - margin,
    y: at.y - margin,
    width: at.width + 2 * margin,
    height: at.height + 2 * margin,
  };
  return cut(await shown(bench), clip);
}
const cut = (at, { x, y, width, height }) =>
  Array.from({ length: height }, (_, j) =>
    Array.from({ length: width }, (_, i) => at(x + i, y + j)),
  );
/** Which roles have strong light in there. */
function roles(rows) {
  const found = new Set();
  for (const [r, g, b] of rows.flat()) {
    if (Math.max(r, g, b) < 90) continue;
    if (r > 1.5 * b && r > 1.7 * g) found.add("failed");
    else if (r > 1.6 * b && g > 1.2 * b) found.add("waits");
    else if (g > 1.6 * r && g > 1.25 * b) found.add("done");
    // Glass at rest is a dim teal.
    else if (b > 1.9 * r && g > 1.8 * r) found.add("you");
  }
  return found;
}
/** How different two pictures are, as a share of white. */
function difference(a, b) {
  const [first, second] = [a, b].map((rows) =>
    rows.flat().flatMap((p) => [...p]),
  );
  const sum = first.reduce((sum, n, i) => sum + Math.abs(n - second[i]), 0);
  return sum / first.length / 255;
}
/**
 * How crooked the sides are of what is drawn there, in pixels. The left and the
 * right side belong to one place. The upper and the lower one can be higher or
 * lower, since a front grows and shrinks, but not at one end only.
 */
function crooked(rows, ground) {
  const lit = (p) => p.reduce((sum, n, i) => sum + Math.abs(n - ground[i]), 0);
  const columns = rows[0].map((_, i) => rows.map((row) => row[i]));
  const starts = (lines) =>
    lines.map((line) => line.findIndex((p) => lit(p) > 24));
  const turned = (lines) => lines.map((line) => line.toReversed());
  // An outline in pieces has gaps, where the first thing is the text.
  const near = (all, edge) =>
    all.filter((n) => n >= 0 && Math.abs(n - edge) < 7);
  const across = [rows, turned(rows)].flatMap((lines) =>
    near(starts(lines), margin).map((n) => Math.abs(n - margin)),
  );
  const along = [columns, turned(columns)].map((lines) => {
    const ends = starts(lines);
    const all = near(ends, Math.min(...ends.filter((n) => n >= 0)));
    return all.length ? Math.max(...all) - Math.min(...all) : 0;
  });
  return Math.max(0, ...across, ...along);
}

const place = (column, row) => ({
  x: 24 + column * (size.width + 40),
  y: 20 + row * (size.height + 26),
  ...size,
});
const all = grounds.flatMap((finish, row) =>
  presses.map((press, column) => ({ finish, press, at: place(column, row) })),
);
/** Every ground after every press, or before it. */
const scene = (pressed) =>
  all.flatMap(({ finish, press, at }) => [
    { ...at, finish, layer: 2, ...(pressed && press && { press }) },
    {
      ...{ x: at.x + 30, y: at.y + 9, label: "Restart", size: 14, layer: 4 },
      color: "#f1f8f6",
    },
  ]);
const room = { width: 24 + 5 * 160, height: 20 + grounds.length * 60 };

test("nothing flat tilts, leans or shifts sideways, and text stays where it is", {
  timeout: 90000,
}, async (t) => {
  const bench = await openFlat(room);
  t.after(() => bench.close());
  await bench.render(scene(false));
  const before = await shown(bench);
  const ground = before(4, 4);
  const areaOf = ({ x, y, width, height }) => ({
    x: x - margin,
    y: y - 8,
    width: width + 2 * margin,
    height: height + 20,
  });
  const words = ({ x, y }) => ({ x: x + 28, y: y + 8, width: 60, height: 18 });
  const letters = (rows) => rows.flat().map((p) => Math.min(...p) > 150);
  async function check(when) {
    const now = await shown(bench);
    for (const { finish, press, at } of all) {
      const name = `${finish} ${press ?? "without a result"}, ${when}`;
      const off = crooked(cut(now, areaOf(at)), ground);
      assert.ok(off <= 1, `${name}: ${off} pixels`);
      const [was, is] = [before, now].map((p) => letters(cut(p, words(at))));
      const moved = was.filter((on, i) => on !== is[i]).length;
      const count = was.filter(Boolean).length;
      assert.ok(count > 40, `${name}: ${count} pixels of text`);
      assert.ok(moved < count / 5, `${name}: ${moved} of ${count} moved`);
    }
  }
  await check("at rest");
  // Also on the way, not only where it ends.
  await bench.render(scene(true));
  await check("at once");
  await bench.wait(0.08);
  await check("on its way");
  await bench.wait(1);
  await check("later");
  // The hand on one that failed, which is the lowest there is.
  const { at } = all.find((c) => c.finish === "key" && c.press === "failed");
  for (const pressed of [false, true]) {
    await bench.touch(at, pressed);
    await bench.wait(0.1);
    await check(pressed ? "under a press" : "under the pointer");
  }
  assert.deepEqual(bench.errors, []);
});

test("a press shows what became of it, with and without motion", {
  timeout: 90000,
}, async (t) => {
  for (const reduced of [false, true]) {
    const bench = await openFlat({ width: 200, height: 80, reduced });
    t.after(() => bench.close());
    const at = { x: 40, y: 20, ...size };
    const show = async (press, seconds = 0) => {
      await bench.render([{ ...at, finish: "key", layer: 2, press }]);
      if (!reduced) await bench.wait(seconds);
      return pixels(bench, at);
    };
    const rest = await show(undefined);
    assert.deepEqual([...roles(rest)], []);
    await bench.touch(at);
    if (!reduced) await bench.wait(0.4);
    assert.ok(roles(await pixels(bench, at)).has("you"), "under the pointer");
    await bench.touch(at, true);
    if (!reduced) await bench.wait(0.3);
    const pressed = await pixels(bench, at);
    assert.ok(roles(pressed).has("you"));
    // It stays where the hand has put it until there is a result.
    await bench.touch(undefined);
    const held = await show("held", 0.6);
    assert.deepEqual([...roles(held)], ["you"]);
    assert.ok(difference(held, rest) > 0.01);
    assert.deepEqual([...roles(await show("done", 0.05))], ["done"]);
    assert.deepEqual([...roles(await show("failed", 0.6))], ["failed"]);
    // Nobody can say how it went, so there is no light at all.
    const unknown = await show("unknown", 0.6);
    assert.deepEqual([...roles(unknown)], []);
    assert.ok(difference(unknown, rest) > 0.005);
    const after = await show(undefined, 3);
    assert.ok(difference(after, rest) < 0.004, "level again");
    assert.deepEqual(bench.errors, []);
  }
});

test("each color of light has one meaning", { timeout: 60000 }, async (t) => {
  const bench = await openFlat(room);
  t.after(() => bench.close());
  await bench.render(scene(false));
  const now = await shown(bench);
  const own = {
    selected: ["you"],
    current: ["you"],
    flag: ["waits"],
    attention: ["waits"],
  };
  for (const { finish, at } of all) {
    const found = roles(cut(now, { ...at, height: at.height + 6 }));
    assert.deepEqual([...found], own[finish] ?? [], finish);
  }
  // Whatever was pressed or sent, its result has the same light on each of them.
  const results = { held: ["you"], failed: ["failed"], unknown: [] };
  await bench.render(scene(true));
  await bench.wait(0.6);
  const after = await shown(bench);
  for (const { finish, press, at } of all) {
    if (!results[press]) continue;
    const found = roles(cut(after, { ...at, height: at.height + 6 }));
    assert.deepEqual([...found], results[press], `${finish} ${press}`);
  }
  assert.deepEqual(bench.errors, []);
});

test("a native control looks like the same control on a panel", {
  timeout: 90000,
}, async (t) => {
  const bench = await openFlat({ width: 380, height: 260 });
  t.after(() => bench.close());
  const pairs = [
    ["key", { kind: "button", look: "secondary" }],
    ["primary", { kind: "button", look: "mainButton" }],
    ["field", { kind: "input" }],
  ].map(([finish, native], row) => ({
    part: { x: 30, y: 24 + row * 76, ...size, finish, layer: 2 },
    native: { ...native, x: 210, y: 24 + row * 76, ...size },
  }));
  await bench.render(
    pairs.map((pair) => pair.part),
    pairs.map((pair) => pair.native),
  );
  for (const { part, native } of pairs) {
    const centre = ({ x, y }) => [x + size.width / 2, y + size.height / 2];
    const looks = async (when) => {
      await bench.wait(0.5);
      const off = difference(
        await pixels(bench, part),
        await pixels(bench, native),
      );
      assert.ok(off < 0.012, `${part.finish} ${when}: ${off.toFixed(4)}`);
    };
    await looks("at rest");
    await bench.touch(part);
    await bench.page.mouse.move(...centre(native));
    await looks("under the pointer");
    // A press on a field puts the cursor there, and that has another look.
    if (native.kind === "input") continue;
    await bench.touch(part, true);
    await bench.page.mouse.down();
    await looks("pressed");
    await bench.touch(undefined);
    await bench.page.mouse.move(2, 2);
    await bench.page.mouse.up();
  }
  assert.deepEqual(bench.errors, []);
});

test("a failure you have seen is calm and stays broken", {
  timeout: 60000,
}, async (t) => {
  const row = { id: "a", path: "/a", count: 1, updated: 0, status: "failed" };
  const context = { windows: [], asks: new Map(), labels: new Map(), now: 0 };
  const list = (unseen) => agentList([{ ...row, unseen }], context).agents[0];
  assert.equal(list(true).tone, "error");
  // It asks for nothing any more, and the list still knows what it was.
  assert.equal(list(false).tone, undefined);
  assert.equal(list(false).broken, true);

  const bench = await openFlat({ width: 140, height: 40 });
  t.after(() => bench.close());
  const mark = { y: 16, width: 40, height: 10, finish: "mark", layer: 2 };
  const red = (at, x) => {
    let sum = 0;
    for (let y = 12; y < 34; y++)
      for (let i = x - 2; i < x + 42; i++) {
        const [r, g] = at(i, y);
        if (r > 2 * g) sum += r;
      }
    return sum;
  };
  await bench.render([
    { ...mark, x: 10, state: "error", key: "new" },
    { ...mark, x: 80, state: "error", key: "seen", seen: true },
  ]);
  await bench.wait(1);
  const at = await shown(bench);
  assert.ok(red(at, 80) > 1000, "still broken");
  assert.ok(red(at, 80) < 0.9 * red(at, 10), "and calmer");
  assert.deepEqual(bench.errors, []);
});
