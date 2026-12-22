import type { GraphVolume, graphView } from "./draw";
import {
  type Contract,
  createMaterials,
  type Layer,
  type World,
} from "./materials";

export {
  type GraphOptions,
  type GraphVolume,
  graphCenter,
  graphView,
} from "./draw";
export {
  arrange,
  type Enclosure,
  type Placed,
  type Point,
  type Route,
  spatialView,
} from "./layout";
export { type DepthLayer, type DepthOptions, inferDepthLayers } from "./depth";
export {
  type Flowchart,
  formatMermaid,
  mermaidNames,
  parseMermaid,
} from "./mermaid";
export type {
  Direction,
  Graph,
  GraphEdge,
  GraphGroup,
  GraphLayout,
  GraphNode,
  Shape,
} from "./model";

export type { Bundle } from "./platforms";
export type GraphView = ReturnType<typeof graphView>;

type Host = {
  openWorld(world: { id: bigint; incarnation: bigint }): Promise<World>;
};
declare const ippGrid: {
  createSpatialScene(
    world: World,
    contract: Contract,
    host: Host,
  ): Promise<{
    render(data: { views: Layer[]; font: string }): Promise<void>;
    close(): Promise<void>;
  }>;
};

/** One retained renderer per world, any number of independently positioned views. */
export async function createGraphScene(
  world: World,
  contract: Contract,
  host: Host,
) {
  const layer = await createMaterials(world, contract);
  const scene = await ippGrid.createSpatialScene(world, contract, host);
  let volumes: GraphVolume[] = [];
  return {
    async render(font: string, views: readonly GraphView[]) {
      if (new Set(views.map((v) => v.id)).size !== views.length)
        throw Error("Duplicate graph view ID");
      await scene.render({ font, views: views.map(layer) });
      volumes = views.flatMap((v) => v.volumes);
    },
    get volumes() {
      return volumes;
    },
    pick(action: unknown) {
      return volumes.find((v) => v.action === action);
    },
    async close() {
      volumes = [];
      await scene.close();
    },
  };
}
