// The AOS mark: four separate parts that form one A. The browser and the
// native client draw the same lines from here.
import {
  homeView,
  idleSeconds,
  packetOn,
  packetTail,
  poolAt,
  tileLevel,
  tileSize,
} from "./ground.mjs";

// Corners from the top left, in a mark 58.2 wide and 48 high. Slants move
// about 23 units over the full height. The spark and the leg are one strip,
// cut apart, and every gap is 2.8 wide.
//
// The mark is eight tiles of the ground wide. Both feet cover exactly two of
// them, from the outer edge of the first to that of the second.
export const parts = [
  {
    name: "foot",
    corners: [
      [9, 29.2],
      [32.6, 29.2],
      [37.4, 40],
      [17.9, 40],
      [14.1, 48],
      [0, 48],
    ],
    // Quads that cover the shape.
    facets: [
      [0, 1, 2, 3],
      [3, 4, 5, 0],
    ],
  },
  {
    name: "leg",
    corners: [
      [43.9, 17.9],
      [58.2, 48],
      [44.1, 48],
      [36.1, 30],
    ],
  },
  {
    name: "bar",
    corners: [
      [23, 0],
      [36.5, 0],
      [23.9, 26.4],
      [10.4, 26.4],
    ],
  },
  {
    name: "spark",
    corners: [
      [37.4, 4.6],
      [42.5, 15.2],
      [34.7, 27.1],
      [30.7, 18.7],
    ],
  },
];
export const size = { width: 58.2, height: 48 };
/** A cell of the ground, in the mark's own units. */
export const cell = size.width / (8 - (1 - tileSize));
/**
 * The parts are built of tiles as well. Their columns lean with the strokes
 * and start where a foot stands on the ground, so every stroke is two tiles
 * wide. Seven rows fill the height, which makes them 6% lower than a cell.
 */
export const lean = 23 / 48;
export const row = size.height / (7 - (1 - tileSize));
/** The strokes on the right lean the other way. */
export const leansBack = (name) => name === "leg" || name === "spark";
const margin = (1 - tileSize) / 2;
const latticeOf = (name) => {
  const back = leansBack(name);
  return {
    to([x, y]) {
      const up = size.height - y;
      const from = (back ? size.width - x : x) - lean * up;
      return [from / cell + margin, up / row + margin];
    },
    from([u, v]) {
      const up = (v - margin) * row;
      const x = (u - margin) * cell + lean * up;
      return [back ? size.width - x : x, size.height - up];
    },
  };
};
// The part of a shape on one side of a line across the lattice.
function cut(points, axis, limit, sign) {
  const inside = (p) => sign * (p[axis] - limit) >= 0;
  return points.flatMap((p, i) => {
    const q = points[(i + 1) % points.length];
    const kept = inside(p) ? [p] : [];
    if (inside(p) === inside(q)) return kept;
    return [...kept, mix(p, q, (limit - p[axis]) / (q[axis] - p[axis]))];
  });
}
const areaOf = (points) =>
  Math.abs(
    points.reduce((sum, p, i) => {
      const q = points[(i + 1) % points.length];
      return sum + p[0] * q[1] - q[0] * p[1];
    }, 0),
  ) / 2;
/** Each tile on the front of a part: its place in the lattice and corners. */
function plateTiles({ name, corners }) {
  const { to, from } = latticeOf(name);
  const shape = corners.map(to);
  const tiles = [];
  for (let i = -1; i < 8; i++)
    for (let j = 0; j < 7; j++) {
      const points = [
        [0, i + margin, 1],
        [0, i + 1 - margin, -1],
        [1, j + margin, 1],
        [1, j + 1 - margin, -1],
      ].reduce((points, line) => cut(points, ...line), shape);
      if (points.length > 2 && areaOf(points) > 0.08)
        tiles.push({ i, j, points: points.map(from) });
    }
  return tiles;
}
/** Whether the tiles beside an edge are rows or, along a level one, columns. */
export const isLevel = (a, b) =>
  Math.abs(a[1] - b[1]) < Math.abs(a[0] - b[0]) / 2;
/** Where the tiles along each edge of a part begin and end, from 0 to 1. */
function edgeTiles({ name, corners }) {
  const { to } = latticeOf(name);
  return corners.map((a, index) => {
    const b = corners[(index + 1) % corners.length];
    const axis = isLevel(a, b) ? 0 : 1;
    const [from, until] = [to(a)[axis], to(b)[axis]];
    const [low, high] = [Math.min(from, until), Math.max(from, until)];
    const tiles = [];
    for (let j = Math.floor(low); j < high; j++) {
      const ends = [Math.max(low, j + margin), Math.min(high, j + 1 - margin)];
      if (ends[1] - ends[0] > 0.12)
        tiles.push({ j, ends: ends.map((n) => (n - from) / (until - from)) });
    }
    return tiles;
  });
}
export const colors = {
  page: "#020c12",
  cyan: "#74f1fb",
  amber: "#ffd288",
  // As in the palette of the World, which has not loaded yet.
  deck: "#091823",
  line: "#36505a",
  error: "#ff8e86",
};

const round = (n) => Math.round(n * 100) / 100;
function outline(corners) {
  let d = "";
  corners.forEach((corner, i) => {
    const before = corners.at(i - 1),
      after = corners[(i + 1) % corners.length];
    const toward = ([x, y]) => {
      const length = Math.hypot(x - corner[0], y - corner[1]);
      return [(x - corner[0]) / length, (y - corner[1]) / length];
    };
    const [a, b] = [toward(before), toward(after)];
    const inward = a[0] * b[1] - a[1] * b[0] > 0;
    const radius = inward ? 0.6 : 1.6;
    // How far along each side a circle of this radius touches it.
    const reach = radius / Math.tan(Math.acos(a[0] * b[0] + a[1] * b[1]) / 2);
    const at = (v) =>
      `${round(corner[0] + v[0] * reach)} ${round(corner[1] + v[1] * reach)}`;
    d += `${i ? "L" : "M"}${at(a)}A${radius} ${radius} 0 0 ${inward ? 0 : 1} ${at(b)}`;
  });
  return `${d}Z`;
}

/** The flat mark as an SVG document, alone in a square or with its name. */
export function logoSvg({ name: named = false } = {}) {
  const shapes = parts.map(
    ({ name, corners }) =>
      `<path fill="${name === "spark" ? colors.amber : colors.cyan}" d="${outline(corners)}"/>`,
  );
  const box = named ? "-1 -1 174 50" : "-2.9 -8 64 64";
  if (named)
    shapes.push(
      `<g transform="translate(70.6 9.8) scale(.1017)" fill="none" stroke="${colors.cyan}" stroke-width="53" stroke-linejoin="round">`,
      '<path d="M26 282V130A104 104 0 0 1 130 26H254V282M26 186H254"/>',
      '<rect x="374" y="24" width="251" height="236" rx="84"/>',
      '<path d="M962 26H791A57.5 57.5 0 0 0 791 141H903A57.5 57.5 0 0 1 903 256H710"/></g>',
    );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${shapes.join("")}</svg>\n`;
}

/** How the glass mark is seen, in the mark's own units. */
/** Two tiles, in the mark's own units. */
const thickness = (1 + tileSize) * cell;

const clamp = (n) => Math.max(0, Math.min(1, n));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
/** From 0 to 1 without a jolt: speed and acceleration start and end at 0. */
export const smooth = (n) => {
  const t = clamp(n);
  return t ** 3 * (t * (t * 6 - 15) + 10);
};

const middle = size.height / 2;
const rad = Math.PI / 180;
/** Points of the World on the screen of a `view`, as in homeView. */
function camera({ width, height }, [x, y, z, yaw, pitch, tall]) {
  const scale = height / tall;
  const [ca, sa] = [Math.cos(yaw * rad), Math.sin(yaw * rad)];
  const [cb, sb] = [Math.cos(pitch * rad), Math.sin(pitch * rad)];
  return {
    scale,
    project(px, py, pz) {
      const [dx, dy, dz] = [px - x, py - y, pz - z];
      return [
        width / 2 + scale * (ca * dx - sa * dz),
        height / 2 + scale * (sb * (sa * dx + ca * dz) - cb * dy),
      ];
    },
    /** The point on the ground that is seen at a pixel. */
    ground(left, top) {
      const across = (left - width / 2) / scale;
      const down = ((top - height / 2) / scale - cb * y) / sb;
      return [x + ca * across + sa * down, z - sa * across + ca * down];
    },
  };
}
/** The crossing of four tiles that the mark stands on, near the middle. */
export function logoBase(area) {
  const view = homeView(area.width, area.height);
  const { scale, ground } = camera(area, view);
  const rise = (middle / cell) * Math.cos(view[4] * rad) * scale;
  return ground(area.width / 2, area.height * 0.48 + rise).map(Math.round);
}

/**
 * Where the middle of the mark is, in pixels from the top left, and how it is
 * seen. It stands in the World's home view. A `flight` takes it to the
 * rectangle `to` and turns the glass into the flat logo. Its `at` runs from 0
 * to 1.
 */
export function logoPose(area, flight) {
  const view = homeView(area.width, area.height);
  const { scale, project } = camera(area, view);
  const at = flight?.at ?? 0;
  const [x, z] = logoBase(area);
  const large = scale / cell;
  const small = flight ? flight.to.width / size.width : large;
  const unit = large * (small / large) ** at;
  const start = project(x, middle / cell, z);
  // It rises while it shrinks and then drifts sideways, which bends its path.
  const risen =
    flight && large !== small ? (large - unit) / (large - small) : 0;
  const end = flight && [
    flight.to.x + flight.to.width / 2,
    flight.to.y + flight.to.height / 2,
  ];
  return {
    unit,
    place: flight
      ? [
          start[0] + (end[0] - start[0]) * (0.7 * at + 0.3 * risen),
          start[1] + (end[1] - start[1]) * (0.35 * at + 0.65 * risen),
        ]
      : start,
    yaw: view[3] * (1 - at),
    pitch: view[4] * (1 - at),
    depth: thickness * (1 - at),
    solid: smooth((at - 0.3) / 0.7),
  };
}
/**
 * The rectangle of the flat mark that the Shell shows on its app drawer, from
 * the parts of its overlay. See `logo` in overlay-layout.mjs.
 */
export function drawerMark(overlay) {
  const part = overlay?.parts.find(({ finish }) => finish === "logo");
  if (!part) return;
  const height = (part.w * size.height) / size.width;
  return {
    x: part.x,
    y: part.y + (part.h - height) / 2,
    width: part.w,
    height,
  };
}

const plates = parts.map(plateTiles);
const edges = parts.map(edgeTiles);

/** Where on the ground a part sheds its light, from the middle of the mark. */
export const feet = parts.map(
  ({ corners }) =>
    (corners.reduce((sum, [x]) => sum + x, 0) / corners.length -
      size.width / 2) /
    cell,
);

/**
 * The World's ground in its home view, before the World is there. `glow` tells
 * how much light falls on a tile at a distance from the mark, in cells.
 */
export function groundScene(area, idle, glow) {
  const view = homeView(area.width, area.height);
  const { project, ground } = camera(area, view);
  const corners = [
    ground(0, 0),
    ground(area.width, 0),
    ground(area.width, area.height),
    ground(0, area.height),
  ];
  const [left, back, right, front] = [
    Math.min(...corners.map(([x]) => x)),
    Math.min(...corners.map(([, z]) => z)),
    Math.max(...corners.map(([x]) => x)),
    Math.max(...corners.map(([, z]) => z)),
  ].map(Math.floor);
  const [bx, bz] = logoBase(area);
  const half = tileSize / 2;
  const tiles = [],
    packets = [];
  const visible = ([x, y]) =>
    x > -60 && y > -60 && x < area.width + 60 && y < area.height + 60;
  for (let i = left; i <= right; i++)
    for (let j = back; j <= front; j++) {
      const [x, z] = [i + 0.5, j + 0.5];
      if (!visible(project(x, 0, z))) continue;
      tiles.push({
        points: [
          project(x - half, 0, z - half),
          project(x + half, 0, z - half),
          project(x + half, 0, z + half),
          project(x - half, 0, z + half),
        ],
        level: tileLevel(i, j, idle),
        pool: poolAt(x, z),
        ring: glow(x - bx, z - bz),
      });
    }
  // The packets that run in the gaps.
  const steps = 6;
  for (const flip of [false, true])
    for (let n = flip ? left : back; n <= (flip ? right : front); n++) {
      const packet = packetOn(n, idle);
      if (!packet) continue;
      const point = (k) => {
        const along = packet.at - (packet.way * packetTail * k) / steps;
        return flip ? [n, along] : [along, n];
      };
      for (let k = 0; k < steps; k++) {
        const [a, b] = [point(k), point(k + 1)];
        const alpha = (0.03 + 0.97 * poolAt(...a)) * 0.6 * (1 - k / steps);
        const ends = [project(a[0], 0, a[1]), project(b[0], 0, b[1])];
        if (alpha > 0.02 && ends.some(visible))
          packets.push({
            a: ends[0],
            b: ends[1],
            width: k ? 1.6 : 2.4,
            tint: "cyan",
            alpha,
          });
      }
    }
  return { tiles, packets };
}
/** The light around the mark: of its lit parts and of the passing `waves`. */
export const logoGlow =
  ({ levels, waves = [] }) =>
  (x, z) =>
    waves.reduce(
      (sum, w) =>
        sum +
        w.strength *
          Math.exp(-(((Math.hypot(x, z) * cell - w.radius) / 9) ** 2)),
      feet.reduce(
        (sum, at, i) =>
          sum + 0.8 * levels[i] * Math.exp(-((x - at) ** 2 + z * z) / 5),
        0,
      ),
    );

/**
 * The mark as glass, ready to draw in pixels from the top left.
 *
 * `levels` says how far each part is lit, `flashes` how recently that
 * happened, both from 0 to 1. `working` is the part a light runs around.
 * `drawn` grows from 0 to 1 while the lines first appear. See logoPose for
 * `flight`.
 */
export function logoScene(
  area,
  { time = 0, levels, flashes, working = -1, drawn = 1, flight },
) {
  const pose = logoPose(area, flight);
  const { unit, place, depth, solid } = pose;
  const [ca, sa] = [Math.cos(pose.yaw * rad), Math.sin(pose.yaw * rad)];
  const [cb, sb] = [Math.cos(pose.pitch * rad), Math.sin(pose.pitch * rad)];
  // Points are [across, up, near] around the middle of the mark.
  const project = ([x, y, z]) => [
    place[0] + unit * (ca * x - sa * z),
    place[1] + unit * (sb * (sa * x + ca * z) - cb * y),
  ];
  const lines = [],
    faces = [],
    dots = [];
  const idle = (time / idleSeconds) % 1;

  parts.forEach(({ name, corners, facets }, index) => {
    const lit = levels[index],
      flash = flashes[index];
    const tint = name === "spark" ? "amber" : "cyan";
    const built = clamp(drawn * 1.5 - index * 0.16);
    if (!built) return;
    const side = (z) =>
      corners.map(([x, y]) => [x - size.width / 2, middle - y, z]);
    const [front, back] = [side(depth / 2), side(-depth / 2)];
    const [near, far] = [front.map(project), back.map(project)];
    const strength = 0.26 + 0.74 * lit;
    const glass = 1 - solid;
    const line = (a, b, thick, alpha, glow = 0) =>
      lines.push({
        a,
        b: mix(a, b, built),
        width: thick,
        tint,
        alpha: glass * Math.min(1, alpha * strength + flash * 0.4),
        glow: glass * glow * lit * (1 + flash),
      });
    const body = glass * built * (0.02 + 0.035 * lit + 0.16 * flash);
    // One tile of the part. Like those on the ground, some are brighter.
    const tile = (points, i, j, alpha) => {
      const level = tileLevel(i + 9 * index, j, idle);
      faces.push({
        points,
        tint,
        alpha: glass * built * alpha * (0.02 + 0.16 * level) * strength,
      });
      points.forEach((p, n) => {
        lines.push({
          a: p,
          b: points[(n + 1) % points.length],
          width: 1,
          tint,
          alpha: glass * built * alpha * (0.14 + 0.62 * level) * strength,
        });
      });
    };
    const quads = facets ?? [[0, 1, 2, 3]];
    for (const [plate, alpha] of [
      [far, 0.5],
      [near, 1],
    ])
      for (const quad of quads) {
        faces.push({
          points: quad.map((i) => plate[i]),
          tint,
          alpha: body * alpha,
          dark: glass * built * 0.42 * alpha,
        });
      }
    corners.forEach((_, i) => {
      const j = (i + 1) % corners.length;
      faces.push({
        points: [near[i], near[j], far[j], far[i]],
        tint,
        alpha: body * 0.8,
      });
      line(far[i], far[j], 1, 0.3);
      line(near[i], far[i], 1.2, 0.6, 0.25);
      line(near[i], near[j], 1.7, 0.95, 0.6);
      // The two tiles between the front and the back, along this edge.
      for (const { j: row, ends } of edges[index][i])
        for (const [k, deep] of [
          [0, [0, 0.48]],
          [1, [0.52, 1]],
        ]) {
          const at = (along, z) =>
            project(
              mix(
                mix(front[i], front[j], along),
                mix(back[i], back[j], along),
                z,
              ),
            );
          const points = [
            at(ends[0], deep[0]),
            at(ends[1], deep[0]),
            at(ends[1], deep[1]),
            at(ends[0], deep[1]),
          ];
          tile(points, 3 * i + k, row, 0.55);
        }
    });
    for (const { i, j, points } of plates[index])
      tile(
        points.map(([x, y]) =>
          project([x - size.width / 2, middle - y, depth / 2]),
        ),
        i,
        j,
        1,
      );
    if (solid) faces.push({ points: near, tint, alpha: solid });
    if (index !== working || built < 1) return;
    // A light with a fading tail runs around the part being worked on.
    const lengths = near.map((p, i) => {
      const q = near[(i + 1) % near.length];
      return Math.hypot(q[0] - p[0], q[1] - p[1]);
    });
    const total = lengths.reduce((a, b) => a + b, 0);
    const along = (distance) => {
      let rest = ((distance % total) + total) % total;
      const i = lengths.findIndex((l) => {
        if (rest <= l) return true;
        rest -= l;
        return false;
      });
      const k = Math.max(0, i);
      return mix(near[k], near[(k + 1) % near.length], rest / lengths[k]);
    };
    const head = time * total * 0.55,
      steps = 14,
      tail = total * 0.24;
    for (let n = 0; n < steps; n++)
      lines.push({
        a: along(head - (tail * (n + 1)) / steps),
        b: along(head - (tail * n) / steps),
        width: 2.4,
        tint,
        alpha: (1 - n / steps) ** 2,
        glow: 1.4 * (1 - n / steps) ** 2,
      });
    dots.push({ at: along(head), radius: 3.2, tint, alpha: 1 });
  });
  return { lines, faces, dots };
}

const flightSeconds = 1.5;

/**
 * What the loading screen shows at each moment. Every part stands for one
 * step of starting up and lights when that step is done, never on a timer.
 */
export function logoProgress({ still = false } = {}) {
  const begun = Array(parts.length).fill(undefined);
  let done = 0,
    landing;
  return {
    get done() {
      return done;
    },
    /** `count` steps are finished at `now`, in seconds since the start. */
    reach(count, now) {
      for (; done < Math.min(count, parts.length); done++) begun[done] = now;
    },
    /** Everything is ready. Take the mark to `to` once its last part lit. */
    land(to, now) {
      this.reach(parts.length, now);
      landing ??= { to, begun: now + 0.1 };
    },
    /** Seconds from `now` until the mark is there. */
    left: (now) =>
      landing ? landing.begun + flightSeconds - now : Number.POSITIVE_INFINITY,
    landed(now) {
      return this.left(now) <= 0;
    },
    at(now) {
      const since = begun.map((at) => (at === undefined ? -1 : now - at));
      if (still)
        return {
          levels: since.map((t) => (t < 0 ? 0 : 1)),
          flashes: [0, 0, 0, 0],
        };
      const t = landing ? clamp((now - landing.begun) / flightSeconds) : 0;
      return {
        time: now,
        flight: landing && { to: landing.to, at: smooth(t) },
        // The World is behind the loading screen now and takes over the ground.
        gone: landing ? smooth((now - landing.begun) / 0.7) : 0,
        drawn: 1 - (1 - clamp(now / 0.9)) ** 3,
        levels: since.map((t) => (t < 0 ? 0 : 1 - Math.exp(-t * 7))),
        flashes: since.map((t) => (t < 0 ? 0 : Math.exp(-t * 4))),
        working: done < parts.length ? done : -1,
        waves: since
          .filter((t) => t >= 0 && t < 2)
          .map((t) => ({
            radius: t * 95,
            strength: 0.75 * Math.exp(-t * 1.8),
          })),
      };
    },
  };
}
