import { palette } from "./cyber-glass.mjs";

const size = 14;
const advance = size * 0.54;

// Corner brackets and a note on the Shell's own layer. They sit above every
// application and below menus and dialogs, and they cannot be pressed.
export function drawMarks(overlay, marks, { width, height }, base = 0) {
  if (!marks.length) return;
  const color = palette.amber;
  const parts = [];
  const box = (x, y, w, h) =>
    parts.push({ x, y, w, h, color, alpha: 1, layer: base });
  for (const { rect, visible, note, label, others = [] } of marks) {
    const left = Math.max(4, rect.x - 6),
      right = Math.min(width - 4, rect.x + rect.width + 6);
    // A window seen at an angle is skewed, so each end has its own height.
    const lean = (x) => (rect.slope ?? 0) * (x - rect.x - rect.width / 2);
    const above = (x) => Math.max(4, rect.y + lean(x) - 4),
      below = (x) => Math.min(height - 4, rect.y + rect.height + lean(x) + 4);
    if (visible) {
      const arm = Math.max(
        6,
        Math.min(22, (right - left) / 3, (rect.height + 8) / 3),
      );
      for (const x of [left, right - 2]) {
        const start = x === left ? x : x + 2 - arm;
        const top = above(x),
          bottom = below(x);
        box(start, top, arm, 2);
        box(start, bottom - 2, arm, 2);
        box(x, top, 2, arm);
        box(x, bottom - arm, 2, arm);
      }
    }
    // Point towards something that is off screen instead of hiding it.
    const arrow = visible
      ? ""
      : rect.x + rect.width / 2 < width / 2
        ? "< "
        : "> ";
    const words = note ?? (visible ? "" : label);
    if (!words) continue;
    const text = Array.from(arrow + words)
      .slice(0, Math.floor((width - 40) / advance))
      .join("");
    const w = text.length * advance + 20;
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
    parts.push(
      {
        x,
        y,
        w,
        h,
        color: palette.page,
        alpha: 1,
        layer: base,
        finish: "tip",
      },
      { x: x + 10, y: y + 7, label: text, size, color, layer: base + 1 },
    );
  }
  for (const part of parts) part.group = "mark:all";
  overlay.parts.unshift(...parts);
  overlay.marks = parts;
}
