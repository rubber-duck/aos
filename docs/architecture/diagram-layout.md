# Automatic 3D layout for collaborative diagrams

**Design proposal for review · 19 December 2026**

Part of [Collaborative diagrams in AOS](collaborative-diagrams.md). The [document actor](collaborative-diagrams.md#layout-and-import-protocol) owns preview and commit. The TypeScript application owns the Mermaid parser, graph model, placement algorithms and connector routing. A separate TypeScript actor runs layout jobs.

**Yes, a Mermaid flowchart can acquire depth automatically.** Preserve its reading direction in Plan. Use height for a second relationship, such as group membership or parallel paths. Route edges through the gaps between levels. Compare the result with a flat arrangement before suggesting it. A straight chain usually reads best on one plane.

## Spatial grouping in the viewer

The [TypeScript graph library](../../packages/ipp-graph/README.md#automatic-depth) parses, lays out and draws graphs for any AOS Web application. It can read the original [AOS map](../../scripts/js/fixtures/graphs/aos.mmd) without coordinates or new syntax. Closely connected subgraphs share a platform. Individual modules retain their names and occupy trays. Ordinary Mermaid nesting can supply the platform boundaries explicitly.

In the spatial overview one orthogonal connector between two platforms can represent several directed links. A focused node, its neighbors and relevant bundles are highlighted. Stepping through the links shows a single directed or undirected route with its actual endpoints. Selection stays local to the viewer and carries no claim about live traffic or collaborator presence.

**Flat** recomputes the drawing with everything on the floor. **Top** changes only the camera and can hide lower levels. These are exploratory views in a session-local actor. The document protocol, persistent edits and scored candidate search below remain proposals.

## On the grid of the World

**A graph is a flight of steps made of the World's own tiles.** Platforms are raised steps with their name on the front. Nodes are blocks with their name on the front. Links lie on the tiles, climb the steps and run straight over what is lower between them. We compared this on film with flat plates, upright racks and a city of tall blocks. Steps won because nothing in front has to cover a name, and titles need no signs of their own.

- **Whole cells.** The library lays out in cells instead of shrinking a finished drawing. Its tile is a cell, a half, a quarter and so on, and it uses the lattice of the floor for any `origin`. Two graphs in one Area therefore line up with each other and with the floor. Nodes and steps end where a tile of the floor does, so a graph never brings a grid of its own.
- **A fixed order when space is short.** Gaps close first, then long rows continue in a new line, then the steps get lower, then the blocks get smaller. Only then is the tile halved. Nothing overlaps or leaves its space without a word. The [README](../../packages/ipp-graph/README.md#on-the-grid) has the exact rules.
- **Data here, looks there.** `@ipp/graph` says what stands where and imports nothing from the application. The World [draws it](../../apps/ipp/grid/diagram.tsx) with the shader parts, light and arrival of its floors. A new look for the World therefore changes graphs too, without a new version of the package.
- **The floor decides how large a node is, not its name.** Every node covers tiles, 3 wide and 2 deep. Blocks that are each cut to their own name, or all to the longest one, look like a heap or like bricks and not like a part of the floor. Long names have up to three lines instead. A block that is two tiles deep also has space for a figure that can be recognized from far away, and for links on all four sides. The price is space: a graph with six nodes needs about 15 × 8 cells.
- **Arrowheads stay in sight.** The opening view does not show the left side of a block, and the block hides what is close to that side. So links arrive there near the front corner and not in the middle.
- **Links stay level.** A link never goes below both of its ends, nor down between two higher places. Links that followed every step into the lanes between the platforms and out again had up to twice as many turns and were hard to follow. A link in the air no longer shows which tiles it crosses, but nothing in a graph depends on that. Only where it would cover a name and there is no way around does it go down to the tiles.
- **Names stay free.** Steps rise until the names behind are free, and links walk around names, also those that they would cover from the air. The opening view of the desktop and the phone are both checked. A camera turned far to the side can still hide a name.

Everything in a graph follows the [visual language](visual-language.md). A chosen block has a white face, its links and neighbors come forward, and the rest steps back. A link is one thin line that says its direction with its arrowhead and its kind with gaps. It is darker than the rims of the blocks, and a dark margin keeps it apart from the tiles and from links that it crosses. An agent can also [say what a node or a link does](../../packages/ipp-graph/README.md#what-a-graph-does), which is drawn weaker than what AOS has seen itself. When a graph changes, only what is new rises and only what is gone goes down.

## Layout annotations

**Mermaid is also how an assistant reads and writes a graph.** The [semantic view](semantic-view.md#what-the-assistant-reads) shows every graph on screen as Mermaid. An agent that builds an interface passes the same text to `graphElement`.

Plain Mermaid has no words for depth, so [comments beginning with `%% @`](../../packages/ipp-graph/README.md#layout-annotations) choose platforms, their rows, the order within a row, the emphasized node, the spacing and how links are drawn. Three rules keep this small:

- **The text stays valid Mermaid.** Other tools draw it and ignore the comments, so there is no second format.
- **Annotations say what belongs where, never coordinates.** The library still computes positions, sizes and routes, so a graph stays readable after an edit.
- **Everything is optional.** Whatever is not annotated is inferred as before, and a mistake names its line.

## Worked example

Paste this ordinary Mermaid source into an empty board. There are no coordinates, special directives or IPP dependencies.

```mermaid
flowchart TB
  subgraph clients[Clients]
    web[Web]
    mobile[Mobile]
  end
  subgraph actors[Actors]
    gateway[Gateway]
    agent[Agent]
    worker[Worker]
  end
  subgraph storage[Storage]
    events[(Events)]
    files[(Files)]
  end
  web --> gateway
  mobile --> gateway
  gateway --> agent
  gateway --> worker
  gateway --> events
  agent --> files
  worker --> files
```

![Plan and Spatial projections of the same seven objects. Events shares a flow rank with Agent and Worker and a height with Files.](diagram-views.svg)

The illustration shows the **spatial candidate**. A longest-path rank places Gateway after the two clients. Its three immediate successors share one row. Collapsing each group into a single vertex and merging parallel links gives Clients → Actors → Storage. Give all members of each group the same height. **Events and Agent occupy the same flow rank but different heights. Events and Files occupy different ranks but the same height.** The diagram preserves both relationships.

For this small fixture, centre each row in source order with 204 units between centres. Set Z to 162 times the node rank and Y to 104 times (1 minus the group rank). These illustrative gaps allow fixed-size labels and boxes. Production spacing depends on measured extents and route clearance.

| Object  |    X |    Y |   Z | Group   |
| ------- | ---: | ---: | --: | ------- |
| Web     | −102 |  104 |   0 | Clients |
| Mobile  |  102 |  104 |   0 | Clients |
| Gateway |    0 |    0 | 162 | Actors  |
| Agent   | −204 |    0 | 324 | Actors  |
| Worker  |    0 |    0 | 324 | Actors  |
| Events  |  204 | −104 | 324 | Storage |
| Files   |    0 | −104 | 486 | Storage |

**Feasibility check.** A small offline experiment parsed this source, computed both sets of ranks and generated the two projections above from one set of coordinates and routes. It used 128 × 28 × 56 unit bounds and assigned incoming links to the nearest available port. Wide branches leave through a side face. Other links change height halfway between rows. All seven paths reached boundary ports without intersecting an unrelated node's bounds. Five changed height. This checks one acyclic example with explicit groups. The general search, scoring and IPP renderer remain proposals.

Plan drops the height only for display. Switching cameras neither lays out the graph again nor edits a coordinate. A user can pin Events to its height, change the route from Worker to Files or attach a new node. A later **Arrange** must respect those changes.

## TypeScript application modules

The [`@ipp/graph` package](../../packages/ipp-graph/README.md) accepts application data directly or parses Mermaid flowcharts through `parseMermaid`. Both paths share the same graph model, layout, routing, labels and node selection. Its bridge binds to an existing IPP world and hands the result to the World's renderer. An application owns its data, camera choices and focus, and can place several independent graph views beside ordinary windows. No graph library owns an Area, Shell activation or document lifetime.

The following module split describes the proposed collaborative layout service. Candidate scoring, pins and document revisions remain separate from the current local renderer.

| Proposed module | Input and output |
| --- | --- |
| `mermaid.ts` | Tokenize text with source spans. Parse one supported diagram family into declarations, references and diagnostics. Resolve forward references, repeated node IDs and group membership into a graph. |
| `model.ts` | Define typed, serializable nodes, ports, groups, edges, constraints and poses. Validate reference integrity, bounds and limits for every input path. |
| `layout.ts` | Take a frozen graph, measurements, prior positions, pins and options. Produce flat and spatial candidates, preserve stable ordering and explain the choice. |
| `routing.ts` | Take world-space obstacles and anchors. Produce connector paths, projected visibility costs and unresolved-route diagnostics. |
| `index.ts` | Export a [`defineActor` entry point](../../packages/aos/index.ts). Check the sender, validate messages, manage job budgets, handle cancellation and return the candidate to its document actor. |

Keep the first four modules free of actor calls. A hand-drawn board or an agent edit enters through the same model without a Mermaid serialization step. IPP supplies interaction and painting. A browser can use the pure modules to show local feedback, with expensive work isolated from the editor actor. The shared result always comes from a reviewed document revision.

**Prototype evidence.** A standalone TypeScript actor ran eight fixture requests in both the AOS native V8 host and a Chromium AOS worker. Both returned the same results for the two proposal diagrams, a cycle with a self-loop, three invalid inputs, flat placement and repeated spatial placement. The actor reproduced the seven coordinates above. Its parser matched the two examples' normalized graph data in Mermaid 11.12.0 and warned on five ignored styling declarations. The experiment used bundled inputs and fixed spacing. It did not exercise uploads, collaboration, general routing or IPP rendering.

### Layout actor protocol

The [public preview protocol](collaborative-diagrams.md#layout-and-import-protocol) stays on the document actor. The following private messages let the document keep processing edits while the layout actor works.

1. The document reserves an available worker and sends `layout.begin {job, epoch, baseRevision, mode, algorithmVersion, input}` to its exact `ActorRef`. Bind the job to the verified sender and assigned worker. Give it only the snapshot and input access required for this request. A successful send confirms acceptance. The document returns the job ID without waiting for computation.
2. Transfer a frozen graph as bounded, numbered `layout.input` pages followed by an explicit end with record counts. Give Mermaid source its own finite named stream. For an import into an existing board include both inputs. Reject missing or reordered pages, mismatched ends, over-limit data and interrupted streams. The [TypeScript SDK](../../packages/aos/index.ts) exposes `ctx.readText(name, {maxBytes})` for authorized text streams. Verify the consumer binding before passing a stream across actors.
3. Execute bounded passes for parsing, ranking, ordering, placement and routing. The [JavaScript bridge](../../runtime/js/actor.js) serializes message handlers. Break long work into bounded turns with at most one continuation queued, returning from `receive` between turns so that `layout.cancel {job}` can run. Awaiting a timer inside one long handler still occupies that actor's queue. Stop on cancellation, resource limits or lease expiry. The document drops late results immediately once a job is retired.
4. Send numbered `layout.output` pages and one `layout.finished {job, epoch, baseRevision, status, counts, diagnostics}` back to the original document registration. Use bounded acknowledgements for pages in both directions. Keep each page within the public 32 KiB data budget. Check origin, job, ordering, versions and completeness before exposing a preview. Reject unexpected graph changes, moved pins or altered items outside the requested scope. Clear worker-local data when the job ends.

Use an explicit application-level version for parser rules, placement, routing and text measurements. Pin the AOS package build for a job. A replacement actor gets a fresh registration. Expire the affected preview and require a new request on replacement or version mismatch. The worker has no document edit grant, storage role for the board or IPP connection.

## Import contract

Start with [Mermaid flowcharts](https://mermaid.js.org/syntax/flowchart.html) using `flowchart` or `graph`, TB/TD, BT, LR or RL, explicit node IDs, plain labels, basic shapes, labelled links, arrows and subgraphs. Preserve nesting, edge multiplicity, direction, self-links and source order. Map rectangles to boxes and database shapes to cylinders. Use explicit port constraints when supplied by the source family. Otherwise choose compatible visible faces and persist stable port IDs. A group's direction is a local ordering hint. Report when cross-group links conflict with it.

Maintain a small TypeScript grammar for the supported subset. Recognize quoted and escaped labels before interpreting arrows, nested delimiters or separators. Return a line, column and reason for unsupported semantics. Warn explicitly when skipping an optional visual declaration. Preserve source IDs separately from display text. A rejected import leaves the board unchanged.

Use Mermaid as a compatibility reference in tests. In Mermaid 11.12.0 the [public parse path](https://github.com/mermaid-js/mermaid/blob/mermaid%4011.12.0/packages/mermaid/src/mermaidAPI.ts) reports diagram type and configuration. Its [flowchart database](https://github.com/mermaid-js/mermaid/blob/mermaid%4011.12.0/packages/mermaid/src/diagrams/flowchart/flowDb.ts) exposes the graph. Compare normalized IDs, labels, shapes, edge direction, multiplicity and membership on trusted fixtures. Ignore generated IDs and visual coordinates. Keep those version-specific internals out of the shipped application.

- **Input safety.** Read a single authorized finite UTF-8 stream. Start with a 256 KiB source cap, 1,000 shapes, 2,000 edges and eight nesting levels, subject to the tighter board and preview budgets. Bound label lengths, parse work, memory and elapsed time. Reject configuration directives, active HTML, callbacks, external resources and unsupported syntax before any evaluation. No code execution, URL fetching or runtime binding. Report source spans when available. Discard source bytes after conversion.
- **Identity.** Scope imported IDs to a fresh import ID. Persist the mapping from source family, import ID and stable source ID to document ID. Assign opaque IDs to anonymous links. Repeating an accepted request returns its receipt. A new import creates a separate group of records. A future refresh must preview a diff, match explicit IDs, preserve pinned and manually edited records, flag ambiguous parallel links and require confirmation for deletes. The document is authoritative after import.
- **Other families.** Add a separate [architecture adapter](https://mermaid.js.org/syntax/architecture.html) for groups, services, junctions and side constraints. A port side gives location. Only arrowheads supply direction. Preserve group endpoints or reject them explicitly. A sequence diagram needs lifelines and temporal ordering. A Gantt chart needs time intervals. Report unsupported families without producing a misleading flowchart.

## Placement

Use a constrained form of [Hong, Nikolov and Tarassov's 2.5D hierarchical drawing method](https://doi.org/10.7155/jgaa.00151). It partitions a directed graph by rank and by a second set of perpendicular planes. Our proposal uses the same idea for a readable default inside a fully three-dimensional editor. Users can subsequently move nodes off those planes and rotate them freely.

1. **Freeze the inputs.** Capture document revision, selection, external neighbours and obstacles, full shape and label bounds, ports, pins, manual bends, prior positions, algorithm version, options and font metrics. Treat unselected objects as fixed. For an import into a populated board, place the new component clear of existing content. Compute in diagram units with stable IDs and iteration order.
2. **Find flow.** Split weakly connected components. Condense strongly connected components for ranking only. Give each source rank zero and each successor one plus its largest predecessor rank. Restore cycles inside local blocks with visible return edges. Preserve edge directions. Use +Z for TB/TD, −Z for BT, +X for LR and −X for RL. Use the other horizontal axis for ordering nodes within a rank. Treat two-way and arrowless links as proximity constraints. Ranking by one-way edges alone placed six of the eight nodes in the [ownership diagram](collaborative-diagrams.md#ownership) on one row. Try packing those neighbours around their shared hub and score the result alongside the ranked candidate.
3. **Propose levels.** Build a flat candidate, a small set of spatial candidates and, for an existing board, an unchanged baseline. For explicit subgraphs, collapse top-level membership to a group graph, drop internal edges and rank the groups with the same cycle handling. Assign higher planes to earlier groups. Keep nested members together and pack sibling groups side by side. Groups in the same cycle can share a plane. A pinned height takes precedence over a level hint. Split conflicting groups visually or report an impossible constraint.
4. **Infer depth without groups.** Try separating sibling branches between a fork and their next common join. Order branches by stable ID, leave the shared prefix and suffix on the base plane and assign disjoint interiors to adjacent heights. For a graph without clean branches, try lifting a small number of congested edge runs into clear channels before lifting nodes. Leave ambiguous structure unlabelled. Never guess architectural roles from names.
5. **Order and space.** Start from prior ordering, then source order and ID. Sweep ranks in both directions, trying adjacent swaps near the median position of connected neighbours. Keep only improvements. Fit rotated shape bounds, headings, port exits and text padding. Pack disconnected components with a stable gap. Respect hard constraints first. Minimize displacement for existing nodes and preserve rotation and size unless explicitly edited.
6. **Route and compare.** Evaluate each candidate after routing. Use fixed reference projections shared by all clients. Keep the winning positions and paths, score breakdown and warnings in the preview. Commit explicit geometry. Clients never recompute the winning arrangement from a seed.

### When to use height

Reject violations of pins, group constraints, endpoint validity and solid clearance. Compare feasible candidates in a fixed Plan view and an oblique orthographic view, using the same viewport and fit rules for each. Count unreadable or hidden labels, projected node overlaps, non-junction crossings and edge runs hidden behind unrelated shapes. Also measure bends, length, changes of level and movement from the original drawing. Count projected crossings separately from physical collisions. A camera change can turn a clear route into an apparent crossing.

For **Auto**, first avoid a regression in unreadable labels or overlapped nodes in either reference view against the feasible baseline. Then prefer fewer crossings and obscured runs, followed by fewer distinct group ranks sharing a level, then less movement, fewer bends and shorter paths. Prefer the least height on a tie. Give no group reward for splitting an ungrouped chain. Show the comparison in the preview. **Spatial** requests the best feasible candidate using height. **Flat** requests one plane. Explain impossible pins or a lack of useful tiers and offer the alternative. Never silently flatten existing pinned geometry.

A bounded search can miss a good layout. Use fixed candidate, sweep and expansion limits, stable priority and neighbour ordering, fixed-point grid costs and quantized output. A timeout produces a failure or a clearly marked incomplete preview, never an automatic commit. Record the version and options. Validate repeatability on the supported build before promising it across platforms.

## Routing between ports

For an automatic orthogonal edge, leave each port along its outward normal to a clear stub. A rotated face may need a short oblique stub. The intervening route follows world X, Y and Z. Try the six axis orders, eliding zero-length legs. For a self-loop, reserve an exterior channel on its owner's boundary. Use separate exits for parallel edges.

[Biedl, Thiele and Wood's 3D orthogonal drawings](https://doi.org/10.1007/s00453-005-1148-z) model nodes as axis-aligned boxes with grid paths between them. Their volume bounds are useful for thinking about high-degree boxes and space for ports. For this editor, keep authored sizes and reserve channels around the actual objects, including conservative bounds for rotated solids.

When direct elbows fail, build a sparse grid from expanded obstacle faces, stubs, level clearances and available vertical channels. Search with A* over (point, incoming axis). A Manhattan distance lower bound and nonnegative costs for bends, height changes and congested channels favour short, legible routes. The [OGRE 3D grid router](https://woset-workshop.github.io/PDFs/2019/a18.pdf) provides a useful precedent for congestion-aware search in circuit routing. Diagrams also need screen readability, labels and port roles.

Keep unobstructed paths stable. Reconsider incident edges **and any unrelated path intersecting the swept obstacle bounds**. Resolve ties by edge ID and coordinate. Route manual bends exactly as authored and flag new obstructions. If the bounded search fails, show a visibly marked unresolved link between its endpoints. Never suggest that a route passing through a node is clear. A strict clearance constraint blocks acceptance until resolved.

## Implementation references

| Reference | What to reuse or compare | Limit |
| --- | --- | --- |
| [ELK Layered](https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html) ([elkjs licence](https://raw.githubusercontent.com/kieler/elkjs/master/package.json), EPL-2.0 or GPL-3.0-or-later) | Strong 2D reference for compound graphs, orthogonal routes and constrained ports | Compare on the flat projection or within each level. Inter-level placement and routing remain application work. |
| [three-forcegraph](https://github.com/vasturiano/three-forcegraph) (MIT) | Existing 3D depth and radial modes for directed acyclic graphs | Cycles require preprocessing. Its renderer would duplicate IPP. |
| [d3-force-3d](https://github.com/vasturiano/d3-force-3d) (MIT) | Actual 3D force simulation with fixed axes and manual steps, useful for exploring undirected networks | Box clearance, stable ranks and orthogonal routes require additional constraints. Never run independent live simulations in collaborative viewers. |

Compare the application's TypeScript implementation with ELK on shared 2D fixtures. Use the other libraries as references for alternate layouts. None is required by the actor package.

## How to evaluate the layout

Run the same cases against the native-host and browser-worker builds of the TypeScript actor. Compare normalized graphs, diagnostics and quantized poses. Separately test the real worker protocol with a slow consumer, a cancelled job, a replaced worker and an edit during layout. Confirm that IPP input and document subscriptions continue while the solver runs.

| Fixture | Expected evidence |
| --- | --- |
| Worked flowchart and the same graph with subgraphs removed | All IDs, arrowheads and labels survive. A spatial preview distinguishes the three groups. Ungrouped input still succeeds without manual coordinates. |
| Straight chain, diamond, dense fork/join and disconnected islands | A simple chain stays flat in Auto. Compare branch separation with vertical edge detours on a congested graph. Preserve components and readable joins. |
| Cycle, self-loop, parallel edges, rotated ports and nested groups | Preserve all original edges and endpoint normals. Show feedback links, maintain clear routes or surface diagnostics. |
| Small change to a large graph, pinned box and hand-routed path | Measure displacement and changed routes. Preserve hard constraints and unaffected components. Identical frozen inputs on the same build produce identical quantized output. |
| Conflicting constraints, malicious syntax, interrupted stream and exhausted search | Give a bounded diagnostic with no partial mutation. Review the [actor scenarios](collaborative-diagrams.md#end-to-end-evidence) for stale commits, undo and reconnect. |

Compare time to trace a dependency, wrong turns and missed labels with real readers in Plan and Spatial. Record solver time, peak memory, route failures and both projection scores. A lower geometric crossing count alone cannot show whether people understand the diagram more easily.
