import {
  byId,
  connections,
  type Pair,
  type Platform,
  type Relations,
} from "./bands";
import { type DepthOptions, depthPlan, rank } from "./depth";
import {
  type Edge,
  type Graph,
  type Links,
  type Node,
  normalize,
  type Topology,
} from "./model";
import {
  type Block,
  type Plan,
  placeNodes,
  placePlatforms,
  type Room,
  type Slab,
} from "./platforms";
import { Streets } from "./routes";

// X is right, Y is up and +Z points to the viewer. All of them count cells of
// the World's floor.
export type Point = [number, number, number];
/** Takes `size` around `at`, which is a whole number of steps each way. */
export type Placed = Omit<Node, "size"> & {
  /** Requested size, before fitting the graph. */
  nodeSize?: Node["size"];
  at: Point;
  size: Point;
  row: number;
  hub?: boolean;
};
export type Route = Edge & { path: Point[] };
/** All links between two platforms, in both directions. */
export type Bundle = Pair & { path: Point[] };
/** A raised area of tiles. The name of a tray is on its front. */
export type Enclosure = {
  id: string;
  label: string;
  kind: Slab["kind"];
  at: Point;
  size: Point;
};
/** The space a graph may use, in cells of the floor. */
export type Frame = { origin?: Point; size?: Point; links?: Links };
export { spatialView } from "./platforms";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error("Incomplete diagram topology");
  return value;
}

const roomy: Room = {
  gap: 2,
  lane: 2,
  back: 1,
  rise: 1,
  street: 2,
  avenue: 3,
  margin: 1,
  open: false,
  captions: true,
  upright: true,
  flat: false,
};
const tight = { gap: 1, lane: 1, avenue: 2, street: 1 };
// From roomy to tight. The first one that fits is used.
const detailed: Room[] = [
  roomy,
  { ...roomy, gap: 1, avenue: 2, street: 1 },
  { ...roomy, ...tight },
  { ...roomy, ...tight, back: 0, captions: false },
  { ...roomy, ...tight, upright: false },
  { ...roomy, ...tight, back: 0, captions: false, upright: false },
  {
    ...roomy,
    ...tight,
    back: 0,
    avenue: 1,
    rise: 0.5,
    captions: false,
    upright: false,
    margin: 0,
  },
];
// Links between whole platforms need no space between the nodes.
const aggregate = {
  ...roomy,
  ...tight,
  rise: 0.25,
  open: true,
  captions: false,
};
const grouped: Room[] = [
  { ...aggregate, street: 3, avenue: 3 },
  { ...aggregate, back: 0, street: 2, avenue: 2 },
  { ...aggregate, back: 0, street: 2, avenue: 2, upright: false },
  { ...aggregate, back: 0, avenue: 1, upright: false },
];
const flat: Room[] = [
  { ...roomy, flat: true, margin: 0 },
  { ...roomy, ...tight, flat: true, margin: 0, captions: false },
  {
    ...roomy,
    ...tight,
    flat: true,
    margin: 0,
    captions: false,
    upright: false,
  },
];

// Nodes that stand out get a block of their own size, one per platform.
function findHubs(
  platforms: Platform[],
  { degree, boundary }: Relations,
  chosen: readonly string[] | undefined,
) {
  const hubs = new Set<string>();
  const impact = (n: Placed) => degree.get(n.id) ?? 0;
  for (const { members } of platforms) {
    const mean = members.reduce((s, n) => s + impact(n), 0) / members.length;
    const groups = new Set(members.map((n) => n.group)).size;
    const [hub] = members
      .filter((n) =>
        chosen
          ? chosen.includes(n.id)
          : n.kind === "box" &&
            boundary.has(n.id) &&
            impact(n) > 1.55 * mean &&
            groups > 1,
      )
      .sort((a, b) => impact(b) - impact(a) || byId(a, b));
    if (hub) hubs.add(hub.id);
  }
  return hubs;
}

function bounds({ origin = [0, 0, 0], size = [32, 32, 32] }: Frame) {
  if (
    size.length !== 3 ||
    size.some((v) => !Number.isFinite(v) || v <= 0) ||
    origin.length !== 3 ||
    !origin.every(Number.isFinite)
  )
    throw Error("Invalid graph bounds");
  // The lattice of the floor, whatever the origin is.
  return (step: number) =>
    origin.map((n, k) => {
      const low = Math.ceil(n / step - 1e-6);
      return [low, Math.max(low, Math.floor((n + size[k]) / step + 1e-6))];
    });
}

/** Where a plan goes: in the middle of its space as the opening view shows it. */
function center(
  { width, depth, height }: Plan,
  space: number[][],
  step: number,
) {
  const [[left, right], [bottom], [back, front]] = space;
  const cell = Math.round(1 / step);
  // Start on a whole cell if there is one.
  const onCell = (n: number, low: number, high: number) => {
    const down = Math.floor(n / cell) * cell;
    return down >= low ? down : down + cell <= high ? down + cell : n;
  };
  const x = Math.floor((left + right - width) / 2);
  // What stands up reaches further up on the screen, so it moves forward.
  const z = Math.floor((back + front - depth) / 2 + 1.1 * height);
  const last = Math.max(back, front - depth);
  return [
    onCell(x, left, right - width),
    bottom,
    onCell(Math.min(z, Math.max(back, last - 1)), back, last),
  ];
}

type Body = Pick<Block, "x" | "y" | "z" | "w" | "h">;
function distance(a: Body, b: Body) {
  return Math.abs(a.x + a.w / 2 - b.x - b.w / 2) + 2 * Math.abs(a.z - b.z);
}

type Network = { routes: Point[][]; overlaps: number };

/** Lays a graph out. The routes follow when they are needed. */
export function settle(
  input: Graph,
  spatial: boolean,
  depth: DepthOptions,
  frame: Frame,
) {
  const graph = normalize(input);
  const { layers, shown, spacing } = depthPlan(graph, depth);
  const visible = new Set(shown.flatMap((l) => l.nodeIds));
  const edges = graph.edges.filter(
    (e) => visible.has(e.source) && visible.has(e.target),
  );
  // A slice keeps the order of its trays.
  const layered = spatial && (shown.length > 1 || !!shown[0]?.label);
  const { rows } = layered
    ? rank(
        graph.nodes.map((n) => n.id),
        graph.edges,
      )
    : rank([...visible], edges);
  const nodes: Placed[] = graph.nodes
    .filter((n) => visible.has(n.id))
    .map((n) => ({
      ...n,
      ...(n.size && { nodeSize: n.size }),
      row: required(rows.get(n.id)),
      at: [0, 0, 0],
      size: [0, 0, 0],
    }));
  const lookup = new Map(nodes.map((n) => [n.id, n]));
  const relations = connections(layers, graph.edges);
  const platforms: Platform[] = layered
    ? shown.map(({ id, label, nodeIds }) => ({
        id,
        label,
        members: nodeIds.map((id) => required(lookup.get(id))),
      }))
    : [];
  const hubs = layered
    ? findHubs(platforms, relations, graph.layout?.hubs)
    : new Set<string>();
  for (const n of nodes) if (hubs.has(n.id)) n.hub = true;
  // The same for what is visible, in terms of the visible edges.
  const visibly = connections(shown, edges);
  const pairs = layered ? visibly.pairs : [];
  const parts = platforms.reduce(
    (sum, p) => sum + new Set(p.members.map((n) => n.group)).size,
    0,
  );
  const links = frame.links ?? graph.layout?.links;
  const bundled =
    layered &&
    links !== "all" &&
    (links === "bundled" ||
      (parts > shown.length && layers.length > 1) ||
      (edges.length > 1.5 * nodes.length &&
        pairs.some((b) => b.links.length > 1)));

  const local: Topology = { ...graph, edges };
  const spaceAt = bounds(frame);
  const place = (room: Room, size: number[]) => {
    const spread = (n: number) => Math.round(n * spacing);
    return layered
      ? placePlatforms(
          platforms,
          { ...visibly, degree: relations.degree },
          local,
          hubs,
          { ...room, street: spread(room.street), avenue: spread(room.avenue) },
          size,
        )
      : placeNodes(nodes, local, room, size);
  };
  function streets(plan: Plan, corner: number[], space: number[][]) {
    const [[left, right], , [back, front]] = space;
    const free = (n: number) => Math.min(3, Math.max(0, n));
    return new Streets(plan, {
      left: free(corner[0] - left),
      right: free(right - corner[0] - plan.width),
      back: free(corner[2] - back),
      front: free(front - corner[2] - plan.depth),
    });
  }
  /** Runs the links with these numbers from node to node. */
  function network(
    { plan, corner, space }: Seated,
    chosen: readonly number[],
  ): Network {
    const field = streets(plan, corner, space);
    const at = new Map(plan.blocks.map((b, i) => [b.node.id, i]));
    const routes: Point[][] = [];
    let missing = 0;
    // Short links first. Ties go by name, never by the order of the source.
    const items = chosen
      .map((index) => {
        const { source, target, label } = edges[index];
        const a = required(at.get(source)),
          b = required(at.get(target));
        const key = JSON.stringify([source, target, label]);
        const far = distance(plan.blocks[a], plan.blocks[b]);
        return { index, a, b, key, far };
      })
      .sort(
        (a, b) =>
          a.far - b.far ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : a.index - b.index),
      );
    for (const { index, a, b } of items) {
      const { source, target } = edges[index];
      const target_ports = field.nodePorts(b);
      const path = field.route({
        source:
          a === b
            ? field.nodePorts(a).filter((p) => p.way === 0)
            : field.nodePorts(a),
        target:
          a === b ? target_ports.filter((p) => p.way === 2) : target_ports,
        keys: [`from ${source}`, `to ${target}`],
      });
      if (!path.length) missing++;
      routes[index] = path.length ? path : leap(plan.blocks[a], plan.blocks[b]);
    }
    return { routes, overlaps: field.overlaps + 10 * missing };
  }
  type Seated = {
    plan: Plan;
    step: number;
    corner: number[];
    space: number[][];
  };
  const all = edges.map((_, i) => i);
  const fits = !spatial ? flat : bundled ? grouped : detailed;
  // One line with small gaps reads better than two.
  const rooms = layered
    ? fits
    : [
        ...fits.filter((room) => room.upright),
        ...fits.map((room) => ({ ...room, wrap: true })),
      ];
  let best: (Seated & { network?: Network }) | undefined;
  for (let step = 1; !best || step >= best.step / 2; step /= 2) {
    const space = spaceAt(step);
    const size = space.map(([low, high]) => high - low);
    for (const room of rooms) {
      const plan = place(room, size);
      if (!plan) continue;
      const seat = { plan, step, corner: center(plan, space, step), space };
      if (bundled || edges.length > 120) {
        best = seat;
        break;
      }
      // Links that would lie on each other need more space.
      const found = { ...seat, network: network(seat, all) };
      if (!best?.network || found.network.overlaps < best.network.overlaps)
        best = found;
      if (!found.network.overlaps) break;
    }
    if (best && !best.network?.overlaps) break;
  }
  const seat = best as Seated & { network?: Network };
  const { plan, step, corner } = seat;
  const world = ([x, y, z]: number[]): Point => [
    (corner[0] + x) * step,
    (corner[1] + y) * step,
    (corner[2] + z) * step,
  ];
  for (const { node, x, y, z, w, h } of plan.blocks) {
    node.at = world([x + w / 2, y + h / 2, z + 0.5]);
    node.size = [w * step, h * step, step];
  }
  return {
    graph,
    nodes,
    edges,
    layers,
    bundled,
    step,
    /** Counts in units from its lower left corner at the back. */
    plan,
    /** Where a point of the plan is in the World. */
    world,
    /** The ways of the links with these numbers, in units. */
    routes(chosen: readonly number[] = all) {
      return (
        chosen === all && seat.network ? seat.network : network(seat, chosen)
      ).routes;
    },
    /** The ways between platforms, in units. */
    bundles(): Bundle[] {
      const field = streets(plan, corner, seat.space);
      const at = new Map(shown.map((l, i) => [l.id, i]));
      const area = (id: string) => {
        const { low, high, ...slab } = plan.platforms[required(at.get(id))];
        return { ...slab, y: low, h: high - low };
      };
      const far = ({ source, target }: Pair) =>
        distance(area(source), area(target));
      const paths = new Map<Pair, Point[]>();
      for (const pair of [...pairs].sort((a, b) => far(a) - far(b))) {
        const { source, target } = pair;
        const path = field.route({
          source: field.platformPorts(required(at.get(source))),
          target: field.platformPorts(required(at.get(target))),
          keys: [source, target],
          around: true,
        });
        paths.set(pair, path.length ? path : leap(area(source), area(target)));
      }
      return pairs.map((pair) => ({ ...pair, path: paths.get(pair) ?? [] }));
    },
  };
}

// The way out if a graph leaves no floor to walk on: over the blocks.
function leap(a: Body, b: Body): Point[] {
  const top = Math.max(a.y + a.h, b.y + b.h) + 0.5;
  const [x, z] = [a.x + a.w / 2, a.z + 0.5];
  const [u, v] = [b.x + b.w / 2, b.z + 0.5];
  const path: Point[] = [
    [x, a.y + a.h, z],
    [x, top, z],
    [u, top, z],
    [u, top, v],
    [u, b.y + b.h, v],
  ];
  return path.filter((p, i) => !i || p.some((n, k) => n !== path[i - 1][k]));
}

/**
 * Places nodes, platforms and links on the cells of the floor. `spatial` builds
 * steps, and without it everything stands on the floor. The frame is the space
 * to stay in, by default the largest floor of the World.
 */
export function arrange(
  input: Graph,
  spatial = true,
  depth: DepthOptions = {},
  frame: Frame = {},
) {
  const { nodes, edges, layers, step, plan, world, ...links } = settle(
    input,
    spatial,
    depth,
    frame,
  );
  const area = ({ id, label, kind, ...slab }: Slab): Enclosure => {
    const { x, z, w, d, low, high } = slab;
    return {
      id,
      label,
      kind,
      at: world([x + w / 2, (low + high) / 2, z + d / 2]),
      size: [w * step, (high - low) * step, d * step],
    };
  };
  const routes = links.routes();
  return {
    /** The size of a unit in cells: 1, 1/2, 1/4 and so on. */
    step,
    nodes,
    layers,
    /** The area of each platform. */
    boxes: plan.platforms.map(area),
    /** The groups on them. */
    trays: plan.slabs.filter((s) => s.kind === "tray").map(area),
    /** Everything that is raised, from the bottom up. */
    steps: plan.slabs.map(area),
    paths: edges.map(
      (edge, i): Route => ({ ...edge, path: routes[i].map(world) }),
    ),
    bundles: links
      .bundles()
      .map((b): Bundle => ({ ...b, path: b.path.map(world) })),
  };
}
