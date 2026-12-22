import type { Direction, Edge, Node, Shape, Topology } from "./model";

export type Flowchart = Topology & { warnings: number };

function plain(text: string) {
  return text
    .trim()
    .replace(/^"([^"]*)"$/, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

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
  for (const [open, close, kind] of shapes) {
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
        kind,
        tail: rest.slice(i + close.length).trimStart(),
      };
    }
    throw Error("Unclosed label");
  }
  return { id, label: id, kind: undefined, tail: rest };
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
    const { id, label, kind, tail } = atom(text);
    if (groups.has(id)) throw Error("Link to group");
    const prev = nodes.get(id);
    if (!prev) {
      const node = { id, label, kind: kind ?? "box", group: group() };
      nodes.set(id, node);
      graph.nodes.push(node);
    } else {
      if (group() && prev.group && prev.group !== group())
        throw Error("Conflicting groups");
      if (group()) prev.group = group();
      if (kind) {
        prev.kind = kind;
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
    if (raw.startsWith("%%") && !raw.startsWith("%%{")) continue;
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
      throw Error(
        "Line " +
          (index + 1) +
          " " +
          (error instanceof Error ? error.message : "Invalid flowchart"),
      );
    }
  }
  if (stack.length) throw Error("Subgraph needs end");
  if (!direction || !nodes.size) throw Error("Add at least one node");
  return { ...graph, direction };
}
