import {
  checkLayout,
  nodeEmphasis,
  nodeKind,
  nodeSize,
  normalize,
  type Direction,
  type Edge,
  type Graph,
  type GraphLayout,
  type Links,
  type Node,
  type Shape,
  type Topology,
} from "./model";

export type Flowchart = Topology & { warnings: number };

// Mermaid writes reserved characters as #quot; or a decimal code point.
function plain(text: string) {
  return text
    .trim()
    .replace(/^"([^"]*)"$/, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/#(?:quot|(\d{1,6}));/g, (entity, code) => {
      const point = code === undefined ? 34 : Number(code);
      return point > 31 && point < 0x110000
        ? String.fromCodePoint(point)
        : entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}

// Layout annotations live in comments, so the same text still renders in any
// other Mermaid viewer. Names can point forward and resolve after the body.
const names = (text: string) => {
  const ids = text.split(",").map((s) => s.trim());
  if (!ids.every(Boolean)) throw Error("Expected names separated by commas");
  return ids;
};
type Draft = {
  -readonly [K in keyof GraphLayout]: GraphLayout[K];
};
const annotations: Record<string, (rest: string, layout: Draft) => void> = {
  layer(rest, layout) {
    const match = /^([^\s":,|]+)\s*(?:"([^"]*)"\s*)?:\s*(.+)$/.exec(rest);
    if (!match) throw Error('Expected @layer name "Label": members');
    const [, id, label, members] = match;
    layout.layers = [
      ...(layout.layers ?? []),
      { id, label: plain(label ?? id), members: names(members) },
    ];
  },
  rows(rest, layout) {
    layout.rows = rest.split("|").map(names);
  },
  order(rest, layout) {
    layout.order = [...(layout.order ?? []), ...names(rest)];
  },
  hub(rest, layout) {
    layout.hubs = rest === "none" ? [] : names(rest);
  },
  spacing(rest, layout) {
    layout.spacing = rest ? Number(rest) : Number.NaN;
  },
  links(rest, layout) {
    layout.links = rest as Links;
  },
};

// Split only outside quoted labels, shape brackets and edge labels.
function statements(line: string) {
  const result: string[] = [];
  let quote = false,
    depth = 0,
    start = 0,
    pipe = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && line[i - 1] !== "\\") quote = !quote;
    if (quote) continue;
    if (c === "|" && !depth) pipe = !pipe;
    if (pipe) continue;
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (!depth && c === ";") {
      result.push(line.slice(start, i));
      start = i + 1;
    }
  }
  result.push(line.slice(start));
  return result.map((s) => s.trim()).filter(Boolean);
}

const shapes: [string, string, Shape][] = [
  ["[(", ")]", "cylinder"],
  ["[[", "]]", "box"],
  ["([", "])", "round"],
  ["((", "))", "circle"],
  ["{{", "}}", "diamond"],
  ["[", "]", "box"],
  ["{", "}", "diamond"],
  ["(", ")", "round"],
];
function atom(s: string) {
  const match = /^[\p{L}\p{N}_.]+(?:-[\p{L}\p{N}_][\p{L}\p{N}_.]*)*/u.exec(s);
  if (!match) throw Error("Expected node ID");
  const id = match[0];
  const rest = s.slice(id.length).trimStart();
  for (const [open, close, shape] of shapes) {
    if (!rest.startsWith(open)) continue;
    const start = open.length;
    let quote = false;
    for (let i = start; i < rest.length; i++) {
      if (rest[i] === '"' && rest[i - 1] !== "\\") quote = !quote;
      if (quote || !rest.startsWith(close, i)) continue;
      const label = plain(rest.slice(start, i));
      if (!label) throw Error("Empty label");
      return {
        id,
        label,
        shape,
        tail: rest.slice(i + close.length).trimStart(),
      };
    }
    throw Error("Unclosed label");
  }
  return { id, label: id, shape: undefined, tail: rest };
}

function link(tail: string) {
  const simple = /^(<-->|<==>|<-\.->|--+>|==+>|-\.+->|---+|===+|-\.+-)/.exec(
    tail,
  );
  const named = simple
    ? null
    : /^(--|==|-\.)\s*(.+?)\s*(-->|==>|\.->)/.exec(tail);
  const token = simple?.[0] ?? named?.[0];
  if (!token) throw Error("Expected an arrow");
  let rest = tail.slice(token.length).trimStart();
  let label = named?.[2] ?? "";
  if (rest.startsWith("|")) {
    const end = rest.indexOf("|", 1);
    if (end < 0) throw Error("Unclosed edge label");
    label = rest.slice(1, end);
    rest = rest.slice(end + 1).trimStart();
  }
  const arrow: Edge["arrow"] = token.startsWith("<")
    ? "both"
    : token.endsWith(">")
      ? "forward"
      : "none";
  return {
    arrow,
    dotted: token.startsWith("-.") || token.startsWith("<-."),
    label: plain(label),
    rest,
  };
}

export function parseMermaid(source: string): Flowchart {
  let direction: Direction | undefined;
  const graph: Omit<Flowchart, "direction"> = {
    nodes: [],
    groups: [],
    edges: [],
    warnings: 0,
  };
  const nodes = new Map<string, Node>(),
    groups = new Set<string>(),
    stack: string[] = [];
  const group = () => stack[stack.length - 1] ?? "";
  function vertex(text: string) {
    const { id, label, shape, tail } = atom(text);
    if (groups.has(id)) throw Error("Link to group");
    const prev = nodes.get(id);
    if (!prev) {
      const node = { id, label, shape: shape ?? "box", group: group() };
      nodes.set(id, node);
      graph.nodes.push(node);
    } else {
      if (group() && prev.group && prev.group !== group())
        throw Error("Conflicting groups");
      if (group()) prev.group = group();
      if (shape) {
        prev.shape = shape;
        prev.label = label;
      }
    }
    const styled = tail.replace(/^:::[\w-]+\s*/, "");
    if (styled !== tail) graph.warnings++;
    return { id, tail: styled };
  }
  function endpoints(text: string) {
    const ids: string[] = [];
    for (;;) {
      const { id, tail } = vertex(text);
      ids.push(id);
      if (!tail.startsWith("&")) return { ids, tail };
      text = tail.slice(1).trimStart();
    }
  }
  let fenced = false;
  const notes: { index: number; name: string; rest: string }[] = [];
  function at(index: number, error: unknown) {
    const reason = error instanceof Error ? error.message : "Invalid flowchart";
    return Error(`Line ${index + 1} ${reason}`);
  }
  for (const [index, line] of source.split(/\r\n?|\n/).entries()) {
    const raw = line.trim();
    if (!raw) continue;
    if (!direction && /^```mermaid$/i.test(raw)) {
      fenced = true;
      continue;
    }
    if (fenced && raw === "```") {
      fenced = false;
      continue;
    }
    if (raw.startsWith("%%") && !raw.startsWith("%%{")) {
      const note = /^%%\s*@([\w-]+)\s*(.*)$/.exec(raw);
      if (
        note &&
        (note[1] === "kind" ||
          note[1] === "size" ||
          note[1] === "emphasis" ||
          Object.hasOwn(annotations, note[1]))
      )
        notes.push({ index, name: note[1], rest: note[2] });
      else if (note) graph.warnings++;
      continue;
    }
    try {
      for (let s of statements(raw)) {
        if (!direction) {
          const h = /^(?:flowchart|graph)\s+(TB|TD|BT|LR|RL)\b/i.exec(s);
          if (!h) throw Error("Use flowchart or graph");
          direction = h[1].toUpperCase() as Direction;
          s = s.slice(h[0].length).trimStart();
          if (!s) continue;
        }
        if (/^subgraph\s/.test(s)) {
          const spec = s.slice(8).trim();
          const title = /^([^\s[\]]+)\s*\[([^\]]+)\]$/.exec(spec);
          const id = title?.[1] ?? spec;
          if (groups.has(id) || nodes.has(id) || !id)
            throw Error("Invalid subgraph");
          groups.add(id);
          graph.groups.push({
            id,
            label: plain(title?.[2] ?? spec),
            group: group(),
          });
          stack.push(id);
        } else if (s === "end") {
          if (!stack.pop()) throw Error("Unmatched end");
        } else if (
          /^(?:classDef|style|class|linkStyle)\s/.test(s) ||
          (group() && /^direction (?:LR|RL|TD|TB|BT)$/.test(s))
        ) {
          graph.warnings++;
        } else {
          let a = endpoints(s);
          while (a.tail) {
            const { rest, ...edge } = link(a.tail);
            const b = endpoints(rest);
            for (const source of a.ids)
              for (const target of b.ids)
                graph.edges.push({ source, target, ...edge });
            a = b;
          }
        }
      }
    } catch (error) {
      throw at(index, error);
    }
  }
  if (stack.length) throw Error("Subgraph needs end");
  if (!direction || !nodes.size) throw Error("Add at least one node");
  // Check after each line, so a mistake is reported where it was made. Rows
  // can name a layer from a later line, so they go last.
  const layout: Draft = {};
  notes.sort((a, b) => Number(a.name === "rows") - Number(b.name === "rows"));
  for (const { index, name, rest } of notes)
    try {
      if (name === "kind" || name === "size" || name === "emphasis") {
        const parts = /^([^:]+?)\s*:\s*(.+)$/.exec(rest);
        if (!parts) throw Error(`Expected @${name} value: nodes`);
        for (const id of names(parts[2])) {
          const node = nodes.get(id);
          if (!node) throw Error(`Unknown node ${id}`);
          if (node[name] !== undefined)
            throw Error(`Duplicate ${name} for ${id}`);
          if (name === "kind") node.kind = nodeKind(parts[1]);
          else if (name === "size") node.size = nodeSize(parts[1]);
          else node.emphasis = nodeEmphasis(parts[1]);
        }
        continue;
      }
      if (
        name !== "layer" &&
        name !== "order" &&
        Object.hasOwn(layout, key(name))
      )
        throw Error(`Use @${name} once`);
      annotations[name](rest, layout);
      checkLayout(graph, layout);
    } catch (error) {
      throw at(index, error);
    }
  return { ...graph, direction, ...(Object.keys(layout).length && { layout }) };
}

function key(name: string) {
  return name === "hub" ? "hubs" : name;
}

const reserved =
  /^(?:end|subgraph|graph|flowchart|style|class|classDef|linkStyle|click|direction|default)$/i;
const brackets: Record<Shape, [string, string]> = {
  box: ["[", "]"],
  round: ["(", ")"],
  diamond: ["{", "}"],
  cylinder: ["[(", ")]"],
  circle: ["((", "))"],
};

/** The name each node and group gets in Mermaid. Most keep their own ID. */
export function mermaidNames({ nodes, groups = [] }: Graph) {
  return safeNames([...groups, ...nodes].map((n) => n.id));
}

// IDs that Mermaid can write as they are keep their own.
function safeNames(ids: string[]) {
  const safe = /^[\p{L}\p{N}_.]+(?:-[\p{L}\p{N}_][\p{L}\p{N}_.]*)*$/u;
  const taken = new Set(
    ids.filter((id) => safe.test(id) && !reserved.test(id)),
  );
  return new Map(
    ids.map((id) => {
      if (taken.has(id)) return [id, id];
      const base = id.replace(/[^\p{L}\p{N}_]+/gu, "_") || "node";
      let name = reserved.test(base) ? `${base}_` : base;
      for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
      taken.add(name);
      return [id, name];
    }),
  );
}

// A backslash at the end would keep the closing quote from closing.
function quoted(label: string) {
  const text = label
    .replace(/\s+/g, " ")
    .trim()
    .replace(/["#<>[\]|;]|\\$/g, (c) =>
      c === '"' ? "#quot;" : `#${c.charCodeAt(0)};`,
    );
  return `"${text}"`;
}

/**
 * Write a graph as Mermaid, including its layout annotations. Parsing the
 * result gives the same graph back. `name` replaces the IDs, for example with
 * the short numbers an assistant uses to refer to elements.
 */
export function formatMermaid(
  input: Graph,
  { name }: { name?: (id: string) => string } = {},
) {
  const graph = normalize(input);
  const { layout, groups, nodes, edges } = graph;
  const safe = mermaidNames(graph);
  const write = name ?? ((id: string) => safe.get(id) ?? id);
  const lines = [`flowchart ${graph.direction}`];
  function body(parent: string, indent: string) {
    for (const { id, label: written, shape, group } of nodes) {
      if (group !== parent) continue;
      const label = written.trim() ? written : write(id);
      const [open, close] = brackets[shape];
      const plainBox = shape === "box" && label === write(id);
      lines.push(
        indent + write(id) + (plainBox ? "" : open + quoted(label) + close),
      );
    }
    for (const { id, label, group } of groups) {
      if (group !== parent) continue;
      lines.push(`${indent}subgraph ${write(id)} [${quoted(label)}]`);
      body(id, `${indent}  `);
      lines.push(`${indent}end`);
    }
  }
  body("", "  ");
  for (const { source, target, arrow, dotted, label } of edges) {
    const token = {
      forward: dotted ? "-.->" : "-->",
      both: dotted ? "<-.->" : "<-->",
      none: dotted ? "-.-" : "---",
    }[arrow];
    const caption = label && `|${quoted(label)}|`;
    lines.push(`  ${write(source)} ${token}${caption} ${write(target)}`);
  }
  for (const field of ["kind", "size", "emphasis"] as const) {
    const groups = new Map<string, string[]>();
    for (const node of nodes) {
      const value = node[field];
      if (!value) continue;
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value)?.push(write(node.id));
    }
    for (const [value, ids] of groups)
      lines.push(`%% @${field} ${value}: ${ids.join(", ")}`);
  }
  if (layout) {
    const { layers = [], rows, order, hubs, spacing, links } = layout;
    const list = (ids: readonly string[]) => ids.map(write).join(", ");
    const layerNames = safeNames(layers.map((l) => l.id));
    const layer = (id: string) =>
      safe.has(id) ? write(id) : (layerNames.get(id) ?? id);
    for (const { id, label = id, members } of layers)
      lines.push(`%% @layer ${layer(id)} ${quoted(label)}: ${list(members)}`);
    if (rows?.length)
      lines.push(
        `%% @rows ${rows.map((row) => row.map(layer).join(", ")).join(" | ")}`,
      );
    if (order?.length) lines.push(`%% @order ${list(order)}`);
    if (hubs) lines.push(`%% @hub ${hubs.length ? list(hubs) : "none"}`);
    if (spacing !== undefined) lines.push(`%% @spacing ${spacing}`);
    if (links) lines.push(`%% @links ${links}`);
  }
  return `${lines.join("\n")}\n`;
}
