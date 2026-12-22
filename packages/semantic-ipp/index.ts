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
      selected?: string;
      /** Receives the option as `action:optionId`. */
      action: string;
      disabled?: boolean;
    })
  | (Base & { type: "progress"; value: number; status?: string })
  | (Base & {
      type: "table";
      columns: readonly string[];
      rows: readonly { id: string; cells: readonly string[] }[];
    });

const drawn = [
  "group",
  "text",
  "item",
  "link",
  "button",
  "choice",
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
};

const advance = 0.54;
function fit(value: string, size: number, space: number) {
  const chars = Array.from(value);
  const n = Math.max(1, Math.floor(space / (size * advance)));
  return chars.length > n ? `${chars.slice(0, n - 1).join("")}…` : value;
}

/**
 * Draw elements from top to bottom in `area`. Put the returned `elements` in
 * the window layout next to its parts and controls. Elements that do not fit
 * are left out of both the window and the description, and counted in `left`.
 */
export function drawElements(
  { parts, controls, ink, compact }: Surface,
  area: Region,
  content: readonly Element[],
) {
  const scale = compact ? 1.45 : 1;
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
        const at = strip(font * 1.3, x);
        if (!at) return;
        text(x, at.y, label, at.width, {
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
        const { options, selected, disabled } = value;
        const heading = small * 1.5;
        const at = strip(heading + row, x);
        if (!at) return;
        text(x, at.y, label, at.width, { font: small, color: ink.neutral });
        const width = at.width / options.length;
        for (const [i, option] of options.entries()) {
          const cell = {
            x: x + i * width,
            y: at.y + heading,
            width: width - 4,
            height: row,
          };
          const chosen = option.id === selected;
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
            selected: options.find((o) => o.id === selected)?.label,
            options: options.map((o) => o.label).join(", "),
            disabled,
          },
        });
      }
      case "progress": {
        const amount = Math.max(0, Math.min(1, value.value));
        const heading = small * 1.5;
        const at = strip(heading + 6 * scale, x);
        if (!at) return;
        const status = value.status ?? `${Math.round(amount * 100)}%`;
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
            value: Math.round(amount * 100) / 100,
            status: value.status,
          },
        });
      }
      case "table": {
        const { columns, rows } = value;
        const line = small * 1.7;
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
          const at = cells(values, ink.text);
          return at
            ? [
                element("item", `${id}/${name}`, values.join(" · "), {
                  at,
                  kind: "row",
                  actions: [],
                }),
              ]
            : [];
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
