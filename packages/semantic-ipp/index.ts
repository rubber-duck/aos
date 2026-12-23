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
type Base = { id: string; label: string };
/** Straight-alpha sRGB pixels, four bytes each, from the top left. */
export type Pixels = { width: number; height: number; rgba: Uint8Array };
/** `action` is what your actor receives in `app.press`. */
export type Element =
  | (Base & { type: "group"; children: readonly Element[] })
  | (Base & { type: "text"; tone?: Tone; large?: boolean })
  | (Base & {
      type: "item";
      kind?: string;
      detail?: string;
      status?: string;
      tone?: Tone;
      attention?: boolean;
      selected?: boolean;
      action?: string;
    })
  | (Base & { type: "link"; target: string; action: string })
  | (Base & { type: "button"; action: string; disabled?: boolean })
  | (Base & {
      type: "choice";
      options: readonly { id: string; label: string }[];
      /** One option, or a list when several can be picked. */
      selected?: string | readonly string[];
      /** Receives the option as `action:optionId`. */
      action: string;
      disabled?: boolean;
    })
  | (Base & {
      type: "input";
      /** What has been typed. Empty shows the placeholder. */
      value?: string;
      placeholder?: string;
      /** Pressed to start typing. The Shell owns the keyboard. */
      action: string;
      disabled?: boolean;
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
function wrap(value: string, size: number, space: number, most = 12) {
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
  if (lines.length > most) lines.splice(most - 1, Infinity, `${line}…`);
  return lines;
}

/**
 * Draw elements from top to bottom in `area`. Put the returned `elements` in
 * the window layout next to its parts and controls. Elements that do not fit
 * are left out of both the window and the description, and counted in `left`.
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
  let y = area.y;
  let left = 0;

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
    const at = { x, y, width: area.x + area.width - x, height };
    y += height + gap;
    return at;
  }

  function draw(value: Element, x: number): SemanticNode | undefined {
    const { id, label } = value;
    switch (value.type) {
      case "group": {
        const at = strip(small * 1.4, x);
        if (!at) return;
        text(x, at.y, label, at.width, { font: small, color: ink.neutral });
        const children = value.children
          .map((child) => draw(child, x + 12 * scale))
          .filter((node) => node !== undefined);
        return element("group", id, label, {
          at: { ...at, height: y - gap - at.y },
          state: { count: value.children.length },
          children,
        });
      }
      case "text": {
        const font = value.large ? size * 1.7 : size;
        const lines = wrap(label, font, area.x + area.width - x);
        const at = strip(font * 1.3 * lines.length, x);
        if (!at) return;
        for (const [i, line] of lines.entries())
          text(x, at.y + i * font * 1.3, line, at.width, {
            font,
            color: ink[value.tone ?? "text"],
            bold: value.large,
          });
        return element("text", id, label, { at });
      }
      case "item": {
        const { kind, detail, status, tone, selected, attention } = value;
        const at = strip(detail ? row * 1.4 : row, x);
        if (!at) return;
        box(at, selected ? ink.focus : ink.surface, 1, "row");
        const mark = attention ? ink.amber : ink[tone ?? "accent"];
        box({ ...at, width: 3, x: x + 3 }, mark, 2);
        const room = at.width - 24 * scale;
        const used = status
          ? text(
              x + at.width - 10 * scale,
              at.y + 9 * scale,
              status,
              room / 2,
              {
                font: small,
                color: attention ? ink.amber : ink[tone ?? "neutral"],
                end: true,
              },
            )
          : 0;
        text(x + 14 * scale, at.y + 8 * scale, label, room - used - gap);
        if (detail)
          text(x + 14 * scale, at.y + 28 * scale, detail, room, {
            font: small,
            color: ink.neutral,
          });
        if (value.action) press(at, value.action, label);
        const state = { selected, attention, status, detail };
        const node = element("item", id, label, { at, kind, state });
        return value.action ? node : { ...node, actions: [] };
      }
      case "link":
      case "button": {
        const disabled = value.type === "button" && value.disabled;
        const at = strip(row, x);
        if (!at) return;
        if (value.type === "button") box(at, ink.surface, 2, "key");
        const width = text(
          x + 14 * scale,
          middle(at, size),
          label,
          at.width - 28,
          {
            color: disabled ? ink.neutral : ink.accent,
          },
        );
        if (value.type === "link")
          box(
            { x: x + 14 * scale, y: at.y + at.height * 0.76, width, height: 1 },
            ink.accent,
            2,
          );
        if (!disabled) press(at, value.action);
        return value.type === "link"
          ? element("link", id, label, { at, state: { target: value.target } })
          : element("button", id, label, { at, state: { disabled } });
      }
      case "choice": {
        const { options, disabled } = value;
        const picked = [value.selected ?? []].flat();
        const heading = small * 1.5;
        // Share one row while every label fits, then use more rows.
        const longest = Math.max(
          ...options.map((o) => Array.from(o.label).length),
        );
        const columns = Math.max(
          1,
          Math.min(
            options.length,
            Math.floor(
              (area.x + area.width - x) /
                (longest * size * advance + 20 * scale + 4),
            ),
          ),
        );
        const lines = Math.ceil(options.length / columns);
        const at = strip(heading + lines * row + (lines - 1) * 4, x);
        if (!at) return;
        text(x, at.y, label, at.width, { font: small, color: ink.neutral });
        const width = at.width / columns;
        for (const [i, option] of options.entries()) {
          const cell = {
            x: x + (i % columns) * width,
            y: at.y + heading + Math.floor(i / columns) * (row + 4),
            width: width - 4,
            height: row,
          };
          const chosen = picked.includes(option.id);
          box(
            cell,
            chosen ? ink.focus : ink.surface,
            2,
            chosen ? undefined : "key",
          );
          text(
            cell.x + 10 * scale,
            middle(cell, size),
            option.label,
            width - 20 * scale,
            {
              color: chosen ? ink.accent : disabled ? ink.neutral : ink.text,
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
            disabled,
          },
        });
      }
      case "input": {
        const { value: typed = "", placeholder = "", disabled } = value;
        const heading = small * 1.5;
        const at = strip(heading + row, x);
        if (!at) return;
        text(x, at.y, label, at.width, { font: small, color: ink.neutral });
        const field = { ...at, y: at.y + heading, height: row };
        box(field, ink.surface, 2, "row");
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
          state: { empty: !typed, purpose: placeholder, disabled },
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
        const space = area.x + area.width - x;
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
        const heading = small * 1.5;
        const at = strip(heading + 6 * scale, x);
        if (!at) return;
        const status =
          value.status ?? (known ? `${Math.round(amount * 100)}%` : "Working");
        text(x, at.y, label, at.width * 0.7, { font: small });
        text(x + at.width, at.y, status, at.width * 0.3, {
          font: small,
          color: ink.accent,
          end: true,
        });
        const bar = { ...at, y: at.y + heading, height: 6 * scale };
        box(bar, ink.line, 1);
        if (amount) box({ ...bar, width: bar.width * amount }, ink.accent, 2);
        return element("progress", id, label, {
          at,
          state: {
            value: known ? Math.round(amount * 100) / 100 : undefined,
            status: value.status ?? (known ? undefined : status),
          },
        });
      }
      case "table": {
        const { columns, rows, action, selected } = value;
        const line = small * (action ? 2.4 : 1.7);
        const top = strip(small * 1.5, x);
        if (!top) return;
        text(x, top.y, label, top.width, { font: small, color: ink.neutral });
        const width = top.width / columns.length;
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
          if (name === selected) box(at, ink.focus, 1);
          if (action) press(at, `${action}:${name}`);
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
          state: { columns: columns.join(", "), rows: rows.length },
          children,
        });
      }
    }
  }
  const elements = content
    .map((value) => draw(value, area.x))
    .filter((node) => node !== undefined);
  return { elements, height: Math.max(0, y - gap - area.y), left };
}

export type GraphElement = Base & {
  /** Mermaid, with optional layout annotations, or graph data. */
  graph: string | Graph;
} & Omit<GraphOptions, "id">;

/**
 * Prepare a graph for `createGraphScene` in 3D. Put `node` in the surface's
 * `elements`. An assistant reads it as Mermaid.
 */
export function graphElement({
  id,
  label,
  graph: input,
  focus,
  ...options
}: GraphElement) {
  const graph = typeof input === "string" ? parseMermaid(input) : input;
  const names = mermaidNames(graph);
  const originals = new Map([...names].map(([from, to]) => [to, from]));
  const name = (value: string) => names.get(value) ?? value;
  const source = formatMermaid(graph);
  // Give the drawing the names used in the text, so both find the same node.
  const view = graphView(parseMermaid(source), {
    ...options,
    id: id.replace(/[^a-zA-Z0-9_-]/g, "_"),
    ...(focus !== undefined && { focus: name(focus) }),
  });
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
