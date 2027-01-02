// The light that runs between a thing in the World and one in the Shell. When
// something asks for the user, its light ends at the button of what waits. An
// actor that uses a control of the Shell leads to that control, and the answer
// of the user runs back. It goes up to the edge of the screen, along it and down
// again, so it never crosses what stands in the middle. grid/ground.tsx draws it.

/** Where it runs along the edge of the screen, in pixels from there. */
export const leadEdge = 7;
/** How long its tail is, in pixels, and how many it runs in a second. */
export const leadTail = 240;
const speed = 1700;

/** The part of a page for a light in `color`. Each needs a `key` of its own. */
export function leadPart(key, from, to, color) {
  const [ax, ay] = from,
    [bx, by] = to;
  return {
    ...{ finish: "lead", key, from, to, color, layer: 90 },
    ...{ x: 0, y: 0, w: Math.max(ax, bx) + 16, h: Math.max(ay, by) + 16 },
  };
}
/** How long its way is, and after how many seconds it is there. */
export function leadWay({ from: [ax, ay], to: [bx, by] }) {
  const up = (y) => Math.max(0, y - leadEdge);
  const length = up(ay) + Math.abs(bx - ax) + up(by);
  return { length, seconds: length / speed };
}
