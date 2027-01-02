// Cuts a flat outline into triangles, also if it has holes or goes in and out.

import type { Vec2 } from "./types.ts";

const turn = ([a, b]: Vec2, [c, d]: Vec2, [e, f]: Vec2) =>
  (c - a) * (f - b) - (d - b) * (e - a);
const same = (a: Vec2, b: Vec2) => a[0] === b[0] && a[1] === b[1];
/** Whether two lines cross somewhere between their ends. */
const crosses = (a: Vec2, b: Vec2, c: Vec2, d: Vec2) =>
  turn(a, b, c) * turn(a, b, d) < 0 && turn(c, d, a) * turn(c, d, b) < 0;
const inside = (p: Vec2, a: Vec2, b: Vec2, c: Vec2) =>
  turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0;

/**
 * Three indices for each triangle, into the corners of all `loops` in a row. The
 * first one is the outline, counterclockwise, and the others are its holes the
 * other way round.
 */
export function triangulate(loops: Vec2[][]) {
  const points = loops.flat();
  let first = 0;
  const [outline, ...holes] = loops.map((loop) => {
    first += loop.length;
    return loop.map((_, i) => first - loop.length + i);
  });
  // A hole becomes a part of the outline with a cut that leads to it and back.
  let ring = outline;
  const rightmost = (hole: number[]) =>
    Math.max(...hole.map((i) => points[i][0]));
  holes.sort((a, b) => rightmost(b) - rightmost(a));
  for (const [n, hole] of holes.entries()) {
    const walls = [ring, ...holes.slice(n)].flatMap((loop) =>
      loop.map((p, i) => [points[p], points[loop[(i + 1) % loop.length]]]),
    );
    let best: { i: number; j: number; far: number } | undefined;
    for (const i of ring.keys())
      for (const j of hole.keys()) {
        const [a, b] = [points[ring[i]], points[hole[j]]];
        const far = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (best && best.far <= far) continue;
        if (!walls.some(([c, d]) => crosses(a, b, c, d))) best = { i, j, far };
      }
    if (!best) throw Error("Nothing leads from a hole to its outline");
    const { i, j } = best;
    ring = [
      ...ring.slice(0, i + 1),
      ...[...hole.slice(j), ...hole.slice(0, j + 1)],
      ...ring.slice(i),
    ];
  }
  const out: number[] = [];
  ring = [...ring];
  while (ring.length > 3) {
    const count = ring.length;
    // Ears with a wide corner first, so that few triangles are thin.
    let best: { i: number; area: number } | undefined;
    for (let i = 0; i < count; i++) {
      const [a, b, c] = [
        ring[(i + count - 1) % count],
        ring[i],
        ring[(i + 1) % count],
      ].map((n) => points[n]);
      const area = turn(a, b, c);
      if (area < -1e-9 || (best && best.area >= area)) continue;
      const free = ring.every((n) => {
        const p = points[n];
        return same(p, a) || same(p, b) || same(p, c) || !inside(p, a, b, c);
      });
      if (free) best = { i, area };
    }
    const { i } = best ?? { i: 0 };
    out.push(ring[(i + count - 1) % count], ring[i], ring[(i + 1) % count]);
    ring.splice(i, 1);
  }
  return [...out, ...ring];
}
