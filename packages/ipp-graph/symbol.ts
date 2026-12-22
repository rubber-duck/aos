import { add, type Geometry } from "./geometry";
import type { Point } from "./layout";

// Small line symbols on the front plane. Unknown labels keep a plain face.
export function symbol(
  mesh: Geometry,
  at: Point,
  label: string,
  store: boolean,
  color: Point,
  scale = 1,
) {
  function line(...points: number[]) {
    const point = (i: number) =>
      add(at, [points[i] * 0.32 * scale, points[i + 1] * 0.32 * scale, 0]);
    for (let i = 2; i < points.length; i += 2)
      mesh.tube(point(i - 2), point(i), 0.021 * scale, 0.021 * scale, color);
  }
  function oval(rx: number, ry: number, y = 0, start = 0, end = 2 * Math.PI) {
    const points: number[] = [];
    for (let i = 0; i <= 24; i++) {
      const angle = start + ((end - start) * i) / 24;
      points.push(rx * Math.cos(angle), y + ry * Math.sin(angle));
    }
    line(...points);
  }
  if (store) {
    oval(0.85, 0.29, 0.72);
    line(-0.85, 0.72, -0.85, -0.68);
    line(0.85, 0.72, 0.85, -0.68);
    for (const y of [0.04, -0.68]) oval(0.85, 0.29, y, Math.PI, 2 * Math.PI);
  } else if (/\b(edge|web|www|internet|browser|client)\b/i.test(label)) {
    oval(1, 1);
    oval(0.45, 1);
    line(-1, 0, 1, 0);
  } else if (/\b(api|code|function|service)\b/i.test(label)) {
    line(-0.45, 1, -1, 1, -1, -1, -0.45, -1);
    line(0.45, 1, 1, 1, 1, -1, 0.45, -1);
    line(-0.22, 0.33, -0.55, 0, -0.22, -0.33);
    line(0.22, 0.33, 0.55, 0, 0.22, -0.33);
  } else if (/\b(cache|stack|layer|queue)\b/i.test(label)) {
    line(-1, 0.35, 0, 0.96, 1, 0.35, 0, -0.25, -1, 0.35);
    for (const y of [-0.04, -0.43]) line(-1, y, 0, y - 0.6, 1, y);
  } else if (/\b(router|gateway|switch|proxy)\b/i.test(label)) {
    line(-1, -0.9, 1, -0.9, 1, -0.21, -1, -0.21, -1, -0.9);
    line(-0.7, -0.21, -1, 1);
    line(0.7, -0.21, 1, 1);
    oval(0.5, 0.53, 0.1, 0.76, 2.38);
    oval(0.26, 0.26, 0.1, 0.76, 2.38);
    line(-0.72, -0.54, -0.54, -0.54);
  } else if (/\b(telemetry|metrics|monitor|logs)\b/i.test(label)) {
    oval(1, 1);
    oval(0.65, 0.65);
    oval(0.18, 0.18);
    line(0, 0, 0.93, 0.87);
  } else if (
    /\b(inference|compute|agent|worker|model|cpu|gpu|ai)\b/i.test(label)
  ) {
    line(-0.72, -0.72, 0.72, -0.72, 0.72, 0.72, -0.72, 0.72, -0.72, -0.72);
    for (const i of [-0.45, 0, 0.45])
      for (const side of [-1, 1]) {
        line(side * 0.72, i, side, i);
        line(i, side * 0.72, i, side);
      }
    line(-0.43, -0.34, -0.16, 0.33, 0.1, -0.34);
    line(-0.35, -0.1, 0.02, -0.1);
    line(0.35, -0.34, 0.35, 0.33);
  } else if (scale > 1) {
    for (const y of [-0.47, 0.47]) {
      line(
        -0.83,
        y - 0.33,
        0.83,
        y - 0.33,
        0.83,
        y + 0.33,
        -0.83,
        y + 0.33,
        -0.83,
        y - 0.33,
      );
      line(-0.6, y, -0.4, y);
    }
  } else return false;
  return true;
}
