// Solids of dark glass for the blocks of a graph and the figures on them. Each
// face knows how far every point of it is from the nearest edge, so one shader
// can draw the same thin line around any shape, see diagram-glass.js. The color
// lanes hold that distance, with a half more on something round, how much light
// the face takes, and what it is. The last two also say how it moves while its
// node is at work, see motion.js.
//
// X is right, Y is up and Z points to the viewer. An outline is a list of X and
// Y, counterclockwise as the viewer sees it.
import { faceLanes, faces, Mesh } from "./diagram-mesh.js";
import { moves, packed } from "./motion.js";

/** Further away from an edge than this, all of a face looks the same. */
const margin = 0.12;
/** Two faces that meet at a sharper angle have a line between them. */
const crease = Math.cos((32 * Math.PI) / 180);

const sub = (a, b) => a.map((n, k) => n - b[k]);
const dot = (a, b) => a.reduce((sum, n, k) => sum + n * b[k], 0);
const unit = (a) => {
  const length = Math.hypot(...a) || 1;
  return a.map((n) => n / length);
};
const cross = ([a, b, c], [x, y, z]) => [
  b * z - c * y,
  c * x - a * z,
  a * y - b * x,
];
const same = (a, b) => a.every((n, k) => Math.abs(n - b[k]) < 1e-6);

/** The light a face takes: most from above, some from the front. */
function toneOf([x, y, z]) {
  const tone =
    0.1 +
    Math.max(0, y) +
    0.3 * Math.max(0, z) +
    0.14 * Math.max(0, x) -
    0.1 * Math.max(0, -y);
  return Math.min(1, Math.max(0, tone));
}

/** The corners of a flat outline moved in by `by`, for each of its edges. */
function moved(points, by) {
  const count = points.length;
  const ways = points.map((p, i) => unit(sub(points[(i + 1) % count], p)));
  return points.map((p, i) => {
    const j = (i + count - 1) % count;
    const [a, b] = [ways[j], ways[i]];
    const [s, t] = [by(j), by(i)];
    const turn = a[0] * b[1] - a[1] * b[0];
    if (Math.abs(turn) < 1e-4) {
      const most = Math.max(s, t);
      return [p[0] - b[1] * most, p[1] + b[0] * most];
    }
    return [
      p[0] + (s * b[0] - t * a[0]) / turn,
      p[1] + (s * b[1] - t * a[1]) / turn,
    ];
  });
}
/** How far the edges can move in until the first of them is gone. */
function room(points, by) {
  const inner = moved(points, by);
  let most = Infinity;
  for (const [i, p] of points.entries()) {
    const j = (i + 1) % points.length;
    const way = sub(points[j], p);
    const length = Math.hypot(...way);
    const lost = length - dot(sub(inner[j], inner[i]), unit(way));
    if (lost > 1e-6) most = Math.min(most, length / lost);
  }
  return most;
}
/** Cuts an outline without holes into triangles, as numbers of its corners. */
export function triangulate(points) {
  const area = (a, b, c) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const left = points.map((_, i) => i);
  const out = [];
  while (left.length > 2) {
    let best = -1;
    for (let i = 0; i < left.length && best < 0; i++) {
      const [a, b, c] = [-1, 0, 1].map(
        (k) => left[(i + k + left.length) % left.length],
      );
      const [p, q, r] = [points[a], points[b], points[c]];
      if (area(p, q, r) <= 1e-9) continue;
      const free = left.every((n) => {
        if (n === a || n === b || n === c) return true;
        const s = points[n];
        return !(
          area(p, q, s) > 1e-9 &&
          area(q, r, s) > 1e-9 &&
          area(r, p, s) > 1e-9
        );
      });
      if (free) best = i;
    }
    // What is left has no area.
    if (best < 0) break;
    const count = left.length;
    out.push(
      left[(best + count - 1) % count],
      left[best],
      left[(best + 1) % count],
    );
    left.splice(best, 1);
  }
  return out;
}

/** Points on a circle, from one angle to another in degrees. */
export function arc(
  x,
  y,
  r,
  from,
  to,
  count = Math.ceil(Math.abs(to - from) / 15),
) {
  return Array.from({ length: count + 1 }, (_, i) => {
    const angle = ((from + ((to - from) * i) / count) * Math.PI) / 180;
    return [x + r * Math.cos(angle), y + r * Math.sin(angle)];
  });
}
export const circle = (x, y, r, count = 24) =>
  arc(x, y, r, 0, 360, count).slice(1);
/** A regular shape that stands on one of its sides. */
export const regular = (x, y, r, count) =>
  arc(x, y, r, -90 + 180 / count, 270 + 180 / count, count).slice(1);
export const rect = (x, y, r, t) => [
  [x, y],
  [r, y],
  [r, t],
  [x, t],
];
export function rounded(x, y, r, t, radius, count = 4) {
  const [a, b, c, d] = [x + radius, y + radius, r - radius, t - radius];
  return [
    ...arc(c, b, radius, -90, 0, count),
    ...arc(c, d, radius, 0, 90, count),
    ...arc(a, d, radius, 90, 180, count),
    ...arc(a, b, radius, 180, 270, count),
  ];
}

export class Solid extends Mesh {
  /** Where the next parts go: `at` plus their place times `scale`. */
  at = [0, 0, 0];
  scale = [1, 1, 1];
  motion = packed(moves.still);

  /**
   * What `make` adds moves like this while the node is at work. `at` is the
   * middle of the motion, and `by` its phase or measure, from 0 to 63/64.
   */
  moving(way, { at, by }, make) {
    this.motion = packed(way, at, by);
    make();
    this.motion = packed(moves.still);
  }

  /**
   * One flat face, counterclockwise from the outside. `lines` says which of its
   * edges have a line. `normals` are for one that is part of something round.
   */
  face(
    points,
    {
      lines = true,
      normals,
      tone,
      kind = faces.glass,
      motion = this.motion,
    } = {},
  ) {
    const all = points.map((p) =>
      p.map((n, k) => this.at[k] + this.scale[k] * n),
    );
    const keep = all.map((p, i) => !same(p, all[(i + 1) % all.length]));
    const corners = all.filter((_, i) => keep[i]);
    if (corners.length < 3) return;
    const line = (Array.isArray(lines) ? lines : all.map(() => lines)).filter(
      (_, i) => keep[i],
    );
    let normal = [0, 0, 0];
    for (const [i, p] of corners.entries())
      normal = normal.map(
        (n, k) => n + cross(p, corners[(i + 1) % corners.length])[k],
      );
    normal = unit(normal);
    const tones = normals
      ? normals.filter((_, i) => keep[i]).map(toneOf)
      : corners.map(() => tone ?? toneOf(normal));
    const across = unit(
      Math.abs(normal[1]) > 0.9
        ? cross([0, 0, -1], normal)
        : cross([0, 1, 0], normal),
    );
    const up = cross(normal, across);
    const flat = corners.map((p) => [dot(p, across), dot(p, up)]);
    const some = line.some(Boolean);
    const by = some
      ? Math.min(margin, 0.999 * room(flat, (i) => (line[i] ? 1 : 0)))
      : 0;
    // Something round has no edge where it turns away, so the shader has to know.
    const round = normals ? 0.5 : 0;
    const inner = some ? moved(flat, (i) => (line[i] ? by : 0)) : flat;
    const inside = corners.map((p, i) => {
      const [x, y] = sub(inner[i], flat[i]);
      return p.map((n, k) => n + x * across[k] + y * up[k]);
    });
    const add = (p, away, tone) =>
      this.vertices.push(
        ...p,
        round + away,
        (Math.round(127 * tone) + motion.by) / 128,
        (kind + motion.way) / faceLanes,
      );
    for (const [i, p] of corners.entries()) {
      if (!line[i]) continue;
      const j = (i + 1) % corners.length;
      const n = this.count;
      add(p, 0, tones[i]);
      add(corners[j], 0, tones[j]);
      add(inside[j], by, tones[j]);
      add(inside[i], by, tones[i]);
      this.indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
    }
    const first = this.count;
    const rest = triangulate(inner);
    if (!rest.length) return;
    for (const [i, p] of inside.entries()) add(p, some ? by : 0.4, tones[i]);
    this.indices.push(...rest.map((n) => first + n));
  }

  /** An outline with the thickness from `back` to `front`. */
  plate(outline, back, front) {
    const count = outline.length;
    const out = outline.map((p, i) => {
      const [x, y] = unit(sub(outline[(i + 1) % count], p));
      return [y, -x, 0];
    });
    const sharp = out.map(
      (n, i) => dot(n, out[(i + count - 1) % count]) < crease,
    );
    const at = ([x, y], z) => [x, y, z];
    this.face(outline.map((p) => at(p, front)));
    this.face(outline.map((p) => at(p, back)).reverse());
    for (const [i, p] of outline.entries()) {
      // Nobody ever sees it from below, unless it turns.
      if (out[i][1] < -0.95 && !this.motion.side) continue;
      const j = (i + 1) % count;
      const q = outline[j];
      const normal = (corner, other) =>
        sharp[corner] ? out[i] : unit(out[i].map((n, k) => n + out[other][k]));
      const [a, b] = [normal(i, (i + count - 1) % count), normal(j, j)];
      this.face([at(p, front), at(p, back), at(q, back), at(q, front)], {
        lines: [sharp[i], true, sharp[j], true],
        normals: [a, a, b, b],
        motion: this.motion.side ?? this.motion,
      });
    }
  }
  brick(x, y, back, r, t, front) {
    this.plate(rect(x, y, r, t), back, front);
  }

  /**
   * What a lathe makes of a profile: radius and height, from the foot to the
   * top. With a few flat sides it is a pillar or a crystal, with a side in
   * front.
   */
  lathe(profile, { x = 0, z = 0, sides = 20, flat = false } = {}) {
    // It is round, whatever the scale of depth is.
    const squash = this.scale[0] / this.scale[2];
    const slopes = profile.slice(1).map(([r, y], i) => {
      const [s, t] = profile[i];
      return unit([y - t, s - r]);
    });
    const sharp = profile.map(
      (_, i) =>
        !slopes[i] || !slopes[i - 1] || dot(slopes[i], slopes[i - 1]) < crease,
    );
    const turn = (i) => {
      const angle = (2 * Math.PI * (i + (flat ? 0.5 : 0))) / sides;
      return [Math.sin(angle), Math.cos(angle)];
    };
    const at = ([r, y], [s, c]) => [x + r * s, y, z + r * c * squash];
    const lean = (n, [s, c]) => [n[0] * s, n[1], n[0] * c];
    for (let i = 0; i < sides; i++) {
      const [a, b] = [turn(i), turn(i + 1)];
      for (const [k, slope] of slopes.entries()) {
        if (slope[1] < -0.95) continue;
        const normal = (ring, other) =>
          sharp[ring]
            ? slope
            : unit([0, 1].map((n) => slope[n] + slopes[other][n]));
        const [low, high] = [normal(k, k - 1), normal(k + 1, k + 1)];
        const [p, q] = [profile[k], profile[k + 1]];
        this.face([at(p, a), at(p, b), at(q, b), at(q, a)], {
          lines: [sharp[k] && p[0] > 0, flat, sharp[k + 1] && q[0] > 0, flat],
          ...(!flat && {
            normals: [lean(low, a), lean(low, b), lean(high, b), lean(high, a)],
          }),
        });
      }
    }
    const top = profile.at(-1);
    if (top[0] > 0)
      this.face(Array.from({ length: sides }, (_, i) => at(top, turn(i))));
  }
  /** A ball that stands or floats. */
  ball(x, y, r, { z = 0, sides = 20 } = {}) {
    const rings = 8;
    this.lathe(
      Array.from({ length: rings + 1 }, (_, i) => {
        const angle = Math.PI * (i / rings - 0.5);
        const wide = i % rings ? r * Math.cos(angle) : 0;
        return [wide, y + r * Math.sin(angle)];
      }),
      { x, z, sides },
    );
  }

  /** A dark pane that lies on a front, such as a screen. It takes no light. */
  inlay(outline, z) {
    this.face(
      outline.map(([x, y]) => [x, y, z + 0.012]),
      { tone: 0 },
    );
  }
  /** A thin line on a front, through some points. */
  stroke(points, z, half = 0.028) {
    for (const [i, to] of points.slice(1).entries()) {
      const from = points[i];
      const [x, y] = unit(sub(to, from)).map((n) => n * half);
      const at = ([a, b], s, t) => [
        a + s * x - t * y,
        b + s * y + t * x,
        z + 0.024,
      ];
      this.face(
        [at(from, -1, -1), at(to, 1, -1), at(to, 1, 1), at(from, -1, 1)],
        {
          kind: faces.stroke,
          lines: false,
        },
      );
    }
  }
}
