# @ipp/graph

Embed graph views in an AOS Web world. Add `"@ipp/graph": "3.6.0"` to the app's AOS dependencies. The [comparison panel](../../scripts/js/ipp-graph-fixture/index.ts) puts two graphs beside an ordinary window. To give an assistant a readable version of the graph as well, use `graphElement` from [`@aos/semantic-ipp`](../semantic-ipp/README.md), as the [semantic panel](../../scripts/js/fixtures/semantic-panel/index.ts) does.

## Render and interact

The app owns its world, camera hints, data and selection. Create one scene after opening the Area. Its last argument leaves out all motion. Pass the IPP SDK namespace as `contract`, the connected client as `host` and the current `app.layout` font on render.

```ts
import { createGraphScene, graphView, type Graph } from "@ipp/graph";

const jobs: Graph = {
  nodes: [{ id: "worker", label: "Worker" }, { id: "db", label: "Jobs", kind: "database" }],
  edges: [{ source: "worker", target: "db" }],
};

const scene = await createGraphScene(area.world, contract, host, ctx.options.reducedMotion === true);
await scene.render(font, [
  graphView(jobs, { id: "east", origin: [0, 0, 0], size: [9, 6, 8] }),
  graphView(jobs, { id: "west", origin: [10, 0, 0], size: [9, 6, 8], focus: "db" }),
]);
```

Include `volumes: scene.volumes` in the app's existing `surface` reply alongside its address, its place in the Area and any window `planes`. On `app.press`, call `scene.pick(payload.action)`. A hit gives `viewId` and `nodeId`. Update your own state, render the next view list and return the updated volumes. An unmatched action can be handled by another component. The viewer sends only hit metadata to the Shell. Keep meshes and IPP handles local.

To follow the pointer, set `touch: true` in the `surface` reply and pass the payload of `app.touch` to `scene.touch(payload)`. The node under it rises, or sinks while it is pressed, and its links and neighbors come forward.

`focus` puts the user's white line around a node, and `selected` gives a node a white face. Without `selected`, the node in focus is also the chosen one.

**Pass the last view of a graph that changes**, as in `graphView(jobs, options, last)`. Nodes and links then [stay where they are](#on-the-grid) as far as possible, and a changed text costs next to nothing.

Each render replaces the list. What stays between two renders is changed in place: new nodes rise, their links grow from the source to the target, and what is gone goes down again. Reuse prepared views for unchanged data. Omit a view to remove it or pass an empty list to clear the scene. View IDs must be unique within the scene and use ASCII letters, digits, underscores or hyphens. Node IDs are local to the graph and survive reordering. Close the scene before releasing the Area and host.

## What a graph does

A node can have a `state` and so can a link. Leave it out when nothing is going on.

| `state` | Node | Link |
| --- | --- | --- |
| `busy` | It works. It lies a little lower with a gold rim, and its figure moves: a gear turns, the bars of a voice play, an eye blinks, and a light climbs it | Something runs over it now |
| `attention` | It waits for the user. It stands up in blue, and its figure floats above the block |  |
| `error` | It failed. It lies lower with a red rim, and its figure is still | It failed. It is red and ends before the target, at a bar |
| `done` | It finished well. It has a green face, and its figure hops once |  |

```ts
const now: Graph = {
  nodes: [{ id: "worker", state: "busy" }, { id: "db", label: "Jobs", kind: "database", state: "error" }],
  edges: [{ source: "worker", target: "db", state: "busy" }],
};
```

**A state is what you say, not what AOS has seen.** It has the shapes and colors of a floor but is weaker, and it appears without a light that runs. Set it only when you know it, and clear it when it is over. Nodes listed in the option `attention` look like those with that state. A bundle of links shows `error` before `busy`. Mermaid has no words for a state, so set it on the parsed graph.

## What a node is

**A figure on the block shows what a node is.** Give the node a `kind`, or write `%% @kind database: DB` in Mermaid.

| Kinds |  |
| --- | --- |
| What runs | `service`, `server`, `worker`, `function`, `api`, `gateway`, `router`, `network`, `cluster`, `container`, `package`, `cloud`, `chip` |
| Where things are kept | `database`, `store`, `bucket`, `cache`, `queue`, `file`, `folder`, `book`, `filter`, `search` |
| Who does it | `actor`, `agent`, `model`, `user`, `team`, `tool`, `plug`, `stage` |
| What people see and hear | `sound`, `microphone`, `video`, `camera`, `image` |
| What happens | `message`, `event`, `clock`, `calendar`, `alert`, `flag`, `decision`, `test` |
| What keeps it safe | `lock`, `key`, `shield`, `wall` |
| Where people work with it | `web`, `browser`, `terminal`, `desktop`, `phone`, `code`, `repository`, `settings` |
| What it amounts to | `gauge`, `chart`, `payment`, `shop`, `company`, `home`, `place` |

- **Many other words work too**, such as "Postgres", "LLM" or "audio". `kindOf(word)` gives the kind for a word, and `kinds` lists all of them with what their figures look like. A `kind` that nobody knows is an error.
- **Without a `kind` the name decides, if its last word is clear.** An "Order service" is a service, and "Worker 2" is a worker. Words that often mean something else, such as "stage" or "model", only count as a `kind`. If the name says nothing, a `cylinder` is a database and a `diamond` a decision.
- **`plain` is a block without a figure**, whatever its name says.
- **A node stays what it was** while its name changes and says nothing else, as long as you pass the last view.

The [list](kinds.ts) has all words, and the [World](../../apps/ipp/grid/models.ts) has the figures. A new kind needs an entry in both, and its figure follows [the rules for all of them](../../docs/architecture/visual-language.md#the-figures-of-a-diagram).

## Mermaid input

Import `parseMermaid` from the same package to turn a flowchart into a `Flowchart`. The result can go straight into `graphView` or `arrange`. Its `warnings` field counts skipped style or direction hints.

```ts
import { graphView, parseMermaid } from "@ipp/graph";

const graph = parseMermaid("flowchart LR; Queue --> Worker --> DB[(Results)]");
const view = graphView(graph, { id: "jobs", size: [12, 6, 8] });
```

The reader accepts a subset of Mermaid flowcharts, optionally fenced. Use `graph` or `flowchart` with `TD`, `TB`, `BT`, `LR` or `RL`. It supports common node shapes, text labels, chains, branches, dotted and bidirectional edges and subgraphs. Styles and local direction hints are skipped with a warning. Links must refer to nodes. Parsing throws for invalid input and names the line. Keep the last accepted graph until parsing succeeds. Long names are shortened for display.

`formatMermaid(graph)` writes any graph back as Mermaid, including its layout. Reading the result gives the same graph. Pass `{ name }` to replace the node IDs. The Shell uses this to show an assistant its own [element numbers](../../docs/architecture/semantic-view.md#what-the-assistant-reads).

## Layout annotations

**Mermaid comments can steer the 3D layout.** The text stays ordinary Mermaid, so every other tool still draws it and ignores the comments. Anything you leave out is worked out [automatically](#automatic-depth).

```mermaid
flowchart LR
  Shop --> Orders
  Orders --> Billing
  Orders --> Queue
  Billing --> Ledger[(Ledger)]
  %% @layer front "Storefront": Shop, Orders
  %% @layer money "Money": Billing, Ledger
  %% @rows money | front
  %% @order Queue, Orders
  %% @hub Orders
  %% @kind payment: Billing
  %% @size large: Billing
  %% @emphasis high: Billing, Ledger
  %% @spacing 1.5
  %% @links all
```

| Annotation | Effect |
| --- | --- |
| `@layer id "Label": A, B` | Puts these nodes or subgraphs on one platform. The label is optional |
| `@rows a \| b, c` | Orders platforms from back to front. A comma puts platforms side by side |
| `@order A, B` | Places these first within their row, in this order |
| `@hub A` | Places a node at the front of its platform. `none` leaves the order to the links |
| `@kind database: A, B` | Says [what these nodes are](#what-a-node-is). `plain` leaves out the figure |
| `@size large: A, B` | Gives these nodes a larger block, name and figure than the others. Choose `small` (2 × 2 tiles), `medium` (3 × 2, the default) or `large` (4 × 3) |
| `@emphasis high: A, B` | Brightens a block and its rim. Use `low` to mute the block and its label |
| `@spacing 1.5` | Scales the distance between platforms |
| `@links auto`, `all` or `bundled` | Chooses how links between platforms are drawn |

Annotations can come before the nodes they name. A mistake, such as an unknown node, fails with its line number. An unknown `@word` counts as a warning, and other comments are ignored. In code, set `kind`, `size` and `emphasis` directly on a node. Use `graph.layout` for the other annotations. Options passed to `graphView` override the layout.

## Data and placement

- A [graph](model.ts) accepts nodes, optional groups and edges. Give nodes and groups distinct nonempty string IDs. Labels default to IDs. A `group` references its parent by ID. Nested groups pack under their outermost group.
- All blocks are boxes, and nothing but the figure on it says what a node is. The node's `shape` only counts if neither its [kind](#what-a-node-is) nor its name says that: a `cylinder` has a database on it and a `diamond` a decision. The other shapes have no figure. A shape given as the `kind`, as in older graphs, still works.
- Edges reference existing nodes with `source` and `target`. Optional fields include `label`, `dotted`, `arrow` (`forward`, `both`, `none`) and [`state`](#what-a-graph-does). The reader and layout have no fixed node, edge or group counts. Large graphs take more time and memory to route and draw. When embedding a scene, account for the host’s message budget for hit volumes. An empty node list is valid.
- `direction` defaults to `LR`. Other directions are `RL`, `TD`, `TB` and `BT`. `arrange(graph, spatial, depth, { origin, size })` returns nodes, enclosures and routes in cells of the floor, and the `step` they are built with. Use `arrange(graph, false)` for a flat layout.
- `graphView` returns plain data: blocks, slabs, links, labels and hit volumes. `origin` is the lower corner at the back and defaults to the corner of the Area. `size` sets width, height and depth in cells. X points right, Y up and Z toward the viewer. Use `mode: "flat"` to put everything on the floor. For a camera hint use `graphCenter(options)` and the angles in `spatialView`.
- Preparing data needs no IPP session. The World [draws](../../apps/ipp/grid/diagram.tsx) it with the tiles, the light and the motion of its own floors, in the browser and in the native client.

## On the grid

**A graph stands on the cells of the floor, whatever `origin` you pass.** Everything in it covers whole tiles, on the same grid as those of the floor. A tile is one cell, or a half, a quarter and so on if the graph is large. `graphView` counts in units, and a tile always has two of them (`view.tile`).

| Part | Size |
| --- | --- |
| Node | 3 tiles wide and 2 deep. All nodes are equally high: enough for one line of text, or for two or three if one of the names needs them |
| Name | One size of letters for all nodes. They are smaller if a word would not fit otherwise |
| Small and large nodes | 2 × 2 tiles, and 4 wide and 3 deep, each with names of its own size |
| Figure | About 2 tiles wide and 1½ high on a normal block, and never over its edge. It stands on the block without anything in between |
| Platform and step | Whole tiles wide and deep. A step is a stack of tiles, each half as high as it is wide (`view.layer`) |
| Link | Runs along the gaps or the middle of the tiles, and straight over lower ones |

All blocks have the same gaps and rims as the tiles. Names are on the front of the blocks, and the name of a platform is on its front step. Rows further back stand higher, so nothing in front covers a name. Links go around the figures.

**The largest tile that fits is used.** For each size of a tile the library tries these in order:

1. Wide gaps, then gaps of one tile.
2. No texts on links and no space behind the platforms.
3. A new line for what is too long, or rows across the direction of the graph.
4. Lower steps and narrower streets.
5. All of that again with smaller blocks: 2 × 2 tiles for a node, and 3 × 2 for a large one.

If nothing fits, the tile is halved. If links would lie on each other, the next tries are made too, and the layout with the fewest of them is used. Smaller gaps are also used where they make a much lower flight of steps. Nodes and platforms never overlap or leave `size`. `view.step` is the size of a unit in cells, half a cell at most. A node and the gap beside it need four cells, so plan about 15 × 8 cells for six nodes. In a graph that would not fit otherwise a few long names are cut.

**A graph that changes keeps its picture.** With the last view, the library first tries the same unit, the same gaps and the same order:

- If no name or text on a link needs more space than before, everything stays. Blocks do not become smaller either, or a number that goes up and down would move its neighbors each time.
- If the blocks get higher, or a node or link is new, only what has to move does. A new node goes in front or behind, wherever fewer others move. Links between boxes that stayed keep their way, unless something is in it now.
- If there is no space for it, or more links would lie on each other than before, the graph is laid out from the start. The same happens when you change the direction, the [annotations](#layout-annotations) or the size.

A text on a link is left out where it would cover something. It stays in the data, in `connections` and in the Mermaid that an assistant reads.

## Automatic depth

[Depth inference](depth.ts) uses group membership and topology. Straight chains and isolated cycles stay on one plane. In an ungrouped flowchart, parallel branches and joins can separate stages. In a grouped diagram, a named subgraph stays together. The library combines closely connected groups when they share at least three distinct endpoint pairs and their connectivity exceeds the degree-based expectation. The resulting label comes from the group with the most connected member. These labels describe a representative module and may need a more specific name in your domain.

For explicit boundaries, nest ordinary Mermaid subgraphs. Once the source uses nesting, the outer groups define the platforms. To choose platforms without changing the subgraphs, use a [layout annotation](#layout-annotations).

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

[Platforms](bands.ts) are ordered by dependency rank. For cyclic platform graphs, net incoming and outgoing traffic separates producers, intermediaries and consumers. Related modules share a platform, with the most connected boundary node in front when it stands out. All module trays rest on the same parent surface. [Placement](platforms.ts) raises what is further back until its names are free in the opening view. Reordering source declarations preserves placement.

```ts
const layers = inferDepthLayers(graph);
const depth = { layers, spacing: 1.5 };
const whole = graphView(graph, { ...frame, depth });
const detail = graphView(graph, {
  ...frame,
  depth: { ...depth, slice: layers[0].id },
});
```

Use `inferDepthLayers` from `@ipp/graph` to reuse a plan across filtered views. An app can also supply `depth.layers` directly. Each layer has an `id`, `label` and `nodeIds`. Assign every visible node once. Absent IDs are ignored. `spacing` scales the streets between platforms, rounded to whole tiles, and defaults to 1. A `slice` keeps the nominated layer and links with both endpoints on it. `arrange(graph, true, depth)` returns decks in `boxes`, module `trays`, `layers`, individual `paths` and inter-platform `bundles`. Each bundle's `links` indexes `paths` in both directions. Its `source` and `target` are a stable pair of layer IDs, with direction retained on each original path.

In spatial mode `links: "auto"` bundles dense connections and multi-module platforms. `links: "all"` draws the individual paths. `links: "bundled"` draws only connections between platforms, so a single platform can have no visible cables. [Links](routes.ts) lie on the tiles, climb the front of a step and walk around blocks and names. Each run follows one world axis. Set `focus` to obtain the node's visible `connections` in edge order. Pass a zero-based `connection` to show that route alone with the same framing. Use the returned connection's `label` in the host UI.

An individual path ends at the grid boundary of a block, on any of its four sides. The [World mesh](../../apps/ipp/grid/link-mesh.ts) closes the gap to the block on both ends, or turns down onto its roof from a higher step. Arrow tips touch the surface, including both tips of a two-way link. Bundles keep their platform endpoints.
