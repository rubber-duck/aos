# Observable filesystem MVP

Accepted October 23, 2026. This is the first implementation slice of the [architecture](../architecture.md), superseding earlier proposed browser/checkpoint milestone boundaries. This is a historical milestone; the subsequent [authorization implementation](authorization.md) supersedes its original permission-free boundary.

## Participants and boundaries

Two native host processes run on one machine. The source host owns `/source/filesystem`, configured with one local folder. The client host owns `/client/reader` and `/client/observer`. The observer subscribes before the reader lists entries, selects a file and consumes its named byte stream. The stream service has an ordinary actor address. Rust protocol, name resolution and observation logic live in portable `aos-core`; smol, filesystem access, sockets and process orchestration live in the native adapter. The core must compile for WebAssembly; browser execution is outside this slice.

Host-owned hierarchical names are absolute slash-separated paths. Segments beginning `_` are reserved for system actors. Actor identity is distinct from address; the host supplies sender identity. The local demo explicitly bootstraps its trusted loopback peer; peer authentication is not implemented. Names, identities and streams last for one process lifetime; this establishes no restart identity, reclamation, supervision or migration contract.

## Actor protocol and observation

The [Codex actor extension](codex-actor.md) introduced separate activity and revisioned state changes. The [runtime observation contract](../plans/runtime-observation.md) now places both on the source registration.

The later accepted [routing and discovery extension](routing-discovery.md) replaces actor-inbox `describe` with host-owned registry lookup. Every actor implements `get-state` and `health`; descriptions are required at registration and can be updated through the host interface. There is no separate ping. State and health are actor-owned JSON views, not checkpoints. State and health queries go directly to the target actor; description lookup uses the host registry. A description requires `actorType`, `description`, `protocolVersion` and one `messages` map. Each entry declares a nonempty unique `directions` list of `incoming` and/or `outgoing`, a JSON Schema payload definition, and optional description. Responses, state changes and activity are ordinary outgoing messages in that same map. There are no separate event tables, request/response pairs, or special outbox fields in this description format.

The host handles `_observe.state` and `_observe.activity` directly. The observer retains independent watch IDs and receives `_observation` messages. Release a watch by sending `_unobserve` to its exact source. Delivery preserves the causal source. Queue policy belongs to the runtime.

The observer displays filesystem list requested/completed and stream requested/reference available/opened/source finished/failed activity, with requester and correlation/causation. Activity is published even if inspectable state does not change. Source finished means the producer reached EOF and sent the end record, not that the reader consumed or persisted the bytes. The reader and scenario verify actual consumption separately.

## Streams and native transport

A binary reference is exactly an object containing a required `name` string, for example `{"name":"/source/_streams/1"}`. Finite file contents are byte streams with explicit end/failure. No attachment variants, OS handles or raw local paths are portable resource descriptors. Filesystem entry names are relative names within the configured folder; the stream service resolves published names. JSON control messages never carry inline or base64 file data.

Native hosts use a WebSocket control connection and separate WebSocket binary connections. The stream service resolves a name to the native transport endpoint; the endpoint is adapter information, not the portable resource reference. File access remains under the source folder, including traversal and symlink containment. A stream name represents one finite read, with bounded transfer buffers and explicit terminal records. Socket close without an end record is failure, never successful EOF. No retention, replay, live-source preservation or reconnect guarantee is implied.

## Modest delivery contract

The native slice uses bounded in-memory mailboxes, bounded control frames, request deadlines and no automatic retries. Enqueueing is host-observed delivery, while an actor response reports an actor outcome. A timeout or disconnected link leaves the outcome uncertain. Dropped observations appear in runtime metrics; observation is best effort and not crash durable. Causal IDs survive forwarding. No exactly-once effects, rollback, durable acceptance, deterministic replay or OS isolation is claimed. The maintained real-process scenarios establish only the implemented local topology and documented failure boundaries.

Concrete envelope fields, schemas, queue limits, transfer framing and runnable commands are maintained beside the implementation in [the protocol reference](../../crates/aos-core/README.md) and [native runtime guide](../../crates/aos-native/README.md).
