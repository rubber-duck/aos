// IPPM v1. The three color lanes carry interpolated coordinates for the
// procedural materials. The scene needs no external images or mesh files.
type Point = [number, number, number];
class Mesh {
  private vertices: number[] = [];
  private indices: number[] = [];

  vertex(position: Point, color: Point) {
    this.vertices.push(...position, ...color);
    return this.vertices.length / 6 - 1;
  }
  quad(a: number, b: number, c: number, d: number) {
    this.indices.push(a, b, c, a, c, d);
  }
  bytes() {
    const data = new ArrayBuffer(
      16 + this.vertices.length * 4 + this.indices.length * 2,
    );
    const view = new DataView(data);
    view.setUint32(0, 0x4950504d);
    view.setUint32(4, 1, true);
    view.setUint32(8, this.vertices.length / 6, true);
    view.setUint32(12, this.indices.length, true);
    let at = 16;
    for (const n of this.vertices) {
      view.setFloat32(at, n, true);
      at += 4;
    }
    for (const n of this.indices) {
      view.setUint16(at, n, true);
      at += 2;
    }
    return data;
  }
}

export function waveform() {
  const m = new Mesh();
  const segments = 240;
  for (let i = 0; i < 48; i++) {
    for (let j = 0; j <= segments; j++) {
      const x = (2 * j) / segments - 1;
      const t = i / 48;
      const k = m.vertex([x, -1, 0], [t, 0, 0]);
      m.vertex([x, 1, 0], [t, 1, 0]);
      if (j) m.quad(k - 2, k, k + 1, k - 1);
    }
  }
  return m.bytes();
}
