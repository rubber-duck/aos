// The meshes of the links of a graph. A link is one thin line that lies on the
// steps and climbs their walls, with an arrowhead that touches the block it
// leads to. It turns like the tiles below it, at right angles. A dashed link is a
// line with gaps.
//
// All of it is one ribbon, which is wider than the line. The color lanes hold
// how far along the link a point is, the number of the dash there, and what a
// face is with the side of the ribbon. See link-glass.ts.
import type { GraphLink } from "@ipp/graph";
import { blockLip as lip } from "../web/ground.mjs";
import {
  type Block,
  inset,
  keep,
  Mesh,
  type MeshData,
  type View,
} from "./diagram-mesh.ts";
import type { Vec3 } from "./types.ts";

/** What the mesh of a link is made of. If all are `bundled` it has no `nodes`. */
type Path = Pick<GraphLink, "id" | "path" | "dotted"> &
  Partial<Pick<GraphLink, "nodes">> & { arrow: GraphLink["arrow"] | "end" };
type Paths = Pick<View, "blocks" | "bundled"> & { links: Path[] };
/** A link that has a mesh. `name` says all about its shape. */
export type Wire = { data: MeshData; length: number; name: string };
/** A straight part of a link. `aside` is how far it stands beside its wall. */
type Leg = {
  from: Vec3;
  length: number;
  way: Vec3;
  start: number;
  aside?: number;
};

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

/** Keep a sliver of air between a link and its tile. */
const above = 0.02;
// Space for a head and a corner.
const bendDistance = 0.5;
const add = (p: Vec3, q: Vec3, t = 1) => p.map((n, k) => n + t * q[k]) as Vec3;

// A port is at the edge of a cell. Reach the solid inside it from the
// direction the router chose. The final half tile is clear for a bend.
function terminal(block: Block, port: Vec3, next: Vec3): Vec3[] {
  const {
    at,
    size: [, h],
    shape,
  } = block;
  const roof = at[1] + h - lip;
  // The fallback route over a block already heads straight down.
  if (port[1] !== next[1]) return [[port[0], roof, port[2]]];
  const side = port[0] !== next[0];
  const out = next.map((n, k) => Math.sign(n - port[k])) as Vec3;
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
  const points: Vec3[] = high ? [[end[0], roof, end[2]], end] : [end];
  if (y !== port[1]) {
    const bend = add(port, out, bendDistance);
    points.push([bend[0], y, bend[2]], bend);
  }
  return points;
}

function wire(path: Vec3[], source?: Block, target?: Block): Vec3[] {
  const points = path.map(([x, y, z]): Vec3 => [x, y + above, z]);
  // Bundles end at a platform. Only individual links have node terminals.
  if (!source || !target) return points;
  const start = terminal(source, points[0], points[1]);
  const end = terminal(
    target,
    points[points.length - 1],
    points[points.length - 2],
  );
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
export function linkMeshes(
  { links, blocks, bundled }: Paths,
  made = new Map<string, Wire>(),
) {
  const byId = bundled ? undefined : new Map(blocks.map((b) => [b.id, b]));
  const used = new Set<string>();
  const all = new Map(
    links.map(({ id, nodes = [], path, arrow, dotted }) => {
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
function runs(points: Vec3[]) {
  const legs: Leg[] = [];
  let start = 0;
  for (const [i, to] of points.slice(1).entries()) {
    const from = points[i];
    const delta = add(to, from, -1);
    const length = Math.hypot(...delta);
    if (length < 0.001) continue;
    const way = delta.map((n) => n / length) as Vec3;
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
function linkMesh(points: Vec3[], arrow: Path["arrow"], dotted: boolean) {
  const mesh = new Mesh();
  const { legs, total } = runs(points);
  if (!legs.length) return { data: undefined, length: 0 };
  const ends = { start: arrow === "both", end: arrow !== "none" };
  const first = ends.start ? headLength : 0,
    last = total - (ends.end ? headLength : 0);
  // The dashes are spread so that the link begins and ends with a whole one.
  const drawn = Math.max(0, last - first) + gap;
  const dashes = Math.max(1, Math.round(drawn / pitch)) / drawn;
  const lane = (face: number, side: number) => (4 * face + side) / 32;
  const across = (way: Vec3): Vec3 =>
    way[1] ? [1, 0, 0] : [way[2], 0, -way[0]];
  const vertex = (
    at: Vec3,
    along: number,
    dash: number,
    face: number,
    side: number,
  ) =>
    mesh.vertices.push(
      ...at,
      Math.min(1, Math.max(0, along / longest)),
      Math.max(0, dash) / most,
      lane(face, side),
    );
  // One that climbs can be seen from both sides.
  const fill = (way: Vec3, ...corners: number[]) => {
    mesh.indices.push(...corners);
    if (way[1]) mesh.indices.push(...corners.reverse());
  };
  const face = dotted ? linkFaces.dashes : linkFaces.line;
  // Two corners of the ribbon, and what is between them and the two before.
  const cut = (
    at: Vec3,
    side: Vec3,
    along: number,
    way: Vec3,
    joined: boolean,
  ) => {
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
  const head = ({ from, way, aside }: Leg, t: number, along: number) => {
    const n = mesh.count;
    const side = across(way);
    const tip = add(from, way, t);
    tip[0] += aside ?? 0;
    const at = (back: number, v: number) =>
      add(add(tip, way, -back), side, v * headReach);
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

  let joined = false;
  for (const [i, leg] of legs.entries()) {
    const { from, way, start, length, aside = 0 } = leg;
    const side = across(way);
    const place = (t: number) => {
      const at = add(from, way, t);
      at[0] += aside;
      return at;
    };
    const before = legs[i - 1],
      next = legs[i + 1];
    // Beside a wall that faces sideways the line ends where it climbs.
    const beside = (other?: Leg) => (other?.aside ? lineReach - inset : 0);
    const a = i ? -beside(before) : first;
    const b = next
      ? length + beside(next)
      : length - (ends.end ? headLength : 0);
    // Two runs that lie on the steps share the two points of their corner.
    const flat = (other?: Leg) => other && !other.way[1] && !way[1];
    if (!flat(before)) joined = false;
    const corner = flat(next);
    if ((corner ? length : b) - a <= 0.001) {
      // A head takes all of it.
      if (!corner) continue;
    } else if (!joined) {
      cut(place(a), side, start + a, way, false);
      joined = true;
    }
    if (corner) {
      const both = add(side, across(next.way));
      cut(place(length), both, start + length, way, joined);
    } else cut(place(b), side, start + b, way, true);
    joined = true;
  }
  const final = legs[legs.length - 1];
  if (ends.end) head(final, final.length, total);
  if (ends.start) {
    const [first] = legs;
    head({ ...first, way: first.way.map((n) => -n) as Vec3 }, 0, 0);
  }
  return { data: mesh.finish(), length: total };
}
