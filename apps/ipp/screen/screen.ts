import type { Drawing } from "./drawing";

// A small editable starting point for the standalone canvas benchmark.
export const initial = { selected: 0 };
const colors = ["#74f1fb", "#ffd288", "#ff8e86"];

export function press(state: typeof initial, action: string) {
  const index = colors.indexOf(action);
  if (index >= 0) state.selected = index;
}

export function paint(
  p: Drawing,
  state: typeof initial,
  width: number,
  height: number,
) {
  const color = colors[state.selected];
  const wide = width >= 810;
  const w = wide ? 680 : 340;
  const h = wide ? 260 : 412;
  const x = (width - w) / 2;
  const y = (height - h) / 2;
  p.box(0, 0, width, height, "#020c12");
  p.box(x, y, w, h, "#0c2028", 14);
  p.box(x + 24, y + 24, wide ? 292 : w - 48, wide ? h - 48 : 160, color, 8);
  const left = x + (wide ? 356 : 24);
  const top = y + (wide ? 45 : 210);
  p.text(left, top, "IPP canvas", 29, "#f1f8f6");
  p.text(left, top + 50, color.toUpperCase(), 19, color);
  colors.forEach((value, i) => {
    const at = left + 98 * i;
    if (i === state.selected) p.box(at - 4, top + 98, 92, 56, "#f1f8f6", 8);
    p.box(at, top + 102, 84, 48, value, 5, value);
  });
}
