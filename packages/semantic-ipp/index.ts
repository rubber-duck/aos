// Draws the vocabulary with IPP. Each element is painted, made pressable and
// described in one step, so what an assistant reads matches what is shown.
import {
  element,
  type Region,
  type SemanticNode,
  vocabulary,
} from "@aos/semantic-vocabulary";
import {
  formatMermaid,
  type Graph,
  type GraphOptions,
  type GraphVolume,
  graphView,
  mermaidNames,
  parseMermaid,
} from "@ipp/graph";

type Json = Record<string, unknown>;
type Tone = "text" | "neutral" | "accent" | "amber" | "error";
/** What matters more or less than the rest. The look is up to this package. */
export type Weight = {
  emphasis?: "high" | "low";
  size?: "small" | "medium" | "large";
  attention?: boolean;
  disabled?: boolean;
};
type Base = { id: string; label: string } & Weight;
/** Straight-alpha sRGB pixels, four bytes each, from the top left. */
export type Pixels = { width: number; height: number; rgba: Uint8Array };
/** `action` is what your actor receives in `app.press`. */
export type Element =
  | (Base & {
      type: "group";
      children: readonly Element[];
      /** Below each other unless you say so. A narrow space starts new rows. */
      arrange?: "column" | "row" | "grid";
    })
  | (Base & { type: "text"; tone?: Tone; large?: boolean })
  | (Base & {
      type: "item";
      kind?: string;
      detail?: string;
      status?: string;
      tone?: Tone;
      selected?: boolean;
      action?: string;
    })
  | (Base & { type: "link"; target: string; action: string })
  | (Base & { type: "button"; action: string })
  | (Base & {
      type: "choice";
      options: readonly { id: string; label: string }[];
      /** One option, or a list when several can be picked. */
      selected?: string | readonly string[];
      /** Receives the option as `action:optionId`. */
      action: string;
    })
  | (Base & {
      type: "input";
      /** What has been typed. Empty shows the placeholder. */
      value?: string;
      placeholder?: string;
      /** Pressed to start typing. The Shell owns the keyboard. */
      action: string;
    })
  | (Base & {
      type: "image";
      pixels: Pixels;
      /** Tallest it may become. It keeps its shape and never grows. */
      height?: number;
    })
  /** Without a value it is under way for an unknown time. */
  | (Base & { type: "progress"; value?: number; status?: string })
  | (Base & {
      type: "table";
      columns: readonly string[];
      rows: readonly { id: string; cells: readonly string[] }[];
      /** Makes rows pressable. Receives the row as `action:rowId`. */
      action?: string;
      selected?: string;
    });

const drawn = [
  "group",
  "text",
  "item",
  "link",
  "button",
  "choice",
  "input",
  "image",
  "progress",
  "table",
  "graph",
];
/** Elements in the vocabulary that this adapter cannot draw yet. */
export const gaps = Object.keys(vocabulary).filter((r) => !drawn.includes(r));

export type Surface = {
  parts: Json[];
  controls: Json[];
  ink: Record<string, number[]>;
  /** Taller touch targets and larger text for a phone. */
  compact: boolean;
  /** Size of text and targets. Follows `compact` when left out. */
  scale?: number;
};

const advance = 0.54;
function fit(value: string, size: number, space: number) {
  const chars = Array.from(value);
  const n = Math.max(1, Math.floor(space / (size * advance)));
  return chars.length > n ? `${chars.slice(0, n - 1).join("")}…` : value;
}
// Break between words, and inside a word only when it is wider than a line.
function wrap(value: string, size: number, space: number) {
  const n = Math.max(1, Math.floor(space / (size * advance)));
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(/\s+/)) {
    const joined = line ? `${line} ${word}` : word;
    if (Array.from(joined).length <= n) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    const chars = Array.from(word);
    while (chars.length > n) lines.push(chars.splice(0, n).join(""));
    line = chars.join("");
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Draw elements from top to bottom in `area`. Put the returned `elements` in
 * the window layout next to its parts and controls. Elements that do not fit
 * are left out of both the window and the description, and counted in `left`.
 * `stops` are the heights where an element or a line of text begins.
 */
export function drawElements(
  { parts, controls, ink, compact, scale = compact ? 1.45 : 1 }: Surface,
  area: Region,
  content: readonly Element[],
) {
  const size = 15 * scale;
  const small = 12 * scale;
  const row = 34 * scale;
  const gap = 8 * scale;
  const bottom = area.y + area.height;
  const stops: number[] = [];
  let y = area.y;
  let left = 0;
  // The right end of the space for the element being drawn.
  let edge = area.x + area.width;

  function box(at: Region, color: number[], layer: number, finish?: string) {
    parts.push({ ...at, color, layer, ...(finish && { finish }) });
  }
  function text(
    x: number,
    top: number,
    value: string,
    space: number,
    { font = size, color = ink.text, bold = false, end = false } = {},
  ) {
    const label = fit(value, font, space);
    const width = Array.from(label).length * font * advance;
    if (label)
      parts.push({
        x: end ? x - width : x,
        y: top,
        label,
        size: font,
        color,
        layer: 4,
        ...(bold && { bold }),
      });
    return width;
  }
  const middle = (at: Region, font: number) =>
    at.y + (at.height - font * 1.1) / 2;
  function press(at: Region, action: string, tip?: string) {
    controls.push({ ...at, action, ...(tip && { tip }) });
  }
  // Reserve a full-width strip, or say that the window has run out.
  function strip(height: number, x: number): Region | undefined {
    if (y + height > bottom) {
      left++;
      return;
    }
    const at = { x, y, width: edge - x, height };
    stops.push(y);
    y += height + gap;
    return at;
  }
  // Side by side while each has room for a short label and its state.
  function place(
    items: readonly Element[],
    x: number,
    arrange: "column" | "row" | "grid" = "column",
  ) {
    const right = edge;
    const fits = Math.floor((right - x + gap) / (130 * scale + gap));
    const wanted =
      arrange === "grid" ? Math.ceil(Math.sqrt(items.length)) : items.length;
    const columns = Math.max(1, Math.min(fits, wanted));
    if (arrange === "column" || columns < 2)
      return items.map((item) => draw(item, x));
    const width = (right - x + gap) / columns;
    const nodes: ReturnType<typeof draw>[] = [];
    for (let i = 0; i < items.length; i += columns) {
      const top = y;
      let low = y;
      for (const [k, item] of items.slice(i, i + columns).entries()) {
        y = top;
        edge = x + (k + 1) * width - gap;
        nodes.push(draw(item, x + k * width));
        low = Math.max(low, y);
      }
      y = low;
    }
    edge = right;
    return nodes;
  }

  function draw(value: Element, x: number): SemanticNode | undefined {
    const { id, label, emphasis, attention, disabled } = value;
    const bold = emphasis === "high";
    const quiet = disabled || emphasis === "low";
    // What a label looks like, unless its element says otherwise.
    const plain = attention ? ink.amber : quiet ? ink.neutral : ink.text;
    const heading = { font: small, color: attention ? ink.amber : ink.neutral };
    switch (value.type) {
      case "group": {
        const font = bold ? size : small;
        const at = strip(font * 1.4, x);
        if (!at) return;
        const color = bold ? plain : heading.color;
        text(x, at.y, label, at.width, { font, color, bold });
        const inside = x + 12 * scale;
        const children = place(value.children, inside, value.arrange).filter(
          (node) => node !== undefined,
        );
        return element("group", id, label, {
          at: { ...at, height: y - gap - at.y },
          state: { count: value.children.length, attention, disabled },
          children,
        });
      }
      case "text": {
        const large = value.large || value.size === "large";
        const font = size * (large ? 1.7 : value.size === "small" ? 0.8 : 1);
        const lines = wrap(label, font, edge - x);
        const at = strip(font * 1.3 * lines.length, x);
        if (!at) return;
        const color = value.tone && !attention ? ink[value.tone] : plain;
        for (const [i, line] of lines.entries()) {
          const top = at.y + i * font * 1.3;
          if (i) stops.push(top);
          text(x, top, line, at.width, { font, color, bold: large || bold });
        }
        return element("text", id, label, { at, state: { attention } });
      }
      case "item": {
        const { kind, detail, status, tone, selected } = value;
        const at = strip(detail ? row * 1.4 : row, x);
        if (!at) return;
        box(
          at,
          selected ? ink.focus : ink.surface,
          1,
          selected ? "current" : attention ? "attention" : "row",
        );
        const mark = attention ? ink.amber : ink[tone ?? "accent"];
        parts.push({ ...at, width: 5, color: mark, layer: 2 });
        const room = at.width - 24 * scale;
        const used = status
          ? text(
              x + at.width - 10 * scale,
              at.y + 9 * scale,
              status,
              room / 2,
              {
                font: small,
                color: selected
                  ? ink.text
                  : attention
                    ? ink.amber
                    : ink[tone ?? "accent"],
                end: true,
              },
            )
          : 0;
        text(x + 14 * scale, at.y + 8 * scale, label, room - used - gap, {
          color: quiet ? ink.neutral : ink.text,
          bold,
        });
        if (detail)
          text(x + 14 * scale, at.y + 28 * scale, detail, room, {
            font: small,
            color: selected ? ink.text : ink.neutral,
          });
        const action = disabled ? undefined : value.action;
        if (action) press(at, action, label);
        const state = { selected, attention, status, detail, disabled };
        const node = element("item", id, label, { at, kind, state });
        return action ? node : { ...node, actions: [] };
      }
      case "link":
      case "button": {
        const at = strip(row, x);
        if (!at) return;
        if (value.type === "button")
          box(at, ink.surface, 2, bold && !disabled ? "primary" : "key");
        const width = text(
          x + 14 * scale,
          middle(at, size),
          label,
          at.width - 28,
          {
            color:
              value.type === "link" && !disabled && !attention
                ? ink.accent
                : plain,
            bold,
          },
        );
        if (value.type === "link")
          box(
            { x: x + 14 * scale, y: at.y + at.height * 0.76, width, height: 1 },
            ink.accent,
            2,
          );
        if (!disabled) press(at, value.action);
        const state = { attention, disabled };
        return value.type === "link"
          ? element("link", id, label, {
              at,
              state: { ...state, target: value.target },
            })
          : element("button", id, label, { at, state });
      }
      case "choice": {
        const { options } = value;
        const picked = [value.selected ?? []].flat();
        const above = small * 1.5;
        // Share one row while every label fits, then use more rows.
        const longest = Math.max(
          ...options.map((o) => Array.from(o.label).length),
        );
        const columns = Math.max(
          1,
          Math.min(
            options.length,
            Math.floor(
              (edge - x) / (longest * size * advance + 20 * scale + 4),
            ),
          ),
        );
        const lines = Math.ceil(options.length / columns);
        const at = strip(above + lines * row + (lines - 1) * 4, x);
        if (!at) return;
        text(x, at.y, label, at.width, heading);
        const width = at.width / columns;
        for (const [i, option] of options.entries()) {
          const cell = {
            x: x + (i % columns) * width,
            y: at.y + above + Math.floor(i / columns) * (row + 4),
            width: width - 4,
            height: row,
          };
          const chosen = picked.includes(option.id);
          box(
            cell,
            chosen ? ink.focus : ink.surface,
            2,
            chosen ? "current" : "field",
          );
          text(
            cell.x + 10 * scale,
            middle(cell, size),
            option.label,
            width - 20 * scale,
            {
              color: disabled ? ink.neutral : ink.text,
            },
          );
          if (!disabled)
            press(cell, `${value.action}:${option.id}`, option.label);
        }
        return element("choice", id, label, {
          at,
          state: {
            selected: options
              .filter((o) => picked.includes(o.id))
              .map((o) => o.label)
              .join(", "),
            options: options.map((o) => o.label).join(", "),
            attention,
            disabled,
          },
        });
      }
      case "input": {
        const { value: typed = "", placeholder = "" } = value;
        const above = small * 1.5;
        const at = strip(above + row, x);
        if (!at) return;
        text(x, at.y, label, at.width, heading);
        const field = { ...at, y: at.y + above, height: row };
        box(field, ink.surface, 2, "field");
        text(
          x + 10 * scale,
          middle(field, size),
          typed || placeholder,
          at.width - 20 * scale,
          { color: typed && !disabled ? ink.text : ink.neutral },
        );
        if (!disabled) press(field, value.action, label);
        // The description says whether something was typed, never what.
        return element("input", id, label, {
          at,
          state: { empty: !typed, purpose: placeholder, attention, disabled },
        });
      }
      case "image": {
        const { width, height, rgba } = value.pixels;
        if (
          !(width > 0 && height > 0) ||
          rgba.length !== width * height * 4 ||
          rgba.length > 16_777_216
        )
          throw Error(`${id} needs 4 bytes per pixel, up to 16 MB`);
        const space = edge - x;
        const shrink = Math.min(
          1,
          space / width,
          (value.height ?? 240 * scale) / height,
        );
        const at = strip(height * shrink, x);
        if (!at) return;
        const shown = { ...at, width: width * shrink };
        parts.push({ ...shown, image: value.pixels, layer: 2 });
        return element("image", id, label, { at: shown });
      }
      case "progress": {
        const known = value.value !== undefined;
        const amount = Math.max(0, Math.min(1, value.value ?? 0));
        const above = small * 1.5;
        const at = strip(above + 6 * scale, x);
        if (!at) return;
        const status =
          value.status ?? (known ? `${Math.round(amount * 100)}%` : "Working");
        text(x, at.y, label, at.width * 0.7, { font: small, color: plain });
        text(x + at.width, at.y, status, at.width * 0.3, {
          font: small,
          color: ink.accent,
          end: true,
        });
        const bar = { ...at, y: at.y + above, height: 6 * scale };
        box(bar, ink.line, 1, "track");
        if (amount)
          box({ ...bar, width: bar.width * amount }, ink.accent, 2, "run");
        // A light runs along what is done, or along all of it when nobody
        // knows how much that is.
        if (amount < 1)
          box(
            { ...bar, width: bar.width * (amount || 1) },
            ink.text,
            3,
            "glint",
          );
        return element("progress", id, label, {
          at,
          state: {
            value: known ? Math.round(amount * 100) / 100 : undefined,
            attention,
            status: value.status ?? (known ? undefined : status),
          },
        });
      }
      case "table": {
        const { columns, rows, action, selected } = value;
        const line = small * (action ? 2.4 : 1.7);
        const top = strip(small * 1.5, x);
        if (!top) return;
        text(x, top.y, label, top.width, heading);
        const width = top.width / Math.max(1, columns.length);
        const cells = (values: readonly string[], color: number[]) => {
          y -= gap;
          const at = strip(line, x);
          if (!at) {
            y += gap;
            return;
          }
          for (const [i, cell] of values.slice(0, columns.length).entries())
            text(x + i * width, middle(at, small), cell, width - 6, {
              font: small,
              color,
            });
          box({ ...at, y: at.y + line - 1, height: 1 }, ink.line, 1);
          return at;
        };
        cells(columns, ink.accent);
        const children = rows.flatMap(({ id: name, cells: values }) => {
          const at = cells(values, name === selected ? ink.accent : ink.text);
          if (!at) return [];
          if (name === selected) box(at, ink.focus, 1, "current");
          if (action && !disabled) press(at, `${action}:${name}`);
          const node = element(
            "item",
            `${id}/${name}`,
            values.join(" · ") || name,
            { at, kind: "row", state: { selected: name === selected } },
          );
          return [action ? node : { ...node, actions: [] }];
        });
        return element("table", id, label, {
          at: { ...top, height: y - gap - top.y },
          state: { columns: columns.join(", "), rows: rows.length, attention },
          children,
        });
      }
    }
  }
  const elements = place(content, area.x).filter((node) => node !== undefined);
  return { elements, height: Math.max(0, y - gap - area.y), left, stops };
}

/**
 * The name of a graph in its drawing, which has only plain characters. Every
 * other one is written as its code, so two IDs never get the same name.
 */
export const graphViewId = (id: string) =>
  id.replace(
    /[^a-zA-Z0-9-]/gu,
    (c) => `_${(c.codePointAt(0) ?? 0).toString(16)}_`,
  );

export type GraphElement = { id: string; label: string } & {
  /** Mermaid, with optional layout annotations, or graph data. */
  graph: string | Graph;
} & Omit<GraphOptions, "id">;

/**
 * Prepare a graph for `createGraphScene` in 3D. Put `node` in the surface's
 * `elements`. An assistant reads it as Mermaid.
 */
export function graphElement(
  { id, label, graph: input, focus, attention = [], ...options }: GraphElement,
  before?: { view: object },
) {
  const graph = typeof input === "string" ? parseMermaid(input) : input;
  const names = mermaidNames(graph);
  const originals = new Map([...names].map(([from, to]) => [to, from]));
  const name = (value: string) => names.get(value) ?? value;
  const source = formatMermaid(graph);
  // Give the drawing the names used in the text, so both find the same node.
  const view = graphView(
    parseMermaid(source),
    {
      ...options,
      id: graphViewId(id),
      ...(focus !== undefined && { focus: name(focus) }),
      attention: attention.map(name),
    },
    before?.view,
  );
  return {
    view,
    node: {
      ...element("graph", id, label, { source, view: view.id }),
      ...(focus !== undefined && { state: { focus: name(focus) } }),
    } satisfies SemanticNode,
    /** Your own node ID for a pressed volume of this graph. */
    pressed: (volume?: Pick<GraphVolume, "viewId" | "nodeId">) =>
      volume?.viewId === view.id ? originals.get(volume.nodeId) : undefined,
  };
}
