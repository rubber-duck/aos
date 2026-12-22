export type Direction = "LR" | "RL" | "TD" | "TB" | "BT";
export type Shape = "box" | "round" | "diamond" | "cylinder" | "circle";
export type GraphGroup = { id: string; label?: string; group?: string };
export type GraphNode = GraphGroup & { kind?: Shape };
export type GraphEdge = {
  source: string;
  target: string;
  arrow?: "forward" | "both" | "none";
  dotted?: boolean;
  label?: string;
};
export type Graph = {
  direction?: Direction;
  nodes: readonly GraphNode[];
  groups?: readonly GraphGroup[];
  edges?: readonly GraphEdge[];
};

export type Node = Required<GraphNode>;
export type Edge = Required<GraphEdge>;
export type Topology = {
  direction: Direction;
  nodes: Node[];
  groups: Required<GraphGroup>[];
  edges: Edge[];
};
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
  return {
    direction,
    groups: groups.map(({ id, label = id, group = "" }) => ({
      id,
      label,
      group,
    })),
    nodes: nodes.map(({ id, label = id, kind = "box", group = "" }) => {
      check(id);
      if (group && !parents.has(group)) throw Error("Unknown node group");
      if (!["box", "round", "diamond", "cylinder", "circle"].includes(kind))
        throw Error("Invalid node shape");
      ids.add(id);
      return { id, label, kind, group };
    }),
    edges: edges.map(
      ({ source, target, arrow = "forward", dotted = false, label = "" }) => {
        if (!ids.has(source) || !ids.has(target))
          throw Error("Unknown edge endpoint");
        if (!["forward", "both", "none"].includes(arrow))
          throw Error("Invalid edge arrow");
        return { source, target, arrow, dotted, label };
      },
    ),
  };
}
