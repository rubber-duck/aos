// Finds a place for the words on links. They stand on the tiles next to their
// own link, where neither another name nor another link gets in the way.
import type { Point } from "./layout";
import {
  captionSize,
  inset,
  linkReach,
  type Plan,
  solids,
  textWidth,
} from "./platforms";

type Rect = [left: number, low: number, right: number, high: number];

// Everything written stands upright and faces the viewer. Seen from any one
// side, that makes it a rectangle in these coordinates.
const views = [
  { yaw: 17, pitch: 24 },
  { yaw: 14, pitch: 39 },
].map(({ yaw, pitch }) => {
  const [a, b] = [yaw, pitch].map((n) => (n * Math.PI) / 180);
  const [across, up] = [Math.tan(a), Math.tan(b) / Math.cos(a)];
  return ([x, y, z]: Point) => [x - across * z, y - up * z];
});
type View = (typeof views)[number];

function cover(view: View, points: Point[], margin = 0): Rect {
  const at = points.map(view);
  const [u, v] = [0, 1].map((k) => at.map((p) => p[k]));
  return [
    Math.min(...u) - margin,
    Math.min(...v) - margin,
    Math.max(...u) + margin,
    Math.max(...v) + margin,
  ];
}
const meets = (a: Rect, b: Rect) =>
  a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

// Short pieces, so that a slanted line covers no more than itself.
function pieces(path: Point[]) {
  return path.slice(1).flatMap((to, i) => {
    const from = path[i];
    const length = Math.max(...to.map((n, k) => Math.abs(n - from[k])));
    const count = Math.max(1, Math.round(length * 2));
    const at = (n: number) =>
      from.map((v, k) => v + ((to[k] - v) * n) / count) as Point;
    return Array.from({ length: count }, (_, n) => [at(n), at(n + 1)]);
  });
}

export type Written = { text: string; at: Point; size: number };
const height = captionSize * 1.1;

/** Texts that are already there: the names of blocks and trays. */
export function corners({ text, at: [x, y, z], size }: Written): Point[] {
  const [right, half] = [x + textWidth(text, size), 0.55 * size];
  return [
    [x, y - half, z],
    [right, y + half, z],
  ];
}

/**
 * Places the text of each link. `at` is the left end of its middle line. A text
 * without a free place is left out.
 */
export function placeCaptions(
  links: readonly { text: string; path: Point[] }[],
  names: readonly Written[],
  { blocks, slabs, width }: Plan,
): (Written | undefined)[] {
  if (!links.some(({ text }) => text)) return [];
  const lines = links.map(({ path }) => pieces(path));
  const solid = blocks.flatMap((block) =>
    solids(block.node).map(({ x, w, near, far, top }): Point[] => {
      const front = block.z + block.d;
      return [
        [block.x + x + inset, block.y, front - near - inset],
        [block.x + x + w - inset, block.y + top, front - far + inset],
      ];
    }),
  );
  const taken = views.map((view) => [
    ...solid.map((b) => cover(view, b)),
    ...names.map((n) => cover(view, corners(n), 0.08)),
  ]);
  const runs = lines.map((line) =>
    views.map((view) => line.map((piece) => cover(view, piece, linkReach))),
  );
  const key = (p: Point) => p.join();
  const used = new Map<string, number>();
  for (const line of lines)
    for (const [from, to] of line)
      for (const name of [key(from) + key(to), key(to) + key(from)])
        used.set(name, (used.get(name) ?? 0) + 1);
  return links.map(({ text }, index): Written | undefined => {
    if (!text) return undefined;
    const w = textWidth(text, captionSize);
    const line = lines[index];
    // Only where the link runs alone, or nobody could tell whose text it is.
    const places = line.flatMap(([from, to], i) => {
      if (used.get(key(from) + key(to)) !== 1) return [];
      const off = Math.abs(i + 0.5 - line.length / 2);
      const flat = from[1] === to[1];
      const y = Math.min(from[1], to[1]) + 0.14 + height / 2;
      const options: { at: Point; cost: number }[] = [];
      for (const n of [from, to]) {
        const [x, , z] = n;
        if (flat && from[0] !== to[0])
          options.push({ at: [x - w / 2, y, z], cost: off });
        else
          for (const side of [0.2, 0.45, 0.7])
            options.push(
              { at: [x + side, y, z], cost: off + 6 + side },
              { at: [x - side - w, y, z], cost: off + 7 + side },
            );
      }
      return options;
    });
    places.sort((a, b) => a.cost - b.cost);
    for (const { at } of places) {
      const [x, y, z] = at;
      if (x < 0 || x + w > width) continue;
      // Beside a step there is no space for it.
      const within = slabs.some(
        (s) =>
          s.high > y - height / 2 &&
          x < s.x + s.w &&
          x + w > s.x &&
          z > s.z &&
          z < s.z + s.d,
      );
      if (within) continue;
      const found = { text, at, size: captionSize };
      const rects = views.map((view) => cover(view, corners(found)));
      const free = rects.every(
        (rect, k) =>
          !taken[k].some((other) => meets(rect, other)) &&
          !runs.some((run) => run[k].some((piece) => meets(rect, piece))),
      );
      if (!free) continue;
      for (const [k, rect] of rects.entries()) taken[k].push(rect);
      return found;
    }
    return undefined;
  });
}
