// The meshes of the links of a graph. A link is a row of small flat tiles that
// lies on the steps and climbs their walls. Its shape says all there is to say:
// the tiles point to where it leads and an arrowhead touches the block there.
// Every second tile is missing on a dashed one, and those of a link without an
// arrow are square.
//
// A straight run is one strip, and the shader cuts its tiles out, see
// link-glass.js. The color lanes hold how far along the link a point is, the
// number of the tile there, and what a face is with the side of the row.
import { blockLip as lip } from "../web/ground.mjs";
import { inset, keep, Mesh } from "./diagram-mesh.js";

/** What the third color lane says about a face, with 0, 1 or 2 for its side. */
export const linkFaces = {
  arrows: 0,
  squares: 1,
  arrowDashes: 2,
  squareDashes: 3,
  corner: 4,
  head: 5,
};
/** Links are at most this long, in units, and have at most this many tiles. */
export const longest = 1024,
  most = 4096;
/** From one tile to the next. A corner is in the middle of a cell. */
export const pitch = 0.25;
/** Half as wide as the space for a tile, and for a head. */
export const reach = 0.15,
  headReach = 0.23;
export const headLength = 0.34;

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
    leg.aside = x * (reach - inset);
  }
  return { legs, total: start };
}

/** A link and its heads. */
function linkMesh(points, arrow, dotted) {
  const mesh = new Mesh();
  const { legs, total } = runs(points);
  if (!legs.length) return { data: undefined, length: 0 };
  const lane = (face, side) => (4 * face + side) / 32;
  const across = (way) => (way[1] ? [1, 0, 0] : [way[2], 0, -way[0]]);
  const vertex = (at, along, tile, face, side) =>
    mesh.vertices.push(
      ...at,
      Math.min(1, Math.max(0, along / longest)),
      tile / most,
      lane(face, side),
    );
  // One that climbs can be seen from both sides.
  const fill = (way, ...corners) => {
    mesh.indices.push(...corners);
    if (way[1]) mesh.indices.push(...corners.reverse());
  };
  // A part of a run, whose tiles have the numbers from `first` to `last`.
  const strip = ({ from, way, start, aside }, [a, b], [first, last], face) => {
    const n = mesh.count;
    const side = across(way);
    for (const [t, tile] of [
      [a, first],
      [b, last],
    ])
      for (const v of [0, 2]) {
        const at = add(add(from, way, t), side, (v - 1) * reach);
        at[0] += aside ?? 0;
        vertex(at, start + t, tile, face, v);
      }
    fill(way, n, n + 2, n + 3, n, n + 3, n + 1);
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

  const pointed = arrow !== "none";
  const face =
    linkFaces[
      dotted
        ? pointed
          ? "arrowDashes"
          : "squareDashes"
        : pointed
          ? "arrows"
          : "squares"
    ];
  // The numbers of `count` tiles from `n` on that point the other way. The same
  // ones are even.
  const back = (n, count) =>
    count % 2 ? [n + count, n] : [n + count + 1, n + 1];
  // Which way the tiles point: from the middle if it has two heads.
  const middle = arrow === "both" ? total / 2 : 0;
  // The tiles are counted along the whole link, which tells the dashes. What
  // ends a run of them, a corner or a head, takes the place of an even one.
  let number = arrow === "both" ? 1 : 0;
  for (const [i, leg] of legs.entries()) {
    const next = legs[i + 1];
    const cornerBefore = i > 0 && !leg.way[1] && !legs[i - 1].way[1];
    const cornerAfter = next && !leg.way[1] && !next.way[1];
    const from =
      i === 0 && arrow === "both" ? headLength : cornerBefore ? pitch / 2 : 0;
    const to =
      leg.length -
      (!next && pointed ? headLength : cornerAfter ? pitch / 2 : 0);
    if (cornerBefore) {
      const n = mesh.count;
      const half = pitch / 2;
      for (const [x, z] of [
        [-half, half],
        [half, half],
        [half, -half],
        [-half, -half],
      ])
        mesh.vertices.push(
          ...add(leg.from, [x, 0, z]),
          leg.start / longest,
          x > 0 ? 1 / most : 0,
          lane(linkFaces.corner, z > 0 ? 0 : 2),
        );
      mesh.indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
      number++;
    }
    const ends = cornerAfter || (!next && pointed);
    const wanted = (to - from) / pitch;
    let count = Math.round(wanted);
    if (dotted && ends && (number + count) % 2)
      count += wanted > count || count === 0 ? 1 : -1;
    if (count > 0 && to - from > 0.06) {
      const turn = middle - leg.start;
      const down = (t) => (t - from) * (count / (to - from));
      // Before the middle the tiles are counted backwards, so they turn around.
      if (turn >= to) strip(leg, [from, to], back(number, count), face);
      else if (turn <= from)
        strip(leg, [from, to], [number, number + count], face);
      else {
        const half = Math.max(1, Math.round(down(turn)));
        const cut = from + ((to - from) * half) / count;
        strip(leg, [from, cut], back(number, half), face);
        if (count > half)
          strip(leg, [cut, to], [number + half, number + count], face);
      }
      number += count;
    }
  }
  if (pointed) head(legs.at(-1), legs.at(-1).length, total);
  if (arrow === "both") {
    const [first] = legs;
    head({ ...first, way: first.way.map((n) => -n) }, 0, 0);
  }
  return { data: mesh.finish(), length: total };
}
