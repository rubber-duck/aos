// Where the names of a graph are, and what covers them. Everything written
// stands upright and faces the viewer. Seen from any one side, that makes it a
// rectangle.
import type { Face } from "@ipp/letters";
import type { Placed, Point } from "./layout";
import {
  bodyHeight,
  inset,
  labelSize,
  lineHeight,
  lip,
  nameLines,
  type Plan,
  shorten,
  textWidth,
  trayName,
} from "./platforms";

/** `at` is the left end of its middle line. */
export type Written = { text: string; at: Point; size: number; face: Face };
type Rect = [left: number, low: number, right: number, high: number];

/** The opening views of a desktop and of a phone. */
export const views = [
  { yaw: 17, pitch: 24 },
  { yaw: 14, pitch: 39 },
].map(({ yaw, pitch }) => {
  const [a, b] = [yaw, pitch].map((n) => (n * Math.PI) / 180);
  const [across, up] = [Math.tan(a), Math.tan(b) / Math.cos(a)];
  const see = ([x, y, z]: Point) => [x - across * z, y - up * z];
  return Object.assign(see, { across, up });
});
type View = (typeof views)[number];

/** What is between two points on the screen. */
export function cover(view: View, points: Point[], margin = 0): Rect {
  const at = points.map(view);
  const [u, v] = [0, 1].map((k) => at.map((p) => p[k]));
  return [
    Math.min(...u) - margin,
    Math.min(...v) - margin,
    Math.max(...u) + margin,
    Math.max(...v) + margin,
  ];
}
export const meets = (a: Rect, b: Rect) =>
  a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** The lower left and the upper right corner of a text. */
export function corners({ text, at: [x, y, z], size, face }: Written): Point[] {
  const [right, half] = [x + textWidth(text, size, face), 0.55 * size];
  return [
    [x, y - half, z],
    [right, y + half, z],
  ];
}

/** The names on the fronts of the trays, and those of the blocks by line. */
export function namesOf({ slabs, blocks }: Plan) {
  const trays = slabs.flatMap(({ kind, label, x, z, d, high }): Written[] =>
    kind === "tray" && label
      ? [
          {
            text: shorten(label),
            at: [x + 0.3, high - 0.5, z + d - inset + 0.02],
            size: trayName,
            face: "name",
          },
        ]
      : [],
  );
  const nodes = blocks.flatMap(({ node, x, y, z, w, d }) => {
    const size = labelSize(node);
    return nameLines(node).map(
      (text, i, { length }): Written & { node: Placed } => {
        const up = ((length - 1) / 2 - i) * lineHeight * size;
        const middle = y + (bodyHeight(node) - lip) / 2;
        const left = x + (w - textWidth(text, size)) / 2;
        return {
          node,
          text,
          at: [left, middle + up, z + d - inset + 0.02],
          size,
          face: "name",
        };
      },
    );
  });
  return { trays, nodes };
}
