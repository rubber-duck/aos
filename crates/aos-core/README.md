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

`Router::register` requires a description. `Router::update_description` explicitly replaces the record for the same actor identity; removal deletes it. Native actors use `Context::update_description`, which validates the description and each payload schema before updating host records. Invalid updates preserve the previous record. Description storage does not depend on target inbox service. The registry is an ordinary system actor exposing host records; actors do not separately announce themselves to it.

Descriptions require `actorType`, `description`, `protocolVersion: "aos/0.3"` and one `messages` map. Entries have a unique nonempty `directions` array containing `incoming` and/or `outgoing`, a JSON Schema in `schema`, and optional `description`. A type used both ways has one schema. There is no separate events table or request/response pairing. `schema::description_schema()` is the generic schema; `schema::validate_description` provides portable structural checks. Native registration also validates/compiles payload schemas. Descriptions are at most 32 KiB and a host registers at most 256 actors. Schema validation establishes representation, not authority.

Each host's `/<host>/_registry` serves its own current records through these messages:

| Message | Direction | Payload |
| --- | --- | --- |
| `registry.list` | incoming | `{}` |
| `registry.actors` | outgoing | `{"actors":[{"id":"...","address":"..."}]}` |
| `registry.describe` | incoming | `{"address":"/host/actor"}` |
| `registry.description` | outgoing | `{"actor":{"id":"...","address":"..."},"description":{...}}` |

Remote queries go to the remote registry, and returned addresses use the requester's aliases. Lookup works while the target actor is busy. `describe` is no longer an actor-inbox obligation. Every actor instead accepts `get-state`, `health`, `subscribe` and `unsubscribe`, with empty object payloads and ordinary `state`, `healthy`, `subscribed` and `unsubscribed` responses. There is no ping. State and health are actor-owned views, not checkpoints. Version 0.3 adds independent feeds and state deltas to the 0.2 discovery contract; no compatibility negotiation is implemented.

## Observation and resource translation

Query the target directly for state. Subscribe independently through `<target>/_state-changes` or `<target>/_events`, two ordinary outbox actors using the same mechanism. Each first listener subscribes its feed upstream and completion confirms readiness; each last removal unsubscribes its feed upstream. Sources track two feed destinations, not observer membership. Subscriptions do not emit or cache a snapshot. Outbox publications are source-only; forwarding preserves original source identity, message ID and causal references while changing the destination.

A `state` reply has `{revision, state, observation}`. The `state` value is the actor's compact JSON object; `observation` reports active state/event feeds and dropped publications separately. `state-changed` contains `{baseRevision, revision, set, remove}`: changed top-level fields (including explicit null values) and removed keys. Apply it only when the current revision matches `baseRevision`. A gap or duplicate requires explicit resynchronization; `StateDelta::apply` leaves the view unchanged on mismatch. Revisions advance for state changes even without listeners. Unchanged fields are omitted. Growing transcripts belong in bounded output append events, not a state field replaced each step.

The native `Context::mutate_state` utility performs a change, computes the delta and publishes under one state lock; `change_state` replaces the compact view through the same path. Activity uses `Context::publish` and does not imply a state mutation. Filesystem and Codex activity includes a phase, descriptive detail, requester, request ID, optional entry and optional structured data. Its source, causal envelope and delivery limitations remain explicit.

Stream references contain one required `name` string, such as `{"name":"/worker/_streams/1"}`. Local files, sockets and OS handles are never portable resource descriptors. The native adapter translates envelope addresses, known registry records/lookups, stream names and filesystem activity requester references at the link boundary. Actor identity, correlation and arbitrary payloads/description schemas are untouched. Binary opening resolves the visible alias back to the connected host's native stream name. See the [native guide](../aos-native/README.md) for framing and limits.
