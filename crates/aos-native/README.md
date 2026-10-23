# Native observable filesystem runtime

The smol adapter runs two actual host processes. `/source/filesystem` owns one configured folder. `/client/reader` lists files, chooses a relative entry, requests a named stream, resolves it through `/source/_streams`, and consumes binary bytes. `/client/observer` independently subscribes through `/source/filesystem/_outbox` before the reader starts and prints causal activity. Infrastructure outboxes and the scenario driver are ordinary actors with the same four standard inbox requests. Each host’s `_registry` serves required host-owned actor descriptions without consulting target inboxes.

```sh
npm ci
npm run demo
npm run test:integration
npm run validate
```

The demo creates deterministic binary and empty-file fixtures, starts both host processes, waits for observable readiness, verifies exact bytes and subscription cleanup, and removes temporary resources. It prints a console timeline for list requested/completed and stream requested/available/opened/source-finished activity, interleaved with inspectable filesystem state changes. A source-finished message means the source sent its terminal record; it does not claim reader consumption. Reader completion separately verifies the terminal count and received bytes.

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

Actor addresses begin with a literal host prefix. `Context::send` accepts an exact address or a host-scoped `*`/`**` pattern and never gathers replies; the exact-target request helper is separate. The receiver host expands remote patterns from current registrations. Registry listing and description lookup use `/HOST/_registry`; target inboxes implement only `get-state`, `health`, `subscribe` and `unsubscribe`. Descriptions are supplied during host registration and changed through `Context::update_description`. Host removal, not a separate registry announcement, removes discovery records.

The maintained collision scenario can also be launched manually: start the source with `--host /shared --routing`, then use client flags `--host /shared --peer-alias /worker --scenario routing`. The source mounts the colliding client as `/shared-2`. The reference worker owner registers/removes explicit worker and outbox records through host APIs; this does not infer supervision or child lifetime from names. A worker’s cooperative hold acknowledges readiness, then stops servicing its inbox until the owner releases it, allowing a deterministic busy-target registry test.

Only protocol-owned address fields are translated. Arbitrary actor payloads, description schemas and strings are opaque. Native binary opening translates the aliased named stream into the peer’s native name. The native slice retains one direct control peer per host; multi-peer referrals and multi-hop relaying are not implemented or claimed.

## Transport and bounded behavior

The source listens on loopback only. Both control and stream connections use WebSocket, on separate connections to the same native listener. A JSON opening record selects `control` (protocol version, native namespace, process instance and the chosen alias for the peer) or `stream` (name). Protocol version `aos/0.2` replaces static actor advertisements with destination-owned routing and registry lookup. The single control peer is explicitly trusted; there is no authentication, authorization, role service or policy stub. Do not expose this demo listener to untrusted peers.

Control messages are at most 64 KiB before and after alias translation; malformed protocol address fields fail before entering the shared link. Actor and peer mailboxes hold 128 envelopes. Enqueueing is a host-observed fact, not actor completion. Requests have a ten-second deadline. The exact-target request helper retains the latest 256 completed/expired request IDs to discard late responses; replies to ordinary sends remain ordinary inbox messages. Actors do not send errors in response to response-validation failures, avoiding response/error loops. There are no automatic retries or durable queues; a timeout/disconnect leaves an outcome uncertain. A full actor/link mailbox rejects delivery. Source/outbox publication losses are counted in inspectable state and degrade actor health. The observer retains the latest 256 messages; it is a console inspection tool, not a durable audit store.

The source lists at most 256 immediate regular file entries and rejects nested paths, absolute paths, dot components, backslashes, drive-like names and symlinks. Native `cap-std` directory-relative operations confine resolution to the opened folder, including escaping symlink races. This is file-serving scope, not OS isolation of arbitrary actors. Folder mutation is not a snapshot contract: size changes during transfer fail, but same-length modifications may be observed. Non-UTF-8 names are not listed.

A published stream holds one opened regular file and its initial length. The registry holds at most 128 pending names; names expire after thirty seconds with lazy pruning on access and are consumed by the first binary open. `resolve` returns the name and native WebSocket endpoint; the endpoint is adapter connection information, not a filesystem path. Stream open returns `{"status":"opened","size":N}`. The consumer sends `{"next":true}` for each chunk; the source sends at most 32 KiB in a binary frame. This credit bounds producer progress independently from control traffic. EOF is only successful after a text `{"status":"end","bytes":N}` matching the opening size and actual count. A text failure, close, missing end, changed size or I/O deadline fails the read. Idle stream I/O has a ten-second deadline. The example reader collects at most 16 MiB; the transport chunks data but this example is not a general streaming sink API.

The test-only interruption mode pauses the consumer after its first chunk and waits for `continue` on stdin. The parent observes that barrier, kills the source process, then releases the reader. It does not use a timed sleep to induce a race. Killing a source cannot produce a source-reported failure after its death; the reader reports interruption and partial progress without publishing a completed output file.

## Scope

This slice establishes native same-machine behavior and core WebAssembly compilation. It does not implement browser execution, role lookup, permission checks, checkpoints, supervision, reconnect, durable identity, retry deduplication, durable observation, arbitrary untrusted actor isolation or stream replay. Names and in-memory subscriptions last for the host process. Removing a registration affects subsequent discovery and routing; already queued work is not undone. Registry responses must fit the 64 KiB control limit; oversized listings fail explicitly rather than being silently truncated. Explicit last-unsubscribe cleanup is exercised; crashes do not promise durable cleanup or recovery.
