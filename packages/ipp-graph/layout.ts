import {
  byId,
  connections,
  type Pair,
  type Platform,
  type Relations,
} from "./bands";
import { type DepthOptions, depthPlan, rank } from "./depth";
import type { Kind } from "./kinds";
import {
  type Edge,
  figureOf,
  type Graph,
  type Links,
  type Node,
  normalize,
  type Topology,
} from "./model";
import {
  type Block,
  type Lines,
  type Plan,
  placeNodes,
  placePlatforms,
  type Room,
  type Slab,
  setLines,
  tile,
} from "./platforms";
import { Streets, wordsOn } from "./routes";

// X is right, Y is up and +Z points to the viewer. All of them count cells of
// the World's floor.
export type Point = [number, number, number];
/** Takes `size` around `at`, which is a whole number of steps each way. */
export type Placed = Omit<Node, "size"> & {
  /** Requested size, before fitting the graph. */
  nodeSize?: Node["size"];
  /** The figure that stands on it. */
  figure?: Kind;
  at: Point;
  size: Point;
  row: number;
  hub?: boolean;
  /** How many lines its name can have. */
  lines?: number;
  /** By how many steps its letters are smaller than they could be. */
  finer?: number;
  /** It has less space than it asked for. */
  compact?: boolean;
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
  gap: 4,
  lane: 2,
  back: 2,
  rise: 1,
  street: 2,
  avenue: 4,
  margin: 2,
  open: false,
  captions: true,
  upright: true,
  flat: false,
};
const tight = { gap: 2, avenue: 2 };
// From roomy to tight. The first one that fits is used.
const detailed: Room[] = [
  roomy,
  { ...roomy, ...tight },
  { ...roomy, ...tight, back: 0, captions: false },
  { ...roomy, ...tight, upright: false },
  { ...roomy, ...tight, back: 0, captions: false, upright: false },
  {
    ...roomy,
    ...tight,
    back: 0,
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
  rise: 0.5,
  open: true,
  captions: false,
};
const grouped: Room[] = [
  { ...aggregate, street: 4, avenue: 4 },
  { ...aggregate, back: 0 },
  { ...aggregate, back: 0, upright: false },
  { ...aggregate, back: 0, margin: 0, upright: false },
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
          : n.shape === "box" &&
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
  // The lattice of the floor, whatever the origin is, and whole tiles of it.
  return (step: number) =>
    origin.map((n, k) => {
      const part = k === 1 ? 1 : tile;
      const low = part * Math.ceil(n / step / part - 1e-6);
      const high = part * Math.floor((n + size[k]) / step / part + 1e-6);
      return [low, Math.max(low, high)];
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
  // Start on a whole cell if there is one, and always on a tile.
  const onCell = (n: number, low: number, high: number) => {
    const down = Math.floor(n / cell) * cell;
    if (down >= low) return down;
    if (down + cell <= high) return down + cell;
    return Math.max(low, Math.floor(n / tile) * tile);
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

type Body = Pick<Block, "x" | "y" | "z" | "w" | "h"> & { d?: number };
const middle = ({ x, z, w, d = w }: Body) => [x + w / 2, z + d / 2];
function distance(a: Body, b: Body) {
  const [x, z] = middle(a),
    [u, v] = middle(b);
  return Math.abs(x - u) + 2 * Math.abs(z - v);
}

type Network = { routes: Point[][]; overlaps: number };
type Seated = {
  room: Room;
  plan: Plan;
  step: number;
  corner: number[];
  space: number[][];
  compact: boolean;
  lines: Lines;
  network?: Network;
};
/** What a layout leaves for the next one of the same graph. */
export type Memory = {
  /** What the author chose, and the space for it. */
  intent: string;
  seat: Seated;
  /** Everything that decides where links run. */
  ground: string;
  names: string[];
  /** The longest text so far of each link, by its name. */
  longest: Map<string, string>;
  /** What each node was. It stays that while its name says nothing else. */
  figures: Map<string, Kind | undefined>;
  /** Ways that were asked for, by the numbers of their links. */
  ways: Map<string, Point[][]>;
  bundles?: Bundle[];
};

/** A name for each link that it keeps when others come and go. */
function namesOf(edges: Edge[]) {
  const count = new Map<string, number>();
  return edges.map(({ source, target }) => {
    const ends = JSON.stringify([source, target]);
    const nth = count.get(ends) ?? 0;
    count.set(ends, nth + 1);
    return `${ends} ${nth}`;
  });
}
const longer = (a: string, b = "") =>
  Array.from(b).length > Array.from(a).length ? b : a;

/**
 * Lays a graph out. The routes follow when they are needed. A graph that
 * changed keeps the arrangement from `before` as long as it has space for it.
 */
export function settle(
  input: Graph,
  spatial: boolean,
  depth: DepthOptions,
  frame: Frame,
  before?: Memory,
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
      figure: figureOf(n) ?? (n.kind ? undefined : before?.figures.get(n.id)),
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
  const place = (room: Room, size: number[], graph = local) => {
    const spread = (n: number) => Math.round(n * spacing);
    return layered
      ? placePlatforms(
          platforms,
          { ...visibly, degree: relations.degree },
          graph,
          hubs,
          { ...room, street: spread(room.street), avenue: spread(room.avenue) },
          size,
        )
      : placeNodes(nodes, graph, room, size);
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
  /**
   * Runs the links with these numbers from node to node. Gives up with nothing
   * as soon as there are as many overlaps as `limit`. Links with a way in
   * `kept` keep it where it is still open.
   */
  function network(
    { plan, corner, space }: Seated,
    chosen: readonly number[],
    limit = Infinity,
    kept: Point[][] = [],
  ): Network | undefined {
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
    const keys = ({ source, target }: Edge) => [
      `from ${source}`,
      `to ${target}`,
    ];
    // A link never goes below both of its ends.
    const low = (a: number, b: number) =>
      Math.min(plan.blocks[a].y, plan.blocks[b].y);
    for (const { index, a, b } of items)
      if (kept[index] && field.keep(kept[index], keys(edges[index]), low(a, b)))
        routes[index] = kept[index];
    for (const { index, a, b } of items) {
      if (routes[index]) continue;
      const path = field.route(
        (height) => {
          const [source, target] = [a, b].map((n) =>
            field.nodePorts(n, height),
          );
          const own = (ports: typeof source, way: number) =>
            a === b ? ports.filter((p) => p.way === way) : ports;
          return {
            source: own(source, 0),
            target: own(target, 2),
            keys: keys(edges[index]),
          };
        },
        low(a, b),
      );
      if (!path.length) missing++;
      if (field.overlaps + 10 * missing >= limit) return;
      routes[index] = path.length ? path : leap(plan.blocks[a], plan.blocks[b]);
    }
    return { routes, overlaps: field.overlaps + 10 * missing };
  }
  const all = edges.map((_, i) => i);
  const fits = !spatial ? flat : bundled ? grouped : detailed;
  // One line with small gaps reads better than two.
  const rooms = layered
    ? fits
    : [
        ...fits.filter((room) => room.upright),
        ...fits.map((room) => ({ ...room, wrap: true })),
      ];
  const direct = !bundled && edges.length <= 120;
  const dimensions = (space: number[][]) =>
    space.map(([low, high]) => high - low);
  /** The best of all rooms, if it is better than the `best` so far. */
  function pick(step: number, compact: boolean, best?: Seated) {
    const space = spaceAt(step);
    const lines = setLines(nodes, compact);
    for (const room of rooms) {
      const plan = place(room, dimensions(space));
      if (!plan) continue;
      const corner = center(plan, space, step);
      const seat = { room, plan, step, corner, space, compact, lines };
      if (!direct) return seat;
      if (best && !best.network?.overlaps) {
        // Less space between the nodes is only worth it for a much lower one.
        if (!layered && !room.upright) break;
        if (plan.height > 0.7 * best.plan.height) continue;
        const lower = network(seat, all, 1);
        if (lower) best = { ...seat, network: lower };
        continue;
      }
      // Links that would lie on each other need more space.
      const found = network(seat, all, best?.network?.overlaps);
      if (found) best = { ...seat, network: found };
    }
    return best;
  }
  function search(): Seated {
    let best: Seated | undefined;
    // The largest tile is as large as one of the floor. Smaller nodes on it are
    // still easier to read than those of the same size on smaller tiles.
    for (let step = 1 / tile, tries = 0; !best || tries < 3; step /= 2)
      for (const compact of [false, true]) {
        if (best) tries++;
        if (tries < 3) best = pick(step, compact, best);
        if (best && !best.network?.overlaps) return chosen(best);
      }
    return chosen(best);
  }
  // Every try changes the nodes.
  function chosen(seat: Seated) {
    setLines(nodes, seat.compact, seat.lines);
    return seat;
  }

  const names = namesOf(edges);
  let longest = new Map(edges.map((e, i) => [names[i], e.label]));
  const intent = JSON.stringify([
    ...[spatial, depth, frame.size, links, layered, bundled, direct],
    ...[graph.direction, graph.layout],
  ]);
  const old = before?.intent === intent ? before : undefined;
  /** The arrangement from before, with what is new in it. */
  function again(old: Memory): Seated | undefined {
    const { step, ...was } = old.seat;
    const space = spaceAt(step);
    // Space for captions does not get smaller, and neither do blocks.
    const lines = setLines(nodes, was.compact, was.lines);
    const most = new Map(
      [...longest].map(([key, text]) => [
        key,
        longer(text, old.longest.get(key)),
      ]),
    );
    const wide = edges.map((e, i) => ({
      ...e,
      label: required(most.get(names[i])),
    }));
    const known = new Map(was.plan.blocks.map((b) => [b.node.id, b]));
    /** As many as possible stay where they are. */
    function attempt(order: string[]) {
      const layout = {
        ...graph.layout,
        order: [...new Set([...(graph.layout?.order ?? []), ...order])],
      };
      const plan = place(was.room, dimensions(space), {
        ...local,
        edges: wide,
        layout,
      });
      if (!plan) return;
      // Where most nodes stay in their place.
      const size = [plan.width, plan.height, plan.depth];
      let stay = 0;
      const corner = center(plan, space, step).map((middle, k) => {
        const [low, high] = space[k];
        const votes = new Map<number, number>();
        for (const block of plan.blocks) {
          const own = known.get(block.node.id);
          if (!own) continue;
          const axis = (["x", "y", "z"] as const)[k];
          const at = was.corner[k] - was.space[k][0] + own[axis] - block[axis];
          votes.set(at, (votes.get(at) ?? 0) + 1);
        }
        const [at, count] = [...votes]
          .filter(([n]) =>
            k === 1 ? !n : n >= 0 && !(n % tile) && low + n + size[k] <= high,
          )
          .sort(([, a], [, b]) => b - a)[0] ?? [middle - low, 0];
        stay += count;
        return low + at;
      });
      return { plan, corner, stay };
    }
    // What is new goes to the front, or behind the others if fewer of them have
    // to move for it.
    const { order } = was.plan;
    const added = nodes
      .flatMap((n) => (layered ? [n.id, n.group] : [n.id]))
      .filter((id) => !order.includes(id));
    const front = attempt([...order, ...added]);
    const behind = added.length ? attempt([...added, ...order]) : undefined;
    const chosen =
      behind && (!front || behind.stay > front.stay) ? behind : front;
    if (!chosen) return;
    const { plan, corner } = chosen;
    const { room, compact } = was;
    const seat = { room, plan, step, corner, space, compact, lines };
    const last = was.network;
    if (!last || groundOf(seat) === old.ground) {
      longest = most;
      return { ...seat, network: last };
    }
    // A link between two boxes that stand as before keeps its way.
    const ways = new Map(old.names.map((name, i) => [name, last.routes[i]]));
    const moved = new Map(
      plan.blocks.map((b) => {
        const own = known.get(b.node.id);
        const same =
          own &&
          [own.w, own.h, own.d].every((n, k) => n === [b.w, b.h, b.d][k]);
        return [b.node.id, same && [b.x - own.x, b.y - own.y, b.z - own.z]];
      }),
    );
    const kept: Point[][] = [];
    for (const [i, { source, target }] of edges.entries()) {
      const way = ways.get(names[i]);
      const by = moved.get(source);
      if (way && by && String(by) === String(moved.get(target)))
        kept[i] = way.map((p) => p.map((n, k) => n + by[k]) as Point);
    }
    const limit = last.overlaps + 1;
    const found = network(seat, all, limit, kept) ?? network(seat, all, limit);
    if (!found) return;
    longest = most;
    return { ...seat, network: found };
  }
  function groundOf({ plan, corner, space, step }: Seated) {
    return JSON.stringify([
      step,
      ...corner.map((n, k) => [n - space[k][0], space[k][1] - n]),
      plan.blocks.map(({ node, x, y, z, w, h, d }) => [
        ...[node.id, node.shape, node.figure, node.hub, x, y, z, w, h, d],
      ]),
      plan.slabs.map(({ label, ...slab }) => [slab, wordsOn({ label })]),
      names,
    ]);
  }
  const seat = (old && again(old)) ?? search();
  const { plan, step, corner } = seat;
  const ground = groundOf(seat);
  const same = old?.ground === ground ? old : undefined;
  const memory: Memory = {
    ...{ intent, seat, ground, names, longest },
    figures: new Map(nodes.map((n) => [n.id, n.figure])),
    ways: same?.ways ?? new Map(),
    bundles: same?.bundles,
  };
  const world = ([x, y, z]: number[]): Point => [
    (corner[0] + x) * step,
    (corner[1] + y) * step,
    (corner[2] + z) * step,
  ];
  for (const { node, x, y, z, w, h, d } of plan.blocks) {
    node.at = world([x + w / 2, y + h / 2, z + d / 2]);
    node.size = [w * step, h * step, d * step];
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
      if (chosen === all && seat.network) return seat.network.routes;
      const key = chosen.join();
      const routes =
        memory.ways.get(key) ?? required(network(seat, chosen)).routes;
      memory.ways.set(key, routes);
      return routes;
    },
    /** The ways between platforms, in units. */
    bundles(): Bundle[] {
      if (memory.bundles) return memory.bundles;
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
        const pairKeys = [source, target];
        const ends = [source, target].map((id) => required(at.get(id)));
        const path = field.route(
          (height) => {
            const [source, target] = ends.map((n) =>
              field.platformPorts(n, height),
            );
            return { source, target, keys: pairKeys, around: true };
          },
          Math.min(...ends.map((n) => plan.platforms[n].low)),
        );
        paths.set(pair, path.length ? path : leap(area(source), area(target)));
      }
      memory.bundles = pairs.map((pair) => ({
        ...pair,
        path: paths.get(pair) ?? [],
      }));
      return memory.bundles;
    },
    memory,
  };
}

// The way out if a graph leaves no floor to walk on: over the blocks.
function leap(a: Body, b: Body): Point[] {
  const top = Math.max(a.y + a.h, b.y + b.h) + 0.5;
  const [x, z] = middle(a),
    [u, v] = middle(b);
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
    /** The size of a unit in cells: 1/2, 1/4 and so on. */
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
