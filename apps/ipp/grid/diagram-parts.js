// What a graph consists of on the floor, and which parts of it come, stay and
// go. A part has a name. One that stays is only changed in place, one that is
// new rises, and one that is gone goes back the way it came. This knows nothing
// of React or IPP.
import { blockLip, cornerRadius } from "../web/ground.mjs";
import { height, longestWay, springs, travel } from "../web/language.mjs";
import { leaving, opening, rise, settle } from "./arrival.js";
import { blockMesh, layersOf, symbolMesh } from "./diagram-mesh.js";
import { figuredMesh } from "./models.js";
import { claimed } from "./work.js";

// A block comes when its tile is almost in place, and the links follow.
const late = {
  step: 0,
  block: 0.75 * rise,
  sign: 0.75 * rise,
  link: 1.6 * rise,
};

/**
 * The parts of a view. Its `numbers` are what springs move: each has the value
 * that it goes `to` and the spring that takes it there.
 */
export function partsOf(view, steps, wires) {
  const { step, tile = 1, layer, size, slabs, blocks, links } = view;
  const [x, z] = [size[0] / 2, size[2] / 2];
  return [
    ...slabs.map((slab) => ({
      kind: "step",
      name: `step ${slab.id}`,
      home: [slab.x - x, slab.z - z],
      meshes: steps.get(slab.id),
      dimensions: [slab.w, slab.high - slab.low, slab.d],
      tile: [tile, layersOf(slab, layer).layer],
      numbers: {
        ...placed([slab.x, slab.low, slab.z]),
        top: { to: slab.high - slab.low, ...springs.turn },
      },
      low: slab.low,
      below: under(slab, slabs),
    })),
    ...blocks.flatMap((block) => {
      const { id, at, figure, plinth, symbol, emphasis } = block;
      // One of an older package has another front, and it is one unit deep.
      const { shape = "box" } = block;
      const [w, h, d = 1] = block.size;
      const above = figure?.high ?? plinth?.high ?? 0;
      const part = {
        kind: "block",
        name: `node ${id}`,
        home: [at[0] + w / 2 - x, at[2] + d / 2 - z],
        // Blocks of one shape share a mesh.
        shared: [
          ...[shape, w, h, d, figure?.kind, figure?.scale, plinth?.shape],
        ].join("-"),
        make: () =>
          plinth ? figuredMesh([w, h, d], block) : blockMesh(shape, w, h, d),
        dimensions: [w, h - blockLip, d],
        above,
        // How large its figure is, and where that stands.
        figure: [figure?.scale ?? 1, h - blockLip + (plinth?.high ?? 0)],
        state: stateOf(block),
        line: [
          cornerRadius(shape, h - blockLip),
          emphasis === "high" ? 1 : emphasis === "low" ? -1 : 0,
        ],
        numbers: { ...placed(at), raise: raised(block), ...lit(block) },
      };
      // Only a graph of an older package has a symbol instead of a figure.
      if (!symbol) return [part];
      const { name } = symbol;
      const sign = {
        ...part,
        kind: "sign",
        name: `sign ${id} ${name}`,
        shared: `sign-${name}`,
        make: () => symbolMesh(symbol.strokes, symbol.size),
        numbers: {
          ...part.numbers,
          ...placed(symbol.at),
          raise: written(raised(block)),
        },
      };
      return [part, sign];
    }),
    ...links.flatMap((link) => {
      const { id, path } = link;
      const { data, length, name } = wires.get(id);
      if (!data) return [];
      const lay = Math.min(longestWay, Math.max(0.2, (length * step) / travel));
      return {
        kind: "link",
        // Another way is another link. It is laid when the blocks are there.
        name: `${id} ${name}`,
        of: id,
        home: [path[0][0] - x, path[0][2] - z],
        meshes: [data],
        dimensions: [length, lay, 0],
        numbers: lit(link),
      };
    }),
  ];
}

const placed = ([x, y, z]) => ({
  "Transform.x": { to: x, ...springs.turn },
  "Transform.y": { to: y, ...springs.turn },
  "Transform.z": { to: z, ...springs.turn },
});
/** The level of the step that another one stands on. */
const under = ({ x, z, w, d, low }, slabs) =>
  Math.max(
    0,
    ...slabs
      .filter(
        (s) =>
          s.high <= low &&
          s.x <= x &&
          s.z <= z &&
          s.x + s.w >= x + w &&
          s.z + s.d >= z + d,
      )
      .map((s) => s.high),
  );

// A graph of an older package only says that a block needs attention.
const stateOf = ({ state, attention }) =>
  state ?? (attention ? "attention" : undefined);
/** The light of a block or a link, see diagram-glass.js and link-glass.js. */
function lit({ lit = 0, hand, ...part }) {
  const is = (name) => (stateOf(part) === name ? claimed : 0);
  const all = [
    ["lights.x", hand ? 1 : 0, hand ? springs.touch : springs.turn],
    ["lights.y", lit === 1 ? 1 : 0],
    ["lights.z", lit > 0 ? 1 : 0],
    ["states.x", is("busy")],
    ["states.y", is("error")],
    ["states.z", is("done")],
    ["states.w", is("attention")],
  ];
  return Object.fromEntries(
    all.map(([path, to, spring = springs.turn]) => [path, { to, ...spring }]),
  );
}

// What an agent says about a block moves it less than what AOS has seen itself
// moves a tile. One that waits is not as high as a flag on a floor: it must not
// cover the name behind it.
const reported = {
  busy: { to: claimed * height.working, ...springs.turn },
  attention: { to: claimed * height.flagSeen, ...springs.rise },
  error: { to: claimed * height.broken, ...springs.turn },
};
/** How far a block stands from its place, with the spring that takes it there. */
export function raised(block) {
  const own = reported[stateOf(block)] ?? { to: 0, ...springs.turn };
  if (block.hand === "pressed")
    return { to: Math.min(own.to, height.pressed), ...springs.press };
  if (block.hand) return { to: own.to + height.hand, ...springs.touch };
  return own;
}
/**
 * The same for what is written on its front. If the block sinks, that stays in
 * the middle of what can still be seen.
 */
export const written = ({ to, ...spring }) => ({
  to: to < 0 ? to / 2 : to,
  ...spring,
});

/** Outside of every graph, so that a group comes at once and not in a wave. */
const nowhere = [-4096, -4096, -4096, -4096];
const lasts = ({ kind, dimensions }) =>
  kind === "link" ? dimensions[1] + 2 * settle : rise + settle;
const until = (parts) => Math.max(...parts.map((p) => late[p.kind] + lasts(p)));
function together(parts, back) {
  const first = Math.min(...parts.map((p) => late[p.kind]));
  const all = until(parts) - first;
  return {
    seconds: back ? all / leaving : all,
    room: nowhere,
    times: [back ? -all : all, -first, 0, 0],
    named: late.block + 0.9 * rise - first,
  };
}
/** The first time the graph comes in one wave, like the floor below it. */
function wave(parts, [width, , depth]) {
  const { room, times, seconds } = opening({ width, depth }, [0, depth / 2]);
  const last = seconds - rise - settle;
  const all = last + until(parts);
  return {
    seconds: all,
    room,
    times: [all, ...times.slice(1)],
    named: last + late.block + 0.9 * rise,
  };
}

/**
 * Remembers which parts there are. `update` takes the parts of a view and gives
 * the groups that came or go together. Asked twice, it says the same. A group
 * has a clip that moves it. When that has `ended`, its parts are where it took
 * them. When it is `over` it goes, and with it a group that `leaves`.
 */
export function createCast() {
  let groups = [],
    serial = 0;
  function add(members, clip) {
    const key = ++serial;
    const named = members.map((m) => ({
      ...m,
      late: late[m.part.kind],
      id: `${m.part.of ?? m.part.name} ${key}`,
    }));
    groups.push({
      ...clip,
      key,
      members: new Map(named.map((m) => [m.part.name, m])),
    });
  }
  return {
    update(parts, size) {
      const wanted = new Map(parts.map((part) => [part.name, part]));
      const before = new Set(),
        gone = [];
      for (const { leaves, ended, members } of groups) {
        if (leaves) continue;
        for (const [name, member] of members) {
          const part = wanted.get(name);
          before.add(member.part.of ?? name);
          wanted.delete(name);
          if (part) member.part = part;
          else {
            members.delete(name);
            // What was still on its way is not worth a farewell.
            if (ended) gone.push(member.part);
          }
        }
      }
      groups = groups.filter(({ members }) => members.size);
      const all = !groups.some((g) => !g.leaves);
      if (gone.length)
        add(
          // A step goes back into the one below, or into the floor with all.
          gone.map((part) => ({ part, base: all ? part.low : depthOf(part) })),
          { leaves: true, ...together(gone, true) },
        );
      const fresh = [...wanted.values()];
      if (fresh.length)
        add(
          fresh.map((part) => ({
            part,
            base: before.size ? depthOf(part) : part.low,
            // One that only takes another way is nothing new.
            made: !before.has(part.of ?? part.name),
          })),
          before.size ? together(fresh) : wave(fresh, size),
        );
      return groups;
    },
    ended(key) {
      const group = groups.find((g) => g.key === key);
      if (group) group.ended = true;
    },
    over(key) {
      const group = groups.find((g) => g.key === key);
      if (group?.leaves) groups = groups.filter((g) => g !== group);
      else if (group) group.ended = group.settled = true;
    },
  };
}
/** How far a step is above the one that it stands on. */
const depthOf = ({ low, below }) => low - below;
