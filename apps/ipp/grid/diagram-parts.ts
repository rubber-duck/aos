// What a graph consists of on the floor, and which parts of it come, stay and
// go. A part has a name. One that stays is only changed in place, one that is
// new rises, and one that is gone goes back the way it came. This knows nothing
// of React or IPP.
import { blockLip, cornerRadius } from "../web/ground.mjs";
import {
  appears,
  height,
  longestWay,
  springs,
  travel,
} from "../web/language.mjs";
import type { GraphLink, NodeState } from "@ipp/graph";
import { leaving, opening, rise, settle } from "./arrival.ts";
import {
  type Block,
  blockMesh,
  layersOf,
  type MeshData,
  type Slab,
  type stepMeshes,
  symbolMesh,
  type View,
} from "./diagram-mesh.ts";
import type { linkMeshes } from "./link-mesh.ts";
import { figuredMesh } from "./models.ts";
import { cellOf } from "./solid.ts";
import type { Vec2, Vec3, Vec4 } from "./types.ts";
import { claimed } from "./work.ts";

type Spring = { frequency: number; damping: number };
/** Where a number goes, and the spring that takes it there. */
export type Sprung = { to: number } & Spring;
/** One part of a graph. What is optional depends on its kind. */
export type Part = {
  kind: "step" | "block" | "sign" | "link";
  /** What it is known by for as long as it stays. */
  name: string;
  /** Its place, from the middle of the graph. */
  home: Vec2;
  dimensions: Vec3;
  /** Each by the number of IPP that it moves, such as "lights.x". */
  numbers: Record<string, Sprung>;
  /** Its own meshes. Without them it has the one that is called `shared`. */
  meshes?: readonly MeshData[];
  shared?: string;
  make?(): MeshData;
  /** Of a step. */
  tile?: Vec2;
  low?: number;
  /** The level that it stands on. */
  below?: number;
  /** Of a block and its sign. */
  above?: number;
  figure?: Vec2;
  state?: NodeState;
  line?: Vec2;
  /** The link that it is a way of. */
  of?: string;
};
/** What comes and goes: a part, and how far below its foot a step rises from. */
type Coming = { part: Part; base?: number; made?: boolean };
/** A part that is there, and how much later than its tile it comes. */
export type Member = Coming & { late: number; id: string };
/** The clip of a group. `named` is when the names on it can come. */
type Clip = {
  seconds: number;
  room: Vec4;
  times: Vec4;
  named: number;
  leaves?: boolean;
};
/** Parts that came or go together. */
export type Group = Clip & {
  key: number;
  members: Map<string, Member>;
  ended?: boolean;
  settled?: boolean;
};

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
export function partsOf(
  view: View,
  steps: ReturnType<typeof stepMeshes>,
  wires: ReturnType<typeof linkMeshes>,
): Part[] {
  const { step, tile = 1, layer, size, slabs, blocks, links } = view;
  const [x, z] = [size[0] / 2, size[2] / 2];
  return [
    ...slabs.map(
      (slab): Part => ({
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
      }),
    ),
    ...blocks.flatMap((block): Part[] => {
      const { id, at, figure, symbol, emphasis } = block;
      // One of an older package has another front, and it is one unit deep.
      const { shape = "box" } = block;
      const [w, h, d = 1] = block.size;
      const part: Part = {
        kind: "block",
        name: `node ${id}`,
        home: [at[0] + w / 2 - x, at[2] + d / 2 - z],
        // Blocks of one shape share a mesh.
        shared: [shape, w, h, d, figure?.kind].join("-"),
        make: () =>
          block.shape
            ? blockMesh(shape, w, h, d)
            : figuredMesh([w, h, d], figure),
        dimensions: [w, h - blockLip, d],
        above: figure?.high ?? 0,
        // How large a cell of its figure is, and where that stands.
        figure: [cellOf([w, h, d]), h - blockLip],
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
      const sign: Part = {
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
    ...links.flatMap((link): Part | [] => {
      const { id, path } = link;
      const wire = wires.get(id);
      if (!wire?.data) return [];
      const { data, length, name } = wire;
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

const placed = ([x, y, z]: Vec3) => ({
  "Transform.x": { to: x, ...springs.turn },
  "Transform.y": { to: y, ...springs.turn },
  "Transform.z": { to: z, ...springs.turn },
});
/** The level of the step that another one stands on. */
const under = ({ x, z, w, d, low }: Slab, slabs: readonly Slab[]) =>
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

/** What an agent says about a block or a link. */
type Said = Partial<Pick<Block, "state" | "attention">>;
// A graph of an older package only says that a block needs attention.
const stateOf = ({ state, attention }: Said) =>
  state ?? (attention ? "attention" : undefined);
/** The light of a block or a link, see diagram-glass.ts and link-glass.ts. */
function lit({ lit = 0, hand, ...part }: Block | GraphLink) {
  const is = (name: NodeState): [to: number, spring?: Spring] =>
    stateOf(part) === name ? [claimed, appears[name]] : [0];
  const all: [path: string, to: number, spring?: Spring][] = [
    ["lights.x", hand ? 1 : 0, hand ? springs.touch : springs.turn],
    ["lights.y", lit === 1 ? 1 : 0],
    ["lights.z", lit > 0 ? 1 : 0],
    ["states.x", ...is("busy")],
    ["states.y", ...is("error")],
    ["states.z", ...is("done")],
    ["states.w", ...is("attention")],
  ];
  return Object.fromEntries(
    all.map(([path, to, spring = springs.turn]) => [path, { to, ...spring }]),
  );
}

// What an agent says about a block moves it less than what AOS has seen itself
// moves a tile. One that waits is not as high as a flag on a floor: it must not
// cover the name behind it.
const reported: Partial<Record<NodeState, Sprung>> = {
  busy: { to: claimed * height.working, ...springs.turn },
  attention: { to: claimed * height.flagSeen, ...springs.rise },
  error: { to: claimed * height.broken, ...springs.turn },
};
/** How far a block stands from its place, with the spring that takes it there. */
export function raised(block: Said & Pick<Block, "hand">): Sprung {
  const state = stateOf(block);
  const own = (state && reported[state]) ?? { to: 0, ...springs.turn };
  if (block.hand === "pressed")
    return { to: Math.min(own.to, height.pressed), ...springs.press };
  if (block.hand) return { to: own.to + height.hand, ...springs.touch };
  return own;
}
/**
 * The same for what is written on its front. If the block sinks, that stays in
 * the middle of what can still be seen.
 */
export const written = ({ to, ...spring }: Sprung) => ({
  to: to < 0 ? to / 2 : to,
  ...spring,
});

/** Outside of every graph, so that a group comes at once and not in a wave. */
const nowhere: Vec4 = [-4096, -4096, -4096, -4096];
const lasts = ({ kind, dimensions }: Part) =>
  kind === "link" ? dimensions[1] + 2 * settle : rise + settle;
const until = (parts: Part[]) =>
  Math.max(...parts.map((p) => late[p.kind] + lasts(p)));
function together(parts: Part[], back?: boolean): Clip {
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
function wave(parts: Part[], [width, , depth]: Vec3): Clip {
  const { room, times, seconds } = opening({ width, depth }, [0, depth / 2]);
  const [, ...rest] = times;
  const last = seconds - rise - settle;
  const all = last + until(parts);
  return {
    seconds: all,
    room,
    times: [all, ...rest],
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
  let groups: Group[] = [],
    serial = 0;
  function add(members: Coming[], clip: Clip) {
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
    update(parts: Part[], size: Vec3) {
      const wanted = new Map(parts.map((part) => [part.name, part]));
      const before = new Set<string>(),
        gone: Part[] = [];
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
    ended(key: number) {
      const group = groups.find((g) => g.key === key);
      if (group) group.ended = true;
    },
    over(key: number) {
      const group = groups.find((g) => g.key === key);
      if (group?.leaves) groups = groups.filter((g) => g !== group);
      else if (group) group.ended = group.settled = true;
    },
  };
}
/** How far a step is above the one that it stands on. */
const depthOf = ({ low = 0, below = 0 }: Part) => low - below;
