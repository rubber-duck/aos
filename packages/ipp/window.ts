import type { ObjectValue } from "@aos";
import type { FloorState } from "@ipp/area";

export type WindowAction = {
  action: string;
  label: string;
  icon: "backIcon" | "historyIcon" | "writeIcon" | "closeIcon" | "refreshIcon";
};

type Surface = {
  parts: ObjectValue[];
  controls: ObjectValue[];
  ink: Record<string, number[]>;
  width: number;
  height: number;
  compact: boolean;
  /** Smaller bars, for a window that is mostly text. */
  dense?: boolean;
};

function fit(value: string, size: number, space: number) {
  const chars = Array.from(value);
  const n = Math.max(3, Math.floor(space / (size * 0.54)));
  return chars.length > n ? chars.slice(0, n - 3).join("") + "..." : value;
}

// A simple title bar for single pages such as a settings form.
export function windowHeader(
  { ink, parts, controls, width, height, compact, dense }: Surface,
  header: { title: string; back?: WindowAction; actions?: WindowAction[] },
) {
  const actions = header.actions ?? [];
  const row = compact ? 62 : dense ? 36 : 44;
  const left = header.back ? row + 2 : 16;
  const right = actions.length ? width - actions.length * row - 6 : width - 16;
  const titleSize = compact ? 23 : dense ? 13 : 17;
  const end = compact ? 68 : dense ? 42 : 54;
  const icon = (item: WindowAction, x: number) => {
    const size = compact ? 30 : dense ? 14 : 18;
    parts.push({
      x: x + (row - size) / 2,
      y: (row - size) / 2,
      width: size,
      height: size,
      layer: 3,
      color: ink.text,
      finish: item.icon,
    });
    controls.push({
      x,
      y: 0,
      width: row,
      height: row,
      action: item.action,
      tip: item.label,
    });
  };
  if (header.back) icon(header.back, 0);
  actions.forEach((action, i) => {
    icon(action, width - (actions.length - i) * row);
  });
  parts.push(
    {
      x: left,
      y: (end - 5 - titleSize * 1.1) / 2,
      label: fit(header.title, titleSize, right - left),
      size: titleSize,
      bold: true,
      color: ink.text,
      layer: 4,
    },
    // Inside the page's border, also where a small view draws it wider.
    {
      x: 2,
      y: 2,
      width: width - 4,
      height: end - 7,
      layer: 1,
      color: ink.surface,
      finish: "header",
    },
    { x: 0, y: end - 5, width, height: 0.8, color: ink.line, layer: 2 },
  );
  return { x: 0, y: end, width, height: height - end };
}

export type WindowPanel = {
  id: string;
  title: string;
  action: string;
  /**
   * A few words, and its mark if it works, waits for the user or has ended.
   * `seen` tells that the user has looked at it since.
   */
  status?: { label: string; state?: FloorState; seen?: boolean };
};

export type WindowStack = {
  windows: WindowPanel[];
  front: string;
  behind: number;
  headerHeight: number;
  position: number;
  scrollId: string;
  sidebar?: {
    horizontal: boolean;
    width: number;
    height: number;
    size: number;
    actions: WindowAction[];
  };
};

export type WindowScroll = { id: string; position?: number; delta: number };

// Use the same dimensions for the kit's sidebar flow and projected targets.
// On compact surfaces the rail shares the second row with the context action.
export function windowStack(
  { width, height, ink, controls, parts, compact, dense }: Surface,
  options: {
    windows: WindowPanel[];
    front: string;
    behind: number;
    headerHeight: number;
    position: number;
    scrollId: string;
    sidebar?: WindowAction[];
    context?: { label: string; action: string; expanded: boolean };
  },
  scroll?: WindowScroll,
) {
  const {
    windows,
    front,
    behind,
    scrollId,
    context,
    sidebar: actions,
  } = options;
  const position =
    scroll?.id === scrollId
      ? (scroll.position ?? options.position) + scroll.delta
      : options.position;
  const headerHeight = options.headerHeight;
  const stack: WindowStack = {
    windows,
    front,
    behind,
    headerHeight,
    position,
    scrollId,
  };
  let left = 0;
  let y = headerHeight;
  if (actions?.length) {
    const size = compact ? 56 : dense ? 34 : 44;
    left = compact ? size * actions.length : size;
    const h = compact ? size : height - headerHeight;
    stack.sidebar = {
      horizontal: compact,
      width: left,
      height: h,
      size,
      actions,
    };
    if (!compact)
      parts.push(
        {
          x: 2,
          y,
          width: size - 2,
          height: h - 2,
          color: ink.surface,
          finish: "rail",
          layer: 1,
        },
        { x: size, y, width: 0.8, height: h - 2, color: ink.line, layer: 2 },
      );
    actions.forEach((item, index) => {
      controls.push({
        x: compact ? index * size : 0,
        y: headerHeight + (compact ? 0 : index * size),
        width: size,
        height: size,
        action: item.action,
        tip: item.label,
      });
    });
    if (compact) y += size;
  }
  if (context) {
    const { label, action, expanded } = context;
    const size = compact ? 18 : dense ? 9.5 : 13;
    const row = compact ? 56 : dense ? 23 : 32;
    const x = left + (dense && !compact ? 10 : 16);
    const detail = fit(label, size, width - x - 16 - size * 2);
    const top = headerHeight + (row - size * 1.1) / 2;
    parts.push(
      { x, y: top, label: detail, size, color: ink.text, layer: 4 },
      {
        x: x + Array.from(detail).length * size * 0.54 + 7,
        y: top + 1,
        width: size,
        height: size,
        color: ink.text,
        layer: 4,
        finish: expanded ? "collapseIcon" : "expandIcon",
        // On a page that lists what can open, its arrow turns over.
        flow: true,
        turns: action,
      },
    );
    controls.push({
      x: left,
      y: headerHeight,
      width: width - left,
      height: row,
      action,
      tip: label,
    });
    y = Math.max(y, headerHeight + row);
  }
  if (compact) left = 0;
  return {
    stack,
    content: { x: left, y, width: width - left, height: height - y },
  };
}
