// What a person sees of the flat parts of AOS: windows, Chat, Stages and the
// Shell draw their controls with the parts below, and native controls stand
// beside them. See docs/architecture/visual-language.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blinks } from "../../apps/ipp/web/language.mjs";
import {
  beaconRoom,
  bloomOf,
  bloomUnits,
  dialStep,
  dials,
  keepLight,
  leastMirror,
  lightAt,
  lightOf,
  mirrorOf,
} from "../../apps/ipp/web/light.mjs";
import { loudnessOf, meterAt, meterTo } from "../../apps/ipp/web/meter.mjs";
import { schemes, usual } from "../../apps/ipp/web/schemes.mjs";
import { openFlat } from "./flat-bench.mjs";
import { picture } from "./picture.mjs";
import { webModule } from "./web-module.mjs";

const { agentList } = await webModule("agents.mjs");

const grounds = [
  ..."key primary selected row current field composer".split(" "),
  ..."flag attention strong".split(" "),
];
const presses = [undefined, "held", "done", "failed", "unknown"];
const size = { width: 120, height: 34 };
const margin = 14;

/** A test for the plain look, and the same one for neon. */
const both = (name, timeout, run) => {
  for (const neon of [false, true])
    test(`${name}${neon ? ", in neon" : ""}`, { timeout }, async (t) => {
      const open = async (options) => {
        const bench = await openFlat(options);
        t.after(() => bench.close());
        await bench.page.evaluate((neon) => window.flat.look({ neon }), neon);
        return bench;
      };
      await run(open, neon);
    });
};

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
/**
 * Which roles have strong light on the edge of a control, given with the margin
 * around it. A tube is almost white inside, so in neon the color is what is
 * around it.
 */
function roles(rows, neon) {
  const found = new Set();
  const [far, level, white] = neon ? [-3, 50, 50] : [0, 90, 200];
  const [left, top] = [margin + far, margin + far];
  const right = margin + size.width - 1 - far;
  const bottom = margin + size.height - 1 - far;
  const edge = [
    ...rows.slice(top, bottom + 1).flatMap((row) => [row[left], row[right]]),
    ...[top, bottom].flatMap((y) => rows[y].slice(left, right + 1)),
  ];
  for (const [r, g, b] of edge) {
    const high = Math.max(r, g, b);
    if (high < level) continue;
    if (Math.min(r, g, b) > 0.65 * high) {
      // Glass that nobody has touched is grey at most.
      if (high >= white) found.add("you");
    } else if (r > 2.2 * g && r > 1.5 * b) found.add("failed");
    else if (r > 1.2 * g && g > 1.3 * b) found.add("agent");
    else if (b > 1.5 * g && g > 1.5 * r) found.add("waits");
    else if (g > 1.6 * r && g > 1.2 * b) found.add("done");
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
function crooked(rows, ground, neon) {
  const lit = (p) => p.reduce((sum, n, i) => sum + Math.abs(n - ground[i]), 0);
  const columns = rows[0].map((_, i) => rows.map((row) => row[i]));
  // A tube has light around it, so there the edge is where it is brightest. It
  // also bends around the corners, which are no sides.
  const bend = 7;
  const peak = (line) => {
    const light = line.slice(0, margin + 3).map(lit);
    const most = Math.max(...light);
    return most > 100 ? light.indexOf(most) : -1;
  };
  const starts = (lines) =>
    lines.map((line) =>
      neon ? peak(line) : line.findIndex((p) => lit(p) > 24),
    );
  const turned = (lines) => lines.map((line) => line.toReversed());
  // An outline in pieces has gaps, where the first thing is the text.
  const near = (all, edge) => {
    const found = all.filter((n) => n >= 0 && Math.abs(n - edge) < 7);
    return neon ? found.slice(bend, -bend) : found;
  };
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

both(
  "nothing flat tilts, leans or shifts sideways, and text stays where it is",
  90000,
  async (open, neon) => {
    const bench = await open(room);
    await bench.render(scene(false));
    const before = await shown(bench);
    const ground = before(4, 4);
    const areaOf = ({ x, y, width, height }) => ({
      x: x - margin,
      y: y - 8,
      width: width + 2 * margin,
      height: height + 20,
    });
    const words = ({ x, y }) => ({
      x: x + 28,
      y: y + 8,
      width: 60,
      height: 18,
    });
    const letters = (rows) => rows.flat().map((p) => Math.min(...p) > 150);
    async function check(when) {
      const now = await shown(bench);
      for (const { finish, press, at } of all) {
        const name = `${finish} ${press ?? "without a result"}, ${when}`;
        const off = crooked(cut(now, areaOf(at)), ground, neon);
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
  },
);

both(
  "a press shows what became of it, with and without motion",
  90000,
  async (open, neon) => {
    const seen = (rows) => [...roles(rows, neon)];
    for (const reduced of [false, true]) {
      const bench = await open({ width: 200, height: 80, reduced });
      const at = { x: 40, y: 20, ...size };
      const show = async (press, seconds = 0) => {
        await bench.render([{ ...at, finish: "key", layer: 2, press }]);
        if (!reduced) await bench.wait(seconds);
        return pixels(bench, at);
      };
      const rest = await show(undefined);
      assert.deepEqual(seen(rest), []);
      await bench.touch(at);
      if (!reduced) await bench.wait(0.4);
      assert.ok(
        seen(await pixels(bench, at)).includes("you"),
        "under the pointer",
      );
      await bench.touch(at, true);
      if (!reduced) await bench.wait(0.3);
      const pressed = await pixels(bench, at);
      assert.ok(seen(pressed).includes("you"));
      // It stays where the hand has put it until there is a result.
      await bench.touch(undefined);
      const held = await show("held", 0.6);
      assert.deepEqual(seen(held), ["you"]);
      assert.ok(difference(held, rest) > 0.01);
      assert.deepEqual(seen(await show("done", 0.05)), ["done"]);
      assert.deepEqual(seen(await show("failed", 0.6)), ["failed"]);
      // Nobody can say how it went, so there is no light at all.
      const unknown = await show("unknown", 0.6);
      assert.deepEqual(seen(unknown), []);
      assert.ok(difference(unknown, rest) > 0.005);
      const after = await show(undefined, 3);
      assert.ok(difference(after, rest) < 0.004, "level again");
      assert.deepEqual(bench.errors, []);
    }
  },
);

both("each color of light has one meaning", 60000, async (open, neon) => {
  const bench = await open(room);
  const around = ({ x, y }) => ({
    x: x - margin,
    y: y - margin,
    width: size.width + 2 * margin,
    height: size.height + 2 * margin,
  });
  await bench.render(scene(false));
  // What waits for the user gets warm first.
  await bench.wait(0.6);
  const now = await shown(bench);
  const own = {
    selected: ["you"],
    current: ["you"],
    flag: ["waits"],
    attention: ["waits"],
    strong: ["agent"],
  };
  for (const { finish, at } of all) {
    const found = roles(cut(now, around(at)), neon);
    assert.deepEqual([...found], own[finish] ?? [], finish);
  }
  // Whatever was pressed or sent, its result has the same light on each of them.
  const results = { held: ["you"], failed: ["failed"], unknown: [] };
  await bench.render(scene(true));
  await bench.wait(0.6);
  const after = await shown(bench);
  for (const { finish, press, at } of all) {
    if (!results[press]) continue;
    const found = roles(cut(after, around(at)), neon);
    assert.deepEqual([...found], results[press], `${finish} ${press}`);
  }
  assert.deepEqual(bench.errors, []);
});

both(
  "a native control looks like the same control on a panel",
  90000,
  async (open) => {
    const bench = await open({ width: 380, height: 260 });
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
  },
);

both(
  "a failure you have seen is calm and stays broken",
  60000,
  async (open) => {
    const row = { id: "a", path: "/a", count: 1, updated: 0, status: "failed" };
    const context = { windows: [], asks: new Map(), labels: new Map(), now: 0 };
    const list = (unseen) => agentList([{ ...row, unseen }], context).agents[0];
    assert.equal(list(true).tone, "error");
    // It asks for nothing any more, and the list still knows what it was.
    assert.equal(list(false).tone, undefined);
    assert.equal(list(false).broken, true);

    const bench = await open({ width: 140, height: 40 });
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
  },
);

both(
  "a bar is a stack of lamps, and the highest one stays on for a moment",
  60000,
  async (open) => {
    const bench = await open({ width: 60, height: 130 });
    const bar = { x: 20, y: 16, width: 20, height: 93, layer: 2, key: "bar" };
    const draw = (value) =>
      bench.render([{ ...bar, finish: "highlight", value }]);
    // How strong each lamp is, from the lowest one on.
    const rows = Math.floor((bar.height + 2) / 7);
    const pitch = (bar.height + 2) / rows;
    const lamps = async () => {
      const at = await shown(bench);
      return Array.from(
        { length: rows },
        (_, i) =>
          at(30, Math.round(bar.y + bar.height - (i + 0.5) * pitch + 1))[0],
      );
    };
    await draw(0);
    const off = await lamps();
    await draw(0.9);
    await bench.wait(1);
    const full = await lamps();
    const on = (now, i) => now[i] > (off[i] + Math.max(...full)) / 2;
    const count = (now) => now.filter((_, i) => on(now, i)).length;
    assert.ok(
      off.every((n) => n > 5 && n < 90),
      `unlit but there: ${off}`,
    );
    const lit = Math.floor(0.9 * rows);
    assert.ok(count(full) >= lit && count(full) < rows, `${full}`);
    // The one that is only meant in part is dimmer, and not cut.
    assert.ok(full[lit] > off[lit] && full[lit] < full[lit - 1], `${full}`);

    await draw(0.2);
    const began = performance.now();
    let held = 0,
      between = 0;
    while (performance.now() - began < 1500) {
      const now = await lamps();
      const highest = now.findLastIndex((_, i) => on(now, i));
      const low = now.findIndex((_, i) => !on(now, i));
      if (highest > low && highest >= lit - 1) held++;
      if (low > 0.3 * rows && low < 0.8 * rows) between++;
      await bench.wait(0.05);
    }
    assert.ok(held > 2, "the highest lamp stays on");
    assert.ok(between > 0, "the others go out one after the other");
    await bench.wait(3);
    const rest = await lamps();
    assert.ok(count(rest) <= Math.ceil(0.2 * rows), `${rest}`);
    // A higher value is there at once.
    await draw(0.9);
    assert.ok(count(await lamps()) >= lit, "the lamps go on at once");
    assert.deepEqual(bench.errors, []);
  },
);

test("a meter rises at once, falls 20 dB in 1.5 seconds and holds its highest lamp for two", () => {
  // The scale has 36 dB. A sound that is ten times weaker is 20 dB lower.
  const [loud, weak] = [1e-2, 1e-4].map(loudnessOf);
  assert.ok(Math.abs(36 * (loud - weak) - 20) < 1e-9, `${loud} ${weak}`);
  assert.equal(loudnessOf(0), 0);
  assert.equal(loudnessOf(1), 1);
  const at = (meter, ms) => meterTo(meter, { to: 0 }, 1000 + ms);
  const hit = meterTo(meterAt(0), { to: 0, hit: loud }, 1000);
  assert.equal(hit.level, loud);
  assert.ok(Math.abs(at(hit, 1500).level - weak) < 1e-9);
  // Nobody sees the highest lamp above the sound that it stands for.
  const peak = (ms) => Math.min(at(hit, ms).peak, hit.top);
  assert.equal(peak(1900), loud);
  assert.ok(peak(2100) < loud && peak(2100) > 0.9 * loud);
  // A weaker sound in between keeps it, and a louder one takes its place.
  const weaker = meterTo(hit, { to: 0, hit: weak }, 1100);
  assert.equal(weaker.top, loud);
  assert.ok(weaker.level > weak, "the lamps have not fallen that far yet");
  assert.equal(meterTo(hit, { to: 0, hit: 1 }, 1100).top, 1);
});

test("the light that the user has set fits in the two numbers of a camera, and lasts", (t) => {
  // What the materials read, see grid/neon.js.
  const read = (x, y) => {
    const units = Math.fround(x) * bloomUnits;
    return {
      neon: y >= 0.001,
      beacon: units > 0 && (units % 1) - beaconRoom[0] > 0.5 * beaconRoom[1],
      room: units ? (Math.floor(units) % 32) * dialStep : 1,
      glow: y ? (Math.fround(y) - leastMirror) / (1 - leastMirror) : 1,
    };
  };
  const steps = ([low, high]) =>
    Array.from(
      { length: Math.round((high - low) / dialStep) + 1 },
      (_, i) => lightOf({ room: low + i * dialStep }).room,
    );
  for (const neon of [true, false])
    for (const beacon of [true, false])
      for (const room of steps(dials.room))
        for (const glow of [0, 0.35, 1]) {
          const light = { neon, beacon, room, glow };
          const x = bloomOf({ bloom: true, ...light }) / bloomUnits;
          const back = read(x, mirrorOf(light));
          const what = JSON.stringify([light, back]);
          assert.equal(back.neon, neon, what);
          assert.equal(back.beacon, beacon, what);
          assert.ok(Math.abs(back.room - room) < 1e-6, what);
          if (neon) assert.ok(Math.abs(back.glow - glow) < 1e-6, what);
        }

  // This browser keeps it, and whatever it finds there makes sense.
  const kept = new Map();
  globalThis.localStorage = {
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => kept.set(key, value),
  };
  t.after(() => delete globalThis.localStorage);
  const usualOne = { neon: true, beacon: false, room: 1, glow: 1 };
  const none = new URLSearchParams();
  assert.deepEqual(lightAt(none), usualOne);
  const mine = { neon: false, beacon: true, room: 0.4, glow: 0.85 };
  keepLight(mine);
  assert.deepEqual(lightAt(none), mine);
  assert.equal(lightAt(new URLSearchParams("fx=neon")).neon, true);
  kept.set("aos-light", '{"room":99,"glow":"x","neon":3,"beacon":1}');
  assert.deepEqual(lightAt(none), { ...usualOne, room: dials.room[1] });
  kept.set("aos-light", "[");
  assert.deepEqual(lightAt(none), usualOne);
});

// The marks of an agent, as small as they are in a list.
const marks = ["busy", "attention", "error", "done"];
const markAt = (i) => ({ x: 20 + 70 * i, y: 20, width: 20, height: 8 });
const drawMarks = (bench) =>
  bench.render(
    marks.map((state, i) => ({
      ...{ ...markAt(i), finish: "mark", state, layer: 2, key: state },
    })),
  );
const sum = ([r, g, b]) => r + g + b;

both(
  "the beacon leaves the light of what works, waits or failed",
  60000,
  async (open, neon) => {
    const bench = await open({ width: 300, height: 60 });
    const lights = async (beacon) => {
      await bench.look({ neon, beacon });
      await drawMarks(bench);
      await bench.wait(1);
      const at = await shown(bench);
      return marks.map((_, i) => {
        const { x, y, width, height } = markAt(i);
        return Math.max(
          ...cut(at, { x, y: y - 4, width, height: height + 4 }).flatMap(
            (row) => row.map(sum),
          ),
        );
      });
    };
    const before = await lights(false);
    const after = await lights(true);
    for (const [i, state] of marks.entries()) {
      const left = after[i] / before[i];
      const what = `${state}: ${before[i]} and ${after[i]}`;
      if (state === "done") assert.ok(left < 0.7, what);
      else assert.ok(left > 0.9, what);
    }
    // The same key brings it back.
    assert.deepEqual(await lights(false), before);
    assert.deepEqual(bench.errors, []);
  },
);

both(
  "each state of an agent has a shape of its own, without its color",
  60000,
  async (open) => {
    const bench = await open({ width: 300, height: 60 });
    await drawMarks(bench);
    await bench.wait(1);
    const at = await shown(bench);
    // Where each mark is brighter than half of its brightest point.
    const shapes = marks.map((_, i) => {
      const { x, y, width } = markAt(i);
      const rows = cut(at, { x, y: y - 2, width, height: 14 });
      const most = Math.max(...rows.flat().map(sum));
      return rows.flat().map((p) => sum(p) > most / 2);
    });
    for (const [i, one] of shapes.entries())
      for (const [j, other] of shapes.slice(0, i).entries()) {
        const differs = one.filter((lit, n) => lit !== other[n]).length;
        // The line through a step that failed has 14 pixels.
        assert.ok(differs > 12, `${marks[i]} and ${marks[j]}: ${differs}`);
      }
    assert.deepEqual(bench.errors, []);
  },
);

both("a failure goes out twice and then stays still", 60000, async (open) => {
  const bench = await open({ width: 120, height: 50 });
  const row = { x: 10, y: 15, width: 80, height: 20, finish: "cells" };
  const draw = (failed) =>
    bench.render([{ ...row, layer: 2, key: "row", done: 1, total: 2, failed }]);
  await draw(false);
  await bench.wait(0.3);
  // How red the cell of the step is, in each frame of the next second.
  await bench.page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    const context = new OffscreenCanvas(120, 50).getContext("2d", {
      willReadFrequently: true,
    });
    const seen = [];
    window.watched = (async () => {
      const began = performance.now();
      while (performance.now() - began < 2200) {
        await new Promise(requestAnimationFrame);
        context.drawImage(canvas, 0, 0);
        const { data } = context.getImageData(54, 15, 34, 20);
        let red = 0;
        for (let i = 0; i < data.length; i += 4) red += data[i] - data[i + 2];
        seen.push([performance.now() - began, red]);
      }
      return seen;
    })();
  });
  await draw(true);
  const frames = await bench.page.evaluate(() => window.watched);
  const most = Math.max(...frames.map(([, red]) => red));
  const on = frames.map(([, red]) => red > most / 2);
  const turns = on.filter((lit, i) => i && lit !== on[i - 1]).length;
  // On, and then twice off and on.
  assert.equal(turns, 1 + 2 * blinks.length, JSON.stringify(frames));
  assert.ok(on.at(-1));
  assert.deepEqual(bench.errors, []);
});

both("a share moves to its new value", 60000, async (open) => {
  const bench = await open({ width: 240, height: 50 });
  const row = { x: 20, y: 16, width: 200, height: 14, layer: 2, key: "row" };
  const draw = (done) =>
    bench.render([{ ...row, finish: "cells", done, total: 1 }]);
  const light = async () => {
    const at = await shown(bench);
    let sum = 0;
    for (let x = row.x; x < row.x + row.width; x++) sum += at(x, 23)[0];
    return sum;
  };
  await draw(0.1);
  const before = await light();
  await draw(0.9);
  const seen = [];
  for (let n = 0; n < 30; n++) seen.push(await light());
  await bench.wait(1.5);
  const after = await light();
  assert.ok(after > 2 * before, `${before} and ${after}`);
  const part = (n) => (n - before) / (after - before);
  assert.ok(
    seen.some((n) => part(n) > 0.1 && part(n) < 0.9),
    `${seen.map(part)}`,
  );
  assert.deepEqual(bench.errors, []);
});

test("a color scheme is a set of values, and all have the same names", async (t) => {
  const names = (colors) =>
    Object.entries(colors).map(([group, values]) => [
      group,
      typeof values === "string" ? "text" : Object.keys(values).sort(),
    ]);
  for (const [name, colors] of Object.entries(schemes)) {
    assert.deepEqual(names(colors), names(schemes[usual]), name);
    // The light panel offers it by this name.
    assert.match(colors.title, /^[A-Z]/, name);
    // Text is easy to read on all of its glass.
    const { palette, tones, plates } = colors;
    for (const text of [palette.text, palette.neutral, tones.faint])
      for (const glass of [palette.page, palette.surface, plates.field[0]])
        assert.ok(
          contrast(text, glass) >= 4.5,
          `${name}: ${text} on ${glass} is ${contrast(text, glass)}`,
        );
  }
  // One value says which one a page or a worker has.
  t.after(() => delete globalThis.aosScheme);
  for (const [asked, has] of [
    [undefined, usual],
    ["purple", "purple"],
    ["none", usual],
  ]) {
    globalThis.aosScheme = asked;
    const at = `../../apps/ipp/web/schemes.mjs?${asked}`;
    assert.equal((await import(at)).scheme, has);
  }
});
/** The contrast of two colors, as WCAG defines it. */
function contrast(...colors) {
  const [low, high] = colors
    .map((color) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const n = Number.parseInt(color.slice(i, i + 2), 16) / 255;
        return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    })
    .sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}
