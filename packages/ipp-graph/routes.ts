// Runs links over the steps. A link lies on the surface of the tiles, in a gap
// between them or through the middle of one, so it only ever has to be found in
// X and Z. Its height is that of the tiles it crosses, and it climbs a step
// where two of them meet. Where it would only go down to come up again it keeps
// its height, and runs straight through the air. Everything counts in units, see
// platforms.ts.
import type { Point } from "./layout";
import { corners, cover, meets, namesOf, views } from "./names";
import {
  bodyHeight,
  linkReach,
  type Plan,
  shorten,
  solids,
  spatialView,
  textWidth,
  trayName,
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
/** The stretches for links that never go below a height. */
type Ways = {
  /** How high each of them runs, or NaN where nothing can run. */
  tiles: Float64Array;
  /** Which of them the opening view does not show. */
  dim: Uint8Array;
};

export class Streets {
  readonly columns: number;
  readonly rows: number;
  private level: Float64Array;
  private solid: Uint8Array;
  private owned: Uint8Array;
  private roof: Float64Array;
  // Points are numbered row by row. Two stretches start at each: the half unit
  // to its right has the number of the point, and the one towards the viewer
  // comes `points` later. This has them by the height that links keep.
  private ways = new Map<number, Ways>();
  /** Where a link at a height would hide a name, by that height. */
  private hiding = new Map<number, Uint8Array>();
  // For each way out of a point: how much further the number of the stretch
  // is, and that of the next point.
  private out: readonly number[];
  private step: readonly number[];
  // Which links use a stretch of tiles or a point, by its number.
  private taken: (Set<string> | undefined)[] = [];
  /** How high they run there. */
  private heights: number[] = [];
  private points = new Map<number, Use>();
  /** How many stretches the links with a key have. */
  private lengths = new Map<string, number>();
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
      cells(b, b.w, b.d, (cell) => {
        this.solid[cell] = 1;
      });
    for (const b of blocks)
      for (const { x, w, near, far, top } of solids(b.node)) {
        const [left, right] = [Math.floor(b.x + x), Math.ceil(b.x + x + w)];
        const front = b.z + b.d;
        const [back, end] = [Math.floor(front - far), Math.ceil(front - near)];
        cells({ x: left, z: back }, right - left, end - back, (cell) => {
          this.roof[cell] = b.y + top;
        });
      }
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
    const across = 2 * w + 1;
    const points = across * (2 * d + 1);
    this.out = [0, -1, points, points - across];
    this.step = [1, -1, across, -across];
    this.best = new Float64Array(4 * points).fill(Infinity);
    this.from = new Int32Array(4 * points);
  }
  /** What links can use that never go below the height `low`. */
  private above(low: number): Ways {
    const known = this.ways.get(low);
    if (known) return known;
    const { columns: w, rows: d, level, solid } = this;
    const points = this.out[2];
    const tiles = new Float64Array(2 * points).fill(NaN);
    const dim = new Uint8Array(2 * points);
    const hiding = this.hidingAt(low);
    const cell = (x: number, z: number) =>
      x < 0 || z < 0 || x >= w || z >= d ? -1 : x + w * z;
    const set = (at: number, a: number, b: number, x: number, z: number) => {
      if (a < 0 || b < 0 || solid[a] || solid[b]) return;
      const high = Math.max(level[a], level[b]);
      // Along the edge of a step only a half of it would lie on something.
      if (level[a] !== level[b] && high >= low) return;
      if (high < low && hiding[at]) return;
      tiles[at] = Math.max(high, low);
      if (this.covered(x, z, tiles[at])) dim[at] = 1;
    };
    for (let j = 0; j <= 2 * d; j++)
      for (let i = 0; i < 2 * w; i++) {
        const [a, b] = [cell(i >> 1, (j - 1) >> 1), cell(i >> 1, j >> 1)];
        set(this.point(i, j), a, b, (i + 0.5) / 2, j / 2);
      }
    for (let j = 0; j < 2 * d; j++)
      for (let i = 0; i <= 2 * w; i++) {
        const [a, b] = [cell((i - 1) >> 1, j >> 1), cell(i >> 1, j >> 1)];
        set(points + this.point(i, j), a, b, i / 2, (j + 0.5) / 2);
      }
    const ways = { tiles, dim };
    this.ways.set(low, ways);
    return ways;
  }
  /** Which stretches are in front of a name if they run at a height. */
  private hidingAt(y: number) {
    const known = this.hiding.get(y);
    if (known) return known;
    const { left, back } = this.room;
    const points = this.out[2];
    const hiding = new Uint8Array(2 * points);
    const { trays, nodes } = namesOf(this.plan);
    for (const view of views)
      for (const name of [...trays, ...nodes]) {
        const [x, low, z] = corners(name)[0];
        const text = cover(view, corners(name), linkReach);
        // A link in front of it is as much closer as it is higher.
        const near = z + Math.max(0, (y - low) / view.up) + 1;
        const right = x + text[2] - text[0] + view.across * (near - z) + 1;
        const first = Math.max(-2 * left, Math.floor(2 * x) - 2);
        const last = Math.min(2 * (this.columns - left), 2 * right);
        for (let j = Math.floor(2 * z); j <= 2 * near; j++)
          for (let i = first; i <= last; i++) {
            const at = this.point(i + 2 * left, j + 2 * back);
            // The floor ends before the space that is in front of the name.
            if (at >= points) break;
            const from: Point = [i / 2, y, j / 2];
            for (const [k, to] of [
              [0, [(i + 1) / 2, y, j / 2]],
              [points, [i / 2, y, (j + 1) / 2]],
            ] as [number, Point][])
              if (to[2] > z && meets(text, cover(view, [from, to])))
                hiding[at + k] = 1;
          }
      }
    this.hiding.set(y, hiding);
    return hiding;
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
  /** The height of the half unit that leaves a point one way. */
  private leaving(i: number, j: number, way: number, low: number) {
    return this.above(low).tiles[this.point(i, j) + this.out[way]] ?? NaN;
  }

  /**
   * Where links meet a node: its front, its sides and the edge behind it. They
   * do not go below the height `low`.
   */
  nodePorts(index: number, low: number): Port[] {
    const { x, z, w, d, y, node } = this.plan.blocks[index];
    const h = bodyHeight(node);
    const left = 2 * (x + this.room.left),
      back = 2 * (z + this.room.back);
    const ports: Port[] = [];
    // The middle of a side is best. On the left it is the end at the front: the
    // opening view does not show that side, and the block hides what is near it.
    for (let n = 1; n < 2 * d; n++)
      ports.push(
        { i: left + 2 * w, j: back + n, way: 0, cost: 0.2 * Math.abs(n - d) },
        { i: left, j: back + n, way: 1, cost: 0.3 * (2 * d - 1 - n) },
      );
    for (let n = 1; n < 2 * w; n++) {
      const cost = 0.2 * Math.abs(n - w);
      ports.push({ i: left + n, j: back + 2 * d, way: 2, cost });
      // Behind a block a link only shows if it arrives at its top.
      const level = this.leaving(left + n, back, 3, low);
      const over = level - y - h >= -0.25;
      ports.push({ i: left + n, j: back, way: 3, cost: cost + (over ? 1 : 6) });
    }
    return ports;
  }
  /** Where links meet a platform: on its front beside the names, or its sides. */
  platformPorts(index: number, low: number): Port[] {
    const { x, z, w, d } = this.plan.platforms[index];
    const j = 2 * (z + d + this.room.back);
    const left = 2 * (x + this.room.left);
    const ports: Port[] = [];
    for (let i = left + 1; i < left + 2 * w; i++) {
      const street = this.leaving(i, j, 2, low);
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
        const street = this.leaving(side, k, way, low);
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

  /**
   * The cheapest way between the ports that `ends` gives for the lowest height
   * of the link, as points in units. `low` is that of its lower end.
   */
  route(ends: (low: number) => Ends, low: number): Point[] {
    // Most ways stay near their ends. Look further only if there is none. If
    // names are in the way everywhere, it goes down to the tiles after all.
    for (const height of new Set([low, 0]))
      for (const margin of [24, Infinity]) {
        const path = this.search(ends(height), margin, height);
        if (path.length) return path;
      }
    return [];
  }
  private search(
    { source, target, keys, around }: Ends,
    margin: number,
    height: number,
  ) {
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
    const { taken, heights, out, step } = this;
    const { tiles, dim } = this.above(height);
    const wide = step[2];
    // A bound for the rest of the way, which decides how far the search spreads.
    // Only the stretches that links with the same end have can be cheap.
    let shared = 0;
    for (const key of keys) shared += this.lengths.get(key) ?? 0;
    const save = 1 - cost.shared;
    const guess = (i: number, j: number, way: number) => {
      const x = Math.max(0, low - i, i - high),
        z = Math.max(0, back - j, j - front);
      const far = x + z;
      return (
        far - save * Math.min(far, shared) + ((way < 2 ? z : x) ? cost.bend : 0)
      );
    };
    const queue = new Queue();
    // Go on from a point. `last` is the way there, or -1 at a port.
    const go = (
      point: number,
      way: number,
      last: number,
      before: number,
      paid: number,
    ) => {
      const stretch = point + out[way];
      const level = tiles[stretch];
      // Also outside of the floor, where there is no number.
      if (!(level >= 0)) return;
      const to = point + step[way];
      const i = to % wide,
        j = (to - i) / wide;
      if (i < left || i > right || j < top || j > bottom) return;
      let sum = paid;
      if (last >= 0) {
        if (axisOf(last) !== axisOf(way)) sum += cost.bend;
        const was = tiles[point + out[last ^ 1]];
        if (was !== level) {
          if (this.walls.has(point)) return;
          sum += cost.climb * (1 + Math.abs(level - was));
          // The opening view does not show sides that face away from it.
          const up = level > was ? way : way ^ 1;
          if (up === 0 || up === 2) sum += 9;
        }
        sum += this.passing(point, last, way, keys);
      }
      const next = 4 * to + way;
      const use = taken[stretch];
      if (!use) sum += 1;
      else if (!this.shares(use, keys)) sum += cost.overlap;
      else sum += heights[stretch] === level ? cost.shared : 1;
      if (dim[stretch]) sum += cost.hidden;
      if (around) {
        // The tile to the right of the stretch or in front of it.
        const x = Math.min(this.columns - 1, (way ? i : i - 1) >> 1);
        const z = Math.min(this.rows - 1, (way === 2 ? j - 1 : j) >> 1);
        if (this.owned[x + this.columns * z]) sum += cost.platform;
      }
      if (sum >= best[next]) return;
      if (best[next] === Infinity) reached.push(next);
      best[next] = sum;
      from[next] = before;
      queue.push(sum + guess(i, j, way), next);
    };
    for (const [n, { i, j, way, cost }] of source.entries())
      go(this.point(i, j), way, -1, -2 - n, cost);
    let end = -1,
      total = Infinity;
    while (queue.next() && queue.cost < total) {
      const state = queue.value,
        way = state & 3,
        point = state >> 2;
      const paid = best[state];
      const i = point % wide;
      if (queue.cost > paid + guess(i, (point - i) / wide, way) + 1e-9)
        continue;
      const goal = goals.get(state);
      if (goal && paid + goal.cost < total) {
        total = paid + goal.cost;
        end = state;
      }
      for (let next = 0; next < 4; next++)
        if (next !== (way ^ 1)) go(point, next, way, state, paid);
    }
    const states = [];
    let at = end;
    if (end >= 0) for (; at >= 0; at = from[at]) states.push(at);
    for (const state of reached) best[state] = Infinity;
    if (end < 0) return [];
    states.reverse();
    const start = source[-2 - at];
    const levels = this.profile(start, states, height);
    return this.claim(start, states, levels, keys, goals.get(end));
  }

  /** How high a link runs on each of its stretches. */
  private profile({ i, j }: Port, states: number[], low: number) {
    const { tiles } = this.above(low);
    let point = this.point(i, j);
    const stretches = states.map((state) => {
      const stretch = point + this.out[state & 3];
      point = state >> 2;
      return stretch;
    });
    const levels = stretches.map((stretch) => tiles[stretch]);
    // Between two high places it stays as high as the lower one of them.
    const highest = (all: number[]) => {
      let most = 0;
      return all.map((level) => {
        most = Math.max(most, level);
        return most;
      });
    };
    const before = highest(levels),
      after = highest([...levels].reverse()).reverse();
    const full = levels.map((_, n) => Math.min(before[n], after[n]));
    for (let n = 0; n < levels.length; n++) {
      if (full[n] === levels[n]) continue;
      let end = n;
      while (full[end] > levels[end]) end++;
      const over = stretches
        .slice(n, end)
        .some((stretch, k) => this.hidingAt(full[n + k])[stretch]);
      if (!over) for (let k = n; k < end; k++) levels[k] = full[k];
      n = end;
    }
    return levels;
  }

  /** Takes a way from before again, if it is still open. */
  keep(path: Point[], keys: readonly string[], low: number) {
    const [first] = path;
    let point = this.point(
      2 * (first[0] + this.room.left),
      2 * (first[2] + this.room.back),
    );
    const [i, j] = this.place(point);
    const start = { i, j, way: 0, cost: 0 };
    const states: number[] = [],
      heights: number[] = [];
    for (const [n, to] of path.slice(1).entries()) {
      const [x, z] = [to[0] - path[n][0], to[2] - path[n][2]];
      const way = x ? (x > 0 ? 0 : 1) : z > 0 ? 2 : 3;
      for (let left = 2 * Math.abs(x || z); left > 0; left--) {
        const stretch = point + this.out[way];
        const use = this.taken[stretch];
        if (use && !this.shares(use, keys)) return false;
        point += this.step[way];
        states.push(4 * point + way);
        heights.push(to[1]);
      }
    }
    if (!states.length) return false;
    const open = [low, 0].some((height) =>
      this.profile(start, states, height).every((y, n) => y === heights[n]),
    );
    if (open) this.claim(start, states, heights, keys);
    return open;
  }

  /** Takes the tiles of a route and returns its points. */
  private claim(
    start: Port,
    states: number[],
    heights: number[],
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
    for (const [n, state] of states.entries()) {
      const way = state & 3;
      const stretch = point + this.out[way];
      const level = heights[n];
      add(point, level);
      const use = this.taken[stretch];
      for (const key of keys)
        this.lengths.set(key, (this.lengths.get(key) ?? 0) + 1);
      if (!use) {
        this.taken[stretch] = new Set(keys);
        this.heights[stretch] = level;
      } else if (!narrow(use)) this.overlaps++;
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
  // The name begins a little to the right, see draw.ts, and a link has a width.
  return label ? 0.35 + textWidth(shorten(label), trayName) + linkReach : 0;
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
  /** The one that `next` took out. */
  cost = 0;
  value = 0;

  push(cost: number, value: number) {
    const { costs, values } = this;
    let at = costs.length;
    while (at) {
      const up = (at - 1) >> 1;
      if (cost > costs[up] || (cost === costs[up] && value >= values[up]))
        break;
      costs[at] = costs[up];
      values[at] = values[up];
      at = up;
    }
    costs[at] = cost;
    values[at] = value;
  }
  next() {
    const { costs, values } = this;
    const cost = costs.pop(),
      value = values.pop();
    if (cost === undefined || value === undefined) return false;
    const count = costs.length;
    if (!count) {
      this.cost = cost;
      this.value = value;
      return true;
    }
    this.cost = costs[0];
    this.value = values[0];
    // The last one goes down from the top to its place.
    let at = 0;
    for (;;) {
      let down = 2 * at + 1;
      if (down >= count) break;
      const other = down + 1;
      if (
        other < count &&
        (costs[other] < costs[down] ||
          (costs[other] === costs[down] && values[other] < values[down]))
      )
        down = other;
      if (costs[down] > cost || (costs[down] === cost && values[down] >= value))
        break;
      costs[at] = costs[down];
      values[at] = values[down];
      at = down;
    }
    costs[at] = cost;
    values[at] = value;
    return true;
  }
}
