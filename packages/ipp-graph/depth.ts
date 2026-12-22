import {
  membership,
  normalize,
  type Graph,
  type Edge,
  type Topology,
} from "./model";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error("Incomplete diagram topology");
  return value;
}

// Rank the acyclic graph of components. A feedback edge must never keep
// advancing its target, and two-way links don't imply a causal direction.
export function rank(ids: string[], edges: Edge[]) {
  const neighbours = new Map(ids.map((id) => [id, [] as string[]]));
  for (const e of edges)
    if (e.arrow === "forward")
      required(neighbours.get(e.source)).push(e.target);
  const stack: string[] = [],
    active = new Set<string>();
  const low = new Map<string, number>(),
    seen = new Map<string, number>();
  const component = new Map<string, number>();
  let count = 0;
  function visit(id: string) {
    const index = seen.size;
    seen.set(id, index);
    low.set(id, index);
    active.add(id);
    stack.push(id);
    for (const to of required(neighbours.get(id))) {
      if (!seen.has(to)) {
        visit(to);
        low.set(id, Math.min(required(low.get(id)), required(low.get(to))));
      } else if (active.has(to))
        low.set(id, Math.min(required(low.get(id)), required(seen.get(to))));
    }
    if (low.get(id) === index) {
      let member: string;
      do {
        member = required(stack.pop());
        active.delete(member);
        component.set(member, count);
      } while (member !== id);
      count++;
    }
  }
  for (const id of ids) if (!seen.has(id)) visit(id);
  // Deduplicate parallel links on the condensed DAG. SCCs are popped in
  // reverse topological order, so one pass suffices for longest paths.
  const next = Array.from({ length: count }, () => new Set<number>());
  for (const [id, peers] of neighbours) {
    const from = required(component.get(id));
    for (const peer of peers) {
      const to = required(component.get(peer));
      if (from !== to) next[from].add(to);
    }
  }
  function distances(step: (from: number, to: number) => number) {
    const rows = Array<number>(count).fill(0);
    for (let i = count - 1; i >= 0; i--)
      for (const to of next[i])
        rows[to] = Math.max(rows[to], rows[i] + step(i, to));
    return new Map(ids.map((id) => [id, rows[required(component.get(id))]]));
  }
  const rows = distances(() => 1);
  return { rows, component, next, distances };
}

/** One platform or stage in stable navigation order. */
export type DepthLayer = {
  id: string;
  label: string;
  nodeIds: readonly string[];
};
export type DepthOptions = {
  /** May include nodes absent from this view, e.g. a trace of a larger graph. */
  layers?: readonly DepthLayer[];
  /** Factor applied to the distance between successive planes. */
  spacing?: number;
  /** Render the induced subgraph of this layer alone. */
  slice?: string;
};

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A plain chain, a cycle, and parallel *edges* provide no evidence for
// depth. Count a boundary only at a fork or a join with distinct peers
// at the same rank. Long serial stretches stay on their current plane.
function stages(ids: string[], edges: Edge[]): DepthLayer[] {
  const { rows, component, next, distances } = rank(ids, edges);
  const level = Array<number>(next.length);
  for (const id of ids)
    level[required(component.get(id))] = required(rows.get(id));
  const previous = next.map(() => new Set<number>());
  for (const [i, targets] of next.entries())
    for (const to of targets) previous[to].add(i);
  function peers(adjacent: Set<number>) {
    const seen = new Set<number>(),
      shared = new Set<number>();
    for (const n of adjacent) {
      if (seen.has(level[n])) shared.add(level[n]);
      seen.add(level[n]);
    }
    return shared;
  }
  const forks = next.map(peers),
    joins = previous.map(peers);
  const byId = distances((from, to) =>
    forks[from].has(level[to]) || joins[to].has(level[from]) ? 1 : 0,
  );
  const layers: DepthLayer[] = [];
  const members: string[][] = [];
  for (const [id, i] of byId) {
    members[i] ??= [];
    members[i].push(id);
  }
  for (const [i, nodeIds] of members.entries()) {
    layers.push({
      id: "stage-" + (i + 1),
      label: members.length > 1 ? "Stage " + (i + 1) : "",
      nodeIds: nodeIds.sort(),
    });
  }
  return layers;
}

// Treat subgraphs as indivisible modules. Merge a pair only when independent
// connections give more evidence than the degree-preserving null model.
// Resolution 2 favors small communities. Repeated links between the same
// endpoints, isolated bridges and explicit nesting never fuse platforms.
function communities(
  graph: Topology,
  owner: Map<string, string>,
  members: Map<string, string[]>,
) {
  const adjacency = new Map<string, Map<string, number>>();
  const degrees = new Map<string, number>();
  const incident = new Map<string, number>();
  const seen = new Set<string>();
  let total = 0;
  function link(a: string, b: string, count: number) {
    const peers = adjacency.get(a) ?? new Map<string, number>();
    peers.set(b, (peers.get(b) ?? 0) + count);
    adjacency.set(a, peers);
  }
  for (const { source, target } of graph.edges) {
    const key = JSON.stringify([source, target].sort());
    if (seen.has(key)) continue;
    seen.add(key);
    for (const id of [source, target])
      incident.set(id, (incident.get(id) ?? 0) + 1);
    const a = required(owner.get(source)),
      b = required(owner.get(target));
    if (a === b || !members.has(a) || !members.has(b)) continue;
    total++;
    link(a, b, 1);
    link(b, a, 1);
    for (const id of [a, b]) degrees.set(id, (degrees.get(id) ?? 0) + 1);
  }
  const score = (id: string) =>
    Math.max(...required(members.get(id)).map((n) => incident.get(n) ?? 0));
  for (;;) {
    let best = 0,
      pair: string[] = [];
    for (const [a, peers] of adjacency)
      for (const [b, count] of peers) {
        if (a >= b || count < 3) continue;
        const gain =
          count * total - required(degrees.get(a)) * required(degrees.get(b));
        if (
          gain > best ||
          (gain === best &&
            gain > 0 &&
            (a < pair[0] || (a === pair[0] && b < pair[1])))
        ) {
          best = gain;
          pair = [a, b];
        }
      }
    if (!pair.length) return;
    let [a, b] = pair;
    // Keep the label of the module with the most connected node.
    if (score(a) < score(b)) [a, b] = [b, a];
    const moved = required(members.get(b));
    for (const id of moved) owner.set(id, a);
    members.set(a, required(members.get(a)).concat(moved));
    members.delete(b);
    degrees.set(a, required(degrees.get(a)) + required(degrees.get(b)));
    for (const [peer, count] of required(adjacency.get(b))) {
      adjacency.get(peer)?.delete(b);
      if (peer !== a) {
        link(peer, a, count);
        link(a, peer, count);
      }
    }
    adjacency.delete(b);
  }
}

function infer(graph: Topology): DepthLayer[] {
  const labels = new Map(graph.groups.map((g) => [g.id, g.label]));
  const parents = new Map(graph.groups.map((g) => [g.id, g.group]));
  const owner = new Map<string, string>();
  const members = new Map<string, string[]>();
  for (const n of graph.nodes) {
    let id = n.group;
    while (parents.get(id)) id = required(parents.get(id));
    owner.set(n.id, id || n.id);
    if (id) {
      const ids = members.get(id) ?? [];
      ids.push(n.id);
      members.set(id, ids);
    }
  }
  if (!members.size) return stages([...owner.keys()], graph.edges);

  if (!graph.groups.some((g) => g.group)) communities(graph, owner, members);

  // Collapse each outer group before ranking. Loose nodes can form input,
  // intermediate or output planes. A chain of them stays together until
  // it crosses another group boundary.
  const edges = graph.edges.map((e) => ({
    ...e,
    source: required(owner.get(e.source)),
    target: required(owner.get(e.target)),
  }));
  const ids = [...new Set(owner.values())];
  const { component, distances } = rank(ids, edges);
  const named = new Set([...members.keys()].map((id) => component.get(id)));
  const rows = distances((a, b) => (named.has(a) || named.has(b) ? 1 : 0));
  const loose = new Map<number, string[]>();
  for (const id of ids)
    if (!members.has(id)) {
      const row = required(rows.get(id));
      const peers = loose.get(row) ?? [];
      peers.push(id);
      loose.set(row, peers);
    }
  const planes = Array.from(members, ([id, nodeIds]) => ({
    row: required(rows.get(id)),
    layer: { id, label: required(labels.get(id)), nodeIds: nodeIds.sort() },
  }));
  const last = Math.max(...planes.map((p) => p.row));
  const first = Math.min(...planes.map((p) => p.row));
  for (const [row, nodeIds] of loose) {
    let id = "ungrouped-" + row;
    while (labels.has(id)) id += "-";
    const label =
      row > last ? "Outputs" : row === 0 && first > 0 ? "Inputs" : "Ungrouped";
    planes.push({ row, layer: { id, label, nodeIds: nodeIds.sort() } });
  }
  return planes
    .sort((a, b) => a.row - b.row || compare(a.layer.id, b.layer.id))
    .map((p) => p.layer);
}

// Keep the author's layers and infer the rest from what they left out.
function plan(graph: Topology): DepthLayer[] {
  const chosen = graph.layout?.layers;
  if (!chosen?.length) return infer(graph);
  const members = membership(graph);
  const layers: DepthLayer[] = chosen.map(
    ({ id, label = id, members: names }) => ({
      id,
      label,
      nodeIds: names.flatMap((name) => members.get(name) ?? []),
    }),
  );
  const assigned = new Set(layers.flatMap((l) => l.nodeIds));
  const nodes = graph.nodes.filter((n) => !assigned.has(n.id));
  if (!nodes.length) return layers;
  const rest = infer({
    ...graph,
    nodes,
    edges: graph.edges.filter(
      (e) => !assigned.has(e.source) && !assigned.has(e.target),
    ),
  });
  const ids = new Set(layers.map((l) => l.id));
  for (const layer of rest) {
    let { id } = layer;
    while (ids.has(id)) id += "-";
    ids.add(id);
    layers.push({ ...layer, id });
  }
  return layers;
}

export function inferDepthLayers(graph: Graph): DepthLayer[] {
  return plan(normalize(graph));
}

export function depthPlan(graph: Topology, options: DepthOptions) {
  const { spacing = graph.layout?.spacing ?? 1, slice, layers } = options;
  if (!Number.isFinite(spacing) || spacing < 1)
    throw Error("Invalid depth spacing");
  const all = layers ?? plan(graph);
  const ids = new Set<string>(),
    assigned = new Set<string>();
  const visible = new Set(graph.nodes.map((n) => n.id));
  const active: DepthLayer[] = [];
  for (const layer of all) {
    if (!layer.id || ids.has(layer.id))
      throw Error("Missing or duplicate layer ID");
    ids.add(layer.id);
    const nodeIds = layer.nodeIds.filter((id) => visible.has(id));
    for (const id of nodeIds) {
      if (assigned.has(id)) throw Error("Duplicate depth assignment");
      assigned.add(id);
    }
    if (nodeIds.length) active.push({ ...layer, nodeIds });
  }
  if (assigned.size !== visible.size) throw Error("Missing depth assignment");
  const selected = active.find((l) => l.id === slice);
  if (slice !== undefined && !selected) throw Error("Unknown depth layer");
  return { layers: active, shown: selected ? [selected] : active, spacing };
}
