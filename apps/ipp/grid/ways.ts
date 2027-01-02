// Ways over the ground. Messages, the line to the owner of a floor, the light
// that opens one and the flight of the focus all take them, so the same two
// floors are always joined in the same manner.
//
// A light leaves and enters at the front of a floor, because that is the edge
// you can see: the side of a floor may be turned away, and a panel hides its
// back. Only if the ground in front is not free it takes the sides, and the back
// last. What is open at the same time gets a tile and a lane of its own.
import { longestWay, travel } from "../web/language.mjs";
import type { Shape } from "./controls.tsx";
import { doorOf } from "./door.ts";
import type { Edge, Floor, Rect, Vec2 } from "./types.ts";

/** Where a way starts or ends: a cell of an edge. */
export type End = {
  area: Floor;
  edge: Edge;
  tile: number;
  /** Where it crosses the edge, in cells from its low end. */
  offset: number;
  /** 1 if that is the high side of the tile. */
  corner: number;
};
/** See `wayOf`. */
export type Way = {
  alongZ: boolean;
  stream: boolean;
  from: number;
  to: number;
  turn: number;
  last: number;
  left: number;
  aside: number;
  right: number;
  start: End;
  end: End;
};
/** The floors that a way joins. */
export type Ends = { from: Floor; to: Floor; stream?: boolean };
/** The cells of a floor along an axis, from the low one to the high one. */
type Span = Vec2;
type Leg = { main: boolean; at: number; low: number; high: number };
type Spot = Pick<End, "tile" | "offset" | "corner">;
/** What it costs to go over a place. */
type Costly<T> = [T, number];
type Lane = { turn: number; places: Costly<Spot>[] };

const names = { z: ["back", "front"], x: ["left", "right"] } as const;
/** What an edge costs, in cells of a detour. A front is always better. */
const hidden = { front: 0, left: 1000, right: 1000, back: 2500 };
/** The same for a cell of another floor. This only happens if all are walled in. */
const through = 1e5;
/** To share a lane is worse than to go around by this much. */
const sharing = 12;

// Where an Area is along the main axis of a way, which is Z with `alongZ`, and
// across it.
const boxOf = (alongZ: boolean, { x, z, width, depth }: Rect): [Span, Span] => {
  const [along, across]: [Span, Span] = [
    [z, z + depth],
    [x, x + width],
  ];
  return alongZ ? [along, across] : [across, along];
};
// A leg runs from `low` to `high` along one axis and is `at` a place on the
// other. `main` says which one it runs along.
const legOf = (main: boolean, at: number, a: number, b: number): Leg => ({
  main,
  at,
  low: Math.min(a, b),
  high: Math.max(a, b),
});
const legsOf = ({ from, to, turn, last, left, aside, right }: Way) => [
  legOf(true, left, from, turn),
  legOf(false, turn, left, aside),
  legOf(true, aside, turn, last),
  legOf(false, last, aside, right),
  legOf(true, right, last, to),
];
/** How many cells of the `boxes` a leg runs through, and along how many. */
function crossed(boxes: [Span, Span][], { main, at, low, high }: Leg): Vec2 {
  let inside = 0,
    beside = 0;
  for (const box of boxes) {
    const [along, across] = main ? box : [box[1], box[0]];
    if (at < across[0] || at > across[1]) continue;
    const cells = Math.min(high, along[1]) - Math.max(low, along[0]);
    if (cells <= 0) continue;
    if (at === across[0] || at === across[1]) beside += cells;
    else inside += cells;
  }
  return [inside, beside];
}
/** Whether a way runs through a floor, also through one that came later. */
export const isBlocked = (way: Way, areas: readonly Rect[]) => {
  const boxes = areas.map((area) => boxOf(way.alongZ, area));
  return legsOf(way).some((leg) => crossed(boxes, leg)[0] > 0);
};

// What it costs to run beside or on top of the legs that are in use. Those that
// only cross take nothing from each other.
function shared(
  used: readonly (Leg & { stream: boolean })[],
  leg: Leg,
  stream: boolean,
) {
  let cost = 0;
  for (const other of used) {
    if (other.main !== leg.main) continue;
    const gap = other.stream || stream ? 0.9 : 0.5;
    if (Math.abs(other.at - leg.at) >= gap) continue;
    const both = Math.min(leg.high, other.high) - Math.max(leg.low, other.low);
    if (both > 0) cost += sharing + both;
  }
  return cost;
}

// The places on an edge of `size` cells where a way can leave. The tiles beside
// the door carry marks, the one closest to the receiver first.
function leaves(size: number, forward: boolean, stream: boolean): Spot[] {
  const door = doorOf(size);
  const tiles = Array.from({ length: size }, (_, i) => i).filter(
    (i) => i !== door || size === 1,
  );
  if (forward) tiles.reverse();
  return tiles.map((tile) => ({
    tile,
    offset: tile + (stream ? 0.5 : forward ? 1 : 0),
    corner: forward ? 1 : 0,
  }));
}
// And where one can arrive. A message goes to the door, on the side that it
// comes from. If others are there already it takes the next line beside them. A
// transfer comes in beside the door, so it shares nothing with messages.
function arrives(size: number, forward: boolean, stream: boolean): Spot[] {
  const door = doorOf(size);
  if (stream)
    return leaves(size, !forward, true).sort(
      (a, b) => Math.abs(a.tile - door) - Math.abs(b.tile - door),
    );
  const near = door + (forward ? 0 : 1);
  return Array.from({ length: size + 1 }, (_, offset) => ({
    tile: door,
    offset,
    corner: offset > door ? 1 : 0,
  })).sort((a, b) => Math.abs(a.offset - near) - Math.abs(b.offset - near));
}
const cheapest = <T>(list: readonly T[], costOf: (one: T) => number) => {
  let best = list[0],
    least = costOf(best);
  for (const one of list) {
    const cost = costOf(one);
    if (cost < least) [best, least] = [one, cost];
  }
  return best;
};

// How far from the door a message comes in, as a cost. The two sides of the door
// and the lines next to them are fine. Further away nobody would see that it
// went there.
const besideDoor = (steps: number) => (steps <= 2 ? steps : sharing * steps);

/**
 * The way from one Area to another. `areas` are all that must not be crossed
 * and `open` the ways in use. A `stream` runs over the middle of tiles and not
 * between them, and beside the door, so it shares nothing with messages.
 *
 * `from` and `to` are places along the main axis, which is Z with `alongZ`, and
 * `left` and `right` across it. The light changes sides at `turn`. If another
 * floor is in between it only goes to `aside`, passes it there, and goes on to
 * the right at `last`.
 */
export function wayOf(
  { from, to, stream = false }: Ends,
  areas: readonly Rect[],
  open: readonly Way[] = [],
): Way {
  const single = to.width === 1 && to.depth === 1;
  const taken = (area: Floor, edge: Edge, tile: number) =>
    open.some(({ start, end }) =>
      [start, end].some(
        (e) => e.area.id === area.id && e.edge === edge && e.tile === tile,
      ),
    );
  let best: Way | undefined,
    least = Infinity;
  for (const alongZ of [true, false]) {
    const boxes = areas.map((area) => boxOf(alongZ, area));
    const [[a0, a1], [s0, s1]] = boxOf(alongZ, from);
    const [[b0, b1], [t0, t1]] = boxOf(alongZ, to);
    const used = open.flatMap((way) =>
      legsOf(way).map((leg) => ({
        ...leg,
        main: leg.main === (way.alongZ === alongZ),
        stream: way.stream,
      })),
    );
    const rate = (...leg: Parameters<typeof legOf>) => {
      const one = legOf(...leg);
      const [inside, beside] = crossed(boxes, one);
      const cells = one.high - one.low + through * inside + beside;
      return cells + shared(used, one, stream);
    };
    // Behind the last floor every lane is free.
    const margin = 1 + open.length;
    const range = (n: 0 | 1): Vec2 => [
      Math.min(...boxes.map((box) => box[n][0])) - margin,
      Math.max(...boxes.map((box) => box[n][1])) + margin,
    ];
    const [first, final] = range(0);
    const gap = stream ? 0.5 : 1;
    for (const high of [1, 0])
      for (const far of [1, 0]) {
        const edges = names[alongZ ? "z" : "x"];
        const [edge, entry] = [edges[high], edges[far]];
        const worst = hidden[edge] + hidden[entry];
        if (worst >= least) continue;
        const a = high ? a1 : a0,
          b = far ? b1 : b0;
        // What each lane costs between an edge and there, from every place.
        const lanes = (
          side: number,
          at: number,
          near: number,
          places: Spot[],
          costOf: (place: Spot, turn: number) => number,
        ) => {
          const found: Lane[] = [];
          const [low, top] = side ? [at + near, final] : [first, at - near];
          for (let turn = low; turn <= top; turn++)
            found.push({
              turn,
              places: places.map((place) => [place, costOf(place, turn)]),
            });
          return found;
        };
        const forward = t0 + t1 > s0 + s1;
        const outs = lanes(
          high,
          a,
          gap,
          leaves(s1 - s0, forward, stream),
          ({ tile, offset }, turn) =>
            rate(true, s0 + offset, a, turn) +
            (taken(from, edge, tile) ? 10 * sharing : 0),
        );
        const arrivals = (forward: boolean) => {
          const places = arrives(t1 - t0, forward, stream);
          // A tile without a floor is entered at its corner.
          return lanes(
            far,
            b,
            single && !stream ? 0 : gap,
            places,
            ({ tile, offset }, turn) =>
              rate(true, t0 + offset, turn, b) +
              besideDoor(Math.abs(offset - places[0].offset)) +
              (stream && taken(to, entry, tile) ? 10 * sharing : 0),
          );
        };
        const nearest = (places: Costly<Spot>[], base: number, to: number) =>
          cheapest(
            places,
            ([{ offset }, cost]) => cost + Math.abs(base + offset - to),
          );
        const add = (
          cost: number,
          [out, into]: [Spot, Spot],
          turn: number,
          last: number,
          aside: number,
        ) => {
          if (cost >= least) return;
          least = cost;
          best = {
            ...{ alongZ, stream, from: a, to: b, turn, last, aside },
            left: s0 + out.offset,
            right: t0 + into.offset,
            start: { area: from, edge, ...out },
            end: { area: to, edge: entry, ...into },
          };
        };
        const ins = arrivals(forward);
        for (const { turn, places } of outs) {
          const other = ins.find((lane) => lane.turn === turn);
          if (!other) continue;
          const [out, leaving] = nearest(places, s0, (t0 + t1) / 2);
          const left = s0 + out.offset;
          const [into, entering] = nearest(other.places, t0, left);
          const right = t0 + into.offset;
          const cost =
            worst + leaving + entering + rate(false, turn, left, right);
          add(cost, [out, into], turn, turn, right);
        }
        // Without anything in between that is the shortest one.
        const plain = Math.abs(a - b) + s1 - s0 + t1 - t0 + sharing;
        const direct = Math.abs(s0 + s1 - t0 - t1) / 2 + plain;
        if (!alongZ || least < worst + direct) continue;
        const [side, end] = range(1);
        const entries = [arrivals(true), arrivals(false)];
        for (let aside = side + gap; aside <= end; aside++) {
          const leg = (lanes: Lane[], base: number) =>
            lanes.length > 0 &&
            cheapest(
              lanes.map(({ turn, places }) => {
                const [place, cost] = nearest(places, base, aside);
                const at = base + place.offset;
                return {
                  turn,
                  place,
                  cost: cost + rate(false, turn, at, aside),
                };
              }),
              ({ cost }) => cost,
            );
          const one = leg(outs, s0);
          const two = leg(entries[aside < (t0 + t1) / 2 ? 0 : 1], t0);
          if (!one || !two) continue;
          const cost =
            worst + one.cost + two.cost + rate(true, aside, one.turn, two.turn);
          add(cost + gap, [one.place, two.place], one.turn, two.turn, aside);
        }
      }
  }
  if (!best) throw Error("There is no way between two floors");
  return best;
}

/**
 * How long a way is on the ground and with both of its edges, in cells, and how
 * fast light runs on it.
 */
export function measure(way: Way) {
  const { start, end } = way;
  const ground = legsOf(way).reduce((sum, leg) => sum + leg.high - leg.low, 0);
  const [up, down] = [start.area.elevation, end.area.elevation];
  return {
    ground,
    up,
    down,
    whole: up + ground + down,
    speed: Math.max(travel, ground / longestWay),
  };
}

/** The ground that a way can light, in whole cells. */
export function groundOf(way: Way): Shape {
  const { alongZ, from, to, turn, last, left, aside, right } = way;
  const span = (...values: number[]): Vec2 => {
    const low = Math.floor(Math.min(...values)) - 2;
    return [low, Math.ceil(Math.max(...values)) + 2 - low];
  };
  const main = span(from, to, turn, last),
    side = span(left, aside, right);
  const [[x, width], [z, depth]] = alongZ ? [side, main] : [main, side];
  return { shape: "plane", at: [x, 0, z], width, depth };
}

function hash(text: string) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ (c.codePointAt(0) ?? 0), 16777619);
  return h >>> 0;
}
/** Whether two floors would stand in each other. */
export const overlap = (a: Rect, b: Rect) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.z < b.z + b.depth &&
  b.z < a.z + a.depth;
/** Whether a single tile has ground around it. */
export const isClear = (
  { x, z }: Pick<Rect, "x" | "z">,
  areas: readonly Rect[],
) =>
  areas.every(
    (a) =>
      x + 2 <= a.x ||
      x >= a.x + a.width + 1 ||
      z + 2 <= a.z ||
      z >= a.z + a.depth + 1,
  );
/**
 * The one tile of the ground that stands for an actor without a floor. It
 * depends on the name, so the same actor is always found in the same place. It
 * lies beside the back half of the floor it talks to. Further in front it would
 * be under the message line whenever that floor fills the screen.
 */
export function tileOf(
  name: string,
  near: Rect,
  areas: readonly Rect[],
): Floor {
  // The more places are taken, the further away it looks, so this ends.
  for (let n = 0; ; n++) {
    const h = hash(`${name}/${n}`);
    const wide = Math.floor(n / 16);
    const out = (h >>> 16) % (1 + wide);
    const x = h % 2 ? near.x + near.width + 1 + out : near.x - 2 - out;
    const z = near.z + ((h >>> 8) % (Math.ceil(near.depth / 2) + 2 * wide));
    if (isClear({ x, z }, areas))
      return { id: `tile/${name}`, x, z, width: 1, depth: 1, elevation: 0.5 };
  }
}
