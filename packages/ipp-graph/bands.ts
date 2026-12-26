import { type DepthLayer, rank } from "./depth";
import type { Placed } from "./layout";
import { type Edge, membership, type Topology } from "./model";

/** A layer with its nodes, before it has a place. */
export type Platform = { id: string; label: string; members: Placed[] };
/** Two platforms with links between them. `links` indexes the visible edges. */
export type Pair = { source: string; target: string; links: number[] };

export function byId(a: { id: string }, b: { id: string }) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
// Anything the author placed comes first. The rest keeps the usual order.
export function chosenOrder(
  order: Map<string, number>,
  a: { id: string },
  b: { id: string },
) {
  const last = order.size;
  return (order.get(a.id) ?? last) - (order.get(b.id) ?? last);
}

/** How platforms and the nodes on them depend on each other. */
export function connections(layers: DepthLayer[], edges: Edge[]) {
  const owner = new Map<string, string>();
  for (const l of layers) for (const id of l.nodeIds) owner.set(id, l.id);
  const links = new Map<string, Pair>(),
    degree = new Map<string, number>(),
    boundary = new Set<string>();
  const traffic = new Map<string, number>();
  const directed: Edge[] = [];
  const children = new Map<string, Set<string>>();
  for (const [index, e] of edges.entries()) {
    const a = owner.get(e.source) as string,
      b = owner.get(e.target) as string;
    for (const id of [e.source, e.target])
      degree.set(id, (degree.get(id) ?? 0) + 1);
    if (a === b) {
      if (e.arrow === "forward") {
        const ids = children.get(e.source) ?? new Set<string>();
        ids.add(e.target);
        children.set(e.source, ids);
      }
      continue;
    }
    boundary.add(e.source);
    boundary.add(e.target);
    if (e.arrow === "forward") {
      directed.push({ ...e, source: a, target: b });
      traffic.set(a, (traffic.get(a) ?? 0) + 1);
      traffic.set(b, (traffic.get(b) ?? 0) - 1);
    }
    const [source, target] = [a, b].sort(),
      key = JSON.stringify([source, target]);
    const pair: Pair = links.get(key) ?? { source, target, links: [] };
    pair.links.push(index);
    links.set(key, pair);
  }
  const pairs = [...links.values()].sort(
    (a, b) =>
      byId({ id: a.source }, { id: b.source }) ||
      byId({ id: a.target }, { id: b.target }),
  );
  return { pairs, degree, boundary, traffic, directed, children };
}
export type Relations = ReturnType<typeof connections>;

// Bands of platforms from back to front, in the order of their dependencies.
function inferBands(
  platforms: Platform[],
  { directed, pairs, traffic }: Relations,
  horizontal: boolean,
) {
  const { component, rows } = rank(
    platforms.map((p) => p.id),
    directed,
  );
  const peers = new Map<string, Map<string, number>>();
  for (const p of platforms) peers.set(p.id, new Map());
  for (const { source, target, links } of pairs) {
    peers.get(source)?.set(target, links.length);
    peers.get(target)?.set(source, links.length);
  }
  // Condensation can turn a mutual dependency network into a single
  // component. Distinguish providers, relays and consumers by net flow.
  const cyclic = component.size > new Set(component.values()).size;
  const groups = new Map<number, Platform[]>();
  for (const p of platforms) {
    const total = Array.from(peers.get(p.id)?.values() ?? []).reduce(
      (a, b) => a + b,
      0,
    );
    const flow = traffic.get(p.id) ?? 0;
    const row = cyclic
      ? Math.abs(flow) * 3 > total
        ? -Math.sign(flow)
        : 0
      : (rows.get(p.id) ?? 0);
    const band = groups.get(row) ?? [];
    band.push(p);
    groups.set(row, band);
  }
  const bands = [...groups]
    .sort(([a], [b]) => a - b)
    .map(([, band]) => band.sort(byId));
  // Reorder peers by barycenter, with stable IDs for ties. Reverse sweeps
  // let a leaf line up with its neighbor on either side of the diagram.
  const pos = new Map<string, number>();
  const refresh = (band: Platform[]) =>
    band.forEach((p, i) => {
      pos.set(p.id, (i + 0.5) / band.length);
    });
  for (const band of bands) refresh(band);
  for (const order of [bands, [...bands].reverse()]) {
    for (const band of order) {
      const center = (p: Platform) => {
        let weight = 0,
          sum = 0;
        for (const [other, w] of peers.get(p.id) ?? []) {
          sum += (pos.get(other) ?? 0.5) * w;
          weight += w;
        }
        return weight ? sum / weight : 0.5;
      };
      band.sort((a, b) => center(a) - center(b) || byId(a, b));
      refresh(band);
    }
  }
  // For a left/right chain each dependency rank is a column.
  if (horizontal && bands.length > 1) {
    const lines: Platform[][] = [];
    for (const band of bands)
      for (const [i, p] of band.entries()) {
        lines[i] ??= [];
        lines[i].push(p);
      }
    return lines;
  }
  return bands;
}

// Rows are exactly what the author wrote, whatever the graph's direction. A
// subgraph names the platform it ended up on. Anything unnamed goes in front.
function chosenRows(
  platforms: Platform[],
  rows: readonly (readonly string[])[],
  graph: Topology,
) {
  const members = membership(graph);
  const left = new Set(platforms);
  const bands = rows.map((row) =>
    row.flatMap((name) => {
      const ids = members.get(name) ?? [];
      const found =
        platforms.find((p) => p.id === name) ??
        platforms.find((p) => p.members.some((n) => ids.includes(n.id)));
      return found && left.delete(found) ? [found] : [];
    }),
  );
  bands.push([...left]);
  return bands.filter((band) => band.length);
}

/** Platforms by row, from back to front and then from left to right. */
export function bandsOf(
  platforms: Platform[],
  relations: Relations,
  graph: Topology,
) {
  const rows = graph.layout?.rows;
  if (rows) return chosenRows(platforms, rows, graph);
  const horizontal = graph.direction === "LR" || graph.direction === "RL";
  const bands = inferBands(platforms, relations, horizontal);
  if (graph.direction === "BT") bands.reverse();
  if (!horizontal) {
    // Of the two equivalent horizontal reflections, prefer the one whose
    // within-tier dependencies read from left to right.
    const left = new Map<string, number>();
    for (const band of bands)
      for (const [i, p] of band.entries()) left.set(p.id, i);
    let balance = 0;
    for (const band of bands) {
      const ids = new Set(band.map((p) => p.id));
      for (const e of relations.directed)
        if (ids.has(e.source) && ids.has(e.target))
          balance += Math.sign(
            (left.get(e.target) ?? 0) - (left.get(e.source) ?? 0),
          );
    }
    if (balance < 0) for (const band of bands) band.reverse();
  }
  if (graph.direction === "RL") for (const band of bands) band.reverse();
  return bands;
}
