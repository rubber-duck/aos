import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

// Only the arithmetic runs here. The browser scenario covers IPP and React.
const { outputFiles } = await build({
  entryPoints: ["apps/ipp/grid/unfold.jsx"],
  bundle: true,
  format: "esm",
  jsx: "automatic",
  write: false,
  plugins: [
    {
      name: "no-renderer",
      setup(build) {
        build.onResolve({ filter: /^(react|@ipp\/)/ }, ({ path }) => ({
          path,
          namespace: "none",
        }));
        build.onLoad({ filter: /.*/, namespace: "none" }, () => ({
          contents: "module.exports = {};",
          loader: "js",
        }));
      },
    },
  ],
});
const { binding, entityOf, leftOf, split, turn, unfoldClip } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

const at = (id, y) => ({ id, y });
const closed = {
  n: 0,
  shown: true,
  parts: [at("title", 0), at("row", 10), at("text", 30)],
  flow: {
    top: 5,
    end: 200,
    folds: [{ id: "a", open: false, y: 25, height: 0 }],
  },
};
const open = {
  parts: [at("title", 0), at("row", 10), at("one", 25), at("text", 90)],
  flow: {
    top: 5,
    end: 200,
    folds: [{ id: "a", open: true, y: 25, height: 60 }],
  },
};
const ids = (parts) => parts.map((part) => part.id);
const unfold = (shown, page, n, now) =>
  turn(shown, page.flow.folds[0], page.parts, page.flow, n, now);

test("a page is split into what stays, makes way and comes into view", () => {
  const { over, above, inside, below } = split(
    open.parts,
    open.flow.folds[0],
    open.flow.top,
  );
  assert.deepEqual([over, above, inside, below].map(ids), [
    ["title"],
    ["row"],
    ["one"],
    ["text"],
  ]);
  const layer = unfold(closed, open, 1, 0);
  assert.equal(entityOf(layer, open.parts[2]), "flow-1/inside/one");
  assert.equal(entityOf(closed, closed.parts[0]), "flow-0/title");
});

test("opening starts exactly where the closed page was", () => {
  const layer = unfold(closed, open, 1, 0);
  assert.deepEqual(layer.from, { edge: -60, shift: -60, lead: 0 });
  assert.deepEqual(layer.gone, []);
});

test("closing keeps what was open until the gap is gone", () => {
  const layer = unfold({ ...open, n: 1, shown: true }, closed, 2, 0);
  assert.deepEqual(layer.from, { edge: 60, shift: 60, lead: 0 });
  assert.deepEqual(ids(layer.gone), ["one"]);
  assert.equal(layer.height, 60);
});

test("turning around goes on from where the page is", () => {
  const opening = { ...unfold(closed, open, 1, 0), shown: true, start: 1000 };
  const gap = (layer, left) =>
    layer.flow.folds[0].height + left * layer.from.edge;
  for (const ms of [0, 60, 200, 500]) {
    const back = unfold(opening, closed, 2, 1000 + ms);
    assert.ok(Math.abs(gap(back, 1) - gap(opening, leftOf(ms / 1000))) < 1e-9);
    assert.deepEqual(ids(back.gone), ["one"]);
  }
  // Nothing has moved while the page still waits for its clip.
  const early = unfold({ ...opening, start: undefined }, closed, 2, 5000);
  assert.equal(early.from.edge, 0);
  // A held page stays where it was, however long that takes.
  const held = unfold({ ...opening, held: 0.06 }, closed, 2, 9000);
  assert.deepEqual(held.from, unfold(opening, closed, 2, 1060).from);
});

test("the clip leaves no trace and stays within what IPP accepts", () => {
  const names = ["x", "y", "scale_y", "clip_min_y", "clip_max_y"];
  const fields = Object.fromEntries(
    names.map((n, i) => [n, { offset: 4 * i }]),
  );
  const clip = unfoldClip({ CanvasStyle: { id: 30, fields } });
  const value = ({ track, weight }, time) =>
    weight * clip.tracks[track].keys.find((k) => k.time === time).value.value;
  for (const { keys } of clip.tracks) {
    assert.equal(keys.at(-1).time, clip.duration);
    assert.ok(keys.at(-1).value.value === 0);
    for (const [i, key] of keys.slice(1).entries())
      assert.ok(key.time > keys[i].time);
  }
  // Nothing moves sideways.
  for (const { property } of clip.tracks)
    assert.ok(!property.offsets.includes(fields.x.offset));
  // Times are 32-bit floats in IPP.
  assert.equal(Math.fround(clip.duration), clip.duration);
  for (const name of names.slice(1))
    for (const start of [60, -2, 0.25, -731.5]) {
      const move = binding("part", name, start);
      const [offset] = clip.tracks[move.track].property.offsets;
      assert.equal(offset, fields[name].offset);
      assert.ok(move.weight > 0 && move.weight <= 1);
      assert.ok(Math.abs(value(move, 0) - start) < 1e-9);
      assert.equal(move.referenceTime, clip.duration);
    }
  assert.equal(binding("part", "y", 1e6).weight, 1);
});

test("the motion slows down all the way and ends", () => {
  const steps = Array.from({ length: 40 }, (_, i) => leftOf(i / 60));
  assert.equal(steps[0], 1);
  assert.equal(steps.at(-1), 0);
  for (const [i, left] of steps.slice(1).entries())
    assert.ok(left <= steps[i], `${i}: ${left}`);
  // Nobody sees the last step.
  assert.ok(leftOf(0.5624) * 60 < 0.1);
});
