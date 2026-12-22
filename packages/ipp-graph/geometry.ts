import type { Point } from "./layout";
export function add(p: Point, q: Point, t = 1): Point {
  return [p[0] + t * q[0], p[1] + t * q[1], p[2] + t * q[2]];
}
export function mul(p: Point, t: number): Point {
  return [p[0] * t, p[1] * t, p[2] * t];
}
function cross([x, y, z]: Point, [u, v, w]: Point): Point {
  return [y * w - z * v, z * u - x * w, x * v - y * u];
}

// IPPM v1 stores XYZ and linear RGB per vertex and 16-bit triangle indices.
export class Geometry {
  constructor(private place: (p: Point) => Point) {}
  vertices: number[] = [];
  indices: number[] = [];
  batches: Uint8Array[] = [];
  vertex(p: Point, color: Point) {
    const i = this.vertices.length / 6;
    this.vertices.push(...this.place(p), ...color);
    return i;
  }
  flush() {
    const count = this.vertices.length / 6;
    if (!count) return;
    const bytes = new Uint8Array(
      16 + 4 * this.vertices.length + 2 * this.indices.length,
    );
    const header = new DataView(bytes.buffer);
    header.setUint32(0, 0x4950504d);
    header.setUint32(4, 1, true);
    header.setUint32(8, count, true);
    header.setUint32(12, this.indices.length, true);
    let at = 16;
    for (const n of this.vertices) {
      header.setFloat32(at, n, true);
      at += 4;
    }
    for (const n of this.indices) {
      header.setUint16(at, n, true);
      at += 2;
    }
    this.batches.push(bytes);
    this.vertices = [];
    this.indices = [];
  }
  // The perimeter follows the right-hand rule around the extrusion axis.
  solid(base: Point[], top: Point[], bottomColor: Point, topColor: Point) {
    if (this.vertices.length / 6 + base.length * 2 > 65535) this.flush();
    const a = base.map((p) => this.vertex(p, bottomColor)),
      b = top.map((p) => this.vertex(p, topColor));
    for (let i = 0; i < a.length; i++) {
      const j = (i + 1) % a.length;
      this.indices.push(a[i], a[j], b[j], a[i], b[j], b[i]);
      if (i > 0 && j) this.indices.push(a[0], a[j], a[i], b[0], b[i], b[j]);
    }
  }
  tube(from: Point, to: Point, r: number, end: number, color: Point) {
    const delta = add(to, from, -1),
      length = Math.hypot(...delta);
    if (length < 0.0001) return;
    const axis = mul(delta, 1 / length);
    const side = cross(axis, Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]);
    const u = mul(side, 1 / Math.hypot(...side)),
      v = cross(axis, u);
    const ring = Array.from({ length: 8 }, (_, i) =>
      add(mul(u, Math.cos((i * Math.PI) / 4)), v, Math.sin((i * Math.PI) / 4)),
    );
    this.solid(
      ring.map((p) => add(from, p, r)),
      ring.map((p) => add(to, p, end)),
      mul(color, 0.65),
      color,
    );
  }
}

// Every cable segment follows an axis, including its endpoint at the elbow.
export function cable(
  mesh: Geometry,
  path: Point[],
  color: Point,
  dotted: boolean,
  arrow: string,
  stroke = 0.027,
) {
  let longest = 0;
  let marker = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1],
      b = path[i];
    const delta = add(b, a, -1);
    const length = Math.hypot(...delta);
    if (length > longest) {
      longest = length;
      marker = i;
    }
    const run = mul(delta, 1 / length);
    if (dotted) {
      const n = Math.max(1, Math.ceil(length / 0.32));
      for (let j = 0; j < n; j++)
        mesh.tube(
          add(a, delta, j / n),
          add(a, delta, (j + 0.62) / n),
          stroke,
          stroke,
          color,
        );
    } else {
      // Meet the next axial tube at a square elbow. Overlap the two
      // ends by the stroke radius so the outside of the bend is closed.
      mesh.tube(
        i > 1 ? add(a, run, -stroke) : a,
        i < path.length - 1 ? add(b, run, stroke) : b,
        stroke,
        stroke,
        color,
      );
    }
  }
  // 3D arrowheads also read on an upright cable viewed from the side.
  const a = path[marker - 1],
    b = path[marker],
    delta = add(b, a, -1);
  const t = Math.min(0.17, 0.18 / longest);
  if (arrow !== "none") {
    const mid = arrow === "both" ? 0.68 : 0.55;
    mesh.tube(
      add(a, delta, mid - t),
      add(a, delta, mid + t),
      0.116,
      0.008,
      color,
    );
    if (arrow === "both")
      mesh.tube(
        add(a, delta, 0.32 + t),
        add(a, delta, 0.32 - t),
        0.116,
        0.008,
        color,
      );
  }
}

// Build the actual rounded outline so the silhouette and thickness
// survive changes in camera angle. Match the radius in the glass shader.
function plaqueRing(size: Point) {
  const ring: number[][] = [];
  const rx = (0.32 * size[1]) / size[0],
    ry = 0.32;
  for (let corner = 0; corner < 4; corner++) {
    const cx = corner === 0 || corner === 3 ? 1 - rx : rx - 1;
    const cy = corner < 2 ? ry - 1 : 1 - ry;
    for (let i = 0; i <= 5; i++) {
      const angle = (-(corner + i / 5) * Math.PI) / 2;
      ring.push([cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)]);
    }
  }
  return ring;
}

// Interpolate normalized local coordinates in the IPPM color attribute.
// The material can then shade the edges in pixels, independent of scale.
export function pane(
  mesh: Geometry,
  at: Point,
  size: Point,
  shape: string,
  flat = false,
  highlighted = false,
) {
  const plaque = shape === "plaque";
  const ring = plaque
    ? plaqueRing(size)
    : shape === "cylinder" || shape === "circle"
      ? Array.from({ length: 48 }, (_, i) => [
          Math.cos((i * Math.PI) / 24),
          -Math.sin((i * Math.PI) / 24),
        ])
      : shape === "diamond"
        ? [
            [1, 0],
            [0, -1],
            [-1, 0],
            [0, 1],
          ]
        : [
            [1, 1],
            [1, -1],
            [-1, -1],
            [-1, 1],
          ];
  const vertical = !plaque && shape !== "diamond" && shape !== "circle";
  function layer(s: number) {
    return ring.map(([x, z]) => {
      const uv: Point = vertical ? [x, s, z] : [x, z, -s];
      const local: Point = flat ? [x, s, z] : uv;
      const p: Point = [
        (local[0] * size[0]) / 2,
        (local[1] * size[1]) / 2,
        (local[2] * size[2]) / 2,
      ];
      const color = add([0.5, 0.5, 0.5], uv, 0.5);
      // IPPM has three color channels. Pack local X into disjoint ranges
      // for idle [0, .25] and highlighted [.75, 1] faces. Each triangle
      // belongs to one pane, so interpolation stays in that range.
      color[0] = color[0] * 0.25 + (highlighted ? 0.75 : 0);
      if (plaque) color[2] = size[1] / size[0];
      return mesh.vertex(add(at, p), color);
    });
  }
  if (mesh.vertices.length / 6 + ring.length * 2 > 65535) mesh.flush();
  const a = layer(-1),
    b = layer(1);
  for (let i = 0; i < a.length; i++) {
    const j = (i + 1) % a.length;
    mesh.indices.push(a[i], a[j], b[j], a[i], b[j], b[i]);
    if (i > 0 && j) mesh.indices.push(a[0], a[j], a[i], b[0], b[i], b[j]);
  }
}
