# Portable actor core

`aos-core` owns JSON protocol types, host-scoped selection, alias maps, host-owned actor records, source feeds, observer membership and description schemas. It contains no OS I/O, timers or executor. `npm run check:wasm` checks compilation for `wasm32-unknown-unknown`; it does not execute a browser runtime. See the accepted [routing/discovery contract](../../docs/architecture/routing-discovery.md) and [filesystem MVP](../../docs/architecture/filesystem-mvp.md).

## Envelope and identity

An envelope has `id`, `from: {id, address}`, `to`, optional `to_id`, `correlation`, nullable `causation`, nullable `reply_to`, and `message: {type, payload}`. `id` identifies the message; `correlation` groups an operation; `causation` identifies its input. A response's `reply_to` identifies the original message. Hosts stamp sender identity from registered actor contexts. Native peers exchange their namespace, process instance and chosen mount alias during connection setup; ingress must belong to that connected host instance. Identity is distinct from an alias/address and is not a role or authorization claim. The authenticated control link confirms delivery with the destination host. Explicitly trusted test controllers use raw envelopes.

## Host prefixes, aliases and recipient selection

Addresses require a literal host segment followed by one or more actor segments, with at most 512 bytes overall. Literal segments contain ASCII alphanumerics, hyphens or underscores. Empty, trailing and dot segments are invalid. Application registration rejects segments starting `_`; built-in actors use reserved names. Each host owns its local names and mounts peers under collision-free local aliases. For example, two hosts named `/shared` can expose the other as `/worker` and `/shared-2`, keeping identities unchanged.

`Pattern::parse` accepts exact addresses, `*` for one entire level and `**` for zero or more levels. `/worker/jobs/*`, `/worker/jobs/**` and `/worker/**` are valid. Wildcards in the host segment, a missing host, partial-segment globs and a bare host are rejected. `Router::select` resolves the literal host first. Local patterns select from the current registered actors; remote patterns are forwarded unchanged in structure and expanded by the owning host. There is no remote membership snapshot or cross-host wildcard expansion. Matching includes registered system actors. An unmatched local pattern has an empty recipient set; an unknown exact actor is an error.

Use `Router::select_target` with `to_id` for one exact registration. The native `Context::send_tracked`, `request` and `call` helpers and the TypeScript `ctx.send`, `sendTracked`, `request` and `call` methods accept an `ActorRef`. A send to that reference returns after mailbox acceptance. Alias translation preserves the ID. `ActorGone` retires the subscription even if the address has been reassigned. A lost connection leaves acceptance uncertain.

Native `Context::send` enqueues/forwards and returns without gathering replies or waiting for completion. One send snapshots its local selection; later sends see new registration/removal. Per-recipient mailbox failures can produce partial delivery and are not rolled back. Replies to ordinary sends are ordinary inbox messages. The separate `Context::request`/`call` convenience layer requires an exact actor and awaits one correlated response; it rejects patterns. Host-observed delivery remains distinct from actor-reported outcome.

## Host-owned descriptions and registry

`Router::register` requires a description. `Router::update_description` explicitly replaces the record for the same actor identity; removal deletes it. Both hosts prepare an immutable `schema::CompiledDescription` before publishing a registration. Copies of the record share its public JSON and compiled incoming validators. Native actors use `Context::update_description` to replace the snapshot. Invalid updates preserve the previous record and validators. A validator already in use can finish on the snapshot it acquired. Description storage does not depend on target inbox service. The registry is an ordinary system actor exposing host records; actors do not separately announce themselves to it.

Descriptions require `actorType`, `description`, `protocolVersion: "aos/0.4"` and one `messages` map. Entries have a unique nonempty `directions` array containing `incoming` and/or `outgoing`, a JSON Schema in `schema`, and optional `description`. A type used both ways has one schema. There is no separate events table or request/response pairing. `schema::validate_description` uses the shared `schema::description_schema()` for structural checks. Registration compiles all declared payload schemas, including outgoing definitions. Only incoming validators are retained. The wire description contains only the original JSON fields. Descriptions are at most 32 KiB and a host registers at most 256 actors. Schema validation establishes representation, not authority.

Each host's `/<host>/_registry` serves its own current records through these messages:

| Message | Direction | Payload |
| --- | --- | --- |
| `registry.list` | incoming | `{}` |
| `registry.actors` | outgoing | `{"actors":[{"id":"...","address":"..."}]}` |
| `registry.describe` | incoming | `{"address":"/host/actor"}` |
| `registry.description` | outgoing | `{"actor":{"id":"...","address":"..."},"description":{...}}` |

Remote queries go to the remote registry. Returned addresses use the requester's aliases. Lookup works while the target actor is busy. The actor accepts `get-state` and `health` with empty object payloads and ordinary `state` and `healthy` responses. Neither view is a checkpoint. Version `aos/0.4` adds trace context and runtime-managed observation. Hosts reject other versions at handshake.

### Registration lifetime

Send these messages to the target host's `_registry` using the local mount alias. The [shared implementation](src/lifetime.rs) uses an exact `target` object containing `address` and `id`. It never selects a successor.

| Message | Meaning |
| --- | --- |
| `registry.lifetime.get` | Read a snapshot for `{target, health?}` without attaching. |
| `registry.lifetime.subscribe` | Read the same snapshot and watch a live registration. Repeating the request replaces that caller's watch on the same reference. |
| `registry.lifetime.snapshot` | Returns `target` and `status` of `registered` or `retired`. A live subscription includes `subscription` and `revision` starting at zero. |
| `registry.lifetime.changed` | The registry sends a full updated snapshot with the same subscription ID and a higher revision to the exact subscriber. Retirement ends observation. |
| `registry.lifetime.unsubscribe` | Release the authenticated caller's watch with `{subscription}`. Repeated release is harmless and returns `registry.lifetime.released`. Subscriber teardown uses a one-way `{all:true}` release. |

A caller needs the registry action and `discover` on the target. With `health: true`, the target's `health` action is also required. A live snapshot then includes `lastReportedHealth`, initially null until the host observes an ordinary health reply. Only status changes between unknown, `ok` and `degraded` are exposed. A status may be stale. Reading a snapshot never initiates a health probe.

Validate the registry sender, target and subscription ID before applying an update. Buffer early callbacks until the initial reply and ignore superseded or older revisions. A newer snapshot supersedes intermediate updates. Disconnected observers can explicitly check the same reference again on its owning instance. Delivery uncertainty carries no evidence of retirement. The [lifetime strategy](../../docs/plans/actor-lifetime.md) explains cleanup and authorization.

## Observation and resource translation

Send `_observe.state`, `_observe.activity`, `_observe.metrics`, `_observe.traces` or `_observe.logs` to the exact registration. The host installs each authorized interest before the application inbox. It responds with `_observed` and asynchronously routes typed `_observation` messages into the observer's normal inbox. Use `_unobserve` with the watch ID to release the authenticated caller's interest. Read the initial state separately after attaching. The [shared implementation](src/observation.rs) owns filtering, sequencing, timing, aggregation and resynchronization.

The [browser router](../../runtime/browser/host.mjs#L34) combines the [trace filters](../../packages/aos/README.md#observe-a-registration) on its current watches to skip constructing events that no observer selected. The host refreshes that local view on controls and after removals. It can conservatively generate an extra event until a removal reaches it. The core applies the full filter, sampling and authorization checks for each watch before delivery.

A watch keeps its original grant dependencies and the policy revision at which access was checked. On a new revision the host rechecks the original grants before releasing updates. Additional guards are checked independently. The native policy listener also wakes idle publishers so losing permission can retire a watch without waiting for another publication. In-flight messages can still arrive. [Accepted delivery and cancellation](../../docs/architecture/authorization.md#accepted-deliveries-and-cancellation) govern work already in progress.

The [browser adapter](../aos-browser/src/lib.rs#L438) accepts each local notification in Rust during the drain. It sends accepted envelope headers and a shared record table to [JavaScript](../../runtime/browser/host.mjs#L1197), which gives each handler its own mutable copy and runs it on the normal actor queue. The host tracks handler start and completion separately. A full inbox affects only that recipient. State observers receive a resync when capacity returns. Mounted observers still need peer translation and acceptance by the receiving host.

The runtime shares one immutable event across matching watches during a drain. [Native](../aos-native/src/wire.rs) and [browser](../../runtime/browser/token-link.mjs) links reuse the encoded state record while preparing each recipient's translated envelope. Watch IDs, sequence numbers, destination references, receipts, capacity and loss remain independent. Host traces and activity with address fields still require per-peer translation.

A `state` reply has `{revision, state, observation}`. The `state` value is the actor's compact JSON object; `observation` reports active state/event feeds and dropped publications separately. `state-changed` contains `{baseRevision, revision, set, remove}`: changed top-level fields (including explicit null values) and removed keys. Apply it only when the current revision matches `baseRevision`. A gap or duplicate requires explicit resynchronization; `StateDelta::apply` leaves the view unchanged on mismatch. Revisions advance for state changes even without listeners. Unchanged fields are omitted. Growing transcripts belong in bounded output append events, not a state field replaced each step.

The native `Context::mutate_state` utility performs a change, computes the delta and publishes under one state lock; `change_state` replaces the compact view through the same path. Activity uses `Context::publish` and does not imply a state mutation. Filesystem and Codex activity includes a phase, descriptive detail, requester, request ID, optional entry and optional structured data. Its source, causal envelope and delivery limitations remain explicit.

Stream references contain one required `name` string, such as `{"name":"/worker/_streams/1"}`. Local files, sockets and OS handles are never portable resource descriptors. The native adapter translates envelope addresses, known registry records/lookups, stream names and filesystem activity requester references at the link boundary. Actor identity, correlation and arbitrary payloads/description schemas are untouched. Binary opening resolves the visible alias back to the connected host's native stream name. See the [native guide](../aos-native/README.md) for framing and limits.
