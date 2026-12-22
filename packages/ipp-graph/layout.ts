import { chosenOrder, spatialPlatforms, type Bundle } from "./platforms";
import { rank, depthPlan, type DepthOptions } from "./depth";
import { normalize, type Graph, type Edge, type Node } from "./model";
export type Point = [number, number, number];
export type Placed = Node & {
  at: Point;
  size: Point;
  row: number;
  hub?: boolean;
  plaque?: boolean;
};
export type Route = Edge & { path: Point[]; labelAt: Point };
export type Enclosure = {
  label: string;
  at: Point;
  size: Point;
  kind: "deck" | "volume" | "column" | "tray";
  titleAt?: Point;
};
export { spatialView } from "./platforms";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error("Incomplete diagram topology");
  return value;
}

// X is right, Y is up and +Z points toward the front of the shelf.
// Node dimensions are shared by the router, geometry and hit targets.
function dimensions(node: Node): Point {
  if (node.kind === "cylinder") return [2.65, 2.1, 2.65];
  if (node.kind === "circle") return [2.4, 2.35, 1.35];
  if (node.kind === "diamond") return [3.7, 2.05, 1.28];
  return [
    Math.min(4.5, Math.max(3, 1.62 + Array.from(node.label).length * 0.265)),
    1.42,
    1.28,
  ];
}

function centers(sizes: number[], gap: number) {
  let start =
    -(sizes.reduce((a, b) => a + b, 0) + gap * (sizes.length - 1)) / 2;
  return sizes.map((size) => {
    const mid = start + size / 2;
    start += size + gap;
    return mid;
  });
}

// Planar layouts use the same ranks on XY (upright) or XZ (flat).
function planar(
  nodes: Placed[],
  horizontal: boolean,
  reverse: boolean,
  spatial: boolean,
  order: Map<string, number>,
) {
  const vertical = spatial ? 1 : 2;
  const along = horizontal ? 0 : vertical,
    across = horizontal ? vertical : 0;
  const bands: Placed[][] = [];
  for (const n of nodes) {
    bands[n.row] ??= [];
    bands[n.row].push(n);
  }
  const mid = centers(
    bands.map((b) => Math.max(...b.map((n) => n.size[along]))),
    horizontal ? 2.45 : 1.75,
  );
  for (const [row, band] of bands.entries()) {
    band.sort((a, b) => chosenOrder(order, a, b) || byId(a, b));
    const side = centers(
      band.map((n) => n.size[across]),
      horizontal ? 1.55 : 1.75,
    );
    for (const [i, n] of band.entries()) {
      n.at[along] = mid[row] * (reverse ? -1 : 1) * (along === 1 ? -1 : 1);
      n.at[across] = side[i] * (across === 1 ? -1 : 1);
    }
  }
}

function byId(a: Placed, b: Placed) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function arrange(
  input: Graph,
  spatial = true,
  depth: DepthOptions = {},
) {
  const graph = normalize(input);
  const { layers, shown, spacing } = depthPlan(graph, depth);
  const visible = new Set(shown.flatMap((l) => l.nodeIds));
  const edges = graph.edges.filter(
    (e) => visible.has(e.source) && visible.has(e.target),
  );
  // A slice removes other decks without shuffling the remaining trays.
  const platforms = spatial && (shown.length > 1 || !!shown[0]?.label);
  const { rows } = platforms
    ? rank(
        graph.nodes.map((n) => n.id),
        graph.edges,
      )
    : rank([...visible], edges);
  const nodes: Placed[] = graph.nodes
    .filter((n) => visible.has(n.id))
    .map((n) => ({
      ...n,
      row: required(rows.get(n.id)),
      at: [0, 0, 0],
      size: spatial
        ? dimensions(n)
        : [dimensions(n)[0], 0.46, n.kind === "cylinder" ? 2.65 : 2.05],
    }));
  const horizontal = graph.direction === "LR" || graph.direction === "RL";
  const reverse = graph.direction === "BT" || graph.direction === "RL";
  let boxes: Enclosure[] = [],
    trays: Enclosure[] = [],
    bundles: Bundle[] = [];
  if (platforms) {
    ({ boxes, trays, bundles } = spatialPlatforms(
      nodes,
      layers,
      shown,
      graph,
      spacing,
    ));
  } else
    planar(
      nodes,
      horizontal,
      reverse,
      spatial,
      new Map(graph.layout?.order?.map((id, i) => [id, i])),
    );
  const paths = routeAll(edges, nodes, horizontal, spatial);
  return { nodes, boxes, paths, layers, trays, bundles };
}

function shift(at: Point, axis: number, distance: number) {
  const next: Point = [...at];
  next[axis] += distance;
  return next;
}

// Test orthogonal segments against expanded solid bounds, leaving room
// for the cable thickness. Group skins are permeable.
function crossings(path: Point[], obstacles: Placed[]) {
  let count = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1],
      b = path[i];
    for (const node of obstacles)
      if (
        node.at.every(
          (c, k) =>
            Math.min(a[k], b[k]) < c + node.size[k] / 2 + 0.15 &&
            Math.max(a[k], b[k]) > c - node.size[k] / 2 - 0.15,
        )
      )
        count++;
  }
  return count;
}

function routeAll(
  edges: Edge[],
  nodes: Placed[],
  horizontal: boolean,
  spatial: boolean,
): Route[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ports = new Map<Placed, Map<number, Point[]>>();
  const destinations = new Map<Point, Point>();
  function port(node: Placed, peer: Placed, axis: number, sign: number) {
    const faces = ports.get(node) ?? new Map<number, Point[]>();
    ports.set(node, faces);
    const key = (axis + 1) * sign;
    const points = faces.get(key) ?? [];
    faces.set(key, points);
    const p = shift(node.at, axis, (sign * node.size[axis]) / 2);
    destinations.set(p, peer.at);
    points.push(p);
    return p;
  }
  const ends = edges.map((edge) => {
    const a = required(byId.get(edge.source)),
      b = required(byId.get(edge.target));
    const gap = (k: number) =>
      Math.abs(a.at[k] - b.at[k]) - (a.size[k] + b.size[k]) / 2;
    // Take a long climb beside the nodes when there's room, so a TD
    // link doesn't double back across the label on its own front face.
    const sideClimb = spatial && gap(1) > 0.55 && gap(0) > 0.72;
    const main = horizontal || sideClimb ? 0 : 2;
    const axis =
      a === b
        ? 0
        : gap(main) > 0.72
          ? main
          : gap(1) > 0.55
            ? 1
            : gap(0) > gap(2)
              ? 0
              : 2;
    const sign = Math.sign(b.at[axis] - a.at[axis]) || 1;
    return {
      edge,
      a,
      b,
      axis,
      sign,
      p: port(a, b, axis, sign),
      q: port(b, a, axis, -sign),
    };
  });
  // Allocate separate sockets to links sharing the same face.
  for (const [node, faces] of ports)
    for (const [key, points] of faces) {
      const axis = Math.abs(key) - 1;
      const across = axis === 0 ? (spatial ? 1 : 2) : 0;
      // Preserve endpoint order through a fan-out, including depth in
      // the initial oblique projection of vertical faces.
      const order = (p: Point) => {
        const at = required(destinations.get(p));
        return at[across] - (across === 1 ? 0.36 : 0.4) * at[2];
      };
      points.sort((a, b) => order(a) - order(b));
      for (const [i, p] of points.entries()) {
        const f = (i + 0.5) / points.length - 0.5;
        p[across] += f * node.size[across] * 0.79;
        // Keep front-facing sockets below the label.
        if (spatial && axis === 2)
          p[1] -= node.size[1] * (node.kind === "diamond" ? 0.09 : 0.4);
        if (
          axis !== (spatial ? 2 : 1) &&
          (node.kind === "diamond" || node.kind === "circle")
        ) {
          const t = Math.abs(f * 1.58);
          const fraction =
            node.kind === "diamond" ? 1 - t : Math.sqrt(1 - t * t);
          p[axis] =
            node.at[axis] + (Math.sign(key) * node.size[axis] * fraction) / 2;
        }
        if (
          node.kind === "cylinder" &&
          !node.plaque &&
          (axis === 2 || (!spatial && axis === 0))
        ) {
          p[axis] =
            node.at[axis] +
            ((Math.sign(key) * node.size[axis]) / 2) *
              Math.sqrt(1 - (f * 1.58) ** 2);
        }
      }
    }
  return ends.map(({ edge, a, b, axis, sign, p, q }, index) => {
    const across = axis === 0 ? 1 : 0;
    const other = 3 - axis - across;
    const distance = Math.abs(q[axis] - p[axis]);
    const lead = Math.min(distance * 0.32, 0.83);
    const start = shift(p, axis, sign * lead),
      end = shift(q, axis, -sign * lead);
    const obstacles = nodes.filter((n) => n !== a && n !== b);
    const candidates: Point[][] = [];
    if (a !== b) {
      // Route the vertical segment behind the nearer endpoint, away
      // from the face of the rear node, even with no gap on X.
      const moveAcrossFirst = axis === 2 && sign > 0;
      for (const k of moveAcrossFirst ? [across, other] : [other, across]) {
        const mid = edge.dotted
          ? start[axis]
          : (p[axis] + q[axis]) / 2 +
            ((index % 3) - 1) * Math.min(0.26, distance * 0.11);
        const u: Point = [...p],
          v: Point = [...q];
        u[axis] = v[axis] = mid;
        const bend: Point = [...u];
        bend[k] = v[k];
        candidates.push([p, u, bend, v, q]);
      }
    }
    // A skip, a feedback link or a self-loop can travel along an outside lane.
    // A flat detour must go around the footprint, never over the label.
    const lanes = spatial ? [across, other] : [axis === 0 ? 2 : 0];
    const between = obstacles.filter(
      (n) =>
        n.at[axis] >= Math.min(p[axis], q[axis]) &&
        n.at[axis] <= Math.max(p[axis], q[axis]),
    );
    for (const k of lanes)
      for (const direction of [1, -1]) {
        const extent = Math.max(
          direction * a.at[k] + a.size[k] / 2,
          direction * b.at[k] + b.size[k] / 2,
          ...between.map((n) => direction * n.at[k] + n.size[k] / 2),
        );
        const u: Point = [...start],
          v: Point = [...end];
        u[k] = v[k] = direction * (extent + 0.66 + 0.28 * (index % 3));
        const bend: Point = [...u];
        bend[axis] = v[axis];
        candidates.push([p, start, u, bend, v, end, q]);
      }
    let path: Point[] = [],
      score = Infinity;
    for (const candidate of candidates) {
      const cost = crossings(candidate, obstacles);
      if (cost < score) {
        path = candidate;
        score = cost;
      }
      if (!cost) break;
    }
    path = path.filter(
      (pt, i) => !i || pt.some((n, k) => n !== path[i - 1][k]),
    );
    for (let i = 1; i < path.length - 1; ) {
      const start = path[i - 1],
        mid = path[i],
        end = path[i + 1];
      if (start.filter((c, k) => c !== end[k] || c !== mid[k]).length === 1)
        path.splice(i, 1);
      else i++;
    }
    let longest = 0,
      labelAt: Point = [...p];
    for (let i = 1; i < path.length; i++) {
      const left = path[i - 1],
        right = path[i];
      const length = Math.hypot(...left.map((n, k) => n - right[k]));
      if (length <= longest) continue;
      longest = length;
      labelAt = [
        (left[0] + right[0]) / 2,
        (left[1] + right[1]) / 2,
        (left[2] + right[2]) / 2,
      ];
      if (left[0] === right[0])
        labelAt[0] += 0.38 + Math.min(1.2, edge.label.length * 0.105);
      else labelAt[1] += 0.43;
    }
    return { ...edge, path, labelAt };
  });
}
