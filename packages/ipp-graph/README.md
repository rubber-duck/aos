# @ipp/graph

Embed graph views in an AOS Web world. Add `"@ipp/graph": "2.1.0"` to the app's AOS dependencies. The [comparison panel](../../scripts/js/ipp-graph-fixture/index.ts) puts two graphs beside an ordinary window. [Diagrams](../../apps/ipp/diagrams/index.ts) uses the built-in [Mermaid reader](mermaid.ts) with a text field and camera presets.

## Render and interact

The app owns its world, camera hints, data and selection. Create one scene after opening the subgrid. Pass the IPP SDK namespace as `contract`, the connected client as `host` and the current `app.layout` font on render.

```ts
import { createGraphScene, graphView, type Graph } from "@ipp/graph";

const jobs: Graph = {
  nodes: [{ id: "worker", label: "Worker" }, { id: "db", kind: "cylinder" }],
  edges: [{ source: "worker", target: "db" }],
};

const scene = await createGraphScene(area.world, contract, host);
await scene.render(font, [
  graphView(jobs, { id: "east", origin: [0, 0, 0], size: [9, 6, 8] }),
  graphView(jobs, { id: "west", origin: [10, 0, 0], size: [9, 6, 8], focus: "db" }),
]);
```

Include `volumes: scene.volumes` in the app's existing `surface` reply alongside its address, shelf-local framing and any window `planes`. On `app.press`, call `scene.pick(payload.action)`. A hit gives `viewId` and `nodeId`. Update your own state, render the next view list and return the updated volumes. An unmatched action can be handled by another component. The viewer sends only hit metadata to the Shell. Keep meshes and IPP handles local.

Each render replaces the list. Reuse prepared views for unchanged data. Omit a view to remove it or pass an empty list to clear the scene. View IDs must be unique within the scene and use ASCII letters, digits, underscores or hyphens. Node IDs are local to the graph and survive reordering. Close the scene before releasing the subgrid and host.

## Mermaid input

Import `parseMermaid` from the same package to turn a flowchart into a `Flowchart`. The result can go straight into `graphView` or `arrange`. Its `warnings` field counts skipped style or direction hints.

```ts
import { graphView, parseMermaid } from "@ipp/graph";

const graph = parseMermaid("flowchart LR; Queue --> Worker --> DB[(Results)]");
const view = graphView(graph, { id: "jobs", size: [12, 6, 8] });
```

The [viewer guide](../../apps/ipp/README.md#mermaid-diagrams) describes the supported subset. Parsing throws for invalid input. Keep the last accepted graph until parsing succeeds. The Diagrams app uses the Shell’s 8,192 UTF-16 code unit input field. Direct calls to `parseMermaid` can accept longer text.

## Data and placement

- A [graph](model.ts) accepts nodes, optional groups and edges. Give nodes and groups distinct nonempty string IDs. Labels default to IDs. A `group` references its parent by ID. Nested groups pack under their outermost group.
- Edges reference existing nodes with `source` and `target`. Optional fields include `label`, `dotted` and `arrow` (`forward`, `both`, `none`). The reader and layout have no fixed node, edge or group counts. Large graphs take more time and memory to route and draw. When embedding a scene, account for the host’s message budget for hit volumes. An empty node list is valid.
- `direction` defaults to `LR`. Other directions are `RL`, `TD`, `TB` and `BT`. `arrange(graph)` returns nodes, enclosures and routes in layout coordinates. Use `arrange(graph, false)` for a flat layout.
- `graphView` prepares meshes, labels and hit volumes. `origin` defaults to the shelf origin. `size` sets width, height and depth in world units. X points right, Y up and Z toward the viewer. This is a fit region, not a clipping plane. Dense labels and paths can overlap. Use `mode: "flat"` to unfold stacks. For a camera hint use `graphCenter(options)` and the angles in `spatialView`.
- Preparing data needs no IPP session. Presenting the scene requires the spatial grid renderer supplied by AOS Web.

## Automatic depth

[Depth inference](depth.ts) uses group membership and topology. Straight chains and isolated cycles stay on one plane. In an ungrouped flowchart, parallel branches and joins can separate stages. In a grouped diagram, a named subgraph stays together. The library combines closely connected groups when they share at least three distinct endpoint pairs and their connectivity exceeds the degree-based expectation. The resulting label comes from the group with the most connected member. These labels describe a representative module and may need a more specific name in your domain.

For explicit boundaries, nest ordinary Mermaid subgraphs. Once the source uses nesting, the outer groups define the platforms. No coordinates or extra grammar are needed.

```mermaid
flowchart TD
  subgraph Product
    subgraph Frontend
      Browser --> Shell
    end
    subgraph Backend
      API --> Worker
    end
  end
  subgraph Data
    Store[(Records)]
  end
  Shell --> API
  Worker --> Store
```

[Placement](platforms.ts) orders platforms by dependency rank. For cyclic platform graphs, net incoming and outgoing traffic separates producers, intermediaries and consumers. Related modules share a deck, with the most connected boundary node emphasized when it stands out. All module trays rest on the same parent surface. Taller groups in front reserve more depth for the groups behind them to keep labels legible in the opening view. Reordering source declarations preserves placement.

```ts
const layers = inferDepthLayers(graph);
const depth = { layers, spacing: 1.5 };
const whole = graphView(graph, { ...frame, depth });
const detail = graphView(graph, {
  ...frame,
  depth: { ...depth, slice: layers[0].id },
});
```

Use `inferDepthLayers` from `@ipp/graph` to reuse a plan across filtered views. An app can also supply `depth.layers` directly. Each layer has an `id`, `label` and `nodeIds`. Assign every visible node once. Absent IDs are ignored. `spacing` scales the distance between platform centers along Z and defaults to 1. A `slice` keeps the nominated layer and links with both endpoints on it. `arrange(graph, true, depth)` returns decks in `boxes`, module `trays`, `layers`, individual `paths` and inter-platform `bundles`. Each bundle's `links` indexes `paths` in both directions. Its `source` and `target` are a stable pair of layer IDs, with direction retained on each original path.

In spatial mode `links: "auto"` bundles dense connections and multi-module platforms. `links: "all"` draws the individual paths. `links: "bundled"` draws only connections between platforms, so a single platform can have no visible cables. Each run follows one world axis. Oblique views project right angles onto the screen at different angles. Set `focus` to obtain the node's visible `connections` in edge order. Pass a zero-based `connection` to show that route alone with the same framing. Use the returned connection's `label` in the host UI, as in the [viewer](../../apps/ipp/diagrams/links.ts).
