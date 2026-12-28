# Native observable filesystem runtime

The smol adapter runs two actual host processes. `/source/filesystem` owns one configured folder. `/client/reader` lists files, chooses a relative entry, requests a named stream, resolves it through `/source/_streams`, and consumes binary bytes. `/client/observer` independently subscribes to `_observe.activity` on `/source/filesystem` before the reader starts and prints causal activity. The scenario driver uses the same runtime controls as other observers. Each host’s `_registry` serves required host-owned actor descriptions without consulting target inboxes.

The default native build includes [Turso SQL](TURSO.md), the [Grafeo knowledge graph](../../docs/architecture/knowledge-graph.md) and text queries through a configured embedding actor. No model is bundled. The JS host opens a database only when given `--turso-config FILE` or `--graph-config FILE`. Both flags can be used together. The browser host includes neither database.

Use `cargo build --locked -p aos-native --no-default-features` to omit both databases. Add `--features turso` for SQL, `--features graph` for the graph with uploaded vector search, or `--features embeddings` for the graph with text queries as well. Combine features with commas.

```sh
npm ci
npm run demo
npm run test:integration
npm run validate
```

The demo creates deterministic binary and empty-file fixtures, starts both host processes, waits for observable readiness, verifies exact bytes and subscription cleanup, and removes temporary resources. The observer independently subscribes to `_observe.state` and `_observe.activity`; state snapshots remain direct queries. It prints a console timeline for list requested/completed and stream requested/available/opened/source-finished activity, interleaved with inspectable filesystem state changes. A source-finished message means the source sent its terminal record; it does not claim reader consumption. Reader completion separately verifies the terminal count and received bytes.

The maintained integration tests use the same binary, actors, scenario and WebSocket transport. They additionally exercise missing entries and names, invalid messages, traversal/absolute/symlink attempts, abandoned streams and producer death after a confirmed first binary chunk. A third real-process scenario uses colliding native host names to check aliases, local/remote registries, busy-target description lookup, runtime description updates, host-owned removal and fresh exact/one-level/recursive send recipient sets. It also runs the byte-stream and observer flow across those aliases. Unix runs create real inside/outside symlinks. Tests bound readiness/completion waits, kill owned processes on all exits, and retain fixtures plus process logs on failure. These tests run under `npm test`, hence under `npm run validate` and CI. GitHub-hosted CI execution and browser execution are separate evidence from local validation.

For manual exploration, build with `npm run build`, then run the source with a folder containing `binary.bin` and `empty.bin`:

```sh
target/debug/aos-native source --root /path/to/fixtures
```

Its first JSON line supplies an ephemeral loopback endpoint. In another terminal:

```sh
target/debug/aos-native client --connect ws://127.0.0.1:PORT --output /path/to/results --scenario demo
```

The client writes consumed files and a `report.json` with actor descriptions, state replies, observer messages and outcomes. It selects the first sorted entry for its first read; use the standard fixtures for the supplied demo scenario. Host configuration and output paths are native launcher arguments, not actor resource references.

## Routing and discovery scenario

Actor addresses begin with a literal host prefix. `Context::send` accepts an exact address or a host-scoped `*`/`**` pattern and never gathers replies; the exact-target request helper is separate. The receiver host expands remote patterns from current registrations. Registry listing and description lookup use `/HOST/_registry`; target inboxes implement only `get-state` and `health`. Descriptions are supplied during host registration and changed through `Context::update_description`. Host removal, not a separate registry announcement, removes discovery records.

The maintained collision scenario can also be launched manually: start the source with `--host /shared --routing`, then use client flags `--host /shared --peer-alias /worker --scenario routing`. The source mounts the colliding client as `/shared-2`. The reference worker owner registers/removes explicit worker registrations through host APIs; this does not infer supervision or child lifetime from names. Failed worker creation removes only records created by that attempt, so discovery does not retain an unstarted worker. A worker’s cooperative hold acknowledges readiness, then stops servicing its inbox until the owner releases it, allowing a deterministic busy-target registry test.

Only protocol-owned address fields are translated. Arbitrary actor payloads, description schemas and strings are opaque. Native binary opening translates the aliased named stream into the peer’s native name. The native slice retains one direct control peer per host; multi-peer referrals and multi-hop relaying are not implemented or claimed.

## Transport and bounded behavior

Native control links use `TCP_NODELAY` to send consecutive small frames promptly, including the initial lifetime watch and state notification. Bulk stream sockets keep their own transport settings. If a link fills before a state notice reaches the remote inbox, the link keeps a weak reference to the source and wakes it on dequeue. The source rechecks the watch and permissions before issuing a resync notice for the latest revision. This is separate from the remote inbox's own readiness notification. See the [release measurements](../../docs/benchmarks/runtime-observation.md).

The source listens on loopback only. Both control and stream connections use WebSocket, on separate connections to the same native listener. A JSON opening record selects `control` (protocol version, native namespace, process instance and the chosen alias for the peer) or `stream` (name). Protocol version `aos/0.4` replaces static actor advertisements with destination-owned routing and registry lookup. The single control peer is explicitly trusted; peer authentication is not implemented. [Authorization](AUTHORIZATION.md) is implemented with host-owned scoped roles; these legacy demos explicitly bootstrap trusted participants. Do not expose this demo listener to untrusted peers.

Control messages are at most 64 KiB before and after alias translation; malformed protocol address fields fail before entering the shared link. Actor and peer mailboxes hold 128 envelopes. Enqueueing is a host-observed fact, not actor completion. Requests have a ten-second deadline. Dropping a request future removes its pending waiter; this does not cancel the actor’s operation. The exact-target request helper retains the latest 256 completed/expired/cancelled request IDs to discard late responses; replies to ordinary sends remain ordinary inbox messages. Actors do not send errors in response to response-validation failures, avoiding response/error loops. There are no automatic retries or durable queues; a timeout/disconnect leaves an outcome uncertain. A full actor/link mailbox rejects delivery. Observation losses appear in cumulative metrics. The registry tracks inbox pressure separately from actor health replies. The observer retains the latest 4096 messages; it is a console inspection tool, not a durable audit store.

The source lists at most 256 file/directory entries in one requested relative directory. `list` accepts optional `directory` (empty or omitted means root) and returns sorted `entries` and `directories`, all relative to the configured root. `open` accepts a relative `entry`, including nested files. Paths are at most 1024 bytes and reject absolute paths, empty/dot segments, backslashes, drive-like names and symlinks. Native `cap-std` operations retain the opened directory boundary; `cap-fs-ext` opens each directory component and final file without following symlinks. Final opens use nonblocking mode so a Unix FIFO substituted before opening cannot wait for a writer; the opened handle must be a regular file. This is file-serving scope, not OS isolation of arbitrary actors. Folder mutation is not a snapshot contract: size changes during transfer fail, but same-length modifications may be observed. Non-UTF-8 names are not listed.

A published stream holds one opened regular file and its initial length. The registry holds at most 128 pending names; names expire after thirty seconds with lazy pruning on access and are consumed by the first binary open. `resolve` returns the name, native WebSocket endpoint and a short-lived authorization ticket for strict transports; the endpoint is adapter connection information, not a filesystem path. Stream open returns `{"status":"opened","size":N}`. The consumer sends `{"next":true}` for each chunk; the source sends at most 32 KiB in a binary frame. This credit bounds producer progress independently from control traffic. EOF is only successful after a text `{"status":"end","bytes":N}` matching the opening size and actual count. A text failure, close, missing end, changed size or I/O deadline fails the read. Idle stream I/O has a ten-second deadline. WebSocket Ping/Pong frames are handled on both channels, including opening handshakes, without becoming actor messages or extending application-frame deadlines. The example buffered reader collects at most 16 MiB. Native consumers can use `read_stream_into` with an async writer and an optional per-read byte budget. A failed transfer leaves partial output in the caller-owned sink.

The test-only interruption mode pauses the consumer after its first chunk and waits for `continue` on stdin. The parent observes that barrier, kills the source process, then releases the reader. It does not use a timed sleep to induce a race. Killing a source cannot produce a source-reported failure after its death; the reader reports interruption and partial progress without publishing a completed output file.

## Scope

The [common file tools](../../scripts/agent-tools/README.md) add bounded text reads/searches and optional mutation. `source --root FOLDER --writable` enables writes, directory creation, delete, move and regular-file copy; otherwise mutations fail. Protocol messages `read-lines`, `glob` and `grep` return `file-result` metadata with a `stream` name for text. `write` and `edit-lines` consume completed upload names. `stat`, `mkdir`, `delete`, `copy` and `move` return metadata. Payload schemas are registered in the filesystem description; text never travels inline in these actor messages.

For uploads, send `create-upload` with `{"size":N}` to `/<host>/_streams` and resolve its returned name. The separate WebSocket starts with `{"channel":"upload","name":"...","ticket":"..."}` using the resolved ticket. The existing trusted demo transport also accepts legacy ticketless opens. After `{"status":"ready","size":N}`, send binary chunks of at most 32 KiB and wait for each `{"status":"received","bytes":C}`. Finish with `{"status":"end","bytes":N}` and require `{"status":"stored","bytes":N}`. The filesystem consumes a completed name once; an incomplete upload cannot modify a file. There are at most 128 upload slots, each at most 4 MiB, expiring after 30 seconds. Failed transfers discard staged bytes. These slots are separate from download tickets. The real two-process file scenario covers uploads, aliases, edits, stale digests, read-only mounts and interrupted uploads.

This slice establishes native same-machine behavior and core WebAssembly compilation. It does not implement a complete browser host, general checkpoint recovery, supervision, reconnect, durable identity, retry deduplication, durable observation, arbitrary untrusted actor isolation or stream replay. Names and in-memory subscriptions last for the host process. Removing a registration affects subsequent discovery and routing; already queued work is not undone. Registry responses must fit the 64 KiB control limit; oversized listings fail explicitly rather than being silently truncated. Explicit last-unsubscribe cleanup is exercised; crashes do not promise durable cleanup or recovery.

## Codex review demo

The default `npm run demo:codex` now uses the [JavaScript package actor](../../packages/README.md), which drives a separate native process actor. The [legacy adapter guide](../../scripts/codex/README.md) documents the retained native/Node comparison path (`npm run demo:codex:native`), tool boundary and earlier evidence. The native Codex actor accepts queued `review` messages, keeps inspection responsive, and publishes compact state deltas and public activity through separate observation actions. A separate observer watches both it and the filesystem actor across the same real host connection.

## OS and development services

The [generic process service](../../docs/architecture/os-services.md) exposes independent stdin/stdout/stderr named byte streams, status, waiting, termination and cleanup. `source --root FOLDER --processes` adds Cargo and Git executable profiles. The JavaScript launcher also supplies Codex, rust-analyzer, Pyright, typescript-language-server and native syntax helpers; TypeScript helpers own JSONL/LSP framing. Dedicated native Cargo, Git and storage actors have been removed.

With the default features, `js --mode serve --root FOLDER --state PRIVATE_DIR` opens `/js/databases/aos` and `/js/graphs/knowledge`. Override each independently with [`--turso-config`](TURSO.md) or [`--graph-config`](../../docs/architecture/knowledge-graph.md). Use a state directory outside the exported root. The persistent server requires authenticated peers and does not bootstrap remote administrator access. The disposable integration harness explicitly selects `serve-harness` for trusted synthetic peers. Keep fixture and harness directories separate from persistent deployments. See [application state](../../apps/ipp/README.md#persistent-state) for the browser and native IPP launchers.

The [Rust](../../packages/rust/README.md), [Python](../../packages/python/README.md) and [TypeScript](../../packages/typescript/README.md) project actors add semantic navigation and validated function/expression replacements alongside raw LSP access. Their previews do not modify files. `js --root FOLDER --state STATE --mode serve --writable` enables filesystem writes for explicit `apply-edit` requests; omit `--writable` for review-only source access.

Filesystem `tmp` creates an independently writable temporary filesystem actor, even from a read-only source mount. `tmp.close` releases it. The JavaScript launcher uses a separate persistent filesystem mount for managed state. See the [runtime guide](../../runtime/README.md) for concrete messages, stream wire records and cleanup limits. The retained [native Rust LSP adapter](RUST_LSP.md) remains available for regression and benchmark comparison.
