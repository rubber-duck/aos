# Knowledge graph actor

AoS embeds Grafeo 0.5.44 in a native actor with one writer per logical graph. Actors can search and traverse shared knowledge online and pull a complete replacement of their exportable view. This fits actor-owned knowledge stores where facts carry explicit scopes, the active graph and its indexes fit in memory, and callers can afford a full refresh of their authorized view. The portable Rust store also builds for WebAssembly. The actor adapter, file persistence and snapshot publisher run on the native host.

## Launch and provisioning

The [native build](../../crates/aos-native/README.md) enables the `graph` and `embeddings` features by default. The latter enables text queries through an operator-provided actor and includes `graph`. A build with only `graph` still stores embeddings and accepts uploaded query vectors. Omit the `models` mapping in that build. No embedding model ships with the host.

Create a private state directory outside the exported filesystem root. Supply a local JSON configuration to the native launcher:

```json
{
  "name": "atlas",
  "scopes": ["shared", "engineering", "commercial"],
  "models": { "demo-v1": "/js/embedder" }
}
```

```sh
cargo run -p aos-native --locked -- js --mode serve --root "$EXPORT_ROOT" --state "$PRIVATE_STATE" --graph-config atlas.json
```

The actor is addressable at `/js/graphs/atlas`. Graph mode requires a token-authenticated peer and begins with no remote bootstrap grants. An embedding provider is optional for callers that upload their query vector. A configured provider receives `graph.embed {model,text}` and returns `{vector: number[]}` in its correlated reply. Grant the graph actor permission to call the provider. Model names should identify immutable vector spaces.

A launcher can supply an optional `"setupPackage": {"name":"@local/atlas-setup","version":"1.0.0"}` in the local config. This exact, operator-trusted package must already exist in the host package registry. Its `start(ctx)` runs as the local administrator at `/js/graph-setup`, with the graph address in `ctx.options.graph`. It can register actors and provision roles through `/js/_auth`. Use `auth.catalog` to find the graph's `actor` resource and its child resources keyed by `scope/shared`, `scope/engineering` and `scope/commercial`. Assign roles to actor instance IDs. On native host restart, provision the new instance resources and caller identities. Graph files contain knowledge records and versions. Authorization belongs to the host.

## Records and authority

An entity has a stable application ID, a scope and a minimal label. An assertion has its own stable ID, scope, subject, predicate, object and optional searchable text. Both endpoints refer to entities. Put independently protected descriptions, provenance and other facts in separate assertions. Each embedding belongs to one assertion and a versioned model and derives only from text visible with that assertion. This lets two callers know about the same entity while seeing different facts about it.

Different sources can write to the same graph with `graph.apply`. For example, a Gmail importer can link a passage to its message and thread, while a notes importer can link an observation to its document. With embeddings from the same model, a single `graph.search` can return assertions from both sources within the caller’s read scopes. The caller can follow their source relationships with `graph.traverse`.

The graph actor registers its scopes as AoS resources and declares `read`, `write` and `replicate` actions. The router checks permission to invoke each message. Inside the handler, the graph actor checks the host-authenticated caller against its scope resources. An assertion is readable when its own scope and both endpoints' scopes allow `read`. Export additionally requires `replicate` on all three. Optional request filters can narrow this set. The authorization service owns roles and assignments. [AoS authorization](authorization.md)

## Actor messages

Each request targets one actor address such as `/lab/graphs/atlas`. Replies use ordinary AoS request correlation. IDs below are stable across snapshots. Callers choose the result count and traversal depth. Requests and replies use the host’s normal control-envelope budget.

| Request | Payload | Successful reply |
| --- | --- | --- |
| `graph.apply` | `{puts, deletes}` containing entity or assertion records to put and versioned IDs to delete | `graph.applied {versions}` after one atomic write. Creates require an unused ID. Updates and deletes require an expected record version. |
| `graph.search` | `{query, model, k, scopes?}` where `query` supplies text or a finite stream of float32 embedding values for the specified model | `graph.hits {hits}` with assertion ID, readable text and similarity score. Rank eligible assertions within the requested model's index. |
| `graph.traverse` | `{start, direction, predicates, maxDepth, limit, scopes?}` | `graph.paths {paths, truncated}` containing ordered entity and assertion IDs. Expand through readable assertions and endpoints at every hop. |
| `graph.snapshot` | `{scopes?}` | `graph.snapshot.ready {format, stream}` for a complete replacement of the requested exportable view. The finite stream carries records and their model-tagged embeddings. |

Writes require `write` on each changed record's scope and `read` on linked endpoints before and after the change. Record scopes are fixed once created. Deleting an entity with remaining incident assertions fails without identifying them. The actor validates the whole batch before applying it. A text search uses a configured embedding provider for that model. A caller with its own embedding can supply the finite stream instead. Limits, scores and traversal truncation apply inside the caller's view. An unreadable traversal start and an unknown ID produce the same empty result. General state, events and errors omit graph contents, global counts and hidden IDs.

An entity put has the shape `{id, scope, data: {kind:"entity", label}}`. An assertion put uses `data: {kind:"assertion", subject, predicate, object, text, embedding?: {model,vector}}`. Include `expectedVersion` to update a record. Delete with `{id, expectedVersion}`. The native actor holds one writer lock and commits each validated batch in a Grafeo transaction under `graphs/<name>.grafeo`. Entities are nodes and assertions are edges. A text-only edit updates the edge property in place. Changing an embedding updates its indexed node, and rewiring an assertion updates its adjacency and moves its vector when the effective scopes change. The actor publishes the new record versions after commit. On reopen it loads logical IDs and versions from the stored nodes and edges and opens or reconstructs the derived vector indexes. Grafeo owns WAL and checkpoint behavior. The maintained tests reopen after a clean shutdown and after a writer process exits before its close-time checkpoint. On first open with only a legacy `<name>.json`, the actor imports the bundle into a temporary database, closes it, and renames it into place. The original JSON is retained.

`graph.search` accepts `query: {text}` or `query: {stream: {name}}`. For a vector, reserve a finite upload on the **graph host's** `_streams`, resolve it, write float32 little-endian values and pass its name. The actor checks the upload owner. Each HNSW index contains one model and one combination of assertion and endpoint scopes. A search queries eligible indexes and merges their ranked hits. Traversal uses Grafeo adjacency and checks both endpoints at each step.

Graph capacity depends on available disk and memory. The graph actor imposes no fixed record, serialized-byte, batch, vector-dimension or query-result ceiling. A model’s live vectors must agree on dimension. The 64 KiB control-envelope limit still applies to individual requests and replies. Batch large ingests across calls and choose `k`, `maxDepth` and `limit` to fit the desired work and reply size. Search memory grows with candidates across eligible partitions. A traversal can explore many paths at high degree or depth.

## Watches

Register a watch before fetching its initial state. Use `graph.watch {target:{entity:"atlas"},view:"read"}` to monitor an entity and its incident facts. A replica owner uses `{target:{graph:true},view:"replica",scopes?}` with the same scope selection as its snapshot. Each registration returns `{watchId,delivery,leaseSeconds}`. Leases default to 60 seconds. An explicit lease must be positive and have a representable expiry. Use `graph.watch.renew {watchId,leaseSeconds?}` or `graph.unwatch {watchId}` from the registering instance.

The listener is an ordinary actor. For ordinary writes a graph-wide watch updates membership and versions only for touched IDs. An entity watch follows its incident adjacency. When the effective grant changes, the source compares the newly authorized projection with the prior one. Local and mounted listeners declare `graph.changed` and grant the graph actor that action on the listener. For a mounted listener also grant the graph actor `peer.send` on its own host. Both registrations return `delivery:"push"`. The graph sends `graph.changed {watchId}` to the [exact registering actor](routing-discovery.md) when its projection changes. A callback carries no record, revision or mutation cause. The receiving host checks the callback grant at delivery. An acknowledgment covers mailbox acceptance only. Changes that arrive during delivery coalesce into the next notice. Policy and owner changes wake the source directly. It schedules the earliest lease expiry and retries temporary enqueue failures after 100 ms while leased. Removal, a disconnected mount, `ActorGone`, expiry or loss of watch permission ends the registration.

On invalidation, quarantine the local view and fetch a fresh authorized snapshot. On lost connection, failed renewal or lease expiry, invalidate it and register again before refreshing. A queued notification can arrive during a refresh. Serialize handling so a later invalidation still marks the replacement stale. Watches are advisory and changes may coalesce. The server independently enforces export authorization at transfer time.

## Two callers, one Atlas graph

Both actors can send the three query and export messages. The support actor has `read + replicate` in **shared**. The release actor has `read + replicate` in **shared** and **engineering**, plus `read` in **commercial**. The entity `atlas` is shared. Each row gives the scope of both the assertion and its target entity.

| Assertion | Subject | Predicate | Object | Scope | Fixture cosine score |
| --- | --- | --- | --- | --- | --- |
| `a1` | Atlas | REQUIRES | Operator guide (`guide`) | shared | 0.60 |
| `a2` | Atlas | REQUIRES | Soak test (`soak`) | engineering | 0.80 |
| `a3` | Atlas | REQUIRES | Vendor waiver (`waiver`) | commercial | 1.00 |

The two actors make identical calls. The example model `demo-v1` maps the query to `[1, 0]` and the assertion texts to `[0.6, 0.8]`, `[0.8, 0.6]` and `[1, 0]` respectively. These fixed inputs give reproducible illustrative scores.

```ts
const graph = "/lab/graphs/atlas";
await ctx.call(graph, "graph.search", { query: { text: "What does Atlas need to launch?" }, model: "demo-v1", k: 2 });
await ctx.call(graph, "graph.traverse", { start: "atlas", direction: "out", predicates: ["REQUIRES"], maxDepth: 1, limit: 10 });
await ctx.call(graph, "graph.snapshot", {});
```

| Operation | `/lab/support` | `/lab/release` |
| --- | --- | --- |
| Search | `a1` (0.60) | `a3` (1.00), `a2` (0.80) |
| Traverse | Atlas → guide via `a1` | Atlas → guide, soak, waiver via `a1`, `a2`, `a3` |
| Open and install snapshot | Entities `atlas, guide`. Assertion `a1` and its embedding. | Entities `atlas, guide, soak`. Assertions `a1, a2` and their embeddings. |

Support still finds the guide when the two globally closest results are restricted. Release sees the waiver online. Searching its replica returns the soak test and the guide.

## Snapshot delivery and refresh

The source writes its authorized view from one committed state directly to a temporary file. A requester-specific finite stream reads that file while later graph writes proceed. Only the requesting identity can resolve it. The binary channel uses a single-use bearer ticket. Resolution, ticket claim, file open and each chunk credit, including the credit for the terminal frame, check live `read` and `replicate` on every scope represented in the bundle. The requesting actor also needs `graph.snapshot`, `_streams.resolve` and host `stream.transfer`. A stale export fails. Frames already authorized for transmission can still arrive. Changes in unrelated grants preserve an otherwise authorized transfer. [Stream and delivery authorization](authorization.md)

For a TypeScript actor, `const { stream } = await ctx.call(graph, "graph.snapshot", {})` prepares the export. `await ctx.readText(stream.name)` returns the UTF-8 JSON bundle after the verified end frame. Set a per-read byte budget for a larger replica, for example `ctx.readText(stream.name, { maxBytes: 32 * 1024 * 1024 })`. The buffered defaults are 2 MiB in native JS and 16 MiB in the browser. The Rust native reader can spool to a file with `read_stream_into` and a caller-selected optional byte budget. Pass the verified file reader to `aos_graph::Replica::refresh_reader`. The portable replica builds its in-memory replacement before publishing it.

The replica validates the format, unique IDs, endpoint references and model dimensions, rebuilds local indexes and atomically replaces that caller's view after an explicit successful end of stream. A partial transfer cannot install a partial graph. Refresh uses the same requested scope selection and fresh AoS authority, including after a change to grants alone. If release loses engineering access, a new snapshot contains only `atlas`, `guide` and `a1`. If its export view becomes empty, replacement clears the replica. A cooperating replica that learns of a revocation stops serving the affected view until refreshed or cleared. Previously delivered data can remain on a disconnected device.

Export scans the current records and needs temporary disk space for the visible bundle. A replica refresh pays the transfer, parsing and local index-building costs for that view. A durable filtered change log would make incremental catch-up possible if snapshot size becomes limiting. Offline edits would also require a conflict policy. Both choices remain open.

## Maintained scenarios

```sh
cargo test -p aos-native --bin aos-native knowledge_graph --locked
cargo test -p aos-graph --locked
cargo test --locked -p aos-native --bin aos-native benchmark_large_atlas -- --ignored --nocapture
```

The Atlas test runs Support and Release as separate scoped AoS actors, with a deterministic embedding actor, a real authorization service and credited WebSocket downloads. It first installs a scoped snapshot larger than 2 MiB on a 4,104-record graph. It revokes engineering during a subsequent multi-chunk transfer and later revokes shared export after all data bytes, before the end frame. It also checks policy-only watch changes, independent Support access, narrower and empty replacement replicas, and recovery from the graph file. A second test mounts the graph from another native host and exercises a binary embedding upload, snapshot transfer, pushed changes on write and revocation, and rejection of stale references after address reuse.

### Atlas benchmark

The ignored benchmark seeds engineering notes in batches of 48 through the real actor mailbox, indexes one two-dimensional embedding per eight notes, and times 31 versioned single-fact writes and 31 scoped top-two text searches. Each search includes the deterministic embedder call. Release then exports its authorized view over a loopback WebSocket, verifies the end frame and builds its local replica. Both sizes also run the watch and transfer revocation checks.

| Source records | Indexed assertions | Seed | Update p50 / p95 | Search p50 / p95 | Release snapshot | Export through install |
| --: | --: | --: | --: | --: | --: | --: |
| 4,104 | 515 | 2.85 s | 6.15 / 7.66 ms | 6.66 / 8.89 ms | 2.80 MiB | 2.44 s |
| 8,200 | 1,027 | 7.83 s | 8.37 / 10.82 ms | 8.43 / 11.45 ms | 5.61 MiB | 5.04 s |

One run on shared x86-64 Linux, Ryzen 9 5900X, Rust 1.98.1, unoptimized Cargo test profile. The numbers describe this synthetic low-dimensional workload and include actor scheduling.

### Release profile with 768-dimensional embeddings

The Linux benchmark runs each configuration in a fresh optimized process. It uses the same persistent Atlas actor, real Support and Release identities, deterministic embedder, authorization service and credited loopback WebSocket as the revocation scenario. Five records are entities. Every eighth engineering note carries an embedding in the sparse cases. Every assertion carries one in the dense case. All three seed assertions have embeddings. The generated float32 note vectors vary across records and dimensions in steps of 1/1024. The JSON snapshot size depends on the decimal representation of those values.

Each latency sample replaces the embedding on the same versioned fact and sends the same top-two text search through Release. Timing includes actor routing, authorization, and the embedder hop for search. The benchmark discards one warm-up pair and reports p50 and p95 over the next 31 pairs, with one outstanding request and no watches. Each reader then installs one snapshot into an empty replica. Export covers the scoped scan and spool file. Transfer includes ticket resolution, credit, end verification and receipt into a file. Installation parses and validates the bundle, builds the local graph and its indexes, and publishes the replica. The client drives transfer and installation outside the control request that returns the stream reference. The benchmark checks the installed record counts and top hits for each reader.

Memory is Linux process RSS from `/proc/self/status`. The source measurement is taken after seeding and the update/search samples, before creating any replica. It includes the actor host, Grafeo, allocator and benchmark participants. The baseline is the same process with the eight starter records. Peak RSS includes the source and the co-located recipient installing its replica. Database and spool files used Btrfs on NVMe. Kernel-only file-cache pages fall outside these RSS figures.

One run per configuration on x86-64 Linux, Ryzen 9 5900X, Rust 1.98.1, Cargo release profile. Each RAM figure is in MiB. The peak includes both the live source and the local Release replica.

| Records | Dimensions | Indexed assertions | Source RSS | Peak RSS | Update p50 / p95 (ms) | Search p50 / p95 (ms) | Release refresh (s) |
| --: | --: | --: | --: | --: | --: | --: | --: |
| 8,200 | 2 | 1,027 | 42.2 | 79.3 | 0.315 / 0.350 | 0.438 / 0.534 | 0.127 |
| 100,000 | 2 | 12,502 | 266.8 | 540.3 | 0.779 / 0.833 | 0.900 / 0.926 | 1.740 |
| 8,200 | 768 | 1,027 | 58.4 | 111.4 | 1.269 / 1.426 | 0.701 / 0.881 | 0.496 |
| 100,000 | 768 | 12,502 | 452.9 | 906.1 | 4.005 / 4.799 | 1.520 / 1.684 | 14.984 |
| 8,200 | 768 | 8,195 | 170.5 | 335.1 | 2.855 / 3.144 | 1.392 / 1.515 | 7.411 |
| 100,000 | 768 | 99,995 | 1,787.0 | 3,591.8 | 21.256 / 24.319 | 2.695 / 2.968 | 211.151 |

| 100,000-record source | Release bundle (MiB) | Export (s) | Resolve and transfer (s) | Install (s) | Support refresh (ms) |
| --- | --: | --: | --: | --: | --: |
| 2 dimensions, 12,502 vectors | 68.73 | 0.184 | 0.270 | 1.287 | 9.01 |
| 768 dimensions, 12,502 vectors | 169.27 | 0.521 | 0.689 | 13.773 | 9.90 |
| 768 dimensions, 99,995 vectors | 878.42 | 2.874 | 3.657 | 204.621 | 9.94 |

With 99,995 indexed assertions, the source grew by 1,767 MiB above its 20 MiB starter footprint. Seeding took 282 seconds. Release could export 99,998 records. Its receiver spent 205 of 211 seconds installing the verified bundle. Support could export three records and refreshed in 9.94 ms. The original two-dimensional 8,200-record fixture from the preceding section also ran in release mode, with 0.396 ms median update, 0.497 ms median search, and a 0.149 s refresh.

To reproduce the dense case on Linux, run the following in the checkout. `ATLAS_RECORDS` sets the total record count, `ATLAS_DIMENSIONS` the vector width, and `ATLAS_EMBED_EVERY` the spacing of indexed notes. Run a separate process for each comparison to reset the resident-memory high-water mark.

```sh
mkdir -p work/atlas-bench-tmp
TMPDIR="$PWD/work/atlas-bench-tmp" ATLAS_RECORDS=100000 ATLAS_DIMENSIONS=768 ATLAS_EMBED_EVERY=1 \
  cargo test --release --locked -p aos-native --bin aos-native release_atlas_memory_and_latency -- --ignored --nocapture --test-threads=1
```

[Interactive Atlas example](../knowledge-graph.html) · [Portable store and replica](../../crates/aos-graph/src/lib.rs) · [Native adapter](../../crates/aos-native/src/knowledge_graph.rs) · [Atlas tests](../../crates/aos-native/src/knowledge_graph/tests.rs)
