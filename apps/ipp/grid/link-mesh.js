// The meshes of the links of a graph. A link is one thin line that lies on the
// steps and climbs their walls, with an arrowhead that touches the block it
// leads to. Its corners are round. A dashed link is a line with gaps.
//
// All of it is one ribbon, which is wider than the line. The color lanes hold
// how far along the link a point is, the number of the dash there, and what a
// face is with the side of the ribbon. See link-glass.js.
import { blockLip as lip } from "../web/ground.mjs";
import { inset, keep, Mesh } from "./diagram-mesh.js";

/** What the third color lane says about a face, with 0, 1 or 2 for its side. */
export const linkFaces = { line: 0, dashes: 1, head: 2 };
/** Links are at most this long, in units, and have at most this many dashes. */
export const longest = 1024,
  most = 4096;
/** Half as wide as the line, as its ribbon, and as a head. */
export const lineReach = 0.065,
  reach = 0.15,
  headReach = 0.28;
export const headLength = 0.52;
/** From one dash to the next, and the gap between them. */
export const pitch = 0.6,
  gap = 0.24;
// A corner is as round as those of the figures.
const bend = 0.3,
  bendSteps = 6;

/** Keep a sliver of air between a link and its tile. */
const above = 0.02;
// Space for a head and a corner.
const bendDistance = 0.5;
const add = (p, q, t = 1) => p.map((n, k) => n + t * q[k]);

// A port is at the edge of a cell. Reach the solid inside it from the
// direction the router chose. The final half tile is clear for a bend.
function terminal(block, port, next) {
  const {
    at,
    size: [, h],
    shape,
  } = block;
  const roof = at[1] + h - lip;
  // The fallback route over a block already heads straight down.
  if (port[1] !== next[1]) return [[port[0], roof, port[2]]];
  const side = port[0] !== next[0];
  const out = next.map((n, k) => Math.sign(n - port[k]));
  const high = !side && port[1] > roof;
  const curved =
    side && (shape === "hexagon" || shape === "pill" || shape === "round");
  // Above the target, turn down onto the roof. On a shaped side, rise to
  // its widest point. A front stays low to leave the name in sight.
  const y = high
    ? Math.max(port[1], roof + bendDistance)
    : curved
      ? at[1] + (h - lip) / 2
      : Math.min(roof - above, Math.max(port[1], at[1] + above));
  const end = add(port, out, high ? -0.5 : -inset);
  end[1] = y;
  const points = high ? [[end[0], roof, end[2]], end] : [end];
  if (y !== port[1]) {
    const bend = add(port, out, bendDistance);
    points.push([bend[0], y, bend[2]], bend);
  }
  return points;
}

function wire(path, source, target) {
  const points = path.map(([x, y, z]) => [x, y + above, z]);
  // Bundles end at a platform. Only individual links have node terminals.
  if (!source || !target) return points;
  const start = terminal(source, points[0], points[1]);
  const end = terminal(target, points.at(-1), points.at(-2));
  // Opposing side ports a single cell apart can share a single rise.
  if (points.length === 2 && Math.abs(points[0][0] - points[1][0]) === 1) {
    const [a] = start,
      [b] = end;
    if (a[1] === b[1]) return [a, b];
    const x = (a[0] + b[0]) / 2;
    return [a, [x, a[1], a[2]], [x, b[1], b[2]], b];
  }
  return [...start, ...points.slice(1, -1), ...end.reverse()];
}

/** The meshes by the name of the link. `made` keeps them, as for the steps. */
export function linkMeshes({ links, blocks, bundled }, made = new Map()) {
  const byId = bundled ? undefined : new Map(blocks.map((b) => [b.id, b]));
  const used = new Set();
  const all = new Map(
    links.map(({ id, nodes, path, arrow, dotted }) => {
      const points = wire(path, byId?.get(nodes[0]), byId?.get(nodes[1]));
      const name = JSON.stringify([points, arrow, dotted]);
      if (!made.has(name))
        made.set(name, { ...linkMesh(points, arrow, dotted), name });
      used.add(name);
      return [id, made.get(name)];
    }),
  );
  keep(made, used);
  return all;
}

// The straight runs of a link, each with its way and where it begins.
function runs(points) {
  const legs = [];
  let start = 0;
  for (const [i, to] of points.slice(1).entries()) {
    const from = points[i];
    const delta = add(to, from, -1);
    const length = Math.hypot(...delta);
    if (length < 0.001) continue;
    const way = delta.map((n) => n / length);
    const last = legs.at(-1);
    // Two runs in a row that go the same way are one.
    if (last && way.every((n, k) => Math.abs(n - last.way[k]) < 0.001))
      last.length += length;
    else legs.push({ from, length, way, start });
    start += length;
  }
  // On a wall that faces sideways only a half of the row would show. It climbs
  // beside the wall instead, and always faces the front.
  for (const [i, leg] of legs.entries()) {
    if (!leg.way[1]) continue;
    const [before, after] = [legs[i - 1], legs[i + 1]];
    const x =
      leg.way[1] < 0
        ? (before?.way[0] ?? after?.way[0] ?? 0)
        : -(after?.way[0] ?? before?.way[0] ?? 0);
    leg.aside = x * (lineReach - inset);
  }
  return { legs, total: start };
}

/** A link and its heads. */
function linkMesh(points, arrow, dotted) {
  const mesh = new Mesh();
  const { legs, total } = runs(points);
  if (!legs.length) return { data: undefined, length: 0 };
  const ends = { start: arrow === "both", end: arrow !== "none" };
  const first = ends.start ? headLength : 0,
    last = total - (ends.end ? headLength : 0);
  // The dashes are spread so that the link begins and ends with a whole one.
  const drawn = Math.max(0, last - first) + gap;
  const dashes = Math.max(1, Math.round(drawn / pitch)) / drawn;
  const lane = (face, side) => (4 * face + side) / 32;
  const across = (way) => (way[1] ? [1, 0, 0] : [way[2], 0, -way[0]]);
  const vertex = (at, along, dash, face, side) =>
    mesh.vertices.push(
      ...at,
      Math.min(1, Math.max(0, along / longest)),
      Math.max(0, dash) / most,
      lane(face, side),
    );
  // One that climbs can be seen from both sides.
  const fill = (way, ...corners) => {
    mesh.indices.push(...corners);
    if (way[1]) mesh.indices.push(...corners.reverse());
  };
  const face = dotted ? linkFaces.dashes : linkFaces.line;
  // Two corners of the ribbon, and what is between them and the two before.
  const cut = (at, side, along, way, joined) => {
    const n = mesh.count;
    for (const v of [0, 2])
      vertex(
        add(at, side, (v - 1) * reach),
        along,
        (along - first) * dashes,
        face,
        v,
      );
    if (joined) fill(way, n - 2, n, n + 1, n - 2, n + 1, n - 1);
  };
  const head = ({ from, way, aside }, t, along) => {
    const n = mesh.count;
    const side = across(way);
    const tip = add(from, way, t);
    tip[0] += aside ?? 0;
    const at = (back, v) => add(add(tip, way, -back), side, v * headReach);
    // Its point is a corner of the mesh, exactly on the block.
    vertex(tip, along, 1, linkFaces.head, 1);
    for (const [back, v] of [
      [headLength, 0],
      [headLength, 2],
      [0, 2],
      [0, 0],
    ])
      vertex(at(back, v - 1), along, back ? 0 : 1, linkFaces.head, v);
    fill(way, n, n + 2, n + 1, n, n + 3, n + 2, n, n + 1, n + 4);
  };

  // How much of a leg its corner with the next one takes. A head stays straight.
  const flat = legs.map((leg) => !leg.way[1]);
  const room = legs.map(
    ({ length }, i) =>
      length -
      (i === 0 && ends.start ? headLength : 0) -
      (i === legs.length - 1 && ends.end ? headLength : 0),
  );
  const round = legs.map((_, i) => {
    if (!flat[i] || !flat[i + 1]) return 0;
    const before = i === 0 ? room[i] : room[i] / 2,
      after = i + 2 === legs.length ? room[i + 1] : room[i + 1] / 2;
    const r = Math.min(bend, before, after);
    // A tighter one would fold the ribbon, so it is a sharp corner.
    return r > reach ? r : 0;
  });
  let joined = false;
  for (const [i, leg] of legs.entries()) {
    const { from, way, start, length, aside = 0 } = leg;
    const side = across(way);
    const place = (t) => {
      const at = add(from, way, t);
      at[0] += aside;
      return at;
    };
    const before = legs[i - 1],
      next = legs[i + 1];
    // Beside a wall that faces sideways the line ends where it climbs.
    const beside = (other) => (other?.aside ? lineReach - inset : 0);
    const a = i ? round[i - 1] - beside(before) : first;
    const b = next
      ? length - round[i] + beside(next)
      : length - (ends.end ? headLength : 0);
    const sharp = [i - 1, i].map((n) => flat[n] && flat[n + 1] && !round[n]);
    if (!(flat[i] && flat[i - 1])) joined = false;
    if (b - a > 0.001) {
      if (!sharp[0] || !joined) cut(place(a), side, start + a, way, joined);
      if (!sharp[1]) cut(place(b), side, start + b, way, true);
      joined = true;
    }
    if (!flat[i] || !next || !flat[i + 1]) continue;
    const r = round[i];
    if (!r) {
      const both = add(side, across(next.way));
      cut(place(length), both, start + length, way, joined);
      joined = true;
      continue;
    }
    // Around the middle of the bend, from this side to the next one.
    const middle = add(place(length - r), next.way, r);
    for (let k = 1; k < bendSteps; k++) {
      const turn = (k / bendSteps) * (Math.PI / 2);
      const out = add(
        next.way.map((n) => -n * Math.cos(turn)),
        way,
        Math.sin(turn),
      );
      const along = add(
        way.map((n) => n * Math.cos(turn)),
        next.way,
        Math.sin(turn),
      );
      cut(
        add(middle, out, r),
        across(along),
        start + length - r + (2 * r * k) / bendSteps,
        way,
        joined,
      );
      joined = true;
    }
  }
  if (ends.end) head(legs.at(-1), legs.at(-1).length, total);
  if (ends.start) {
    const [first] = legs;
    head({ ...first, way: first.way.map((n) => -n) }, 0, 0);
  }
  return { data: mesh.finish(), length: total };
}
