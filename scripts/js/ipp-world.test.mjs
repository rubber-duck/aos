// The World alone, drawn by the real IPP: what its floors show, how they move
// and what they leave behind. ipp-app.test.mjs has the same with AOS around it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { apart, lineMesh } from "../../apps/ipp/grid/focus.ts";
import { bounds } from "../../apps/ipp/grid/links.ts";
import { basics } from "../../apps/ipp/grid/shade.ts";
import { tileHeight } from "../../apps/ipp/grid/tile-glass.ts";
import { lift, tileMotion, tileParameters } from "../../apps/ipp/grid/tiles.ts";
import { wayOf } from "../../apps/ipp/grid/ways.ts";
import { groundBreath, tileSize } from "../../apps/ipp/web/ground.mjs";
import { height } from "../../apps/ipp/web/language.mjs";
import { onFloor } from "../../apps/ipp/web/navigation.mjs";
import { boxProjection } from "../../apps/ipp/web/projection.mjs";
import { launchBrowser } from "./launch-browser.mjs";
import { picture } from "./picture.mjs";
import { openWorld, worldManager } from "./world-bench.mjs";

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(() => browser?.close());

test("the tiles of a floor never enter each other or the ground", async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  // Run the motion the shader uses, and read back where it puts each tile.
  const run = ({ motion, declared, cases }) => {
    const gl = document.createElement("canvas").getContext("webgl2");
    const program = gl.createProgram();
    const add = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(
        shader,
        `#version 300 es\nprecision highp float;${source}`,
      );
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    };
    add(
      gl.VERTEX_SHADER,
      `uniform mat4 u_model, u_mvp;
      ${declared}
      uniform float under;
      layout(location=0) in vec2 at;
      out vec4 place;
      out vec4 look;
      ${motion}
      void main() {
        Tile t=tileState(at,p_dimensions.xz,at,under);
        place=vec4(at+t.behind,t.lift,t.size);
        look=vec4(t.post,t.hidden?1.:0.,0.,0.);
        gl_Position=vec4(0.);
      }`,
    );
    add(gl.FRAGMENT_SHADER, "out vec4 color; void main() { color=vec4(0.); }");
    gl.transformFeedbackVaryings(
      program,
      ["place", "look"],
      gl.INTERLEAVED_ATTRIBS,
    );
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    gl.enable(gl.RASTERIZER_DISCARD);
    const found = {};
    for (const { kind, width, depth, under, values } of cases) {
      const count = width * depth;
      const cells = Array.from({ length: count }, (_, i) => [
        (i % width) + 0.5 - width / 2,
        Math.floor(i / width) + 0.5 - depth / 2,
      ]).flat();
      const [from, to] = [gl.createBuffer(), gl.createBuffer()];
      gl.bindBuffer(gl.ARRAY_BUFFER, from);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(cells), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, to);
      const placed = new Float32Array(8 * count);
      gl.bufferData(
        gl.TRANSFORM_FEEDBACK_BUFFER,
        placed.byteLength,
        gl.STREAM_READ,
      );
      const all = { p_dimensions: [width, 1, depth], p_appear: 1, ...values };
      for (let i = 0; i < gl.getProgramParameter(program, 35718); i++) {
        const { name } = gl.getActiveUniform(program, i);
        const value = name === "under" ? under : (all[name] ?? 0);
        const list = [value].flat();
        const at = gl.getUniformLocation(program, name);
        const size = { 5126: 1, 35664: 2, 35665: 3, 35666: 4 }[
          gl.getActiveUniform(program, i).type
        ];
        while (list.length < size) list.push(0);
        gl[`uniform${size}fv`](at, list);
      }
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, count);
      gl.endTransformFeedback();
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, placed);
      gl.deleteBuffer(from);
      gl.deleteBuffer(to);
      found[kind] ??= {
        overlap: 0,
        sunk: 0,
        high: 0,
        moved: 0,
        lifted: 0,
        hidden: 0,
      };
      const worst = found[kind];
      const note = (name, n) => {
        if (!(n <= worst[name])) {
          worst[name] = n;
          worst[`${name} with`] = JSON.stringify({ width, depth, ...values });
        }
      };
      const held = values.p_carry?.[2] ?? 0;
      for (let i = 0; i < count; i++) {
        const [x, z, lift, size, post, hidden] = placed.subarray(8 * i);
        note("sunk", -lift - under);
        // What stands on the floor is a quarter of a cell above it. In front
        // of that a tile can stand up.
        if (Math.floor(i / width) < 2 && depth > 2)
          note("high", lift + post - 0.24 * Math.max(0, held));
        note("moved", Math.abs(x - cells[2 * i]));
        note("lifted", Math.abs(lift));
        note("hidden", hidden);
        for (let j = i + 1; j < count; j++) {
          const [x2, z2, , size2] = placed.subarray(8 * j);
          const reach = (size + size2) / 2;
          note(
            "overlap",
            Math.min(reach - Math.abs(x - x2), reach - Math.abs(z - z2)),
          );
        }
      }
    }
    return found;
  };

  let seed = 7;
  const random = (low = 0, high = 1) => {
    seed = (seed * 16807) % 2147483647;
    return low + ((high - low) * seed) / 2147483647;
  };
  const whole = (below) => Math.floor(random(0, below));
  // What each parameter can be, also halfway between two states.
  const kinds = {
    rest: () => ({}),
    held: () => ({ p_carry: [0, 0, random(-0.2, 1.2)] }),
    dragged: () => {
      const far = [0.3, 2, 8][whole(3)] * random();
      const way = 2 * Math.PI * random();
      return {
        p_carry: [far * Math.cos(way), far * Math.sin(way), random(-0.2, 1.2)],
      };
    },
    works: ({ width }) => {
      const total = whole(2) ? 1 + whole(3 * width) : 0;
      const done = random(0, total || 4 * width);
      return {
        p_work: [done, Math.max(0, done - random(0, 4)), random(), total],
        p_states: [random(), 0, 0, 0],
      };
    },
    finished: ({ width }) => {
      const total = whole(2) ? 1 + whole(3 * width) : 0;
      const done = total || whole(4 * width);
      return {
        p_work: [done, random(0, done), 0, total],
        p_states: [random(0, 0.5), 0, random(), 0],
        p_ended: [0, random()],
      };
    },
    waits: ({ width, depth }) => ({
      p_waitWay: [whole(width), whole(depth), random(0, depth + 3), random()],
      p_waitFlag: [
        random(height.pressed, height.flag + 0.1),
        whole(2 ** Math.min(width, 16)),
        0,
        random(0, height.flagSeen),
      ],
      p_waitHand: [
        whole(2) ? random(0, depth + 9) : 0,
        whole(4),
        whole(2) ? random(0, depth + 5) : 0,
      ],
    }),
    pointer: ({ width, depth }) => ({
      p_hand: [
        random(-width / 2, width / 2),
        random(-depth / 2, depth / 2),
        random(),
        random(),
      ],
    }),
    messages: ({ width }) => ({
      p_doors: [random(), random(), random(), random()],
      p_heldTiles: [whole(2 ** Math.min(width, 16)), 0],
    }),
  };
  // The same together, because a floor can be dragged while its agent works
  // and waits, with the pointer on it.
  kinds.together = (size) =>
    Object.assign(
      {},
      ...["works", "waits", "pointer", "messages", "dragged"].map((kind) =>
        kinds[kind](size),
      ),
    );
  const sizes = [
    [10, 3],
    [6, 6],
    [1, 4],
    [16, 9],
    [3, 1],
  ].map(([width, depth]) => ({ width, depth }));
  const cases = Object.entries(kinds).flatMap(([kind, values]) =>
    sizes.flatMap((size) =>
      Array.from({ length: 120 }, (_, n) => ({
        kind,
        ...size,
        under: [0, 0.25, 0.5][n % 3],
        values: { p_idle: random(), ...values(size) },
      })),
    ),
  );
  const types = { f32: "float" };
  const declared = Object.entries({
    dimensions: "vec3",
    idle: "f32",
    lost: "f32",
    ...tileParameters,
  })
    .map(([name, type]) => `uniform ${types[type] ?? type} p_${name};`)
    .join("\n");
  const found = await page.evaluate(run, {
    motion: basics + groundBreath + tileMotion,
    declared,
    cases,
  });
  assert.deepEqual(Object.keys(found), Object.keys(kinds));
  assert.ok(found.dragged.moved > 1, `tiles moved by ${found.dragged.moved}`);
  // The breath is only light. What stands on a floor meets its gaps.
  assert.equal(found.rest.moved + found.rest.lifted, 0);
  for (const [kind, worst] of Object.entries(found)) {
    const seen = JSON.stringify({ kind, ...worst }, null, 1);
    // A finished floor is one plate, whose tiles touch.
    assert.ok(worst.overlap < 5e-4, seen);
    assert.ok(worst.sunk < 1e-4, seen);
    assert.ok(worst.high < 0.25, seen);
    assert.equal(worst.hidden, 0, seen);
  }
});

const floor = { id: "floor", x: -5, z: -2, width: 10, depth: 5 };
const size = { width: 800, height: 600 };
// From straight above, so that a cell is a square of 50 pixels.
const above = { pose: [0, 0, 0, 0, 89.99, 12] };

/** How many pixels of single tiles are lit in each color, of 2500. */
async function lightOn(world, cells) {
  await world.page.evaluate(() => window.bench.drawn());
  const picture = await world.page.screenshot();
  return world.page.evaluate(
    async ([picture, cells]) => {
      const bitmap = await createImageBitmap(
        await (await fetch(picture)).blob(),
      );
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext(
        "2d",
      );
      ctx.drawImage(bitmap, 0, 0);
      return cells.map(([x, y]) => {
        const { data } = ctx.getImageData(x, y, 50, 50);
        const lit = { agent: 0, waits: 0, failed: 0, done: 0 };
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b] = data.subarray(i, i + 3);
          if (r > 60 && g > 0.5 * r && g < 0.9 * r && b < 0.7 * r) lit.agent++;
          else if (b > 70 && r < 0.65 * b && g < 0.8 * b) lit.waits++;
          else if (r > 70 && g < 0.5 * r && b < 0.6 * r) lit.failed++;
          else if (g > 70 && r < 0.7 * g && b < 0.85 * g) lit.done++;
        }
        return lit;
      });
    },
    [
      `data:image/png;base64,${picture.toString("base64")}`,
      cells.map(([column, row]) => [
        400 + 50 * (floor.x + column),
        300 + 50 * (floor.z + row),
      ]),
    ],
  );
}
const front = floor.depth - 1;
const text = (lights) => JSON.stringify(lights);

test("a floor counts the steps of its agent, and shows where a turn failed or that it is done", {
  timeout: 90000,
}, async (t) => {
  const world = await openWorld({
    ...size,
    browser,
    areas: [floor],
    settings: above,
  });
  t.after(() => world.close());
  const columns = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const row = () =>
    lightOn(
      world,
      columns.map((column) => [column, front]),
    );
  const show = (more, wait = 2.5) =>
    world.render([{ ...floor, said: 1, ...more }]).then(() => world.wait(wait));

  await show({ state: "busy", work: { done: 3, running: true, total: 0 } });
  const busy = await row();
  // Three tiles hold a finished step, the next one is open, and the rest of the
  // row is dark.
  for (const done of [0, 1, 2]) assert.ok(busy[done].agent > 1200, text(busy));
  assert.ok(busy[3].agent > 60 && busy[3].agent < 700, text(busy));
  for (const later of [5, 7, 9]) assert.ok(busy[later].agent < 20, text(busy));

  await show({
    state: "error",
    said: 2,
    work: { done: 3, running: false, total: 0 },
  });
  const failed = await row();
  assert.ok(failed[3].failed > 60, text(failed));
  for (const other of columns.filter((n) => n !== 3))
    assert.ok(failed[other].failed < 10, text(failed));
  // It is no alarm that ends: it is still there when the user comes back.
  await world.wait(3);
  assert.ok((await row())[3].failed > 60);

  // The next turn starts at 0.
  await show({
    state: "busy",
    said: 3,
    work: { done: 0, running: false, total: 0 },
  });
  const { work } = await world.values(floor.id);
  assert.ok(Math.abs(work[0]) < 0.01, String(work));
  const again = await row();
  assert.ok(again[3].failed < 10, text(again));
  for (const n of [1, 2]) assert.ok(again[n].agent < 60, text(again));

  // Done: green, and nothing is left once the user has seen it.
  const done = { state: "done", said: 4, work: { done: 2, running: false } };
  await show(done, 0.45);
  const fresh = await row();
  assert.ok(Math.max(...fresh.map((n) => n.done)) > 60, text(fresh));
  await show({ ...done, seen: true }, 5);
  const seen = await row();
  for (const { done, agent } of seen)
    assert.ok(done < 10 && agent < 20, text(seen));
  assert.deepEqual(world.errors, []);
});

test("with the beacon only what works, waits or failed has light, and it comes back", {
  timeout: 90000,
}, async (t) => {
  const world = await openWorld({
    ...size,
    browser,
    areas: [floor],
    settings: above,
  });
  t.after(() => world.close());
  const shown = async (state, more, cells) => {
    await world.render([{ ...floor, state, said: 1, ...more }]);
    await world.wait(2);
    const lights = [];
    for (const beacon of [false, true, false]) {
      await world.render(
        [{ ...floor, state, said: 1, ...more }],
        { bloom: true, beacon },
        "effects",
      );
      await world.wait(1);
      lights.push(await lightOn(world, cells));
    }
    return lights.map((cells) =>
      cells.reduce(
        (all, { agent, waits, failed, done }) => ({
          agent: all.agent + agent,
          waits: all.waits + waits,
          failed: all.failed + failed,
          done: all.done + done,
        }),
        { agent: 0, waits: 0, failed: 0, done: 0 },
      ),
    );
  };
  const steps = { done: 3, running: false, total: 0 };
  for (const [state, more, cells, role] of [
    [
      "busy",
      { work: { ...steps, running: true } },
      [
        [0, front],
        [1, front],
      ],
      "agent",
    ],
    [
      "attention",
      { waits: [{ id: "a", column: 7, row: 2 }] },
      [[7, 3]],
      "waits",
    ],
    ["error", { work: steps }, [[3, front]], "failed"],
  ]) {
    const [before, on, again] = (await shown(state, more, cells)).map(
      (light) => light[role],
    );
    const what = `${state}: ${[before, on, again]}`;
    assert.ok(before > 60 && on > 0.8 * before, what);
    assert.ok(Math.abs(again - before) < 0.1 * before, what);
  }
  const all = Array.from({ length: 10 }, (_, i) => [i, front]);
  const [before, on] = await shown("done", { work: steps }, all);
  assert.ok(
    before.done > 60 && on.done < 0.5 * before.done,
    text([before, on]),
  );
  assert.deepEqual(world.errors, []);
});

test("messages that wait for an agent stand on its floor and can be counted", {
  timeout: 90000,
}, async (t) => {
  const world = await openWorld({
    ...size,
    browser,
    areas: [floor],
    settings: above,
  });
  t.after(() => world.close());
  const show = async (queued, more) => {
    await world.render([{ ...floor, queued, ...more }]);
    await world.wait(1.2);
    const part = (name) => world.values(`${floor.id}-queued-${name}`);
    const pieces = await Promise.all(
      Array.from({ length: 10 }, (_, i) => part(i)),
    );
    return {
      pieces: pieces.filter((p) => p?.appear > 0.9),
      count: await part("count"),
    };
  };
  assert.equal((await show(null)).pieces.length, 0);
  const three = await show({ count: 3 });
  assert.equal(three.pieces.length, 3);
  // They are in the last column, and no panel is behind it.
  for (const { place } of three.pieces)
    assert.ok(place.x > floor.width - 1 && place.x < floor.width, `${place.x}`);
  const nine = (await show({ count: 9, held: true })).pieces;
  assert.equal(nine.length, 9);
  const places = nine.map(
    ({ place: { x, y } }) => `${x.toFixed(2)} ${y.toFixed(2)}`,
  );
  assert.equal(new Set(places).size, 9);
  // Now they wait for the user, so the beacon leaves them on.
  assert.ok(nine.every(({ signal }) => signal[0] === 1));
  // More are a number, and any number can wait.
  const many = await show({ count: 120, held: true });
  assert.equal(many.pieces.length, 0);
  assert.equal(many.count.signal[1], 120);
  // They make room for a question that waits in front of them.
  const beside = await show(
    { count: 1 },
    { state: "attention", said: 1, waits: [{ id: "a", column: 9, row: 2 }] },
  );
  assert.ok(beside.pieces[0].place.x < floor.width - 1);
  assert.equal((await show(null)).pieces.length, 0);
  assert.deepEqual(world.errors, []);
});

test("a question lights the way to its place, and the answer runs along it", {
  timeout: 90000,
}, async (t) => {
  const world = await openWorld({
    ...size,
    browser,
    areas: [floor],
    settings: above,
  });
  t.after(() => world.close());
  const wait = (id, column, row = 2) => ({ id, column, row });
  const show = (waits, more) =>
    world.render([{ ...floor, state: "attention", said: 1, waits, ...more }]);
  const near = (actual, expected, what) =>
    assert.ok(Math.abs(actual - expected) < 0.02, `${what}: ${actual}`);

  await show([wait("a", 7)]);
  await world.wait(2);
  const one = await lightOn(world, [
    [7, 2],
    [7, 3],
    [7, front],
    [2, 3],
    [2, front],
    [7, 0],
  ]);
  for (const { waits } of one.slice(0, 3)) assert.ok(waits > 300, text(one));
  for (const { waits } of one.slice(3)) assert.ok(waits < 10, text(one));

  // A newer one gets the light, and both keep a flag.
  await show([wait("a", 7), wait("b", 2)]);
  await world.wait(2);
  const two = await lightOn(world, [
    [2, 3],
    [2, front],
    [7, 3],
    [7, front],
  ]);
  assert.ok(two[0].waits > 300 && two[1].waits > 300, text(two));
  assert.ok(two[2].waits < 10 && two[3].waits > 60, text(two));

  // The user points at the other one in the list of what waits.
  await world.render(
    [
      {
        ...floor,
        state: "attention",
        said: 1,
        waits: [wait("a", 7), wait("b", 2)],
        called: "a",
      },
    ],
    {},
  );
  await world.wait(1.5);
  const called = await world.values(floor.id);
  assert.equal(called.waitWay[0], 7);
  near(called.waitFlag[0], height.flag + 0.1, "the flag that is called");

  // Each answer runs in the column of its question, also if a second one comes
  // before the first is over.
  await show([wait("b", 2)], { answer: { id: "a" } });
  await world.wait(0.25);
  const yes = await world.values(floor.id);
  assert.equal(yes.waitWay[0], 7);
  assert.ok(yes.waitHand[0] > 1 && yes.waitHand[1] === 0, String(yes.waitHand));
  await show([], { state: "busy", answer: { id: "b", no: true } });
  await world.wait(0.25);
  const no = await world.values(floor.id);
  assert.equal(no.waitWay[0], 2);
  assert.ok(no.waitHand[0] > 1 && no.waitHand[1] === 1, String(no.waitHand));
  await world.wait(3);
  const [left] = await lightOn(world, [[2, 3]]);
  assert.ok(left.waits < 10, text(left));

  // One that goes without an answer only takes its light along.
  await show([wait("c", 4)]);
  await world.wait(1.5);
  await show([], { state: null });
  await world.wait(0.2);
  const gone = await world.values(floor.id);
  assert.equal(gone.waitWay[0], 4);
  assert.equal(gone.waitHand[0], 0);
  await world.wait(3);
  near((await world.values(floor.id)).waitWay[3], 0, "the light");
  assert.deepEqual(world.errors, []);
});

test("a floor answers the pointer, and a crash leaves its panel upright", {
  timeout: 90000,
}, async (t) => {
  const world = await openWorld({
    ...size,
    browser,
    areas: [floor],
    settings: above,
  });
  t.after(() => world.close());
  const anchor = () => world.values(`${floor.id}-anchor`).then((v) => v.place);
  const hand = async (hand) => {
    await world.render([floor], { hand });
    await world.wait(1);
    return (await world.values(floor.id)).hand.map((n) => +n.toFixed(2));
  };
  const at = { address: "/world/floor", x: 1.5, z: -1 };
  assert.deepEqual(await hand({ ...at, pressed: false }), [1.5, -1, 1, 0]);
  assert.deepEqual(await hand({ ...at, x: -3, pressed: true }), [-3, -1, 1, 1]);
  // It lies down where it was, and comes back somewhere else.
  assert.deepEqual(await hand({}), [-3, -1, 0, 0]);
  assert.deepEqual(await hand({ ...at, pressed: false }), [1.5, -1, 1, 0]);
  await hand({});

  const before = await anchor();
  await world.render([{ ...floor, broken: true }]);
  await world.wait(2.5);
  const { broken } = await world.values(floor.id);
  assert.ok(broken > 0.99, String(broken));
  const after = await anchor();
  const { y, ...rest } = after;
  // It sinks a little, and nothing else about it changes: it does not tilt.
  assert.ok(Math.abs(y - before.y - height.pressed) < 0.02, `${before.y} ${y}`);
  for (const [name, value] of Object.entries(rest))
    assert.ok(Math.abs(value - before[name]) < 1e-4, `${name}: ${value}`);
  assert.deepEqual(world.errors, []);
});

test("tiles go back at once in every state, also while messages are on their way", {
  timeout: 90000,
}, async (t) => {
  const other = { ...floor, id: "other", address: "/world/other", x: 14 };
  const world = await openWorld({
    ...size,
    browser,
    areas: [floor, other],
    settings: above,
  });
  t.after(() => world.close());
  // The way back starts once the World has the change. Everything else that
  // moves shares its queue, and must not hold it up.
  const back = (areas, round) =>
    world.page.evaluate(
      async ([areas, address, other, round]) => {
        const { bench } = window;
        const frames = async (count) => {
          for (let i = 0; i < count; i++)
            await new Promise((resolve) => requestAnimationFrame(resolve));
        };
        const hand = { address, x: 1.5, z: -1, pressed: false };
        await bench.render(areas, { hand }, "state");
        await frames(20);
        for (let i = 0; i < 4; i++)
          bench.signal([
            { id: `${round}-${i}`, kind: "ask", from: address, to: other },
          ]);
        await frames(3);
        const start = performance.now();
        await bench.render(areas, { hand: undefined }, "state");
        return performance.now() - start;
      },
      [areas, floor.address, other.address, round],
    );
  const states = [
    { state: null },
    { state: "thinking" },
    { state: "busy", said: 1 },
    { state: "attention", said: 1, waits: [{ id: "a", column: 7, row: 2 }] },
    { state: "error" },
    { state: "done", said: 1 },
  ];
  const waited = [];
  for (const [round, state] of states.entries()) {
    const areas = [{ ...floor, ...state }, other];
    waited.push(Math.round(await back(areas, round)));
    await world.wait(1);
    const { hand } = await world.values(floor.id);
    assert.ok(Math.abs(hand[2]) < 0.01, `${state.state}: ${hand}`);
  }
  // One message alone used to take more than twenty frames.
  waited.sort((a, b) => a - b);
  assert.ok(waited[waited.length >> 1] < 150, `waited ${waited} ms`);
  assert.deepEqual(world.errors, []);
});

test("a floor builds up and goes on tiles, one from before stands at once, and none leaves anything behind", {
  timeout: 90000,
}, async (t) => {
  const owner = { id: "owner", x: -7, z: -4, width: 5, depth: 3 };
  const other = { id: "other", x: 1, z: 0, width: 5, depth: 4 };
  const world = await openWorld({
    ...size,
    browser,
    areas: [owner],
    settings: above,
  });
  t.after(() => world.close());
  const child = { ...other, connectTo: "/world/owner" };
  await world.wait(1.5);
  await world.render([owner, child]);
  await world.wait(0.3);
  const opens = await world.values(other.id);
  assert.ok(opens.appear > 0 && opens.appear < 1, String(opens.appear));
  assert.ok(opens.arrivalTimes[0] > 0);
  await world.wait(2);
  assert.equal((await world.values(other.id)).appear, 1);
  // What stands on it folds down first, and only in height.
  await world.render([owner, { ...child, folded: true }]);
  await world.wait(0.6);
  const { place } = await world.values(`${other.id}-anchor`);
  assert.ok(place.sy < 0.01, JSON.stringify(place));
  assert.equal(place.sx, 1);
  assert.equal((await world.values(other.id)).appear, 1);
  await world.render([owner]);
  await world.wait(0.2);
  const closes = await world.values(other.id);
  assert.ok(closes.appear < 1 && closes.arrivalTimes[0] < 0);
  await world.wait(2);
  assert.equal(await world.values(other.id), undefined);
  assert.equal(await world.values(`${other.id}-anchor`), undefined);

  await world.render([owner, { ...child, id: "old", restored: true }]);
  assert.equal((await world.values("old")).appear, 1);

  // Nobody got this one, so it does not close like a floor that was there.
  await world.render([owner, { ...child, id: "none", refused: true }]);
  await world.wait(0.3);
  await world.render([owner]);
  assert.equal(await world.values("none"), undefined);
  assert.equal(await world.values("none-anchor"), undefined);
  assert.deepEqual(world.errors, []);
});

test("a floor never shows for a moment what it was before", {
  timeout: 90000,
}, async (t) => {
  const world = await openWorld({ ...size, browser, areas: [floor] });
  t.after(() => world.close());
  const small = { id: "small", x: -4, z: 9, width: 5, depth: 4 };
  // How far a floor is there, as the tiles read it from the clip and its times.
  const run = async (areas, seconds) => {
    await world.render(areas);
    const seen = await world.follow("small", seconds);
    return seen.map((now) => {
      if (!now) return 0;
      const all = Math.abs(now.arrivalTimes[0]);
      return all === 0 ? 1 : all > 4096 ? 0 : now.appear;
    });
  };
  const rises = (list) => list.every((n, i) => !i || n >= list[i - 1]);
  for (const areas of [
    [floor, small],
    [floor, { ...small, width: 8 }],
  ]) {
    const seen = await run(areas, 2.6);
    assert.ok(rises(seen), seen.join(" "));
    assert.equal(seen.at(-1), 1);
  }
  const closes = await run([floor], 2.4);
  assert.ok(rises(closes.reverse()), closes.join(" "));
  assert.equal(closes[0], 0);
  assert.deepEqual(world.errors, []);
});

test("without motion a floor shows at once what it has to show", {
  timeout: 60000,
}, async (t) => {
  const world = await openWorld({
    ...size,
    browser,
    reduced: true,
    areas: [floor],
    settings: above,
  });
  t.after(() => world.close());
  const show = async (more) => {
    await world.render([{ ...floor, said: 1, ...more }]);
    return world.values(floor.id);
  };
  const failed = await show({
    state: "error",
    work: { done: 3, running: false, total: 0 },
  });
  assert.deepEqual(failed.work, [3, 3, 0, 0]);
  assert.deepEqual(failed.states, [0, 1, 0, 0]);
  assert.equal(failed.ended[0], 1);
  const [fallen] = await lightOn(world, [[3, front]]);
  assert.ok(fallen.failed > 60, text(fallen));
  const waits = [{ id: "a", column: 6, row: 2 }];
  const asked = await show({ state: "attention", waits });
  assert.deepEqual(asked.waitWay.slice(0, 3), [6, 2, floor.depth + 3]);
  assert.ok(Math.abs(asked.waitFlag[0] - height.flag) < 1e-4);
  // A flag stands on whole tiles, so none of them looks cut off.
  for (const up of [height.flag, height.flagSeen])
    assert.equal(up % tileHeight, 0);
  const answered = await show({ state: null, waits: [], answer: { id: "a" } });
  assert.equal(answered.waitFlag[0], 0);
  assert.equal(answered.waitHand[0], 0);
  assert.equal((await show({ broken: true })).broken, 1);
  assert.deepEqual(world.errors, []);
});

test("the line around a floor never crosses itself, wherever its door is", () => {
  const area = (x, z, width, depth) => ({ x, z, width, depth, elevation: 1 });
  const check = (mesh, name) => {
    const view = new DataView(mesh.bytes.buffer);
    const value = (vertex, lane) =>
      view.getFloat32(16 + 24 * vertex + 4 * lane, true);
    for (let first = 0; first < view.getUint32(8, true); first += 4) {
      const corners = [0, 1, 2, 3].map((i) => first + i);
      // What goes up and down the side of a floor is no part of this.
      if (corners.some((i) => value(i, 1) !== value(first, 1))) continue;
      const at = corners.map((i) => [value(i, 0), value(i, 2)]);
      const turn = (a, b, c) =>
        (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      // Both triangles of a piece have to turn the same way.
      const [one, two] = [turn(at[0], at[1], at[2]), turn(at[0], at[2], at[3])];
      assert.ok(one * two > 0, `${name}: ${JSON.stringify(at)}`);
    }
  };
  for (const [width, depth] of [
    [1, 1],
    [2, 1],
    [9, 6],
  ])
    check(lineMesh(bounds(area(0, 0, width, depth))), `${width} by ${depth}`);
  const from = { id: "from", ...area(0, 0, 9, 6) };
  for (let x = -14; x < 15; x++)
    for (const [z, width] of [
      [-9, 2],
      [-9, 9],
      [9, 2],
      [9, 9],
    ]) {
      const to = { id: "to", ...area(x, z, width, 4) };
      const way = wayOf({ from, to }, [from, to]);
      const name = `to ${width} by 4 at ${x}, ${z}`;
      check(lineMesh(bounds(from), bounds(to), way), name);
    }
});

/** How much light is in the picture at these `pixels`. */
async function lightAt(world, pixels) {
  await world.page.evaluate(() => window.bench.drawn());
  const picture = await world.page.screenshot();
  return world.page.evaluate(
    async ([picture, pixels]) => {
      const bitmap = await createImageBitmap(
        await (await fetch(picture)).blob(),
      );
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext(
        "2d",
      );
      ctx.drawImage(bitmap, 0, 0);
      return pixels.map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[1]);
    },
    [`data:image/png;base64,${picture.toString("base64")}`, pixels],
  );
}

test("the line around a floor is one frame, also seen from low above the ground", {
  timeout: 60000,
}, async (t) => {
  const pose = [0, 0, 0, 10, 21, 6];
  const area = { ...floor, x: -1, z: -1, depth: 3, address: "/world/floor" };
  const world = await openWorld({
    ...size,
    browser,
    reduced: true,
    areas: [area],
    settings: { pose, bloom: false },
  });
  t.after(() => world.close());
  const project = boxProjection(size.width, size.height, pose);
  const up = area.elevation ?? 0.75;
  // Beside the corner at the back: `x` and `z` are how far out from the line.
  const pixel = ([x, z]) => {
    const at = [area.x - apart - x, up + height.focus, area.z - apart - z];
    const box = project(at, [0, 0, 0]);
    return [box.x, box.y].map(Math.round);
  };
  const steps = [0.26, 0.3, 0.34, 0.38, 0.42];
  const places = [
    [0, -1],
    [-3, 0],
    [0.045, 0.045],
    ...steps.map((z) => [-3, z]),
  ];
  const dark = await lightAt(world, places.map(pixel));
  await world.render([area], { active: area.address });
  const lit = await lightAt(world, places.map(pixel));
  const seen = JSON.stringify({ dark, lit });
  // Both edges are there, and neither runs on past the other.
  assert.ok(lit[0] > 200 && lit[1] > 200, seen);
  assert.ok(lit[2] < 0.6 * lit[1], seen);
  // Its light is gone before the mesh ends, which is 0.36 out.
  const added = steps.map((_, i) => lit[3 + i] - dark[3 + i]);
  for (const more of added) assert.ok(Math.abs(more) < 6, seen);
  assert.deepEqual(world.errors, []);
});

test("the lines of the ground and of a raised floor run into the edges of its tiles", {
  timeout: 60000,
}, async (t) => {
  const pose = [0, 0, 0, 17, 24, 6];
  const area = { ...floor, x: -3, z: -3, width: 6, depth: 2, elevation: 2.5 };
  const world = await openWorld({
    ...size,
    browser,
    areas: [area],
    settings: { pose, bloom: false },
  });
  t.after(() => world.close());
  // The breath has to be there, because it must not move a line.
  await world.wait(1.5);
  const project = boxProjection(size.width, size.height, pose);
  const at = (...place) => {
    const box = project(place, [0, 0, 0]);
    return [box.x, box.y];
  };
  const mean = (list) => list.reduce((sum, n) => sum + n, 0) / list.length;
  // What lies `apart` pixels beside each of the `points`, along X.
  const beside = (points, apart) =>
    points.map(([x, y]) => [Math.round(x + apart), Math.round(y)]);
  const half = tileSize / 2;
  const lines = [];
  // Below the edges of the tiles in front, at many heights. The ground behind
  // has lines of its own, but nowhere the same.
  const front = area.z + area.depth - 0.5 + half;
  for (let i = 0; i < area.width; i++)
    for (const side of [-1, 1])
      lines.push({
        name: `edge ${side} of tile ${i}`,
        side,
        points: Array.from({ length: 24 }, (_, n) =>
          at(area.x + i + 0.5 + side * half, 0.4 + 0.06 * n, front),
        ),
      });
  // Beside the tiles of the ground in front of it, which are at different
  // places in the breath.
  for (let x = -2; x < 2; x++)
    for (const side of [-1, 1])
      lines.push({
        name: `edge ${side} of the ground at ${x}`,
        side,
        points: Array.from({ length: 24 }, (_, n) =>
          at(x + 0.5 + side * half, 0, 0.1 + 0.035 * n),
        ),
      });
  // On the edge, and then in the middle of the gap and on the face beside it.
  const near = [-2, -1, 0, 1, 2],
    far = [4, -10, -11];
  const light = await lightAt(
    world,
    lines.flatMap(({ points, side }) =>
      [...near, ...far].flatMap((apart) => beside(points, side * apart)),
    ),
  );
  for (const { name, points } of lines) {
    const next = () => mean(light.splice(0, points.length));
    const on = Math.max(...near.map(next));
    const around = far.map(next);
    assert.ok(
      on > 1.25 * Math.max(...around),
      JSON.stringify({ name, on, around }),
    );
  }
  assert.deepEqual(world.errors, []);
});

test("a floor that is carried takes the line around it along", {
  timeout: 90000,
}, async (t) => {
  const pose = [0, 0, 0, 10, 40, 12];
  const area = {
    ...floor,
    address: "/world/floor",
    x: -3,
    z: -2,
    width: 4,
    depth: 3,
    elevation: 0.75,
  };
  const world = await openWorld({
    ...size,
    browser,
    areas: [area],
    settings: { pose, bloom: false, active: area.address },
  });
  t.after(() => world.close());
  const project = boxProjection(size.width, size.height, pose);
  // On the line in the middle of each side, and a little further out. At the
  // front, that is where the tiles are seen from the side.
  const around = ({ x, z, width, depth, held }) =>
    [apart, 0.33].flatMap((out) =>
      [
        [x - out, z + depth / 2],
        [x + width + out, z + depth / 2],
        [x + width / 2, z - out],
        [x + width / 2, z + depth + out],
      ].map(([x, z]) => {
        const y = area.elevation + height.focus + (held ? lift : 0);
        const box = project([x, y, z], [0, 0, 0]);
        return [box.x, box.y].map(Math.round);
      }),
    );
  await world.wait(1.5);
  for (const change of [
    {},
    { held: true },
    { held: true, x: 1, z: -1 },
    // The hand is between two cells.
    { held: true, x: 2, z: -3, at: { x: 1.6, z: -2.7 } },
    { x: 2, z: -3 },
  ]) {
    const now = { ...area, ...change, ...change.at };
    await world.render([{ ...area, ...change }]);
    await world.wait(2);
    const light = await lightAt(world, around(now));
    const seen = `${JSON.stringify(change)}: ${light}`;
    for (const line of light.slice(0, 4)) assert.ok(line > 150, seen);
    for (const beside of light.slice(4, 7)) assert.ok(beside < 110, seen);
    if (change.x) assert.ok((await lightAt(world, around(area)))[0] < 110);
  }
  assert.deepEqual(world.errors, []);
});

test("a floor in the hand is drawn where the hand is, but never in another floor", async () => {
  const { WorldManager } = await worldManager();
  const manager = new WorldManager({ build: () => 0, grow: () => 0, fold: 0 });
  let drawn;
  const render = async (areas) => {
    drawn = areas;
    for (const { ref } of areas) ref.current ??= { attachment: { id: 1n } };
  };
  const apply = (id, type, payload) =>
    manager.apply(
      { from: { id, address: `/apps/${id}` }, message: { type, payload } },
      { address: "/world", options: {}, call: async () => ({ id }) },
      render,
    );
  const own = { width: 4, depth: 2, elevation: 0.75, color: "#75dfff" };
  await apply("still", "world.allocate", { ...own, x: 6, z: 0 });
  await apply("moved", "world.allocate", { ...own, x: 0, z: 0 });
  const drag = async (at, held = true) => {
    const cells = { x: Math.round(at.x), z: Math.round(at.z) };
    const state = await apply("moved", "area.reposition", {
      ...cells,
      held,
      at,
    });
    assert.ok(!("at" in state) && !("held" in state));
    const { x, z, at: seen } = drawn.at(-1);
    assert.deepEqual([state.x, state.z], [x, z]);
    return [x, z, seen && [seen.x, seen.z]];
  };
  assert.deepEqual(await drag({ x: 0.3, z: 0.1 }), [0, 0, [0.3, 0.1]]);
  assert.deepEqual(await drag({ x: 1.6, z: 0.2 }), [2, 0, [1.6, 0.2]]);
  // The other floor begins at 6: this one stops there and slides along it.
  assert.deepEqual(await drag({ x: 2.3, z: 0.4 }), [2, 0, [2, 0.4]]);
  assert.deepEqual(await drag({ x: 3.8, z: 0.4 }), [2, 0, [2, 0.4]]);
  // Beyond the edge of the World it stays at the last place.
  assert.deepEqual(await drag({ x: 2, z: 40 }), [2, 0, [2, 0.5]]);
  assert.deepEqual(await drag({ x: 1.6, z: 0.4 }, false), [2, 0, undefined]);
});

test("the pointer is on the tile that is drawn below it, from every side", () => {
  const { width, height } = size;
  for (const pose of [
    [0, 0, 0, 0, 89.99, 12],
    [2, 1, -3, 14, 26, 14],
    [0, 0, 0, -60, 40, 20],
  ]) {
    const project = boxProjection(width, height, pose);
    const [w, h, d] = [10, 0.5, 5];
    const { volume, ...box } = project([1, 0.5, -2], [w, h, d]);
    const rect = { ...box, area: volume };
    const flat = (x, z) => {
      // A box without a size is at one place of the picture.
      const {
        x: left,
        y: top,
        ...box
      } = project([1 + x, 0.5 + h / 2, z - 2], [0, 0, 0]);
      return { x: left + box.width / 2, y: top + box.height / 2 };
    };
    for (const [x, z] of [
      [0, 0],
      [-4.5, 2],
      [3.25, -1.75],
    ]) {
      const found = onFloor(rect, flat(x, z));
      const seen = JSON.stringify({ pose, x, z, found });
      assert.ok(Math.abs(found.x - x) < 0.02, seen);
      assert.ok(Math.abs(found.z - z) < 0.02, seen);
    }
    // Beside the floor it stays on its edge.
    assert.equal(onFloor(rect, { x: rect.x + 9999, y: 300 }).x, w / 2);
  }
});

for (const neon of [false, true])
  test(`a bar in the World is a stack of lamps${neon ? ", in neon" : ""}`, {
    timeout: 60000,
  }, async (t) => {
    const size = { width: 400, height: 500 };
    const world = await openWorld({
      ...{ ...size, browser, reduced: true },
      areas: [{ id: "a", x: -2, z: -2, width: 4, depth: 4 }],
      settings: { active: "/world/b", neon, pose: [0, 1.5, 0, 17, 24, 4.2] },
    });
    t.after(() => world.close());
    const draw = async (high) => {
      await world.page.evaluate(async (high) => {
        const { bench } = window;
        const { host, contract, grid } = bench;
        bench.scene ??= await grid.createScene(
          await host.openWorld(bench.refs.get("a").current.world),
          ...[contract, true, host],
        );
        const at = [1.5, 0, 1.5];
        await bench.scene.render([
          {
            id: "bar",
            kind: "glass",
            at,
            size: [1, high, 1],
            color: "#d6a021",
          },
        ]);
      }, high);
      await world.wait(0.3);
      return picture(world.page);
    };
    // The red light on the middle of its front, between its white edges.
    const x = 220;
    const front = (at, from, to) => {
      const edge = (low, high) => {
        const rows = Array.from({ length: high - low }, (_, n) => low + n);
        return rows.reduce((a, b) => (at(x, b)[2] > at(x, a)[2] ? b : a));
      };
      const [top, bottom] = [edge(...from), edge(...to)];
      return (part) => at(x, Math.round(top + part * (bottom - top)))[0];
    };
    const at = await draw(3);
    const red = front(at, [40, 80], [365, 400]);
    for (let n = 1; n < 12; n++) {
      const [above, seam, below] = [n - 0.5, n, n + 0.5].map((k) =>
        red(k / 12),
      );
      const light = (above + below) / 2;
      assert.ok(seam < 0.72 * light, `seam ${n}: ${[above, seam, below]}`);
    }
    // Its light lies around its foot, and does not stand in front of it.
    for (let x = 120; x < 260; x += 10) {
      const [r, , b] = at(x, 435);
      assert.ok(r - b < 40, `light on the front of the floor at ${x}`);
    }
    // A cube is no amount.
    const cube = front(await draw(0.5), [305, 345], [365, 400]);
    const middle = [0.3, 0.4, 0.5, 0.6, 0.7].map(cube);
    assert.ok(Math.min(...middle) > 0.85 * Math.max(...middle), `${middle}`);
    assert.deepEqual(world.errors, []);
  });
