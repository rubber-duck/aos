import { placeCaptions, type Written } from "./captions";
import type { DepthOptions } from "./depth";
import type { Kind } from "./kinds";
import { type Memory, type Point, type Route, settle } from "./layout";
import type { EdgeState, Graph, Links, NodeState } from "./model";
import {
  bodyHeight,
  inset,
  labelSize,
  layer,
  lip,
  type Plinth,
  plateOf,
  plinth,
  plinthOf,
  type Block,
  figureSize,
  lineHeight,
  nameLines,
  shorten,
  type Slab,
  textWidth,
  tile,
  trayName,
} from "./platforms";

export type GraphOptions = {
  /** Stable within the host world. */
  id: string;
  /**
   * Lower corner at the back and dimensions of the space for the graph, in
   * cells of the Area. The graph uses the whole cells inside of it.
   */
  origin?: Point;
  size: Point;
  mode?: "flat" | "spatial";
  /** The node the user looks at. It has the line of the focus around it. */
  focus?: string;
  /** The chosen node, if that is not the one in focus. */
  selected?: string;
  /** Nodes that wait for the user, like those whose state is "attention". */
  attention?: readonly string[];
  /** Combine links between platforms. Original routes remain available through arrange. */
  links?: Links;
  /** Show a single connection, indexed within the focused node's visible links. */
  connection?: number;
  depth?: DepthOptions;
};
export type GraphVolume = {
  viewId: string;
  nodeId: string;
  at: Point;
  size: Point;
  shape: string;
  action: string;
  tip: string;
};
/**
 * From 1 for what is chosen, over 0 at rest, to -1 for what steps back. `hand`
 * is there for what the pointer is on, and for the links of that.
 */
type Lit = { lit: number; hand?: "over" | "pressed" };
export type GraphBlock = Lit & {
  id: string;
  /** Its lower left corner at the back, and its width, height and depth. */
  at: Point;
  size: Point;
  /** What stands on it, how large that is drawn and how much space it has. */
  figure?: { kind: Kind; scale: number; high: number };
  /** What that stands on, and how far it reaches from the middle. */
  plinth?: { shape: Plinth; high: number; wide: number };
  state?: NodeState;
  emphasis?: "high" | "low";
};
export type GraphLink = Lit & {
  id: string;
  path: Point[];
  arrow: "forward" | "both" | "none";
  dotted: boolean;
  /** The nodes at its ends, or those of all links in a bundle, in pairs. */
  nodes: string[];
  /** Of a bundle: that a link in it failed, or that something runs in it. */
  state?: EdgeState;
};
/** `at` is the left end of its middle line, and `node` the block it is on. */
export type GraphLabel = Written & {
  tone: "text" | "neutral" | "amber" | "error";
  node?: string;
};

/** The middle of the space for a graph, for a camera. */
export function graphCenter({
  origin = [0, 0, 0],
  size,
}: Pick<GraphOptions, "origin" | "size">): Point {
  return [
    origin[0] + size[0] / 2,
    origin[1] + size[1] * 0.435,
    origin[2] + size[2] / 2,
  ];
}

/** The layout of each view, for the one that follows it. */
const layouts = new WeakMap<object, Memory>();

/**
 * Prepares a graph as plain data. Slabs, blocks, links and labels count in
 * units of `step` cells from `corner`. Volumes are in cells, like the origin.
 * Pass the last view of a graph that changes as `before`, so that its nodes
 * stay where they are as far as possible.
 */
export function graphView(
  graph: Graph,
  options: GraphOptions,
  before?: object,
) {
  const { id, origin, size, focus, mode = "spatial" } = options;
  const chosenNode = options.selected ?? focus;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id))
    throw Error("Invalid graph view ID");
  if (mode !== "flat" && mode !== "spatial") throw Error("Invalid graph mode");
  const { plan, step, edges, layers, world, memory, ...layout } = settle(
    graph,
    mode === "spatial",
    options.depth ?? {},
    { origin, size, links: options.links },
    before && layouts.get(before),
  );
  const touching = edges.flatMap((e, i) =>
    chosenNode !== undefined &&
    (e.source === chosenNode || e.target === chosenNode)
      ? [i]
      : [],
  );
  const chosen =
    options.connection === undefined ? undefined : touching[options.connection];
  if (options.connection !== undefined && chosen === undefined)
    throw Error("Unknown graph connection");
  const bundled = layout.bundled && chosen === undefined;

  const neighbors = new Set<string>();
  for (const i of chosen === undefined ? touching : [chosen])
    neighbors.add(edges[i].source).add(edges[i].target);
  const litNode = (node: string) =>
    node === chosenNode ? 1 : neighbors.has(node) ? 0.3 : 0;
  const litLink = (some: boolean) => (some ? 1 : touching.length ? -1 : 0);

  const links: GraphLink[] = [];
  const captions: { text: string; path: Point[] }[] = [];
  let connections: Route[];
  if (bundled) {
    for (const { source, target, links: members, path } of layout.bundles()) {
      const nodes = members.flatMap((i) => [edges[i].source, edges[i].target]);
      links.push({
        id: `bundle ${source} ${target}`,
        path,
        arrow: "none",
        dotted: members.every((i) => edges[i].dotted),
        nodes,
        lit: litLink(members.some((i) => touching.includes(i))),
        ...reported(members.map((i) => edges[i].state)),
      });
    }
    const routes = layout.routes(touching);
    connections = touching.map((i) => ({ ...edges[i], path: routes[i] }));
  } else {
    const drawn = chosen === undefined ? edges.map((_, i) => i) : [chosen];
    // Without bundles a link keeps the way it has among all others.
    const routes = layout.routes(layout.bundled ? touching : undefined);
    const count = new Map<string, number>();
    for (const i of drawn) {
      const { source, target, arrow, dotted, label } = edges[i];
      const name = `${source} ${target}`;
      const nth = count.get(name) ?? 0;
      count.set(name, nth + 1);
      links.push({
        id: `link ${name} ${nth}`,
        path: routes[i],
        arrow,
        dotted,
        nodes: [source, target],
        lit: litLink(touching.includes(i)),
        ...reported([edges[i].state]),
      });
      captions.push({ text: shorten(label), path: routes[i] });
    }
    connections = touching.map((i) => ({ ...edges[i], path: routes[i] }));
  }

  const labels: GraphLabel[] = [];
  const urgent = new Set(options.attention);
  for (const { kind, label, x, z, d, high } of plan.slabs) {
    if (kind !== "tray" || !label) continue;
    const at: Point = [x + 0.3, high - 0.5, z + d - inset + 0.02];
    labels.push({ text: shorten(label), at, size: trayName, tone: "neutral" });
  }
  const volumes: GraphVolume[] = [];
  const blocks = plan.blocks.map((block): GraphBlock => {
    const { node, x, y, z, w } = block;
    const h = bodyHeight(node);
    const front = z + w - inset + 0.02;
    const size = labelSize(node);
    // Whatever else is said about it, that it waits for the user comes first.
    const state = urgent.has(node.id) ? "attention" : node.state;
    const tone =
      state === "attention"
        ? "amber"
        : state === "error"
          ? "error"
          : node.emphasis === "low"
            ? "neutral"
            : "text";
    const lines = nameLines(node);
    for (const [i, text] of lines.entries()) {
      const up = ((lines.length - 1) / 2 - i) * lineHeight * size;
      const at: Point = [
        x + (w - textWidth(text, size)) / 2,
        y + (h - lip) / 2 + up,
        front,
      ];
      labels.push({ node: node.id, text, at, size, tone });
    }
    const { scale, high, half, deep } = figureSize(node);
    const named = {
      viewId: id,
      nodeId: node.id,
      action: `graph:${id}:${node.id}`,
      tip: node.label,
    };
    if (node.figure) {
      const above = { ...block, y: y + h, h: high };
      const { at, size } = solid(above, world, step);
      [size[0], size[2]] = [2 * half * step, 2 * deep * step];
      volumes.push({ ...named, at, size, shape: "box" });
    }
    const body = solid({ ...block, h }, world, step);
    volumes.push({ ...named, ...body, shape: "box" });
    return {
      id: node.id,
      at: [x, y, z],
      size: [w, h, w],
      lit: litNode(node.id),
      ...(node.emphasis && { emphasis: node.emphasis }),
      ...(state && { state }),
      ...(node.figure && { figure: { kind: node.figure, scale, high } }),
      plinth: { shape: plinthOf(node), high: plinth, wide: plateOf(node) },
    };
  });
  for (const caption of placeCaptions(captions, labels, plan))
    if (caption) labels.push({ ...caption, tone: "neutral" });
  const view = {
    id,
    /** The size of a unit in cells: 1/2, 1/4 and so on. */
    step,
    /** How many units a tile has along X and Z, and a layer of a step along Y. */
    tile,
    layer,
    corner: world([0, 0, 0]),
    size: [plan.width, plan.height, plan.depth] as Point,
    ...(focus !== undefined && { focus }),
    slabs: plan.slabs as readonly Slab[],
    blocks,
    links,
    labels,
    volumes,
    layers,
    bundled,
    connections: connections.map(
      (c): Route => ({ ...c, path: c.path.map(world) }),
    ),
  };
  layouts.set(view, memory);
  return view;
}

// A link that failed matters more than one over which something runs.
function reported(states: readonly (EdgeState | undefined)[]) {
  const state = (["error", "busy"] as const).find((s) => states.includes(s));
  return state && { state };
}

/** What a block fills in the World, without the gap around it. */
function solid(
  { x, y, z, w, h }: Block,
  world: (p: Point) => Point,
  step: number,
) {
  const tall = h - lip;
  return {
    at: world([x + w / 2, y + tall / 2, z + w / 2]),
    size: [w - 2 * inset, tall, w - 2 * inset].map((n) => n * step) as Point,
  };
}
