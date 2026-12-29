import { palette } from "./cyber-glass.mjs";

const size = 14;
const advance = size * 0.54;
/** How wide the tile beside something is that an agent has read. */
const wide = 4;
/** The most letters of a name that stand before a note. */
const longest = 24;

// What only the Shell can draw of an agent that looks or points: on a card of
// its own, and the note. In the World, floors have the light, see senses.mjs.
// It lies above every application and below menus and dialogs, and it cannot be
// pressed. `who` points, and `read` are the marks on cards.
export function drawMarks(
  overlay,
  marks,
  { width, height },
  { base = 0, read = [], who } = {},
) {
  const parts = [];
  const box = (x, y, w, h, color = palette.text) =>
    parts.push({ x, y, w, h, color, alpha: 1, layer: base });
  for (const { rect, held } of read) {
    // Like the tile beside a row in the World.
    const x = rect.x - wide - 3;
    const y = rect.y + 2,
      h = Math.max(4, rect.height - 4);
    if (!held) box(x, y, wide, h);
    else {
      box(x, y, 1, h);
      box(x + wide - 1, y, 1, h);
      box(x, y, wide, 1);
      box(x, y + h - 1, wide, 1);
    }
  }
  for (const mark of marks) {
    const { rect, visible, card, note, label, others = [] } = mark;
    const left = Math.max(4, rect.x - 6),
      right = Math.min(width - 4, rect.x + rect.width + 6);
    // A window seen at an angle is skewed, so each end has its own height.
    const lean = (x) => (rect.slope ?? 0) * (x - rect.x - rect.width / 2);
    const above = (x) => Math.max(4, rect.y + lean(x) - 4),
      below = (x) => Math.min(height - 4, rect.y + rect.height + lean(x) + 4);
    if (visible && card) {
      const [top, bottom] = [above(left), below(left)];
      box(left, top, right - left, 2);
      box(left, bottom - 2, right - left, 2);
      box(left, top, 2, bottom - top);
      box(right - 2, top, 2, bottom - top);
    }
    // Point towards something that is off screen instead of hiding it.
    const arrow = visible
      ? ""
      : rect.x + rect.width / 2 < width / 2
        ? "< "
        : "> ";
    const words = note ?? (visible ? "" : label);
    if (!words) continue;
    const most = Math.floor((width - 40) / advance);
    const text = Array.from(arrow + words)
      .slice(0, most)
      .join("");
    // Who says it, if there is room for that too.
    const name = who?.length > longest ? `${who.slice(0, longest - 1)}…` : who;
    const from = note && name && text.length + longest + 2 <= most ? name : "";
    const w = (text.length + (from && from.length + 2)) * advance + 20;
    const h = 30;
    const fit = ([x, y]) => [
      Math.max(6, Math.min(width - w - 6, x)),
      Math.max(60, Math.min(height - 66 - h, y)),
    ];
    // Try each side and keep the one that covers the least.
    const middle = (x) => rect.y + rect.height / 2 + lean(x) - h / 2;
    const covered = ([x, y]) =>
      [rect, ...others].reduce(
        (sum, o) =>
          sum +
          Math.max(0, Math.min(x + w, o.x + o.width) - Math.max(x, o.x)) *
            Math.max(0, Math.min(y + h, o.y + o.height) - Math.max(y, o.y)),
        0,
      );
    const places = [
      [left, below(left) + 6],
      [right + 10, middle(right)],
      [left - w - 10, middle(left)],
      [left, above(left) - h - 6],
    ].map(fit);
    const [x, y] = visible
      ? places.reduce((best, p) => (covered(p) < covered(best) ? p : best))
      : fit([rect.x, rect.y]);
    parts.push({
      x,
      y,
      w,
      h,
      color: palette.page,
      alpha: 1,
      layer: base,
      finish: "tip",
    });
    const say = (label, x, color) =>
      parts.push({ x, y: y + 7, label, size, color, layer: base + 1 });
    if (from) say(from, x + 10, palette.neutral);
    say(text, x + w - 10 - text.length * advance, palette.text);
  }
  for (const part of parts) part.group = "mark:all";
  overlay.parts.unshift(...parts);
  // Escape takes away what an agent points at, wherever it is drawn.
  if (marks.length || parts.length) overlay.marks = parts;
}
