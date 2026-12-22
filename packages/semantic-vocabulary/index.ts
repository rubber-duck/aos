// The meaning of what is on screen. This package draws nothing. An adapter
// such as @aos/semantic-ipp draws these elements and reports where they are.
type Kind = "text" | "number" | "boolean";
export type Definition = {
  role: string;
  /** One line for someone choosing between elements. */
  use: string;
  state: Readonly<Record<string, Kind>>;
  /** What a user can do with it. Informative, never a grant. */
  actions: readonly string[];
};

export function defineElement<const D extends Definition>(definition: D): D {
  return Object.freeze(definition);
}

// Every element can also be disabled, or ask for attention.
const common = { disabled: "boolean", attention: "boolean" } as const;

export const vocabulary = {
  group: defineElement({
    role: "group",
    use: "Elements that belong together",
    state: { ...common, collapsed: "boolean", count: "number" },
    actions: [],
  }),
  item: defineElement({
    role: "item",
    use: "One thing in your domain, named by its kind, such as a database",
    state: { ...common, selected: "boolean", status: "text", detail: "text" },
    actions: ["open"],
  }),
  text: defineElement({
    role: "text",
    use: "Words to read",
    state: common,
    actions: [],
  }),
  link: defineElement({
    role: "link",
    use: "Leads somewhere else",
    state: { ...common, target: "text" },
    actions: ["open"],
  }),
  image: defineElement({
    role: "image",
    use: "A picture, with a label that says what it shows",
    state: common,
    actions: [],
  }),
  button: defineElement({
    role: "button",
    use: "Does one thing when pressed",
    state: common,
    actions: ["press"],
  }),
  choice: defineElement({
    role: "choice",
    use: "Pick one of several options",
    state: { ...common, selected: "text", options: "text" },
    actions: ["choose"],
  }),
  input: defineElement({
    role: "input",
    use: "Type an answer",
    state: { ...common, empty: "boolean", purpose: "text" },
    actions: ["type"],
  }),
  progress: defineElement({
    role: "progress",
    use: "How far along something is, from 0 to 1",
    state: { ...common, value: "number", status: "text" },
    actions: [],
  }),
  table: defineElement({
    role: "table",
    use: "Rows that share the same columns",
    state: { ...common, columns: "text", rows: "number" },
    actions: [],
  }),
  graph: defineElement({
    role: "graph",
    use: "Things and the connections between them, as Mermaid",
    state: common,
    actions: ["focus"],
  }),
} as const;
export type Role = keyof typeof vocabulary;

/** A rectangle in the units of the window that shows the element. */
export type Region = { x: number; y: number; width: number; height: number };
type StateOf<R extends Role> = {
  [K in keyof (typeof vocabulary)[R]["state"]]?: {
    text: string;
    number: number;
    boolean: boolean;
  }[(typeof vocabulary)[R]["state"][K] & Kind];
};
export type State = Record<string, string | number | boolean>;

export type SemanticNode = {
  /** Unique within the actor. Take it from your data, not from a position. */
  id: string;
  role: string;
  label: string;
  /** Your own word for an item, such as "database". */
  kind?: string;
  state?: State;
  actions?: readonly string[];
  at?: Region;
  /** Mermaid for a graph, and the 3D view that shows its nodes. */
  source?: string;
  view?: string;
  children?: SemanticNode[];
};

/** Describe one element. The vocabulary supplies its actions. */
export function element<R extends Role>(
  role: R,
  id: string,
  label: string,
  {
    state,
    ...rest
  }: Partial<Omit<SemanticNode, "id" | "role" | "label" | "state">> & {
    state?: StateOf<R>;
  } = {},
): SemanticNode {
  const { actions } = vocabulary[role];
  const entries = Object.entries(state ?? {}).filter(
    ([, value]) => value !== undefined && value !== false && value !== "",
  );
  const disabled = entries.some(([key]) => key === "disabled");
  return {
    id,
    role,
    label,
    ...(entries.length && { state: Object.fromEntries(entries) as State }),
    ...(actions.length && !disabled && { actions }),
    ...rest,
  };
}

const limits = { nodes: 2000, depth: 8, label: 200, source: 48_000 };
// Labels become part of a prompt. Keep each on one line, without characters
// that hide or reorder text.
const hidden = /[\p{Cc}\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/gu;
function line(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  const chars = Array.from(
    value.replace(hidden, " ").replace(/\s+/g, " ").trim(),
  );
  return chars.length > max
    ? `${chars.slice(0, max - 1).join("")}…`
    : chars.join("");
}
function region(value: unknown): Region | undefined {
  const { x, y, width, height } = (value ?? {}) as Region;
  const valid =
    [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0;
  return valid ? { x, y, width, height } : undefined;
}

/**
 * Read a report from an application that may be wrong, or newer than this
 * vocabulary. An unknown role becomes an item and unknown fields are ignored,
 * so versions can differ. Whatever cannot be used is counted, not thrown.
 */
export function readNodes(input: unknown): {
  nodes: SemanticNode[];
  skipped: number;
} {
  const ids = new Set<string>();
  let skipped = 0;
  function read(values: unknown, depth: number): SemanticNode[] {
    if (!Array.isArray(values)) return [];
    const nodes: SemanticNode[] = [];
    for (const value of values as Partial<SemanticNode>[]) {
      const id = typeof value?.id === "string" ? value.id : "";
      const label = line(value?.label, limits.label);
      if (
        !id ||
        id.length > 512 ||
        !label ||
        ids.has(id) ||
        ids.size >= limits.nodes ||
        depth > limits.depth
      ) {
        skipped++;
        continue;
      }
      ids.add(id);
      const known = Object.hasOwn(vocabulary, String(value.role));
      const state: State = {};
      if (value.state && typeof value.state === "object")
        for (const [key, raw] of Object.entries(value.state).slice(0, 12)) {
          const name = line(key, 40);
          if (typeof raw === "string") state[name] = line(raw, limits.label);
          else if (typeof raw === "boolean" || Number.isFinite(raw))
            state[name] = raw;
        }
      const at = region(value.at);
      const kind = line(value.kind ?? (known ? "" : value.role), 40);
      const graph =
        value.role === "graph" &&
        typeof value.source === "string" &&
        value.source.length <= limits.source;
      const children = read(value.children, depth + 1);
      nodes.push({
        id,
        role: known ? (value.role as string) : "item",
        label,
        ...(kind && { kind }),
        ...(Object.keys(state).length && { state }),
        ...(Array.isArray(value.actions) && {
          actions: value.actions
            .slice(0, 12)
            .map((action) => line(action, 40))
            .filter(Boolean),
        }),
        ...(at && { at }),
        ...(graph && { source: value.source }),
        ...(typeof value.view === "string" && { view: value.view }),
        ...(children.length && { children }),
      });
    }
    return nodes;
  }
  return { nodes: read(input, 0), skipped };
}
