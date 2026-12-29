// What the figures on the blocks of a graph are built of: boxes on a lattice, of
// the same dark glass as the tiles and with the same dark gap between them. A
// few parts are light instead of glass, such as a lamp, a window or a core that
// shows between two boxes.
//
// X is right, Y is up and Z points to the viewer. The lattice has twelve cells
// along each side of a block, so a tile is four of them. X and Z count from the
// middle, and Y from the top of the block.
//
// Each face knows how far every point of it is from the nearest edge, so one
// shader can draw the same thin line around any of them, see diagram-glass.js.
// The color lanes hold that distance, how much light the face takes and what it
// is. The last two also say how it moves while its node works, see motion.js.
import { faceLanes, faces, Mesh } from "./diagram-mesh.js";
import { moves, packed } from "./motion.js";

/** How many cells there are along each side of a block. */
export const lattice = 12;
/** Further away from an edge than this, all of a face looks the same. */
const margin = 0.12;
/** How far a box stays inside of its cells on each side. */
const gap = 0.07;

const sub = (a, b) => a.map((n, k) => n - b[k]);
const dot = (a, b) => a.reduce((sum, n, k) => sum + n * b[k], 0);
const unit = (a) => a.map((n) => n / Math.hypot(...a));
const cross = ([a, b, c], [x, y, z]) => [
  b * z - c * y,
  c * x - a * z,
  a * y - b * x,
];

/** The corners of a convex outline moved in by `by`. */
function moved(points, by) {
  const count = points.length;
  const ways = points.map((p, i) => unit(sub(points[(i + 1) % count], p)));
  return points.map((p, i) => {
    const [a, b] = [ways[(i + count - 1) % count], ways[i]];
    const turn = a[0] * b[1] - a[1] * b[0];
    return p.map((n, k) => n + (by * (b[k] - a[k])) / turn);
  });
}
/** How far its edges can move in until the first of them is gone. */
function room(points) {
  const inner = moved(points, 1);
  return Math.min(
    ...points.map((p, i) => {
      const j = (i + 1) % points.length;
      const way = sub(points[j], p);
      const long = Math.hypot(...way);
      const lost = long - dot(sub(inner[j], inner[i]), unit(way));
      return lost > 1e-6 ? long / lost : Infinity;
    }),
  );
}
const rect = (x, y, r, t) => [
  [x, y],
  [r, y],
  [r, t],
  [x, t],
];
/** A square whose corners are cut off, with one of its eight sides in front. */
function octagon(x, y, r) {
  const c = 0.42 * r;
  return [
    [x - c, y - r],
    [x + c, y - r],
    [x + r, y - c],
    [x + r, y + c],
    [x + c, y + r],
    [x - c, y + r],
    [x - r, y + c],
    [x - r, y - c],
  ];
}

export class Solid extends Mesh {
  /** The middle of the foot of the figure, and the size of a cell. */
  at = [0, 0, 0];
  scale = 1;
  motion = packed(moves.still);
  /** From 0 to 1 for a part that is light, and undefined for glass. */
  level = undefined;

  /**
   * What `make` adds moves like this while the node is at work. `at` is a place
   * that the motion needs, and `by` its phase or its measure.
   */
  moving(way, { at, by }, make) {
    const before = this.motion;
    this.motion = packed(way, at, by);
    make();
    this.motion = before;
  }
  /** What `make` adds is light, and `level` says how bright it is. */
  light(make, level = 1) {
    this.level = level;
    make();
    this.level = undefined;
  }

  /** One flat convex face, counterclockwise from the outside. */
  face(points) {
    const { level, motion } = this;
    const all = points.map((p) => p.map((n, k) => this.at[k] + this.scale * n));
    const normal = unit(cross(sub(all[1], all[0]), sub(all[2], all[1])));
    // Its lines lie in the plane of the face.
    const across = unit(
      Math.abs(normal[1]) > 0.9
        ? cross([0, 0, -1], normal)
        : cross([0, 1, 0], normal),
    );
    const up = cross(normal, across);
    const plane = all.map((p) => [dot(p, across), dot(p, up)]);
    const by = Math.min(margin, 0.999 * room(plane));
    const inside = moved(plane, by).map((q, i) => {
      const [x, y] = sub(q, plane[i]);
      return all[i].map((n, k) => n + x * across[k] + y * up[k]);
    });
    // Most light comes from above, and some from the front and the right. Each
    // side has a bright upper lip and goes dark towards its foot, like a tile.
    const side =
      0.2 + 0.32 * Math.max(0, normal[2]) + 0.16 * Math.max(0, normal[0]);
    const from = Math.min(...all.map((p) => p[1]));
    const tall = Math.max(...all.map((p) => p[1])) - from;
    const tones = all.map((p) => {
      const lip = tall ? (p[1] - from) / tall : 1;
      const above = Math.max(0, normal[1]);
      return level === undefined
        ? above + (1 - above) * side * (0.2 + 0.8 * lip)
        : level * (above + (1 - above) * (0.45 + side));
    });
    const kind = level === undefined ? faces.glass : faces.core;
    const add = (p, away, tone) =>
      this.vertices.push(
        ...p,
        away,
        (Math.round(127 * tone) + motion.by) / 128,
        (kind + motion.way) / faceLanes,
      );
    const count = all.length;
    for (const [i, p] of all.entries()) {
      const j = (i + 1) % count;
      const n = this.count;
      add(p, 0, tones[i]);
      add(all[j], 0, tones[j]);
      add(inside[j], by, tones[j]);
      add(inside[i], by, tones[i]);
      this.indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
    }
    const first = this.count;
    for (const [i, p] of inside.entries()) add(p, by, tones[i]);
    for (let i = 1; i < count - 1; i++)
      this.indices.push(first, first + i, first + i + 1);
  }
  /** What an outline fills from `low` to `high`, where `at` puts its corners. */
  #prism(outline, low, high, at) {
    this.face(outline.map((p) => at(p, high)));
    for (const [i, p] of outline.entries()) {
      const q = outline[(i + 1) % outline.length];
      const side = [at(p, low), at(q, low), at(q, high), at(p, high)];
      const [a, b] = [sub(side[1], side[0]), sub(side[2], side[1])];
      // Nobody ever sees it from below.
      if (unit(cross(a, b))[1] > -0.5) this.face(side);
    }
  }

  /** A box from one corner to the other. */
  brick(x, y, z, r, t, f) {
    this.stand(rect(x + gap, -f + gap, r - gap, -z - gap), y, t);
  }
  /** Something with eight sides that stands or lies in a stack. */
  disc(y, t, r, x = 0, z = 0) {
    this.stand(octagon(x, -z, r - gap), y, t);
  }
  /** The same as a wheel or a plate that is seen from the front. */
  wheel(x, y, r, back, front) {
    this.panel(octagon(x, y, r - gap), back, front);
  }
  /** Whatever has this outline as seen from above, with Y away from the viewer. */
  stand(outline, y, t) {
    const at = ([x, back], height) => [x, height, -back];
    this.#prism(outline, y ? y + gap : 0, t - gap, at);
  }
  /** Whatever has this outline as seen from the front. */
  panel(outline, back, front) {
    this.#prism(outline, back, front, ([x, y], z) => [x, y, z]);
  }
  /** Flat light on a front, such as a line of text or a lamp. */
  mark(x, y, r, t, front, level = 1) {
    this.light(
      () => this.panel(rect(x, y, r, t), front - 0.2, front + 0.08),
      level,
    );
  }
}
