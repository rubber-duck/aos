# Portable actor core

`aos-core` owns JSON protocol types, host-scoped selection, alias maps, host-owned actor records, source feeds, observer membership and description schemas. It contains no OS I/O, timers or executor. `npm run check:wasm` checks compilation for `wasm32-unknown-unknown`; it does not execute a browser runtime. See the accepted [routing/discovery contract](../../docs/architecture/routing-discovery.md) and [filesystem MVP](../../docs/architecture/filesystem-mvp.md).

## Envelope and identity

An envelope has `id`, `from: {id, address}`, `to`, `correlation`, nullable `causation`, nullable `reply_to`, and `message: {type, payload}`. `id` identifies the message; `correlation` groups an operation; `causation` identifies its input. A response's `reply_to` identifies the original message. Hosts stamp sender identity from registered actor contexts. Native peers exchange their namespace, process instance and chosen mount alias during connection setup; ingress must belong to that connected host instance. Identity is distinct from an alias/address and is not a role or authorization claim. The current loopback link is trusted and unauthenticated.

## Host prefixes, aliases and recipient selection

Addresses require a literal host segment followed by one or more actor segments, with at most 512 bytes overall. Literal segments contain ASCII alphanumerics, hyphens or underscores. Empty, trailing and dot segments are invalid. Application registration rejects segments starting `_`; built-in actors use reserved names. Each host owns its local names and mounts peers under collision-free local aliases. For example, two hosts named `/shared` can expose the other as `/worker` and `/shared-2`, keeping identities unchanged.

`Pattern::parse` accepts exact addresses, `*` for one entire level and `**` for zero or more levels. `/worker/jobs/*`, `/worker/jobs/**` and `/worker/**` are valid. Wildcards in the host segment, a missing host, partial-segment globs and a bare host are rejected. `Router::select` resolves the literal host first. Local patterns select from the current registered actors; remote patterns are forwarded unchanged in structure and expanded by the owning host. There is no remote membership snapshot or cross-host wildcard expansion. Matching includes registered system actors. An unmatched local pattern has an empty recipient set; an unknown exact actor is an error.

Native `Context::send` enqueues/forwards and returns without gathering replies or waiting for completion. One send snapshots its local selection; later sends see new registration/removal. Per-recipient mailbox failures can produce partial delivery and are not rolled back. Replies to ordinary sends are ordinary inbox messages. The separate `Context::request`/`call` convenience layer requires an exact actor and awaits one correlated response; it rejects patterns. Host-observed delivery remains distinct from actor-reported outcome.

## Host-owned descriptions and registry

`Router::register` requires a description. `Router::update_description` explicitly replaces the record for the same actor identity; removal deletes it. Native actors use `Context::update_description`, which validates the description and each payload schema before updating host records. Invalid updates preserve the previous record. Description storage does not depend on target inbox service. The registry is an ordinary system actor exposing host records; actors do not separately announce themselves to it.

Descriptions require `actorType`, `description`, `protocolVersion: "aos/0.2"` and one `messages` map. Entries have a unique nonempty `directions` array containing `incoming` and/or `outgoing`, a JSON Schema in `schema`, and optional `description`. A type used both ways has one schema. There is no separate events table or request/response pairing. `schema::description_schema()` is the generic schema; `schema::validate_description` provides portable structural checks. Native registration also validates/compiles payload schemas. Descriptions are at most 32 KiB and a host registers at most 256 actors. Schema validation establishes representation, not authority.

Each host's `/<host>/_registry` serves its own current records through these messages:

| Message | Direction | Payload |
| --- | --- | --- |
| `registry.list` | incoming | `{}` |
| `registry.actors` | outgoing | `{"actors":[{"id":"...","address":"..."}]}` |
| `registry.describe` | incoming | `{"address":"/host/actor"}` |
| `registry.description` | outgoing | `{"actor":{"id":"...","address":"..."},"description":{...}}` |

Remote queries go to the remote registry, and returned addresses use the requester's aliases. Lookup works while the target actor is busy. `describe` is no longer an actor-inbox obligation. Every actor instead accepts `get-state`, `health`, `subscribe` and `unsubscribe`, with empty object payloads and ordinary `state`, `healthy`, `subscribed` and `unsubscribed` responses. There is no ping. State and health are actor-owned views, not checkpoints. Version 0.2 intentionally changes the initial 0.1 handshake and description-discovery contract; no compatibility negotiation is implemented.

## Observation and resource translation

Query the target directly for state. Subscribe through `<target>/_outbox`, an ordinary actor. The first listener subscribes upstream and completion confirms readiness; the last removal unsubscribes upstream. Sources track one feed. Subscriptions do not emit or cache a snapshot. Outbox publications are source-only; forwarding preserves original source identity, message ID and causal references while changing the destination.

Stream references contain one required `name` string, such as `{"name":"/worker/_streams/1"}`. Local files, sockets and OS handles are never portable resource descriptors. The native adapter translates envelope addresses, known registry records/lookups, stream names and filesystem activity requester references at the link boundary. Actor identity, correlation and arbitrary payloads/description schemas are untouched. Binary opening resolves the visible alias back to the connected host's native stream name. See the [native guide](../aos-native/README.md) for framing and limits.
