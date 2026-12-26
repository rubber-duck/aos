// Runs links over the steps. A link lies on the surface of the tiles, in a gap
// between them or through the middle of one, so it only ever has to be found in
// X and Z. Its height is that of the tiles it crosses, and it climbs a step
// where two of them meet. Everything counts in units, see platforms.ts.
import type { Point } from "./layout";
import {
  inset,
  lip,
  nameSize,
  type Plan,
  shorten,
  spatialView,
  textWidth,
} from "./platforms";

const yaw = Math.tan((spatialView.yaw * Math.PI) / 180);
const sight = Math.tan((spatialView.pitch * Math.PI) / 180);

/** A place where a link can start or end. */
type Port = {
  /** In half units. */
  i: number;
  j: number;
  /** The way out: 0 right, 1 left, 2 to the viewer, 3 away. */
  way: number;
  cost: number;
  /** Where it goes from there, such as up the front of a platform. */
  beyond?: Point;
};
export type Ends = {
  source: Port[];
  target: Port[];
  /** Links that have one of these in common may share their tiles. */
  keys: readonly string[];
  /** Keep off the platforms on the way. */
  around?: boolean;
};

const steps = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const cost = {
  bend: 2.5,
  climb: 1,
  hidden: 2.5,
  cross: 4,
  shared: 0.4,
  overlap: 60,
  platform: 1.5,
};
// Bits for the ways that links pass a point.
const alongX = 1,
  alongZ = 2;
const axisOf = (way: number) => (way < 2 ? alongX : alongZ);

type Use = { keys: Set<string>; ways: number };

export class Streets {
  readonly columns: number;
  readonly rows: number;
  private level: Float64Array;
  private solid: Uint8Array;
  private owned: Uint8Array;
  private roof: Float64Array;
  private across: Float64Array;
  private along: Float64Array;
  private dim: Uint8Array;
  // Which links use a stretch of tiles or a point, by its number.
  private taken = new Map<number, Set<string>>();
  private points = new Map<number, Use>();
  private walls = new Set<number>();
  // The search for one route. Only what it has reached is cleared again.
  private best: Float64Array;
  private from: Int32Array;
  /** How often links had to lie on each other. */
  overlaps = 0;

  /** `room` is how many units of floor are free around the plan. */
  constructor(
    private plan: Plan,
    private room: { left: number; right: number; back: number; front: number },
  ) {
    const { blocks, slabs, width, depth } = plan;
    const w = width + room.left + room.right;
    const d = depth + room.back + room.front;
    this.columns = w;
    this.rows = d;
    this.level = new Float64Array(w * d);
    this.solid = new Uint8Array(w * d);
    this.owned = new Uint8Array(w * d);
    const cells = (
      { x, z }: { x: number; z: number },
      wide: number,
      deep: number,
      visit: (cell: number) => void,
    ) => {
      for (let k = z; k < z + deep; k++)
        for (let i = x; i < x + wide; i++)
          visit(i + room.left + w * (k + room.back));
    };
    for (const slab of slabs)
      cells(slab, slab.w, slab.d, (cell) => {
        this.level[cell] = Math.max(this.level[cell], slab.high);
        if (slab.kind !== "street") this.owned[cell] = 1;
      });
    this.roof = this.level.slice();
    for (const b of blocks)
      cells(b, b.w, 1, (cell) => {
        this.solid[cell] = 1;
        this.roof[cell] = b.y + b.h - lip;
      });
    // The name on the front of a tray is never crossed.
    for (const slab of slabs)
      if (slab.kind === "tray" && slab.label)
        for (let i = 0; i <= 2 * wordsOn(slab); i++)
          this.walls.add(
            this.point(
              2 * (slab.x + room.left) + i,
              2 * (slab.z + slab.d + room.back),
            ),
          );
    // The level of each half unit of tiles, or NaN where nothing can run.
    this.across = new Float64Array(2 * w * (2 * d + 1)).fill(NaN);
    this.along = new Float64Array((2 * w + 1) * 2 * d).fill(NaN);
    this.dim = new Uint8Array(this.across.length + this.along.length);
    const states = 4 * (2 * w + 1) * (2 * d + 1);
    this.best = new Float64Array(states).fill(Infinity);
    this.from = new Int32Array(states);
    const cell = (x: number, z: number) =>
      x < 0 || z < 0 || x >= w || z >= d ? -1 : x + w * z;
    const between = (a: number, b: number) =>
      a < 0 ||
      b < 0 ||
      this.solid[a] ||
      this.solid[b] ||
      this.level[a] !== this.level[b]
        ? NaN
        : this.level[a];
    for (let j = 0; j <= 2 * d; j++)
      for (let i = 0; i < 2 * w; i++) {
        const level = between(cell(i >> 1, (j - 1) >> 1), cell(i >> 1, j >> 1));
        const at = i + 2 * w * j;
        this.across[at] = level;
        if (this.covered((i + 0.5) / 2, j / 2, level)) this.dim[at] = 1;
      }
    for (let j = 0; j < 2 * d; j++)
      for (let i = 0; i <= 2 * w; i++) {
        const level = between(cell((i - 1) >> 1, j >> 1), cell(i >> 1, j >> 1));
        const at = i + (2 * w + 1) * j;
        this.along[at] = level;
        if (this.covered(i / 2, (j + 0.5) / 2, level))
          this.dim[this.across.length + at] = 1;
      }
  }
  private point(i: number, j: number) {
    return i + (2 * this.columns + 1) * j;
  }
  private place(point: number): [number, number] {
    const across = 2 * this.columns + 1;
    return [point % across, Math.floor(point / across)];
  }
  /** Whether something in front hides a point in the opening view. */
  private covered(x: number, z: number, level: number) {
    if (Number.isNaN(level)) return false;
    for (let d = 0.5; d < 12; d += 0.5) {
      const i = Math.floor(x + yaw * d),
        k = Math.floor(z + d);
      if (i >= this.columns || k >= this.rows) return false;
      if (this.roof[i + this.columns * k] > level + sight * d + 0.05)
        return true;
    }
    return false;
  }
  /** The half unit that leaves a point one way, by its number and level. */
  private stretch(i: number, j: number, way: number): [number, number] {
    const w = 2 * this.columns,
      d = 2 * this.rows;
    if (way < 2) {
      const from = way ? i - 1 : i;
      if (from < 0 || from >= w || j < 0 || j > d) return [-1, NaN];
      const at = from + w * j;
      return [at, this.across[at]];
    }
    const from = way === 3 ? j - 1 : j;
    if (from < 0 || from >= d || i < 0 || i > w) return [-1, NaN];
    const at = i + (w + 1) * from;
    return [at + this.across.length, this.along[at]];
  }

  /** Where links meet a node: its front, its sides and the edge behind it. */
  nodePorts(index: number): Port[] {
    const { x, z, w, y, h, node } = this.plan.blocks[index];
    const left = 2 * (x + this.room.left),
      back = 2 * (z + this.room.back);
    const ports: Port[] = [
      { i: left + 2 * w, j: back + 1, way: 0, cost: 0 },
      { i: left, j: back + 1, way: 1, cost: 0 },
    ];
    // Keep front and rear arrivals on the full-height part of the block.
    // On a pointed or pill-shaped end, each corner cuts away half its height.
    const cut =
      !node.hub && (node.kind === "diamond" || node.kind === "circle");
    const margin = cut ? Math.ceil(h - lip + 2 * inset) : 1;
    for (let i = left + margin; i <= left + 2 * w - margin; i++) {
      const cost = 0.2 * Math.abs(i - left - w);
      ports.push({ i, j: back + 2, way: 2, cost });
      // Behind a block a link only shows if it arrives at its top.
      const [, level] = this.stretch(i, back, 3);
      const over = Math.abs(level - y - h) <= 0.25;
      ports.push({ i, j: back, way: 3, cost: cost + (over ? 0 : 6) });
    }
    return ports;
  }
  /** Where links meet a platform: on its front beside the names, or its sides. */
  platformPorts(index: number): Port[] {
    const { x, z, w, d } = this.plan.platforms[index];
    const j = 2 * (z + d + this.room.back);
    const left = 2 * (x + this.room.left);
    const ports: Port[] = [];
    for (let i = left + 1; i < left + 2 * w; i++) {
      const [, street] = this.stretch(i, j, 2);
      if (this.walls.has(this.point(i, j)) || Number.isNaN(street)) continue;
      const beyond: Point = [
        i / 2 - this.room.left,
        street + 0.5,
        j / 2 - this.room.back,
      ];
      const cost = 0.05 * Math.abs(i - left - w);
      ports.push({ i, j, way: 2, cost, beyond });
    }
    for (let k = j - 2 * d + 1; k < j; k++)
      for (const way of [0, 1]) {
        const side = way ? left : left + 2 * w;
        const [, street] = this.stretch(side, k, way);
        if (Number.isNaN(street)) continue;
        const [x, z] = [side / 2 - this.room.left, k / 2 - this.room.back];
        // The opening view shows the right side only.
        const cost = way ? 20 : 8;
        ports.push({ i: side, j: k, way, cost, beyond: [x, street + 0.5, z] });
      }
    return ports;
  }

  private shares(use: Set<string>, keys: readonly string[]) {
    return keys.some((key) => use.has(key));
  }
  /** What it costs to pass others at a point. They may be crossed squarely. */
  private passing(
    point: number,
    last: number,
    way: number,
    keys: readonly string[],
  ) {
    const use = this.points.get(point);
    if (!use || this.shares(use.keys, keys)) return 0;
    const square = axisOf(last) === axisOf(way) && use.ways === 3 - axisOf(way);
    return square ? cost.cross : cost.overlap;
  }

  /** The cheapest way between two sets of ports, as points in units. */
  route(ends: Ends): Point[] {
    // Most ways stay near their ends. Look further only if there is none.
    const near = this.search(ends, 24);
    return near.length ? near : this.search(ends, Infinity);
  }
  private search({ source, target, keys, around }: Ends, margin: number) {
    const { best, from } = this;
    const reached: number[] = [];
    const ports = [...source, ...target];
    const across = ports.map((p) => p.i),
      along = ports.map((p) => p.j);
    const [left, right, top, bottom] = [
      Math.min(...across) - margin,
      Math.max(...across) + margin,
      Math.min(...along) - margin,
      Math.max(...along) + margin,
    ];
    const goals = new Map<number, Port>();
    let [low, high, back, front] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const port of target) {
      // The last stretch runs against the way out of the port.
      goals.set(4 * this.point(port.i, port.j) + (port.way ^ 1), port);
      low = Math.min(low, port.i);
      high = Math.max(high, port.i);
      back = Math.min(back, port.j);
      front = Math.max(front, port.j);
    }
    const guess = (i: number, j: number) =>
      cost.shared *
      (Math.max(0, low - i, i - high) + Math.max(0, back - j, j - front));
    const queue = new Queue();
    // Go on from a point. `last` is the way there, or -1 at a port.
    const go = (
      i: number,
      j: number,
      way: number,
      last: number,
      before: number,
      paid: number,
    ) => {
      const [stretch, level] = this.stretch(i, j, way);
      if (Number.isNaN(level)) return;
      const point = this.point(i, j);
      let sum = paid;
      if (last >= 0) {
        if (axisOf(last) !== axisOf(way)) sum += cost.bend;
        const [, was] = this.stretch(i, j, last ^ 1);
        if (was !== level) {
          if (this.walls.has(point)) return;
          sum += cost.climb * (1 + Math.abs(level - was));
          // The opening view does not show sides that face away from it.
          const up = level > was ? way : way ^ 1;
          if (up === 0 || up === 2) sum += 9;
        }
        sum += this.passing(point, last, way, keys);
      }
      const [di, dj] = steps[way];
      if (i + di < left || i + di > right || j + dj < top || j + dj > bottom)
        return;
      const next = 4 * this.point(i + di, j + dj) + way;
      const use = this.taken.get(stretch);
      sum += !use ? 1 : this.shares(use, keys) ? cost.shared : cost.overlap;
      if (this.dim[stretch]) sum += cost.hidden;
      if (around) {
        const x = Math.min(this.columns - 1, (way === 1 ? i - 1 : i) >> 1);
        const z = Math.min(this.rows - 1, (way === 3 ? j - 1 : j) >> 1);
        if (this.owned[x + this.columns * z]) sum += cost.platform;
      }
      if (sum >= best[next]) return;
      if (best[next] === Infinity) reached.push(next);
      best[next] = sum;
      from[next] = before;
      queue.push(sum + guess(i + di, j + dj), next);
    };
    for (const [n, port] of source.entries())
      go(port.i, port.j, port.way, -1, -2 - n, port.cost);
    let end = -1,
      total = Infinity;
    for (;;) {
      const item = queue.pop();
      if (!item || item.cost >= total) break;
      const state = item.value,
        way = state & 3;
      const [i, j] = this.place(state >> 2);
      const paid = best[state];
      if (item.cost > paid + guess(i, j) + 1e-9) continue;
      const goal = goals.get(state);
      if (goal && paid + goal.cost < total) {
        total = paid + goal.cost;
        end = state;
      }
      for (let next = 0; next < 4; next++)
        if (next !== (way ^ 1)) go(i, j, next, way, state, paid);
    }
    const states = [];
    let at = end;
    if (end >= 0) for (; at >= 0; at = from[at]) states.push(at);
    for (const state of reached) best[state] = Infinity;
    if (end < 0) return [];
    return this.claim(source[-2 - at], states.reverse(), keys, goals.get(end));
  }

  /** Takes the tiles of a route and returns its points. */
  private claim(
    start: Port,
    states: number[],
    keys: readonly string[],
    goal?: Port,
  ) {
    const path: Point[] = start.beyond ? [start.beyond] : [];
    const add = (point: number, y: number) => {
      const [i, j] = this.place(point);
      path.push([i / 2 - this.room.left, y, j / 2 - this.room.back]);
    };
    const narrow = (use: Set<string>) => {
      if (!this.shares(use, keys)) return false;
      for (const key of [...use]) if (!keys.includes(key)) use.delete(key);
      return true;
    };
    const visit = (at: number, ways: number) => {
      const use = this.points.get(at);
      if (use) {
        use.ways |= ways;
        narrow(use.keys);
      } else this.points.set(at, { keys: new Set(keys), ways });
    };
    let point = this.point(start.i, start.j),
      last = 0;
    for (const state of states) {
      const way = state & 3;
      const [i, j] = this.place(point);
      const [stretch, level] = this.stretch(i, j, way);
      add(point, level);
      const use = this.taken.get(stretch);
      if (!use) this.taken.set(stretch, new Set(keys));
      else if (!narrow(use)) this.overlaps++;
      visit(point, last | axisOf(way));
      last = axisOf(way);
      point = state >> 2;
      add(point, level);
    }
    visit(point, last);
    if (goal?.beyond) path.push(goal.beyond);
    return simplify(path);
  }
}

/** How many units the name on the front of a tray takes from its left edge. */
export function wordsOn({ label }: { label: string }) {
  return label ? textWidth(shorten(label), nameSize) + 0.4 : 0;
}

/** Drop points that repeat or lie between two others. */
function simplify(path: Point[]) {
  const result: Point[] = [];
  for (const p of path) {
    const b = result.at(-1),
      a = result.at(-2);
    if (b?.every((n, k) => n === p[k])) continue;
    if (a && b) {
      const axes = [0, 1, 2].filter((k) => a[k] !== b[k] || b[k] !== p[k]);
      const [k] = axes;
      if (axes.length === 1 && b[k] > a[k] === p[k] > b[k]) result.pop();
    }
    result.push(p);
  }
  return result;
}

/** Smallest cost first. Equal costs go by their values. */
class Queue {
  private costs: number[] = [];
  private values: number[] = [];
  private before(a: number, b: number) {
    const d = this.costs[a] - this.costs[b];
    return d < 0 || (d === 0 && this.values[a] < this.values[b]);
  }
  private swap(a: number, b: number) {
    const { costs, values } = this;
    const cost = costs[a],
      value = values[a];
    costs[a] = costs[b];
    values[a] = values[b];
    costs[b] = cost;
    values[b] = value;
  }
  push(cost: number, value: number) {
    let at = this.costs.push(cost) - 1;
    this.values.push(value);
    while (at) {
      const up = (at - 1) >> 1;
      if (!this.before(at, up)) break;
      this.swap(at, up);
      at = up;
    }
  }
  pop() {
    const { costs, values } = this;
    if (!costs.length) return;
    this.swap(0, costs.length - 1);
    const item = { cost: costs.pop() as number, value: values.pop() as number };
    for (let at = 0; ; ) {
      let down = 2 * at + 1;
      if (down >= costs.length) break;
      if (down + 1 < costs.length && this.before(down + 1, down)) down++;
      if (!this.before(down, at)) break;
      this.swap(at, down);
      at = down;
    }
    return item;
  }
}
