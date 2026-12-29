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
  // What fills the gap under a block that is raised.
  foot: 7,
};
/** How much narrower a foot is than its block, on each side. */
const slim = 0.1;

export class Mesh {
  vertices = [];
  indices = [];
  get count() {
    return this.vertices.length / 6;
  }
  quad(a, b, c, d, face, uv = [0, 0, 1, 0, 1, 1, 0, 1]) {
    const first = this.count;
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
  /**
   * Flat until its block is raised: then the shader takes the edge whose V is 1
   * along.
   */
  foot(x, r, z, b) {
    const { foot } = faces;
    const at = [
      [x, 0, b],
      [r, 0, b],
      [r, 0, z],
      [x, 0, z],
    ];
    at.forEach((p, i) => {
      const q = at[(i + 1) % 4];
      this.quad(p, q, q, p, foot);
    });
  }
  /** IPPM v1: a header, XYZ and three lanes per vertex, and 16-bit indices. */
  finish() {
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
    return bytes;
  }
}

/**
 * The steps of a graph by name. Each has meshes of its own, around its lower
 * left corner at the back, and `made` keeps them, so that a step that stays is
 * never made again. Each cell has its own pieces, so that a step can rise tile
 * by tile. A cell that another step stands on has no tile.
 */
export function stepMeshes({ size: [w], slabs }, made = new Map()) {
  const upper = new Map();
  const cell = (x, z) => x + w * z;
  for (const slab of slabs)
    for (let z = slab.z; z < slab.z + slab.d; z++)
      for (let x = slab.x; x < slab.x + slab.w; x++)
        upper.set(cell(x, z), slab);
  const used = new Set();
  const all = new Map(
    slabs.map((slab) => {
      const { id, x, z, w, d, low, high } = slab;
      let open = "";
      for (let k = 0; k < d; k++)
        for (let i = 0; i < w; i++)
          open += upper.get(cell(x + i, z + k)) === slab ? "1" : "0";
      const name = `${w} ${d} ${high - low} ${open}`;
      if (!made.has(name)) made.set(name, stepMesh(w, d, high - low, open));
      used.add(name);
      return [id, made.get(name)];
    }),
  );
  keep(made, used);
  return all;
}
/** Forgets what is not `used` any more. */
export function keep(made, used) {
  for (const name of made.keys()) if (!used.has(name)) made.delete(name);
}
function stepMesh(wide, deep, high, open) {
  let mesh = new Mesh();
  const all = [mesh];
  // Pieces end a little inside of their cell, which tells them apart.
  const near = 1 / 1024;
  const from = (n) => (n ? n : inset) + near;
  const to = (n, end) => (n === end ? n - inset : n) - near;
  for (let i = 0; i < wide; i++) {
    const [left, right] = [from(i), to(i + 1, wide)];
    const [u, v] = [i / wide, (i + 1) / wide];
    for (const [plane, a, c, begin, end] of [
      [deep - inset, left, right, u, v],
      [inset, right, left, 1 - v, 1 - u],
    ])
      mesh.quad(
        [a, 0, plane],
        [c, 0, plane],
        [c, high, plane],
        [a, high, plane],
        faces.front,
        [begin, 0, end, 0, end, 1, begin, 1],
      );
  }
  for (let k = 0; k < deep; k++) {
    const [back, front] = [from(k), to(k + 1, deep)];
    const [u, v] = [k / deep, (k + 1) / deep];
    // An index has 16 bits.
    if (mesh.count + 4 * (wide + 2) > 65535) {
      mesh = new Mesh();
      all.push(mesh);
    }
    for (const [plane, a, c, begin, end] of [
      [wide - inset, front, back, 1 - v, 1 - u],
      [inset, back, front, u, v],
    ])
      mesh.quad(
        [plane, 0, a],
        [plane, 0, c],
        [plane, high, c],
        [plane, high, a],
        faces.side,
        [begin, 0, end, 0, end, 1, begin, 1],
      );
    for (let i = 0; i < wide; i++) {
      if (open[i + wide * k] === "0") continue;
      const [left, right] = [from(i), to(i + 1, wide)];
      mesh.quad(
        [left, high, front],
        [right, high, front],
        [right, high, back],
        [left, high, back],
        faces.tread,
      );
    }
  }
  return all.map((mesh) => mesh.finish());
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
  // It stands under the flat part of its underside.
  const narrow =
    slim +
    inset +
    (shape === "hexagon" ? (h - lip) / 2 : cornerRadius(shape, h - lip));
  mesh.foot(narrow, w - narrow, back + slim, front - slim);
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
      const first = mesh.count;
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
    return mesh.finish();
  }
  const parts = shape === "store" ? storeLayers(h - lip) : [[0, h - lip]];
  for (const [low, high] of parts)
    mesh.box([inset, low, back], [w - inset, high, front]);
  return mesh.finish();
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
  return mesh.finish();
}
