import { rank, type DepthLayer } from "./depth";
import type { Enclosure, Placed, Point } from "./layout";
import { membership, type Edge, type Topology } from "./model";

export const spatialView = { yaw: 22, pitch: 20 };
// In the opening oblique view, shear out the slope of X to work in
// coordinates parallel to the faces of the labels.
const yaw = (spatialView.yaw * Math.PI) / 180;
const retreat = Math.tan((spatialView.pitch * Math.PI) / 180) / Math.cos(yaw);
function project([x, y, z]: Point) {
  return [x - z * Math.tan(yaw), y - z * retreat];
}

export type Bundle = {
  source: string;
  target: string;
  /** Indices into the visible layout's paths. Includes both directions. */
  links: number[];
  path: Point[];
};

type Part = {
  nodes: Placed[];
  width: number;
  height: number;
  depth: number;
  title: string;
  titleOffset: number;
};
type Platform = {
  id: string;
  members: Placed[];
  deck: Enclosure;
  trays: Enclosure[];
  height: number;
  stage?: number;
};

function byId(a: { id: string }, b: { id: string }) {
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
function offset(item: Placed | Enclosure, x: number, y: number, z: number) {
  item.at[0] += x;
  item.at[1] += y;
  item.at[2] += z;
  if ("titleAt" in item && item.titleAt) {
    item.titleAt[0] += x;
    item.titleAt[1] += y;
    item.titleAt[2] += z;
  }
}

// Pack a module on a single depth plane. Columns and rows only use X/Y.
// Reserve a separate front seat for a hub spanning module boundaries.
function modulePart(
  members: Placed[],
  title: string,
  degree: Map<string, number>,
  hub: Placed | undefined,
  children: Map<string, Set<string>>,
  order: Map<string, number>,
): Part {
  const nodes = members.filter((n) => n !== hub);
  nodes.sort(
    (a, b) =>
      chosenOrder(order, a, b) ||
      a.row - b.row ||
      (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) ||
      byId(a, b),
  );
  // Single-file stages retain their order, including stacks of stores.
  const serial =
    nodes.length > 1 &&
    nodes.every(
      (n, i) =>
        !i ||
        (n.row > nodes[i - 1].row && children.get(nodes[i - 1].id)?.has(n.id)),
    );
  const cols = serial ? 1 : Math.round(Math.sqrt(nodes.length));
  const rows = cols ? Math.ceil(nodes.length / cols) : 0;
  let width = Math.max(2.4, Math.min(title.length, 23) * 0.285 + 0.3);
  const gap = 0.34;
  for (let i = 0; i < rows; i++) {
    const row = nodes.slice(i * cols, (i + 1) * cols);
    for (const n of row) {
      const store = n.kind === "cylinder";
      // Wide groups use compact upright plaques. A database on a plaque
      // keeps its symbol, while a chain of stores gets physical cylinders.
      n.plaque = n.kind === "box" || n.kind === "round" || (store && cols > 1);
      const size = Math.max(1.66, 0.56 + Array.from(n.label).length * 0.246);
      const width = Math.min(size, 6.2) + (store && n.plaque ? 0.6 : 0);
      n.size = [width, 0.86, n.plaque ? 0.09 : 1.22];
      if (n.kind === "circle" || n.kind === "diamond")
        n.size = [Math.max(n.size[0] + 0.72, 1.9), 1, 0.45];
    }
    const span =
      row.reduce((sum, n) => sum + n.size[0], 0) + (row.length - 1) * gap;
    width = Math.max(width, span);
    let x = -span / 2;
    for (const n of row) {
      n.at = [x + n.size[0] / 2, 0.56 + (rows - 1 - i) * 1.16, 0];
      x += n.size[0] + gap;
    }
  }
  let height = rows * 1.16;
  let depth = 2.45;
  if (hub) {
    const w = Math.min(5.8, Math.max(3.2, hub.label.length * 0.245 + 0.89));
    hub.size = [w, 2.97, 2.7];
    hub.hub = true;
    // The hub and its own group may share a shelf, never a silhouette.
    if (nodes.length) {
      for (const n of nodes) n.at[0] += (w + 1.5) / 2;
      hub.at = [-(width + 1.5) / 2, 1.55, 0.48];
      width += w + 1.5;
    } else {
      width = Math.max(width, w);
      hub.at = [0, 1.55, 0];
    }
    depth = 4.05;
    height = Math.max(height, 3.18);
  }
  return {
    nodes: members,
    width: width + 0.5,
    height: height + (title ? 0.99 : 0.08),
    depth,
    title,
    titleOffset: hub && nodes.length ? (hub.size[0] + 1.5) / 2 : 0,
  };
}

function platform(
  layer: DepthLayer,
  lookup: Map<string, Placed>,
  labels: Map<string, string>,
  degree: Map<string, number>,
  boundary: Set<string>,
  children: Map<string, Set<string>>,
  order: Map<string, number>,
  hubs: readonly string[] | undefined,
): Platform {
  const members = layer.nodeIds.map((id) => lookup.get(id) as Placed);
  const modules = new Map<string, Placed[]>();
  for (const n of members) {
    const list = modules.get(n.group) ?? [];
    list.push(n);
    modules.set(n.group, list);
  }
  const impact = (n: Placed) => degree.get(n.id) ?? 0;
  const mean = members.reduce((s, n) => s + impact(n), 0) / members.length;
  const hub = members
    .filter((n) =>
      hubs
        ? hubs.includes(n.id)
        : n.kind === "box" &&
          boundary.has(n.id) &&
          impact(n) > 1.55 * mean &&
          modules.size > 1,
    )
    .sort((a, b) => impact(b) - impact(a) || byId(a, b))[0];
  const parts = Array.from(modules, ([id, ns]) => ({
    id,
    ...modulePart(
      ns,
      modules.size === 1 ? layer.label : (labels.get(id) ?? ""),
      degree,
      ns.includes(hub) ? hub : undefined,
      children,
      order,
    ),
  })).sort(
    (a, b) =>
      Number(b.nodes.includes(hub)) - Number(a.nodes.includes(hub)) ||
      chosenOrder(order, a, b) ||
      b.width - a.width ||
      byId(a, b),
  );
  // The most connected module faces the viewer. All modules share the
  // same surface, including those behind the first row.
  const columns = Math.ceil(Math.sqrt(parts.length));
  const bands: Part[][] = [];
  for (let i = 0; i < parts.length; i += columns)
    bands.push(parts.slice(i, i + columns));
  const widths = bands.map(
    (b) => b.reduce((s, p) => s + p.width, 0) + 0.78 * (b.length - 1),
  );
  const depths = bands.map((b) => Math.max(...b.map((p) => p.depth)));
  // Reserve enough depth for the tallest label in front of each row.
  // Moving back by dz gives dz * retreat of clearance in the initial view.
  const heights = bands.map((b) => Math.max(...b.map((p) => p.height)));
  const centers = [depths[0] / 2];
  for (let i = 1; i < bands.length; i++) {
    const step = Math.max(
      (depths[i - 1] + depths[i]) / 2 + 0.78,
      (heights[i - 1] + 0.62) / retreat,
    );
    centers.push(centers[i - 1] + step);
  }
  const depth =
    centers[centers.length - 1] + depths[depths.length - 1] / 2 + 0.65;
  const width = Math.max(...widths) + 0.72;
  const trays: Enclosure[] = [];
  const thickness = 0.07;
  for (const [i, band] of bands.entries()) {
    let x = -widths[i] / 2;
    const mid = depth / 2 - 0.325 - centers[i];
    for (const p of band) {
      const center = x + p.width / 2;
      for (const n of p.nodes) offset(n, center, thickness, mid);
      trays.push({
        kind: "tray",
        label: p.title,
        at: [center, thickness / 2, mid],
        size: [p.width, thickness, p.depth],
        titleAt: [center + p.titleOffset, thickness + p.height - 0.28, mid],
      });
      x += p.width + 0.78;
    }
  }
  const height = thickness + Math.max(...heights) + 0.9;
  const deck: Enclosure = {
    kind: "deck",
    at: [0, -0.17, 0],
    size: [width, 0.34, depth],
    label: "",
  };
  return { id: layer.id, members, deck, trays, height };
}

function connections(layers: DepthLayer[], edges: Edge[]) {
  const owner = new Map<string, string>();
  for (const l of layers) for (const id of l.nodeIds) owner.set(id, l.id);
  const links = new Map<string, Bundle>(),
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
    const bundle: Bundle = links.get(key) ?? {
      source,
      target,
      links: [],
      path: [],
    };
    bundle.links.push(index);
    links.set(key, bundle);
  }
  const bundles = [...links.values()].sort(
    (a, b) =>
      byId({ id: a.source }, { id: b.source }) ||
      byId({ id: a.target }, { id: b.target }),
  );
  return { bundles, degree, boundary, traffic, directed, children };
}

function bandsFor(
  platforms: Platform[],
  relations: ReturnType<typeof connections>,
  horizontal: boolean,
) {
  const { directed, bundles, traffic } = relations;
  const { component, rows } = rank(
    platforms.map((p) => p.id),
    directed,
  );
  const peers = new Map<string, Map<string, number>>();
  for (const p of platforms) peers.set(p.id, new Map());
  for (const { source, target, links } of bundles) {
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
    for (const [stage, band] of bands.entries())
      for (const [i, p] of band.entries()) {
        p.stage = (bands.length - 1) / 2 - stage;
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

// Prefer clear runs through the gap. A cable behind a caption can
// still be distracting through glass, so test the opening projection.
function obstructionCost(platforms: Platform[]) {
  const regions: number[][] = [];
  for (const p of platforms) {
    for (const n of p.members)
      regions.push([
        ...project(n.at),
        n.size[0] / 2 + 0.12,
        n.size[1] / 2 + 0.12,
      ]);
    for (const t of p.trays)
      if (t.titleAt && t.label)
        regions.push([...project(t.titleAt), t.size[0] / 2, 0.42]);
  }
  return (path: Point[]) => {
    const line = path.map(project);
    let cost = 0;
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1],
        b = line[i];
      for (const r of regions) {
        let lo = 0,
          hi = 1;
        for (let k = 0; k < 2; k++) {
          const v = b[k] - a[k],
            d = r[k] - a[k],
            half = r[k + 2];
          if (v === 0) {
            if (Math.abs(d) > half) hi = -1;
          } else {
            lo = Math.max(lo, d / v - half / Math.abs(v));
            hi = Math.min(hi, d / v + half / Math.abs(v));
          }
        }
        if (hi > lo)
          cost += 1 + (hi - lo) * Math.hypot(b[0] - a[0], b[1] - a[1]);
      }
    }
    return cost;
  };
}

// Allocate connectors along the actual rim facing the other deck. Share a
// single route in both directions. Keep bends inside the vertical interval
// of the endpoints, with no wire descending toward the floor.
function routeBundles(platforms: Platform[], bundles: Bundle[]) {
  const byId = new Map(platforms.map((p) => [p.id, p]));
  const cost = obstructionCost(platforms);
  // A link skipping a neighbor runs along the back of the row.
  const bypass = new Map<Bundle, number>();
  for (const b of bundles) {
    const from = (byId.get(b.source) as Platform).deck,
      to = (byId.get(b.target) as Platform).deck;
    if (from.at[1] !== to.at[1]) continue;
    const between = platforms.filter(
      ({ deck }) =>
        deck.at[1] === from.at[1] &&
        deck.at[0] >= Math.min(from.at[0], to.at[0]) &&
        deck.at[0] <= Math.max(from.at[0], to.at[0]),
    );
    if (between.length > 2)
      bypass.set(
        b,
        Math.min(...between.map(({ deck }) => deck.at[2] - deck.size[2] / 2)) -
          0.72,
      );
  }
  for (const p of platforms) {
    const faces = new Map<number, Bundle[]>();
    const opposite = (b: Bundle) =>
      (byId.get(b.source === p.id ? b.target : b.source) as Platform).deck;
    const { at, size } = p.deck;
    for (const b of bundles) {
      if (b.source !== p.id && b.target !== p.id) continue;
      const other = opposite(b);
      const axis = at[1] === other.at[1] ? 0 : 2;
      const side = Math.sign(other.at[axis] - at[axis]);
      const key = bypass.has(b) ? -3 : (axis + 1) * side;
      const list = faces.get(key) ?? [];
      list.push(b);
      faces.set(key, list);
    }
    for (const [key, list] of faces) {
      const axis = Math.abs(key) - 1,
        across = 2 - axis;
      list.sort((a, b) => opposite(a).at[across] - opposite(b).at[across]);
      for (const [i, b] of list.entries()) {
        const port: Point = [...at];
        port[axis] += (Math.sign(key) * size[axis]) / 2;
        port[across] += ((i + 0.5) / list.length - 0.5) * size[across] * 0.85;
        b.path[b.source === p.id ? 0 : 1] = port;
      }
    }
  }
  for (const b of bundles) {
    const [a, c] = b.path;
    const back = bypass.get(b);
    if (back !== undefined) {
      b.path = [a, [a[0], a[1], back], [c[0], c[1], back], c];
      continue;
    }
    if (a[1] === c[1]) {
      const x = (a[0] + c[0]) / 2;
      b.path =
        a[2] === c[2] ? [a, c] : [a, [x, a[1], a[2]], [x, c[1], c[2]], c];
      continue;
    }
    let best = Infinity;
    for (const f of [0.5, 0.2, 0.8]) {
      const z = a[2] + (c[2] - a[2]) * f;
      const start: Point = [a[0], a[1], z],
        end: Point = [c[0], c[1], z];
      for (const bend of [
        [a[0], c[1], z],
        [c[0], a[1], z],
      ] as Point[]) {
        const path = [a, start, bend, end, c].filter(
          (pt, i, all) => !i || pt.some((n, k) => n !== all[i - 1][k]),
        );
        const penalty = cost(path);
        if (penalty < best) {
          b.path = path;
          best = penalty;
        }
      }
      if (!best) break;
    }
  }
}

export function spatialPlatforms(
  nodes: Placed[],
  layers: DepthLayer[],
  shown: DepthLayer[],
  graph: Topology,
  spacing: number,
) {
  const lookup = new Map(nodes.map((n) => [n.id, n]));
  const labels = new Map(graph.groups.map((g) => [g.id, g.label]));
  const relations = connections(layers, graph.edges);
  const { rows, hubs, order: sequence } = graph.layout ?? {};
  const order = new Map(sequence?.map((id, i) => [id, i]));
  const platforms = shown.map((l) =>
    platform(
      l,
      lookup,
      labels,
      relations.degree,
      relations.boundary,
      relations.children,
      order,
      hubs,
    ),
  );
  if (shown.length !== layers.length) {
    // Slices contain one deck. Use full-graph degrees and boundaries for
    // hub placement but never export indices into invisible edges.
    relations.bundles = [];
    relations.directed = [];
  }
  const horizontal = graph.direction === "LR" || graph.direction === "RL";
  const bands = rows
    ? chosenRows(platforms, rows, graph)
    : bandsFor(platforms, relations, horizontal);
  if (graph.direction === "BT" && !rows) bands.reverse();
  if (!horizontal && !rows) {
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
  if (graph.direction === "RL" && !rows)
    for (const band of bands) band.reverse();
  const depths = bands.map((b) => Math.max(...b.map((p) => p.deck.size[2])));
  const heights = bands.map((b) => Math.max(...b.map((p) => p.height)));
  const zs = [0],
    ys = [0];
  for (let i = 1; i < bands.length; i++) {
    const dz = (depths[i - 1] + depths[i]) / 2 + 2.55;
    zs.push(zs[i - 1] + dz);
    ys.push(ys[i - 1] - heights[i]);
  }
  const cz =
    (zs[zs.length - 1] + (depths[depths.length - 1] - depths[0]) / 2) / 2;
  const cy = (ys[ys.length - 1] + heights[0]) / 2;
  for (const [i, band] of bands.entries()) {
    const gap = 2.75;
    let x =
      -(
        band.reduce((s, p) => s + p.deck.size[0], 0) +
        gap * (band.length - 1)
      ) / 2;
    for (const p of band) {
      const dx = x + p.deck.size[0] / 2;
      for (const item of [p.deck, ...p.members, ...p.trays])
        offset(
          item,
          dx,
          ys[i] - cy,
          (zs[i] - cz + (p.stage ?? 0) * 2.1) * spacing,
        );
      x += p.deck.size[0] + gap;
    }
  }
  routeBundles(platforms, relations.bundles);
  return {
    boxes: platforms.map((p) => p.deck),
    trays: platforms.flatMap((p) => p.trays),
    bundles: relations.bundles,
  };
}
