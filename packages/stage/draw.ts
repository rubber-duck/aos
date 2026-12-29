// How a screen shows a Stage. Panels in the World and cards in the Shell use
// the same elements, and what a press on them means is decided here too.
import {
  drawElements,
  type Element,
  graphViewId,
  linkStates,
  type Surface,
  type Weight,
} from "@aos/semantic-ipp";
import {
  element,
  type Region,
  type SemanticNode,
  type vocabulary,
} from "@aos/semantic-vocabulary";
import {
  checkLayout,
  formatMermaid,
  type Graph,
  type GraphEdge,
  type GraphGroup,
  type GraphNode,
  kindIn,
  kindOf,
  mermaidNames,
  plainKind,
} from "@ipp/graph";
import {
  type Link,
  type Placed,
  root,
  type StagePresses,
  type StageTree,
} from "./index";

type Json = Record<string, unknown>;
/** One page of a table that shows live data. */
export type Rows = {
  offset: number;
  rows: { id: string; cells: string[] }[];
  /** All there are, if the source says so. */
  total?: number;
  error?: string;
  /** Whether there can be a page after this one. */
  more?: boolean;
};
export type Showing = {
  /** What somebody asked to hear about, as `{id, on}`. */
  heard?: readonly { id: string; on: readonly string[] }[];
  rows?: (table: Placed) => Rows;
  /** Text on its way to the Stage, by element. */
  typed?: ReadonlyMap<string, string>;
  /** Show graphs as lists, where there is no room to stand them up. */
  flat?: (graph: string) => boolean;
  /** The last thing the user did did not work. */
  error?: string;
  /** What became of the last press of each control. */
  presses?: StagePresses;
};

const text = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";
const list = (value: unknown) =>
  (Array.isArray(value) ? value : value == null ? [] : [value]).map(text);
const asks = (e: Placed) =>
  e.type === "choice" ||
  e.type === "input" ||
  (e.type === "table" && e.select === true);

/**
 * Whether the screen adds a button of its own. Several questions, or one that
 * is typed, are sent together. The host decides this in the same way.
 */
export function sends(tree: StageTree) {
  const all = tree.all();
  if (all.some((e) => e.type === "button")) return false;
  const questions = all.filter(asks);
  return (
    questions.length > 1 ||
    questions.some((q) => q.type !== "choice" || q.multiple === true)
  );
}

function hears(
  tree: StageTree,
  { heard = [] }: Showing,
  id: string,
  event: string,
) {
  const covers = new Set([id, ...tree.above(id)]);
  return heard.some((h) => h.on.includes(event) && covers.has(h.id));
}

const pointsTo = (value: unknown): Link[] =>
  (Array.isArray(value) ? value : []).map((to) =>
    typeof to === "string" ? { id: to } : (to as Link),
  );

// A direction that is not known here is not shown as another one.
const arrowOf = (value: unknown): GraphEdge["arrow"] =>
  value === "forward" || value === "both" ? value : "none";

/**
 * What stands on a node. The agent's own word decides, also if there is no
 * figure for it. The label only counts without what is written behind it.
 */
function figure(e: Placed, label: string): Pick<GraphNode, "kind"> {
  const word = text(e.kind);
  const kind = word ? (kindOf(word) ?? plainKind) : kindIn(label);
  return kind ? { kind } : {};
}

/**
 * The nodes, groups and links below one graph element, by their short names.
 * A name can carry the state of its node, for a drawing without other text.
 */
export function graphOf(tree: StageTree, graph: Placed, states = true) {
  const nodes: GraphNode[] = [];
  const groups: GraphGroup[] = [];
  const edges: GraphEdge[] = [];
  const names = new Map<string, string>();
  const attention: string[] = [];
  let selected: string | undefined;
  const links: [string, Link[]][] = [];
  // Mermaid names stay as they were written. Only two of the same need more.
  const taken = new Set<string>();
  (function visit(parent: string, group?: string) {
    for (const e of tree.children(parent)) {
      const short = e.id.startsWith(`${graph.id}/`)
        ? e.id.slice(graph.id.length + 1)
        : e.id;
      let id = taken.has(short) ? e.id : short;
      for (let i = 2; taken.has(id); i++) id = `${e.id}-${i}`;
      taken.add(id);
      names.set(e.id, id);
      const label = text(e.label) || id;
      if (e.type === "group") {
        groups.push({ id, label, ...(group && { group }) });
        visit(e.id, id);
        continue;
      }
      const status = states && text(e.status);
      nodes.push({
        id,
        label: status ? `${label} · ${status}` : label,
        ...(group && { group }),
        ...figure(e, label),
        ...(e.shape ? { shape: e.shape as GraphNode["shape"] } : {}),
        ...(e.size ? { size: e.size as GraphNode["size"] } : {}),
        ...(e.emphasis
          ? { emphasis: e.emphasis as GraphNode["emphasis"] }
          : {}),
        ...(e.state ? { state: e.state as GraphNode["state"] } : {}),
      });
      if (e.attention === true) attention.push(id);
      if (e.selected === true) selected ??= id;
      links.push([id, pointsTo(e.to)]);
    }
  })(graph.id);
  for (const [source, targets] of links)
    for (const { id, arrow, ...link } of targets) {
      const target = names.get(id);
      if (target !== undefined)
        edges.push({
          ...link,
          source,
          target,
          ...(arrow != null && { arrow: arrowOf(arrow) }),
        });
    }
  const shape = { nodes, groups, edges };
  let layout = graph.layout as Graph["layout"];
  if (layout)
    try {
      checkLayout({ nodes: nodes as never, groups: groups as never }, layout);
    } catch {
      // It still names a node that is gone. The rest has a place without it.
      layout = undefined;
    }
  return {
    graph: {
      direction: (graph.direction ?? "LR") as Graph["direction"],
      ...shape,
      ...(layout && { layout }),
    } satisfies Graph,
    attention,
    selected,
    /** The element for a short name. */
    elements: new Map([...names].map(([id, name]) => [name, id])),
  };
}

const weight = (e: Placed): Weight => ({
  ...(e.emphasis ? { emphasis: e.emphasis as Weight["emphasis"] } : {}),
  ...(e.size ? { size: e.size as Weight["size"] } : {}),
  ...(e.attention === true && { attention: true }),
  ...(e.disabled === true && { disabled: true }),
});
const hints: Record<string, string> = { number: "Number", date: "YYYY-MM-DD" };
/** What to type into an input, in a few words. */
export const hintOf = (e: Placed) =>
  text(e.placeholder) || hints[text(e.kind)] || "Type here";

/**
 * The Stage as elements to draw, from top to bottom, and the graphs that
 * stand beside them. Each action is one that `pressed` understands.
 */
export function stageContent(tree: StageTree, showing: Showing = {}) {
  const graphs: Placed[] = [];
  const { rows, typed, flat = () => false, presses = {} } = showing;
  const outcome = (id: string) => {
    const { state: press, reason } = presses[id] ?? {};
    return { ...(press && { press }), ...(reason && { reason }) };
  };

  function table(e: Placed, base: Weight & { id: string; label: string }) {
    const columns = list(e.columns);
    const live = e.source ? rows?.(e) : undefined;
    const own = tree
      .children(e.id)
      .map((row) => ({ id: row.id, cells: list(row.cells) }));
    const shown = live ?? { offset: 0, rows: own };
    const drawn: Element = {
      ...base,
      type: "table",
      columns,
      rows: shown.rows,
      ...(e.select === true && { action: `row:${e.id}` }),
      ...(e.selected ? { selected: text(e.selected) } : {}),
    };
    if (!live) return [drawn];
    const { offset, total, error, more } = live;
    const end = offset + live.rows.length;
    const pages = [
      ...(offset ? [{ id: "back", label: "Previous" }] : []),
      ...(more ? [{ id: "next", label: "Next" }] : []),
    ];
    return [
      drawn,
      ...(error
        ? [
            {
              type: "text" as const,
              id: `${e.id}:error`,
              label: error,
              tone: "error" as const,
            },
          ]
        : []),
      ...(pages.length
        ? [
            {
              type: "choice" as const,
              id: `${e.id}:pages`,
              label: `Rows ${offset + 1} to ${end}${total === undefined ? "" : ` of ${total}`}`,
              action: `rows:${e.id}`,
              options: pages,
            },
          ]
        : []),
    ];
  }
  function show(e: Placed): Element[] {
    const { id } = e;
    const label = text(e.label);
    const base = { id, label, ...weight(e) };
    const open = hears(tree, showing, id, "open") ? `open:${id}` : undefined;
    switch (e.type) {
      case "group":
        return [
          {
            ...base,
            type: "group",
            ...(e.arrange
              ? { arrange: e.arrange as "column" | "row" | "grid" }
              : {}),
            children: tree.children(id).flatMap(show),
          },
        ];
      case "graph": {
        if (!flat(id)) {
          graphs.push(e);
          return [];
        }
        const nodes = (parent: string): Element[] =>
          tree.children(parent).map((node): Element => {
            const about = { id: node.id, label: text(node.label) || node.id };
            if (node.type === "group")
              return { ...about, type: "group", children: nodes(node.id) };
            const names = pointsTo(node.to).map(
              (to) => text(tree.get(to.id)?.label) || to.id,
            );
            return {
              ...about,
              ...weight(node),
              type: "item",
              ...(node.status ? { status: text(node.status) } : {}),
              ...(node.state
                ? { state: node.state as GraphNode["state"] }
                : {}),
              ...(names.length && { detail: `to ${names.join(", ")}` }),
              ...(node.selected === true && { selected: true }),
              ...(hears(tree, showing, node.id, "open") && {
                action: `open:${node.id}`,
              }),
            };
          });
        return [{ ...base, type: "group", children: nodes(id) }];
      }
      case "text":
        return [{ ...base, type: "text" }];
      case "image":
        // Pixels do not fit into control messages. Say what it would show.
        return [
          {
            ...base,
            type: "text",
            label: `Picture: ${label}`,
            emphasis: "low",
          },
        ];
      case "link":
        return [
          {
            ...base,
            type: "link",
            target: text(e.target),
            action: `open:${id}`,
          },
        ];
      case "button":
        return [
          { ...base, type: "button", action: `press:${id}`, ...outcome(id) },
        ];
      case "choice": {
        const options = list(e.options);
        const last = presses[id];
        const option = options.indexOf(list(last?.value ?? e.selected)[0]);
        return [
          {
            ...base,
            type: "choice",
            options: options.map((label, i) => ({ id: String(i), label })),
            selected: list(e.selected).map((v) => String(options.indexOf(v))),
            action: `pick:${id}`,
            ...(last &&
              option >= 0 && {
                pressed: { option: String(option), ...outcome(id) },
              }),
          },
        ];
      }
      case "input":
        return [
          {
            ...base,
            type: "input",
            value: typed?.get(id) ?? text(e.value),
            placeholder: hintOf(e),
            action: `edit:${id}`,
          },
        ];
      case "progress":
        return [
          {
            ...base,
            type: "progress",
            ...progressOf(e),
            // AOS has seen none of this. It is what the agent says.
            claimed: true,
            ...(e.status ? { status: text(e.status) } : {}),
          },
        ];
      case "table":
        return table(e, base);
      default:
        // An element from a newer version still says what it is.
        return [
          {
            ...base,
            type: "item",
            ...(e.status ? { status: text(e.status) } : {}),
            ...(e.detail ? { detail: text(e.detail) } : {}),
            ...(e.selected === true && { selected: true }),
            ...(open && { action: open }),
          },
        ];
    }
  }
  const content = tree.children().flatMap(show);
  if (showing.error)
    content.push({
      type: "text",
      id: "stage:error",
      label: showing.error,
      tone: "error",
    });
  if (sends(tree))
    content.push({
      type: "button",
      id: "stage:send",
      label: "Send",
      action: `press:${root}`,
      emphasis: "high",
      ...outcome(root),
    });
  return { content, graphs };
}

/** The numbers and flags that a progress element has. */
export function progressOf({ value, done, total, running, failed }: Placed) {
  return {
    ...(typeof value === "number" && { value }),
    ...(typeof done === "number" && { done }),
    ...(typeof total === "number" && { total }),
    ...(typeof running === "boolean" && { running }),
    ...(failed === true && { failed }),
  };
}

/** What to tell the Stage about a press. */
export type StageAct = { id: string; event: string; value?: unknown };
export type Pressed =
  | { act: StageAct }
  /** Start typing here. */
  | { edit: string }
  /** Show other rows of this table. */
  | { rows: string; next: boolean };

/** What a press on something drawn from `stageContent` means. */
export function pressed(tree: StageTree, action: string): Pressed | undefined {
  const [verb, id, ...rest] = action.split(":");
  const detail = rest.join(":");
  if (verb === "press") return { act: { id, event: "press" } };
  if (verb === "open") return { act: { id, event: "open" } };
  if (verb === "edit") return { edit: id };
  if (verb === "rows") return { rows: id, next: detail === "next" };
  const e = tree.get(id);
  if (!e) return;
  if (verb === "row") {
    const value = e.selected === detail ? null : detail;
    return { act: { id, event: "choose", value } };
  }
  if (verb !== "pick") return;
  const options = list(e.options);
  const option = options[Number(detail)];
  if (option === undefined) return;
  if (e.multiple !== true)
    return { act: { id, event: "choose", value: option } };
  const picked = new Set(list(e.selected));
  if (!picked.delete(option)) picked.add(option);
  const value = options.filter((o) => picked.has(o));
  return { act: { id, event: "choose", value } };
}

/**
 * Whether the user now waits for what comes of this. A choice among others only
 * fills in a form. The host decides this in the same way.
 */
export function settles(tree: StageTree, { event, value }: StageAct) {
  if (event === "press") return true;
  const form = sends(tree) || tree.all().some((e) => e.type === "button");
  return event === "choose" && value != null && !form;
}
/** Whether the same press is still held, so this one is a mistake. */
export function repeats(
  tree: StageTree,
  presses: StagePresses,
  { id, event, value }: StageAct,
) {
  const last = presses[id];
  if (last?.state !== "held") return false;
  const picked = last.value ?? tree.get(id)?.selected;
  return event === "press" || (event === "choose" && picked === value);
}

/**
 * What the user has to do next: the first question that has no answer yet, or
 * the most important button. All of a Stage is one thing that waits, so there
 * is one of them.
 */
function nextStep(tree: StageTree, presses: StagePresses) {
  const read = (id: string): Placed[] =>
    tree.children(id).flatMap((e) => [e, ...read(e.id)]);
  const all = read(root).filter(
    (e) => e.disabled !== true && presses[e.id]?.state !== "held",
  );
  const open = all.find(
    (e) =>
      asks(e) &&
      !(Array.isArray(e.selected) ? e.selected.length : text(e.selected)) &&
      !text(e.value),
  );
  if (open) return open.id;
  if (sends(tree)) return root;
  const buttons = all.filter((e) => e.type === "button");
  return (buttons.find((e) => e.emphasis === "high") ?? buttons[0])?.id;
}
/**
 * The column in front of what the user has to do next, for a panel that is
 * drawn with `units` for each cell and is `width` cells wide. What is scrolled
 * out of view counts for the middle.
 */
export function waitingAt(
  tree: StageTree,
  drawn: readonly SemanticNode[],
  {
    units,
    width,
    presses = {},
  }: {
    units: number;
    width: number;
    presses?: StagePresses;
  },
) {
  const next = nextStep(tree, presses);
  const at = next && placesOf(drawn).get(next === root ? "stage:send" : next);
  const across = at ? (at.x + at.width / 2) / units : width / 2;
  return Math.max(0, Math.min(width - 1, Math.floor(across)));
}

/** The input to type into after `id`: the next one that is still empty. */
export function nextInput(tree: StageTree, id?: string) {
  const inputs: Placed[] = [];
  (function visit(parent: string) {
    for (const e of tree.children(parent)) {
      if (e.type === "input" && e.disabled !== true) inputs.push(e);
      visit(e.id);
    }
  })(root);
  const from = inputs.findIndex((e) => e.id === id) + 1;
  return [...inputs.slice(from), ...inputs.slice(0, from)].find(
    (e) => e.id !== id && !text(e.value),
  )?.id;
}

// The types of an actor have no TextEncoder.
function bytesOf(text: string) {
  let bytes = 0;
  for (const c of text) {
    const point = c.codePointAt(0) ?? 0;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}
/**
 * Splits a list into parts that each fit into one message of 64 KiB, next to
 * its envelope. The limit counts bytes, and most scripts need several for a
 * character.
 */
export function messageParts<T>(items: readonly T[], room = 48_000): T[][] {
  const parts: T[][] = [[]];
  let used = 0;
  for (const item of items) {
    const size = bytesOf(JSON.stringify(item));
    if (used && used + size > room) {
      parts.push([]);
      used = 0;
    }
    parts[parts.length - 1].push(item);
    used += size;
  }
  return parts;
}

export type Scroll = { position: number; max: number; step: number };
/**
 * Draw as much of the content as fits into `area`, from a position on. What is
 * further up or down is only left out of the picture. Content that is a little
 * longer is drawn whole, up to the height `most`.
 */
export function drawScrolled(
  surface: Surface,
  area: Region,
  content: readonly Element[],
  {
    id,
    position,
    most = area.height,
  }: { id: string; position: number; most?: number },
) {
  const { scale = surface.compact ? 1.45 : 1, ink } = surface;
  const bar = 14 * scale;
  function draw(width: number) {
    const parts: Json[] = [],
      controls: Json[] = [];
    const drawn = drawElements(
      { ...surface, parts, controls },
      { ...area, width, height: Number.POSITIVE_INFINITY },
      content,
    );
    return { ...drawn, parts, controls };
  }
  const all = draw(area.width);
  if (all.height <= most) {
    surface.parts.push(...all.parts);
    surface.controls.push(...all.controls);
    return { elements: all.elements, height: all.height };
  }
  const { parts, controls, elements, height, stops } = draw(area.width - bar);
  // The top is always the start of an element or of a line of text.
  const step = 20 * scale;
  const tops = [...new Set(stops)].sort((a, b) => a - b).map((y) => y - area.y);
  const last =
    tops.find((y) => height - y <= area.height) ?? tops[tops.length - 1];
  const max = Math.ceil(last / step);
  const at = Math.max(0, Math.min(max, position));
  const from = Math.min(last, at * step);
  const top = Math.max(0, ...tops.filter((y) => y <= from + 0.5));
  const bottom = area.y + area.height;
  // Cut boxes at the end of the window. Half a line of text would be a mess.
  function crop<T extends Json>(part: T): T | undefined {
    const y = Number(part.y) - top;
    if (part.label !== undefined || part.image) {
      const tall = Number(part.height ?? Number(part.size) * 1.15);
      return y >= area.y - 1 && y + tall <= bottom ? { ...part, y } : undefined;
    }
    const start = Math.max(area.y, y);
    const end = Math.min(bottom, y + Number(part.height));
    return end - start >= Math.min(Number(part.height), 4)
      ? { ...part, y: start, height: end - start }
      : undefined;
  }
  const scroll = { id, position: at, max, step };
  const track = {
    x: area.x + area.width - 5 * scale,
    y: area.y,
    height: area.height,
  };
  const thumb = Math.max(20, (area.height * area.height) / height);
  surface.parts.push(
    ...parts.map(crop).filter((part) => part !== undefined),
    { ...track, width: 4, color: ink.line, layer: 1 },
    {
      x: track.x - 1,
      y: area.y + ((area.height - thumb) * at) / max,
      width: 6,
      height: thumb,
      color: ink.neutral,
      layer: 2,
    },
  );
  surface.controls.push(
    { ...area, action: "scroll", scroll },
    ...controls
      .map(crop)
      .filter((c) => c !== undefined)
      .map((c) => ({ ...c, scroll: { ...scroll, click: true } })),
    {
      x: track.x - 9,
      y: area.y,
      width: 22,
      height: area.height,
      action: "scrollbar",
      scroll: { ...scroll, thumb },
    },
  );
  const visible = (nodes: readonly SemanticNode[]): SemanticNode[] =>
    nodes.flatMap(({ at: region, children, ...node }) => {
      const at = region && crop(region);
      const inside = children && visible(children);
      return at || inside?.length
        ? [{ ...node, ...(at && { at }), ...(inside && { children: inside }) }]
        : [];
    });
  return { elements: visible(elements), height: area.height, scroll };
}

/** The 3D view of a graph, by the name its volumes carry. */
export const viewOf = graphViewId;

/** Where each element is that has been drawn. */
function placesOf(drawn: readonly SemanticNode[]) {
  const places = new Map<string, Region>();
  (function visit(nodes: readonly SemanticNode[]) {
    for (const { id, at, children } of nodes) {
      if (at) places.set(id, at);
      visit(children ?? []);
    }
  })(drawn);
  return places;
}

/**
 * Everything on the Stage in words, also what is not in the picture. `drawn`
 * says where the visible part is.
 */
export function stageNodes(
  tree: StageTree,
  drawn: readonly SemanticNode[] = [],
  focus?: { graph: string; node: string },
  presses: StagePresses = {},
): SemanticNode[] {
  const places = placesOf(drawn);
  function describe(e: Placed): SemanticNode {
    const { id, type } = e;
    const label = text(e.label) || id;
    const at = places.get(id);
    const inside = tree.children(id).map(describe);
    const shared = {
      ...(at && { at }),
      ...(inside.length && { children: inside }),
    };
    const common = {
      attention: e.attention === true,
      disabled: e.disabled === true,
    };
    const { state: press, reason } = presses[id] ?? {};
    const node = (role: keyof typeof vocabulary, state: Json = {}, more = {}) =>
      element(role, id, label, {
        ...shared,
        state: { ...common, ...state } as never,
        ...more,
      });
    switch (type) {
      case "graph": {
        const { graph } = graphOf(tree, e, false);
        const names = mermaidNames(graph);
        const chosen = focus?.graph === id ? names.get(focus.node) : undefined;
        return node(
          type,
          { focus: chosen, ...linkStates(graph) },
          {
            source: formatMermaid(graph),
            view: viewOf(id),
          },
        );
      }
      case "choice":
        return node(type, {
          selected: list(e.selected).join(", "),
          options: list(e.options).join(", "),
          press,
          reason,
        });
      case "input":
        // Whether something was typed, never what.
        return node(type, { empty: !text(e.value), purpose: hintOf(e) });
      case "progress": {
        const { value, done, total, failed } = progressOf(e);
        const count = total ? `${done ?? 0} of ${total}` : `${done} done`;
        const share = total ? Math.round((100 * (done ?? 0)) / total) / 100 : 0;
        return node(type, {
          value: total ? share : value,
          status: text(e.status) || (done === undefined ? "" : count),
          failed,
        });
      }
      case "table":
        return node(type, {
          columns: list(e.columns).join(", "),
          rows: inside.length || undefined,
          selected: text(e.selected) || undefined,
        });
      case "group":
        return node(type, { count: inside.length });
      case "link":
        return node(type, { target: text(e.target) });
      case "button":
        return node(type, { press, reason });
      case "text":
      case "image":
        return node(type);
      default:
        return node(
          "item",
          {
            status: text(e.status),
            detail: text(e.detail) || list(e.cells).join(" · "),
            selected: e.selected === true,
            state: text(e.state),
          },
          { kind: text(e.kind) || (type === "item" ? undefined : type) },
        );
    }
  }
  return tree.children().map(describe);
}
