// What the figures on the blocks of a graph are built of. A figure is one clear
// idea in as few pure shapes as it takes: outlines with a thickness, and round
// bodies. All strokes are equally strong, all gaps are the same, everything
// stands upright, and one part is light.
//
// X is right, Y is up and Z points to the viewer. A figure is up to ten cells
// wide, seven high and eight deep. X and Z count from the middle of the block,
// and Y from its top.
//
// Lines are only where a shape has an edge, and around what is round, see
// diagram-glass.js. For that each face knows how far every point of it is from
// the nearest edge, and a round one also which way it looks. The color lanes hold
// that, how much light the face takes and what it is. The last two also say how
// it moves while its node works, see motion.js.
import { faceLanes, faces, Mesh } from "./diagram-mesh.js";
import { moves, packed } from "./motion.js";
import { glsl } from "./shade.js";
import { triangulate } from "./triangulate.js";

/** How large a cell is on a block, so that a figure does not reach its edge. */
export const cellOf = ([w, , d]) => Math.min(w, 1.25 * d) / 12;
/** The gap between two parts, in cells. */
export const gap = 0.5;
/** Further away from an edge than this, all of a face looks the same. */
const margin = 0.12;
/** The largest corner, in degrees, that belongs to a curve and has no edge. */
const smooth = 20;
/** How far a curve turns from one point to the next. */
const step = 9;

const sub = (a, b) => a.map((n, k) => n - b[k]);
const dot = (a, b) => a.reduce((sum, n, k) => sum + n * b[k], 0);
const long = (a) => Math.hypot(...a);
const unit = (a) => a.map((n) => n / (long(a) || 1));
const mixed = (a, b, t) => a.map((n, k) => n + t * (b[k] - n));
const cross = ([a, b, c], [x, y, z]) => [
  b * z - c * y,
  c * x - a * z,
  a * y - b * x,
];
const radians = (degrees) => (degrees * Math.PI) / 180;
/** From one direction to the next, positive to the left. */
const turnOf = (a, b) => Math.atan2(a[0] * b[1] - a[1] * b[0], dot(a, b));
const areaOf = (points) =>
  points.reduce((sum, [x, y], i) => {
    const [r, t] = points[(i + 1) % points.length];
    return sum + (x * t - r * y) / 2;
  }, 0);
/** The same outline counterclockwise, or clockwise as a hole has to be. */
const wound = (points, hole = false) =>
  areaOf(points) > 0 === !hole ? points : points.toReversed();
const distinct = (points, closed = true) =>
  points.filter((p, i) => {
    const before = i || closed ? points.at(i - 1) : undefined;
    return !before || long(sub(p, before)) > 1e-4;
  });

/** The corners of an outline whose edges have moved to the left by `by`. */
function moved(points, by) {
  const count = points.length;
  const ways = points.map((p, i) => unit(sub(points[(i + 1) % count], p)));
  return points.map(([x, y], i) => {
    const [a, b] = [ways[(i + count - 1) % count], ways[i]];
    const turn = a[0] * b[1] - a[1] * b[0];
    if (Math.abs(turn) < 1e-6) return [x - by * a[1], y + by * a[0]];
    return [x + (by * (b[0] - a[0])) / turn, y + (by * (b[1] - a[1])) / turn];
  });
}

/**
 * How far two edges that face each other are apart where they are closest. They
 * can be of one outline that is narrow there, or of two.
 */
function between(loops) {
  const edges = loops.flatMap((loop) =>
    loop.map((a, i) => {
      const b = loop[(i + 1) % loop.length];
      return { loop, a, b, way: unit(sub(b, a)) };
    }),
  );
  let least = Infinity;
  for (const { loop, a, b, way } of edges)
    for (const other of edges) {
      const facing = dot(way, other.way) < (loop === other.loop ? -0.5 : 0.99);
      if (!facing) continue;
      for (const p of [other.a, other.b]) {
        const [x, y] = sub(p, a);
        // Everything that is filled is to the left of an edge.
        if (p === a || p === b || way[0] * y - way[1] * x <= 0) continue;
        const t = Math.max(0, Math.min(dot([x, y], way), long(sub(b, a))));
        least = Math.min(least, Math.hypot(x - t * way[0], y - t * way[1]));
      }
    }
  return least;
}
/** How far its edges can move in until the first of them is gone. */
function room(points) {
  const inner = moved(points, 1e-3);
  return Math.min(
    ...points.map((p, i) => {
      const j = (i + 1) % points.length;
      const way = sub(points[j], p);
      const lost = (long(way) - dot(sub(inner[j], inner[i]), unit(way))) / 1e-3;
      return lost > 1e-3 ? long(way) / lost : Infinity;
    }),
  );
}

// Outlines. Each is a list of corners in either direction.

/** A rectangle from its lower left corner to its upper right one. */
export const rect = (x, y, r, t) => [
  [x, y],
  [r, y],
  [r, t],
  [x, t],
];
/**
 * The same corners, but round. `radius` is for all that have no own one, which
 * is what follows X and Y. A `line` has two ends that stay as they are.
 */
export function soft(corners, radius = 0, line = false) {
  const count = corners.length;
  const points = corners.flatMap(([x, y, own = radius], i) => {
    const p = [x, y];
    if (!own || (line && (i === 0 || i === count - 1))) return [p];
    const a = unit(sub(p, corners.at(i - 1).slice(0, 2)));
    const b = unit(sub(corners[(i + 1) % count].slice(0, 2), p));
    const turn = turnOf(a, b);
    if (Math.abs(turn) < 1e-6) return [p];
    const side = Math.sign(turn);
    const back = own * Math.tan(Math.abs(turn) / 2);
    const start = [x - back * a[0], y - back * a[1]];
    const middle = [start[0] - side * own * a[1], start[1] + side * own * a[0]];
    const [u, v] = sub(start, middle);
    const parts = Math.ceil(Math.abs(turn) / radians(step));
    return Array.from({ length: parts + 1 }, (_, n) => {
      const at = (turn * n) / parts;
      return [
        middle[0] + u * Math.cos(at) - v * Math.sin(at),
        middle[1] + u * Math.sin(at) + v * Math.cos(at),
      ];
    });
  });
  return distinct(points, !line);
}
/** A rectangle with round corners. */
export const panel = (x, y, r, t, radius) => soft(rect(x, y, r, t), radius);
/** A rectangle whose shorter sides are half circles. */
export const pill = (x, y, r, t) =>
  panel(x, y, r, t, Math.min(r - x, t - y) / 2);
/** Points along a circle, from one angle in degrees to another. */
export function arc(x, y, r, from = 0, to = 360) {
  const parts = Math.ceil(Math.abs(to - from) / step);
  return Array.from({ length: parts + 1 }, (_, i) => {
    const at = radians(from + ((to - from) * i) / parts);
    return [x + r * Math.cos(at), y + r * Math.sin(at)];
  });
}
export const circle = (x, y, r) => arc(x, y, r).slice(1);
/** The same outline on the other side of a line up through `about`. */
export const mirrored = (outline, about = 0) =>
  outline.map(([x, y]) => [2 * about - x, y]);
/** A line with a width as an outline. Its ends are cut across, or round. */
export function stroke(path, width, round = false) {
  const half = width / 2;
  const last = path.length - 1;
  const ways = path.slice(1).map((p, i) => unit(sub(p, path[i])));
  const side = (by) =>
    path.map(([x, y], i) => {
      const [a, b] = [ways[Math.max(0, i - 1)], ways[Math.min(last - 1, i)]];
      const turn = a[0] * b[1] - a[1] * b[0];
      if (i === 0 || i === last || Math.abs(turn) < 1e-6)
        return [x - by * a[1], y + by * a[0]];
      return [x + (by * (b[0] - a[0])) / turn, y + (by * (b[1] - a[1])) / turn];
    });
  const [right, left] = [side(-half), side(half).reverse()];
  if (!round) return [...right, ...left];
  const cap = ([x, y], way) => {
    const at = (Math.atan2(way[1], way[0]) * 180) / Math.PI;
    return arc(x, y, half, at - 90, at + 90);
  };
  const back = ways[0].map((n) => -n);
  return distinct([
    ...right,
    ...cap(path[last], ways.at(-1)),
    ...left,
    ...cap(path[0], back),
  ]);
}

// Which way a round face looks, and how far its edge is, share one lane.
const lane = (n) => Math.round(255 * (0.5 + 0.5 * n));
/** Which way it looks as a point on a square: the lower half is folded out. */
function folded([x, y, z]) {
  const all = Math.abs(x) + Math.abs(y) + Math.abs(z);
  const [u, v] = [x / all, z / all];
  return y >= 0
    ? [u, v]
    : [
        (1 - Math.abs(v)) * (u < 0 ? -1 : 1),
        (1 - Math.abs(u)) * (v < 0 ? -1 : 1),
      ];
}
/** For the vertex shader: the distance to the edge, and which way it looks. */
export const shellGlsl = `
float shellAway(float lane) { return floor(lane*64.)*${glsl(margin / 63)}; }
vec3 shellNormal(float lane) {
  float code=floor(fract(lane*64.)*65536.+.5);
  vec2 f=vec2(floor(code/256.),mod(code,256.))/127.5-1.;
  vec3 n=vec3(f.x,1.-abs(f.x)-abs(f.y),f.y);
  if(n.y<0.) n.xz=(1.-abs(n.zx))*vec2(n.x<0.?-1.:1.,n.z<0.?-1.:1.);
  return normalize(n);
}
`;

export class Solid extends Mesh {
  /** The middle of the foot of the figure, and the size of a cell. */
  at = [0, 0, 0];
  scale = 1;
  #motion = packed(moves.still);
  /** From 0 to 1 for a part that is light, and undefined for glass. */
  #level = undefined;
  #dim = 1;

  /**
   * What `make` adds moves like this while the node is at work. `at` is a place
   * that the motion needs, and `by` its phase or its measure.
   */
  moving(way, { at, by } = {}, make) {
    const before = this.#motion;
    this.#motion = packed(way, at, by);
    make();
    this.#motion = before;
  }
  /** What `make` adds is light, and `level` says how bright it is. */
  light(make, level = 1) {
    const before = this.#level;
    this.#level = level;
    make();
    this.#level = before;
  }
  /** What `make` adds takes only this part of the light, like a dark screen. */
  dim(make, by = 0.35) {
    const before = this.#dim;
    this.#dim = by;
    make();
    this.#dim = before;
  }

  /**
   * Most light comes from above, and some from the front and the right. Each side
   * has a bright upper lip and goes dark towards its foot, like a tile.
   */
  #tone(normal, lip) {
    const above = Math.max(0, normal[1]);
    const side =
      0.2 + 0.32 * Math.max(0, normal[2]) + 0.16 * Math.max(0, normal[0]);
    return (
      this.#dim *
      (this.#level === undefined
        ? above + (1 - above) * side * (0.2 + 0.8 * lip)
        : this.#level * (above + (1 - above) * (0.45 + side)))
    );
  }
  #add(p, away, normal, lip, round) {
    const { way, by } = this.#motion;
    const shell = round && this.#level === undefined;
    const kind = shell
      ? faces.shell
      : this.#level === undefined
        ? faces.glass
        : faces.core;
    const [u, v] = folded(normal);
    this.vertices.push(
      ...p.map((n, k) => this.at[k] + this.scale * n),
      shell
        ? (Math.round((63 * away) / margin) +
            (256 * lane(u) + lane(v)) / 65536) /
            64
        : away,
      (Math.round(127 * Math.min(1, this.#tone(normal, lip))) + by) / 128,
      (kind + way) / faceLanes,
    );
  }

  /**
   * One flat face with its corners counterclockwise from the outside, and those
   * of its holes the other way round.
   */
  #flat([outer, ...holes], from, tall) {
    const loops = [outer, ...holes];
    // Newell's way works for any flat outline.
    const normal = unit(
      outer.reduce(
        (sum, p, i) => {
          const q = outer[(i + 1) % outer.length];
          return sum.map((n, k) => n + cross(p, q)[k]);
        },
        [0, 0, 0],
      ),
    );
    const across = unit(
      Math.abs(normal[1]) > 0.9
        ? cross([0, 0, -1], normal)
        : cross([0, 1, 0], normal),
    );
    const up = cross(normal, across);
    const flat = loops.map((loop) =>
      loop.map((p) => [dot(p, across), dot(p, up)]),
    );
    const by = Math.min(
      margin,
      0.99 * Math.min(...flat.map(room)),
      0.4 * between(flat),
    );
    const inner = flat.map((loop) => moved(loop, by));
    const add = (p, away) => this.#add(p, away, normal, (p[1] - from) / tall);
    const all = [];
    for (const [k, loop] of loops.entries()) {
      const inside = inner[k].map((q, i) => {
        const [x, y] = sub(q, flat[k][i]);
        return loop[i].map((n, j) => n + x * across[j] + y * up[j]);
      });
      for (const [i, p] of loop.entries()) {
        const j = (i + 1) % loop.length;
        const n = this.count;
        add(p, 0);
        add(loop[j], 0);
        add(inside[j], by);
        add(inside[i], by);
        this.indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
      }
      all.push(...inside);
    }
    const first = this.count;
    for (const p of all) add(p, by);
    for (const i of triangulate(inner)) this.indices.push(first + i);
  }
  /**
   * A face that can be bent, from what `at` says for each of `columns` and `rows`,
   * both of which know how far the next edge is.
   */
  #sheet(columns, rows, at, round) {
    const first = this.count;
    const away = (c, r) => Math.min(margin, c.away * (r.wide ?? 1), r.away);
    for (const c of columns)
      for (const r of rows) {
        const { p, normal, lip } = at(c, r);
        this.#add(p, away(c, r), normal, lip, round);
      }
    const count = rows.length;
    for (const [i, c] of columns.slice(1).entries())
      for (const [j, r] of rows.slice(1).entries()) {
        const n = first + i * count + j;
        const quad = [n, n + count, n + count + 1, n + 1];
        const main = away(columns[i], rows[j]) + away(c, r);
        const other = away(c, rows[j]) + away(columns[i], r);
        // Around a corner the lines meet along its middle.
        const [a, b, d, e] = main >= other ? quad : [...quad.slice(1), quad[0]];
        this.indices.push(a, b, d, a, d, e);
      }
  }
  /**
   * The pieces of a line of points between its edges. Each point gets to know
   * which way it looks and how far the next edge is. A line that is not `closed`
   * goes around the axis of a round body.
   */
  #runs(points, closed) {
    const count = points.length;
    const ways = points.map((p, i) => unit(sub(points[(i + 1) % count], p)));
    const edge = points.map((_, i) =>
      closed || (i > 0 && i < count - 1)
        ? Math.abs(turnOf(ways.at(i - 1), ways[i])) > radians(smooth)
        : true,
    );
    // A curve that comes back to its start has none at all.
    const whole = !edge.includes(true);
    const start = whole ? 0 : edge.indexOf(true);
    const runs = [[start]];
    for (let n = 1; n < count + (closed ? 1 : 0); n++) {
      const i = (start + n) % count;
      if (runs.at(-1).push(i) && edge[i]) runs.push([i]);
    }
    return runs
      .filter((run) => run.length > 1)
      .map((run) => {
        let far = 0;
        const all = run.map((i, n) => {
          const p = points[i];
          if (n) far += long(sub(p, points[run[n - 1]]));
          const near = [
            ...(n || whole ? [ways.at(i - 1)] : []),
            ...(n < run.length - 1 || whole ? [ways[i]] : []),
          ];
          const [x, y] = near.reduce((a, b) => [a[0] + b[0], a[1] + b[1]]);
          return { p, far, normal: unit([y, -x]) };
        });
        // Nothing is an edge where a round body closes at its axis.
        const open = ({ p }) => !whole && (closed || Math.abs(p[0]) > 1e-6);
        const low = open(all[0]) ? 0 : -Infinity;
        const high = open(all.at(-1)) ? far : Infinity;
        const by = Math.min(margin, 0.4 * far);
        for (const at of [low + by, high - by]) {
          const i = all.findIndex((c) => c.far > at + 1e-3);
          if (i < 1 || at - all[i - 1].far < 1e-3) continue;
          const [a, b] = [all[i - 1], all[i]];
          const t = (at - a.far) / (b.far - a.far);
          all.splice(i, 0, {
            far: at,
            p: mixed(a.p, b.p, t),
            normal: unit(mixed(a.normal, b.normal, t)),
          });
        }
        return {
          points: all.map((c) => ({
            ...c,
            away: Math.min(c.far - low, high - c.far),
          })),
          round: run.length > 3,
        };
      });
  }

  /** `place` takes a corner of an outline and how far along its thickness. */
  #solid(outline, low, high, holes, place) {
    const loops = [wound(outline), ...holes.map((h) => wound(h, true))];
    const heights = loops
      .flat()
      .flatMap((p) => [place(p, low)[1], place(p, high)[1]]);
    const from = Math.min(...heights);
    const tall = Math.max(...heights) - from;
    this.#flat(
      loops.map((loop) => loop.map((p) => place(p, high))),
      from,
      tall,
    );
    const by = Math.min(margin, 0.4 * (high - low));
    const rows = [0, by, high - low - by, high - low].map((at) => ({
      at: low + at,
      away: Math.min(at, high - low - at),
    }));
    for (const loop of loops)
      for (const { points, round } of this.#runs(loop, true))
        this.#sheet(
          points,
          rows,
          (c, r) => {
            const p = place(c.p, r.at);
            const normal = sub(place(c.normal, 0), place([0, 0], 0));
            return { p, normal, lip: (p[1] - from) / tall };
          },
          round,
        );
  }
  /**
   * What has this outline in X and Y, from `back` to `front`. It can have
   * `holes`. Nobody ever sees it from behind.
   */
  plate(outline, back, front, holes = []) {
    this.#solid(outline, back, front, holes, ([x, y], z) => [x, y, z]);
  }
  /** What has this outline in X and Z, from the height `y` up to `t`. */
  slab(outline, y, t, holes = []) {
    const turned = (points) => points.map(([x, z]) => [x, -z]);
    this.#solid(turned(outline), y, t, holes.map(turned), ([x, back], up) => [
      x,
      up,
      -back,
    ]);
  }
  /** Something thin and light on a front, such as a lamp or a line of text. */
  lamp(outline, front, high = 0.25) {
    this.light(() => this.plate(outline, front, front + high));
  }
  /**
   * A body that is round about an upright axis through `x` and `z`. `profile` is
   * its outline from the foot to the top: how far from the axis, and how high. It
   * can have as many `slits` from top to bottom.
   */
  round(profile, x = 0, z = 0, slits = 0) {
    const heights = profile.map((p) => p[1]);
    const from = Math.min(...heights);
    const tall = Math.max(...heights) - from;
    const place = ([far, y], at) => [far * Math.sin(at), y, far * Math.cos(at)];
    const pieces = Math.max(1, slits);
    const whole = radians(360) / pieces;
    const half = slits ? radians(3) : 0;
    const wide = whole - 2 * half;
    const steps = Math.ceil(wide / radians(step));
    const lines = Array.from(
      { length: steps + 1 },
      (_, i) => (i * wide) / steps,
    );
    if (slits) {
      const by = margin / Math.max(...profile.map((p) => p[0]));
      lines.splice(1, 0, by);
      lines.splice(-1, 0, wide - by);
    }
    for (const { points } of this.#runs(profile, false))
      for (let n = 0; n < pieces; n++)
        this.#sheet(
          lines.map((at) => ({
            at: n * whole + half + at,
            away: slits ? Math.min(at, wide - at) : Infinity,
          })),
          points.map((r) => ({ ...r, wide: slits ? r.p[0] : 1 })),
          ({ at }, { p, normal }) => {
            const [a, y, b] = place(p, at);
            return {
              p: [x + a, y, z + b],
              normal: place(normal, at),
              lip: (y - from) / tall,
            };
          },
          true,
        );
  }
  /** A ball around a point. */
  ball(x, y, z, r) {
    this.round(arc(0, y, r, -90, 90), x, z);
  }
}
