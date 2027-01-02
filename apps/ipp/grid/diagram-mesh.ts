// The meshes of a graph that stands on the floor of an Area. They count in
// units of the graph's own lattice, one per tile. Y starts at the foot of a
// part. The color lanes hold U, V and what a face is, see `faces`.
import type { GraphBlock, GraphLabel, GraphView } from "@ipp/graph";
import { widthOf } from "../../../packages/ipp/letters.ts";
import {
  cornerRadius,
  blockLip as lip,
  quarterSegments,
  storeLayers,
  tileSize,
} from "../web/ground.mjs";
import type { Vec2, Vec3 } from "./types.ts";

/** What IPP makes a mesh of. One without a face has none. */
export type MeshData = Uint8Array<ArrayBuffer> | undefined;
/** The front of a block. */
export type Front = "box" | "pill" | "round" | "hexagon" | "store";
/** A block, with what only one of an older package has. */
export type Block = GraphBlock & {
  shape?: Front;
  /** Lines around `at`. They stand on its front instead of a figure. */
  symbol?: {
    name: string;
    strokes: readonly (readonly number[])[];
    size: number;
    at: Vec3;
  };
  attention?: boolean;
};
type Tiles = Pick<GraphView, "tile" | "layer">;
/** A graph as this package or an older one makes it. */
export type View = Omit<GraphView, "blocks" | keyof Tiles> &
  Partial<Tiles> & { blocks: Block[] };
export type Slab = View["slabs"][number];
type Steps = Pick<View, "size" | "slabs" | keyof Tiles> &
  Partial<Pick<View, "labels">>;

/** How far everything stays inside of its cells on each side. */
export const inset = (1 - tileSize) / 2;

/** What the third color lane says about a face, in sixteenths. */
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
  // A face of a figure. Its lanes are about edges and light, see solid.ts.
  glass: 8,
  // A part of a figure that is light, such as a lamp or a window.
  core: 9,
  // Glass that is bent. Its first lane also says which way it looks.
  shell: 10,
};
/** How many faces the lane has space for. What is left of it is for motion. */
export const faceLanes = 16;
/** How much narrower a foot is than its block, on each side. */
const slim = 0.1;

export class Mesh {
  vertices: number[] = [];
  indices: number[] = [];
  get count() {
    return this.vertices.length / 6;
  }
  quad(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    d: Vec3,
    face: number,
    uv = [0, 0, 1, 0, 1, 1, 0, 1],
  ) {
    const first = this.count;
    for (const [i, p] of [a, b, c, d].entries())
      this.vertices.push(...p, uv[2 * i], uv[2 * i + 1], face / faceLanes);
    this.indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
  }
  /** The sides of a box that can be seen from above, and its top. */
  box([x, y, z]: Vec3, [r, t, b]: Vec3, uv?: number[]) {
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
  foot(x: number, r: number, z: number, b: number) {
    const { foot } = faces;
    const at: Vec3[] = [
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
  finish(): MeshData {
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

/** How many layers a step has, and how high each of them is. */
export function layersOf(
  { low, high }: Pick<Slab, "low" | "high">,
  layer = high - low,
) {
  const count = Math.max(1, Math.round((high - low) / layer));
  return { count, layer: (high - low) / count };
}
/**
 * The steps of a graph by name. Each has meshes of its own, around its lower
 * left corner at the back, and `made` keeps them, so that a step that stays is
 * never made again. It is a stack of flat tiles, `tile` units wide and `layer`
 * units high, and each has its own pieces, so that it can rise tile by tile and
 * layer by layer. Where another step stands, only its sides are left. Those at
 * the front that have a name on them are one plate, because a seam could be
 * read as a letter.
 */
export function stepMeshes(
  { size: [w], slabs, labels = [], tile = 1, layer }: Steps,
  made = new Map<string, MeshData[]>(),
) {
  const signs = labels.filter(({ node }) => node === undefined);
  // How many tiles have a name on their front, and how far down.
  const named = ({ x, z, w, d, low, high }: Slab) => {
    const own = signs.filter(
      ({ at }) =>
        Math.abs(at[2] - z - d) < 0.1 &&
        at[0] >= x &&
        at[0] < x + w &&
        at[1] > low &&
        at[1] < high,
    );
    const right = ({ at, text, ...letters }: GraphLabel) =>
      at[0] - x + widthOf(text, letters);
    return [
      Math.ceil(Math.max(0, ...own.map(right)) / tile),
      Math.max(0, ...own.map(({ at, size }) => high - at[1] + size / 2)),
    ];
  };
  const upper = new Map<number, Slab>();
  const cell = (x: number, z: number) => x + w * z;
  for (const slab of slabs)
    for (let z = slab.z; z < slab.z + slab.d; z += tile)
      for (let x = slab.x; x < slab.x + slab.w; x += tile)
        upper.set(cell(x, z), slab);
  const used = new Set<string>();
  const all = new Map(
    slabs.map((slab) => {
      const { id, x, z, w, d } = slab;
      let open = "";
      for (let k = 0; k < d; k += tile)
        for (let i = 0; i < w; i += tile)
          open += upper.get(cell(x + i, z + k)) === slab ? "1" : "0";
      const { count, layer: high } = layersOf(slab, layer);
      const [wide, down] = named(slab);
      const plate: Vec2 = [
        tile * wide,
        Math.min(count, Math.ceil(down / high - 0.1)),
      ];
      const name = `${w} ${d} ${count} ${high} ${tile} ${plate} ${open}`;
      if (!made.has(name))
        made.set(name, stepMesh([w, d], [count, high], tile, plate, open));
      used.add(name);
      return [id, made.get(name)];
    }),
  );
  keep(made, used);
  return all;
}
/** Forgets what is not `used` any more. */
export function keep(made: Map<string, unknown>, used: Set<string>) {
  for (const name of made.keys()) if (!used.has(name)) made.delete(name);
}
/** How far one sees into the gaps between tiles, as a part of a tile. */
const groove = 0.25;
const slack = 1 / 1024;
function stepMesh(
  [wide, deep]: Vec2,
  [count, layer]: Vec2,
  tile: number,
  [plate, down]: Vec2,
  open: string,
) {
  let mesh = new Mesh();
  const all = [mesh];
  const gap = inset * tile;
  // The gap between two layers is as wide as the one between two tiles. This is
  // the part of a layer that it takes.
  const seam = (2 * gap) / layer;
  const high = count * layer;
  // What is seen below the tiles of the last layer.
  const bed = Math.max(0, high - (1 + seam) * layer);
  const { front, side, tread, foot, cut } = faces;
  const dark = [0, 0, 0, 0, 0, 0, 0, 0];
  let nth = 0;
  for (let k = 0; k < deep; k += tile)
    for (let i = 0; i < wide; i += tile) {
      // An index has 16 bits.
      if (mesh.count > 65535 - 16 * count - 48) {
        mesh = new Mesh();
        all.push(mesh);
      }
      const [x, r, z, b] = [i + gap, i + tile - gap, k + gap, k + tile - gap];
      const outer = [
        b + gap >= deep, // front
        r + gap >= wide, // right
        k === 0, // back
        i === 0, // left
      ];
      const shows = open[nth++] === "1";
      // Inside of a step only the last layer can be seen.
      const first = outer.some(Boolean) ? 0 : count - 1;
      const [u, v] = [(n: number) => n / wide, (n: number) => n / deep];
      const wall = (
        p: Vec2,
        q: Vec2,
        face: number,
        s: number,
        t: number,
        from = first,
        to = count,
      ) => {
        // Whatever is one plate has no seams.
        const each = face === cut ? to - from : 1;
        for (let n = from; n < to; n += each) {
          const [low, top] = [layer * (n + (n ? seam : 0)), layer * (n + each)];
          mesh.quad(
            [p[0], low, p[1]],
            [q[0], low, q[1]],
            [q[0], top, q[1]],
            [p[0], top, p[1]],
            face,
            [s, 0, t, 0, t, 1, s, 1],
          );
        }
      };
      const named = outer[0] && i < plate;
      const free = named ? count - down : count;
      if (named && !i) wall([x, b], [plate - gap, b], cut, 0, u(plate), free);
      if (shows || outer[0] || outer[1] || outer[3])
        wall([x, b], [r, b], front, u(i), u(i + tile), first, free);
      if (shows || outer[2] || outer[1] || outer[3])
        wall([r, z], [x, z], front, 1 - u(i + tile), 1 - u(i));
      if (shows || outer[1] || outer[0] || outer[2])
        wall([r, b], [r, z], side, 1 - v(k + tile), 1 - v(k));
      if (shows || outer[3] || outer[0] || outer[2])
        wall([x, z], [x, b], side, v(k), v(k + tile));
      // What is seen between two tiles, a little inside of the step.
      const far = groove * tile;
      // Just inside of the cell, so that all of it moves with its tile.
      const [w, e] = [i + slack, i + tile - slack],
        [n, s] = [k + slack, k + tile - slack];
      const inner = (p: Vec2, q: Vec2) =>
        mesh.quad(
          [p[0], 0, p[1]],
          [q[0], 0, q[1]],
          [q[0], high - seam * layer, q[1]],
          [p[0], high - seam * layer, p[1]],
          foot,
          dark,
        );
      if (outer[0]) inner([w, s - far], [e, s - far]);
      if (outer[1]) inner([e - far, s], [e - far, n]);
      if (outer[2]) inner([e, n + far], [w, n + far]);
      if (outer[3]) inner([w + far, n], [w + far, s]);
      if (!shows) continue;
      const [left, right] = [outer[3] ? x : w, outer[1] ? r : e];
      const [back, near] = [outer[2] ? z : n, outer[0] ? b : s];
      mesh.quad(
        [left, bed, near],
        [right, bed, near],
        [right, bed, back],
        [left, bed, back],
        foot,
        dark,
      );
      mesh.quad([x, high, b], [r, high, b], [r, high, z], [x, high, z], tread, [
        ...[u(i), 1 - v(k + tile), u(i + tile), 1 - v(k + tile)],
        ...[u(i + tile), 1 - v(k), u(i), 1 - v(k)],
      ]);
    }
  return all.map((mesh) => mesh.finish());
}

// The outline of a front, counterclockwise from its middle.
function outline(shape: Front, half: number, tall: number): Vec2[] {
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
  const points: Vec2[] = [];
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

/**
 * A block of `w` by `d` units, whose lower left corner at the back is 0. The
 * `mesh` can already have what stands on it. All of them are boxes. Only a
 * graph of an older package has blocks with another front.
 */
export function blockMesh(
  shape: Front,
  w: number,
  h: number,
  d = 1,
  mesh = new Mesh(),
) {
  const [back, front] = [inset, d - inset];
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
    const at = ([x, y]: Vec2, z: number): Vec3 => [w / 2 + x, tall / 2 + y, z];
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
          faces.cut / faceLanes,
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
      const up = (n: number) => (rounded ? 0.5 + n / tall : n);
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
export function symbolMesh(
  strokes: readonly (readonly number[])[],
  size: number,
) {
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
