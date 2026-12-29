import type { GraphVolume, graphView } from "./draw";

export type { Bundle, Enclosure, Placed, Point, Route } from "./layout";
export { arrange, spatialView } from "./layout";
export {
  type GraphBlock,
  type GraphLabel,
  type GraphLink,
  type GraphOptions,
  type GraphVolume,
  graphCenter,
  graphView,
} from "./draw";
export { type DepthLayer, type DepthOptions, inferDepthLayers } from "./depth";
export { type Kind, kindIn, kindOf, kinds, plainKind } from "./kinds";
export {
  type Flowchart,
  formatMermaid,
  mermaidNames,
  parseMermaid,
} from "./mermaid";
export type {
  Direction,
  EdgeState,
  Graph,
  GraphEdge,
  GraphGroup,
  GraphLayout,
  GraphNode,
  NodeState,
  Shape,
} from "./model";
export { checkLayout } from "./model";
export type GraphView = ReturnType<typeof graphView> & {
  /** What it says is no longer current, so it is dark and does not move. */
  lost?: boolean;
};

// Handles that only pass through here.
type World = {
  createAsset(kind: number, bytes: ArrayBuffer): Promise<{ source: string }>;
};
type Contract = {
  encodeShaderDefinition(definition: never): Uint8Array<ArrayBuffer>;
};
type Host = {
  openWorld(world: { id: bigint; incarnation: bigint }): Promise<World>;
};
// The World draws a graph with the tiles, the light and the motion of its own
// floors. This package only says what stands where.
declare const ippGrid: {
  createDiagramScene(
    world: World,
    contract: Contract,
    host: Host,
    reduced?: boolean,
  ): Promise<{
    render(data: { views: readonly GraphView[]; font: string }): Promise<void>;
    close(): Promise<void>;
  }>;
};

/** One retained renderer per world, any number of independently positioned views. */
export async function createGraphScene(
  world: World,
  contract: Contract,
  host: Host,
  /** Everything is there at once, for people who want less motion. */
  reduced = false,
) {
  const scene = await ippGrid.createDiagramScene(
    world,
    contract,
    host,
    reduced,
  );
  // What was asked for last, and what is there. A failed change is no change.
  let next: { views: readonly GraphView[]; font: string } = {
    views: [],
    font: "",
  };
  let shown = next,
    touched: GraphVolume | undefined,
    pressed = false;
  const pick = (action: unknown, { views } = shown) =>
    views.flatMap((v) => v.volumes).find((v) => v.action === action);
  const draw = ({ views, font }: typeof next) =>
    scene.render({
      font,
      views: views.map((v) => pointedAt(v, touched, pressed)),
    });
  return {
    async render(font: string, views: readonly GraphView[]) {
      if (new Set(views.map((v) => v.id)).size !== views.length)
        throw Error("Duplicate graph view ID");
      const change = { views, font };
      next = change;
      touched = touched && pick(touched.action, next);
      try {
        await draw(change);
        shown = change;
      } catch (error) {
        if (next === change) next = shown;
        throw error;
      }
    },
    get volumes() {
      return shown.views.flatMap((v) => v.volumes);
    },
    pick: (action: unknown) => pick(action),
    /**
     * What the pointer is on rises, or sinks while it is pressed, and its links
     * and neighbors come forward. Takes the payload of `app.touch`.
     */
    async touch(at: { action?: unknown; pressed?: unknown } = {}) {
      const volume = pick(at.action, next);
      const down = !!volume && at.pressed === true;
      if (volume?.action === touched?.action && down === pressed) return;
      touched = volume;
      pressed = down;
      await draw(next);
    },
    async close() {
      next = shown = { views: [], font: "" };
      await scene.close();
    },
  };
}

function pointedAt(
  view: GraphView,
  touched?: GraphVolume,
  pressed = false,
): GraphView {
  if (touched?.viewId !== view.id) return view;
  const { nodeId } = touched;
  const near = new Set<string>();
  for (const { nodes } of view.links)
    for (let i = 0; i < nodes.length; i += 2) {
      const ends = nodes.slice(i, i + 2);
      if (ends.includes(nodeId)) for (const id of ends) near.add(id);
    }
  return {
    ...view,
    blocks: view.blocks.map((b) =>
      b.id === nodeId
        ? {
            ...b,
            lit: Math.max(b.lit, 0.5),
            hand: pressed ? ("pressed" as const) : ("over" as const),
          }
        : near.has(b.id)
          ? { ...b, lit: Math.max(b.lit, 0.3) }
          : b,
    ),
    links: view.links.map((l) =>
      l.nodes.includes(nodeId)
        ? { ...l, lit: Math.max(l.lit, 0.5), hand: "over" as const }
        : l,
    ),
  };
}
