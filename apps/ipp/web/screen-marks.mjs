import { palette } from "./cyber-glass.mjs";
import { roles } from "./language.mjs";
import { cut, widthOf } from "./semantics.mjs";

/** All of it is the light of an agent. */
const light = roles.agent.text;
const letters = { size: 14 };
const named = { size: 13, face: "name" };
/** How wide the tile beside something is that an agent has read. */
const wide = 4;
/** The most room that a name has before a note. */
const longest = 190;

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
  const box = (x, y, w, h, color = light) =>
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
    const most = width - 40;
    const text = cut(arrow + words, letters, most);
    // Who says it, if there is room for that too.
    const own = widthOf(text, letters);
    const from =
      note && who && own + longest + 14 <= most ? cut(who, named, longest) : "";
    const w = own + (from ? widthOf(from, named) + 14 : 0) + 20;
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
    const say = (label, letters, x, color) => {
      const line = y + (h - letters.size * 1.12) / 2;
      const words = { x, y: line, label, ...letters };
      parts.push({ ...words, color, layer: base + 1 });
    };
    if (from) say(from, named, x + 10, light);
    say(text, letters, x + w - 10 - own, palette.text);
  }
  for (const part of parts) part.group = "mark:all";
  overlay.parts.unshift(...parts);
  // Escape takes away what an agent points at, wherever it is drawn.
  if (marks.length || parts.length) overlay.marks = parts;
}
