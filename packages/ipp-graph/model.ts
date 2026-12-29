export type Direction = "LR" | "RL" | "TD" | "TB" | "BT";
export type Shape = "box" | "round" | "diamond" | "cylinder" | "circle";
export type GraphGroup = { id: string; label?: string; group?: string };
export type GraphNode = GraphGroup & {
  kind?: Shape;
  size?: "small" | "medium" | "large";
  emphasis?: "high" | "low";
};
export type GraphEdge = {
  source: string;
  target: string;
  arrow?: "forward" | "both" | "none";
  dotted?: boolean;
  label?: string;
};
export type Links = "auto" | "all" | "bundled";
/**
 * Placement the author chose. Everything left out is still inferred. Names
 * are node or group IDs, and a group stands for every node inside it.
 */
export type GraphLayout = {
  /** Platforms, each a depth plane of its own. */
  layers?: readonly {
    id: string;
    label?: string;
    members: readonly string[];
  }[];
  /** Platforms by row from top and back to bottom and front, left to right. */
  rows?: readonly (readonly string[])[];
  /** Nodes and groups from left to right, and then top to bottom. */
  order?: readonly string[];
  /** Nodes given the large front seat of their platform. Empty for none. */
  hubs?: readonly string[];
  /** Factor of at least 1 applied to the distance between platforms. */
  spacing?: number;
  links?: Links;
};
export type Graph = {
  direction?: Direction;
  nodes: readonly GraphNode[];
  groups?: readonly GraphGroup[];
  edges?: readonly GraphEdge[];
  layout?: GraphLayout;
};

export type Node = Required<GraphGroup> & GraphNode & { kind: Shape };

export function nodeSize(value: string) {
  if (value === "small" || value === "medium" || value === "large")
    return value;
  throw Error("Use small, medium or large for size");
}

export function nodeEmphasis(value: string) {
  if (value === "high" || value === "low") return value;
  throw Error("Use high or low for emphasis");
}
export type Edge = Required<GraphEdge>;
export type Topology = {
  direction: Direction;
  nodes: Node[];
  groups: Required<GraphGroup>[];
  edges: Edge[];
  layout?: GraphLayout;
};

// Expand groups to the nodes inside them, at any depth of nesting.
export function membership(graph: Pick<Topology, "nodes" | "groups">) {
  const parents = new Map(graph.groups.map((g) => [g.id, g.group]));
  const members = new Map<string, string[]>(
    graph.groups.map((g) => [g.id, []]),
  );
  for (const { id, group } of graph.nodes) {
    for (let g = group; g; g = parents.get(g) ?? "") members.get(g)?.push(id);
    members.set(id, [id]);
  }
  return members;
}

export function checkLayout(
  graph: Pick<Topology, "nodes" | "groups">,
  layout: GraphLayout,
) {
  const { layers = [], order = [], hubs = [], spacing = 1, links } = layout;
  const members = membership(graph);
  function known(id: string) {
    if (!members.has(id)) throw Error(`Unknown node or subgraph ${id}`);
  }
  function distinct(ids: readonly string[], what: string) {
    if (new Set(ids).size !== ids.length) throw Error(`Duplicate ${what}`);
  }
  distinct(
    layers.map((l) => l.id),
    "layer",
  );
  const assigned: string[] = [];
  for (const layer of layers) {
    if (!layer.id || !layer.members.length) throw Error("Empty layer");
    // A layer may reuse the name of a subgraph, but only to describe it.
    if (members.has(layer.id) && !layer.members.includes(layer.id))
      throw Error(`Layer ${layer.id} has the name of something else`);
    for (const id of layer.members) {
      known(id);
      assigned.push(...(members.get(id) ?? []));
    }
  }
  distinct(assigned, "layer assignment");
  for (const id of [...order, ...hubs]) known(id);
  distinct(order, "position in order");
  for (const id of hubs)
    if (!graph.nodes.some((n) => n.id === id))
      throw Error("Only a node can be a hub");
  for (const id of (layout.rows ?? []).flat())
    if (!layers.some((l) => l.id === id)) known(id);
  if (!Number.isFinite(spacing) || spacing < 1)
    throw Error("Spacing must be a number of at least 1");
  if (links !== undefined && !["auto", "all", "bundled"].includes(links))
    throw Error("Use auto, all or bundled links");
}

// A direct caller can bypass the text reader. Check group ancestry before
// walking it and reject ambiguous IDs before constructing ports and actions.
export function normalize(input: Graph): Topology {
  const { direction = "LR", groups = [], nodes, edges = [] } = input;
  if (!["LR", "RL", "TD", "TB", "BT"].includes(direction))
    throw Error("Invalid graph direction");
  const parents = new Map<string, string>();
  const ids = new Set<string>();
  function check(id: string) {
    if (typeof id !== "string" || !id || ids.has(id) || parents.has(id))
      throw Error("Missing or duplicate graph ID");
  }
  for (const { id, group } of groups) {
    check(id);
    parents.set(id, group ?? "");
  }
  for (const id of parents.keys()) {
    const seen = new Set<string>();
    for (let p = id; p; p = parents.get(p) ?? "") {
      if (!parents.has(p)) throw Error("Unknown parent group");
      if (seen.has(p)) throw Error("Cyclic graph groups");
      seen.add(p);
    }
  }
  const topology: Topology = {
    direction,
    groups: groups.map(({ id, label = id, group = "" }) => ({
      id,
      label,
      group,
    })),
    nodes: nodes.map(
      ({ id, label = id, kind = "box", group = "", size, emphasis }) => {
        check(id);
        if (group && !parents.has(group)) throw Error("Unknown node group");
        if (!["box", "round", "diamond", "cylinder", "circle"].includes(kind))
          throw Error("Invalid node shape");
        ids.add(id);
        return {
          id,
          label,
          kind,
          group,
          ...(size !== undefined && { size: nodeSize(size) }),
          ...(emphasis !== undefined && { emphasis: nodeEmphasis(emphasis) }),
        };
      },
    ),
    edges: edges.map(
      ({ source, target, arrow = "forward", dotted = false, label }) => {
        if (!ids.has(source) || !ids.has(target))
          throw Error("Unknown edge endpoint");
        if (!["forward", "both", "none"].includes(arrow))
          throw Error("Invalid edge arrow");
        // Links can come from data that nobody checked, where null means none.
        return { source, target, arrow, dotted, label: String(label ?? "") };
      },
    ),
  };
  if (input.layout) {
    checkLayout(topology, input.layout);
    topology.layout = input.layout;
  }
  return topology;
}
