// The meshes of a graph that stands on the floor of an Area. They count in
// units of the graph's own lattice, one per tile. Y starts at the foot of a
// part. The color lanes hold U, V and what a face is, see `faces`.
import {
  blockLip as lip,
  cornerRadius,
  quarterSegments,
  storeLayers,
  tileSize,
} from "../web/ground.mjs";

/** How far everything stays inside of its cells on each side. */
export const inset = (1 - tileSize) / 2;

/** What the third color lane says about a face, in eighths. */
export const faces = {
  tread: 0,
  front: 1,
  side: 2,
  top: 3,
  // Its outline is not that of its U and V.
  cut: 4,
  round: 5,
  stroke: 6,
};
/** Links are at most this long. U holds a part of it. */
export const longest = 1024;

class Mesh {
  vertices = [];
  indices = [];
  batches = [];
  room(count) {
    if (this.vertices.length / 6 + count > 65535) this.flush();
    return this.vertices.length / 6;
  }
  quad(a, b, c, d, face, uv = [0, 0, 1, 0, 1, 1, 0, 1]) {
    const first = this.room(4);
    for (const [i, p] of [a, b, c, d].entries())
      this.vertices.push(...p, uv[2 * i], uv[2 * i + 1], face / 8);
    this.indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
  }
  /** The sides of a box that can be seen from above, and its top. */
  box([x, y, z], [r, t, b], uv) {
    const { front, side, top } = faces;
    this.quad([x, y, b], [r, y, b], [r, t, b], [x, t, b], front, uv);
    this.quad([r, y, z], [x, y, z], [x, t, z], [r, t, z], front, uv);
    this.quad([r, y, b], [r, y, z], [r, t, z], [r, t, b], side, uv);
    this.quad([x, y, z], [x, y, b], [x, t, b], [x, t, z], side, uv);
    this.quad([x, t, b], [r, t, b], [r, t, z], [x, t, z], top, uv);
  }
  /** IPPM v1: a header, XYZ and three lanes per vertex, and 16-bit indices. */
  flush() {
    const { vertices, indices } = this;
    if (!vertices.length) return;
    const body = 16 + 4 * vertices.length;
    const bytes = new Uint8Array(body + 2 * indices.length);
    const view = new DataView(bytes.buffer);
    for (const [i, n] of [
      0x4d505049,
      1,
      vertices.length / 6,
      indices.length,
    ].entries())
      view.setUint32(4 * i, n, true);
    for (const [i, n] of vertices.entries())
      view.setFloat32(16 + 4 * i, n, true);
    for (const [i, n] of indices.entries())
      view.setUint16(body + 2 * i, n, true);
    this.batches.push(bytes);
    this.vertices = [];
    this.indices = [];
  }
  finish() {
    this.flush();
    return this.batches;
  }
}

/**
 * All steps of a graph. Each cell has its own pieces, so that the steps can
 * grow tile by tile. Only the uppermost tile of a cell is drawn, and none
 * under a block.
 */
export function stepMesh({ size: [w], slabs, blocks }) {
  const mesh = new Mesh();
  const upper = new Map();
  const cell = (x, z) => x + w * z;
  for (const slab of slabs)
    for (let z = slab.z; z < slab.z + slab.d; z++)
      for (let x = slab.x; x < slab.x + slab.w; x++)
        upper.set(cell(x, z), slab);
  for (const { at, size } of blocks)
    for (let x = at[0]; x < at[0] + size[0]; x++) upper.delete(cell(x, at[2]));
  for (const slab of slabs) {
    const { x, z, w: wide, d: deep, low, high } = slab;
    const [r, b] = [x + wide, z + deep];
    // Pieces end a little inside of their cell, which tells them apart.
    const edge = (n, from, to) =>
      n === from ? n + inset : n === to ? n - inset : n;
    const near = 1 / 1024;
    for (let i = x; i < r; i++) {
      const [left, right] = [edge(i, x, r) + near, edge(i + 1, x, r) - near];
      const [u, v] = [(i - x) / wide, (i + 1 - x) / wide];
      for (const [plane, a, c, from, to] of [
        [b - inset, left, right, u, v],
        [z + inset, right, left, 1 - v, 1 - u],
      ])
        mesh.quad(
          [a, low, plane],
          [c, low, plane],
          [c, high, plane],
          [a, high, plane],
          faces.front,
          [from, 0, to, 0, to, 1, from, 1],
        );
    }
    for (let k = z; k < b; k++) {
      const [back, front] = [edge(k, z, b) + near, edge(k + 1, z, b) - near];
      const [u, v] = [(k - z) / deep, (k + 1 - z) / deep];
      for (const [plane, a, c, from, to] of [
        [r - inset, front, back, 1 - v, 1 - u],
        [x + inset, back, front, u, v],
      ])
        mesh.quad(
          [plane, low, a],
          [plane, low, c],
          [plane, high, c],
          [plane, high, a],
          faces.side,
          [from, 0, to, 0, to, 1, from, 1],
        );
      for (let i = x; i < r; i++) {
        if (upper.get(cell(i, k)) !== slab) continue;
        const [left, right] = [edge(i, x, r) + near, edge(i + 1, x, r) - near];
        mesh.quad(
          [left, high, front],
          [right, high, front],
          [right, high, back],
          [left, high, back],
          faces.tread,
        );
      }
    }
  }
  return mesh.finish();
}

// The outline of a front, counterclockwise from its middle.
function outline(shape, half, tall) {
  const r = tall / 2;
  if (shape === "hexagon")
    return [
      [half, 0],
      [half - r, r],
      [r - half, r],
      [-half, 0],
      [r - half, -r],
      [half - r, -r],
    ];
  const radius = cornerRadius(shape, tall);
  const points = [];
  for (const corner of [-1, 0, 1, 2]) {
    const cx = (half - radius) * (corner < 1 ? 1 : -1);
    const cy = (r - radius) * (corner === 0 || corner === 1 ? 1 : -1);
    // The two arcs at the end of a pill share their middle point.
    const start = radius === r && corner % 2 === 0 ? 1 : 0;
    for (let i = start; i <= quarterSegments; i++) {
      const angle = (Math.PI / 2) * (corner + i / quarterSegments);
      points.push([
        cx + radius * Math.cos(angle),
        cy + radius * Math.sin(angle),
      ]);
    }
  }
  return points;
}

/** A block of `w` units, whose lower left corner at the back is 0. */
export function blockMesh(shape, w, h) {
  const mesh = new Mesh();
  const [back, front] = [inset, 1 - inset];
  const rounded = shape === "pill" || shape === "round";
  if (shape === "hexagon" || rounded) {
    const [half, tall] = [w / 2 - inset, h - lip];
    const points = outline(shape, half, tall);
    const count = points.length;
    const at = ([x, y], z) => [w / 2 + x, tall / 2 + y, z];
    // Its front and its back.
    for (const [z, face] of [
      [front, 1],
      [back, -1],
    ]) {
      const first = mesh.room(count);
      for (const p of points)
        mesh.vertices.push(
          ...at(p, z),
          0.5 + p[0] / half / 2,
          0.5 + p[1] / tall,
          faces.cut / 8,
        );
      for (let i = 1; i < count - 1; i++)
        mesh.indices.push(
          first,
          first + (face > 0 ? i : i + 1),
          first + (face > 0 ? i + 1 : i),
        );
    }
    for (const [i, p] of points.entries()) {
      const q = points[(i + 1) % count];
      const [a, b] = rounded ? [p[1], q[1]] : [0, 1];
      const up = (n) => (rounded ? 0.5 + n / tall : n);
      const level = p[1] === q[1];
      mesh.quad(
        at(p, front),
        at(p, back),
        at(q, back),
        at(q, front),
        rounded ? faces.round : level && p[1] > 0 ? faces.top : faces.side,
        [0, up(a), 1, up(a), 1, up(b), 0, up(b)],
      );
    }
    return mesh.finish()[0];
  }
  const parts = shape === "store" ? storeLayers(h - lip) : [[0, h - lip]];
  for (const [low, high] of parts)
    mesh.box([inset, low, back], [w - inset, high, front]);
  return mesh.finish()[0];
}

const stroke = 0.045;
/** Keep a sliver of air between a link and its tile. */
const above = stroke + 0.01;
const headLength = 0.36;
// Space for a complete head, even when the last run is only half a cell.
const bendDistance = 0.4;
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

export function linkMeshes({ links, blocks, bundled }) {
  const byId = bundled ? undefined : new Map(blocks.map((b) => [b.id, b]));
  return new Map(
    links.map((link) => {
      const [source, target] = link.nodes;
      return [link.id, linkMesh(link, byId?.get(source), byId?.get(target))];
    }),
  );
}

/** A link and its arrows. U is how far along the link a point is. */
function linkMesh({ path, arrow, dotted }, source, target) {
  const mesh = new Mesh();
  const points = wire(path, source, target);
  const legs = points.slice(1).map((to, i) => {
    const delta = add(to, points[i], -1);
    const length = Math.hypot(...delta);
    return { from: points[i], length, way: delta.map((n) => n / length) };
  });
  const total = legs.reduce((sum, leg) => sum + leg.length, 0);
  const tip = arrow === "none" ? 0 : headLength - 0.01;
  const back = arrow === "both" ? tip : 0;
  // Fit whole dashes to the shaft, so a gap never separates it from a head.
  const run = total - tip - back;
  const fill = 0.56;
  const intervals = Math.max(0, Math.round(run / 0.5 - fill));
  const pitch = run / (intervals + fill);
  const piece = ({ from, way }, start, a, b) => {
    // Let pieces overlap at bends but cut the two ends flush.
    const p = add(from, way, a - Math.min(stroke, start + a - back));
    const q = add(from, way, b + Math.min(stroke, total - tip - start - b));
    const side = (f, t) => p.map((n, k) => f(n, q[k]) + (way[k] ? 0 : t));
    const u = (n) => Math.min(1, Math.max(0, start + n) / longest);
    mesh.box(side(Math.min, -stroke), side(Math.max, stroke), [
      u(a),
      0,
      u(b),
      0,
      u(b),
      1,
      u(a),
      1,
    ]);
  };
  let start = 0;
  for (const leg of legs) {
    const low = Math.max(0, back - start),
      high = Math.min(leg.length, total - tip - start);
    if (dotted)
      for (
        let n = Math.floor((start + low - back) / pitch);
        n <= intervals && back + n * pitch < start + high;
        n++
      ) {
        const [a, b] = [
          Math.max(low, back + n * pitch - start),
          Math.min(high, back + (n + fill) * pitch - start),
        ];
        if (b > a) piece(leg, start, a, b);
      }
    else if (high > low) piece(leg, start, low, high);
    start += leg.length;
  }
  const head = (at, way, along) => {
    // It lies on the tile, or on the wall that it climbs.
    const across = [way[2] - way[1], 0, -way[0]];
    const up = way[1] ? [0, 0, 1] : [0, 1, 0];
    const u = along / longest;
    const uv = [u, 0, u, 0, u, 1, u, 1];
    // All four faces converge on a single point on the block.
    const base = add(at, way, -headLength);
    const corner = (side, high) => add(add(base, across, side), up, high);
    const a = corner(0.17, stroke),
      b = corner(-0.17, stroke);
    const c = corner(-0.17, -stroke),
      d = corner(0.17, -stroke);
    mesh.quad(at, a, b, b, faces.top, uv);
    mesh.quad(at, b, c, c, faces.front, uv);
    mesh.quad(at, c, d, d, faces.top, uv);
    mesh.quad(at, d, a, a, faces.front, uv);
    mesh.quad(d, c, b, a, faces.front, uv);
  };
  const last = legs.at(-1);
  if (last && arrow !== "none") head(points.at(-1), last.way, total);
  if (last && arrow === "both")
    head(
      points[0],
      legs[0].way.map((n) => -n),
      0,
    );
  return { data: mesh.finish()[0], length: total };
}

/** Lines on the front of a block, around 0. */
export function symbolMesh(strokes, size) {
  const mesh = new Mesh();
  const half = 0.022;
  for (const line of strokes)
    for (let i = 2; i < line.length; i += 2) {
      const [x, y, r, t] = line.slice(i - 2, i + 2).map((n) => n * size);
      const length = Math.hypot(r - x, t - y) || 1;
      const [dx, dy] = [((r - x) / length) * half, ((t - y) / length) * half];
      mesh.quad(
        [x - dx + dy, y - dy - dx, 0],
        [r + dx + dy, t + dy - dx, 0],
        [r + dx - dy, t + dy + dx, 0],
        [x - dx - dy, y - dy + dx, 0],
        faces.stroke,
      );
    }
  return mesh.finish()[0];
}
