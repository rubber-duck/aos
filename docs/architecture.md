# AOS — Actor OS

Working system-design brief · September 22, 2026

AOS is an actor runtime for autonomous, multimodal agents. It combines hierarchical messaging, permission-aware communication, inspectable state, detailed audit histories, and suspension/resumption from serialized state. Finite media and live byte streams travel through separate data channels referenced by name in ordinary JSON messages.

This document captures the current design direction. The current implementation direction below records selected platforms and message encoding; remaining recommendations and unresolved guarantees are identified explicitly.

## Current implementation direction

The [Cargo compiler actor](architecture/rust-compiler.md) runs native build/check/test operations with completed output replies. The [Rust LSP factory](architecture/rust-lsp.md) creates project language-server actors with bidirectional protocol forwarding. Both retain responsive inspection and separate observation feeds.

The [Git repository actors](architecture/git.md) expose a host-configured repository factory and serialized per-repository operations through JSON control messages and named result streams.

The [filesystem service and common agent tools](architecture/filesystem-tools.md) extend scoped access with writes and file operations, and bind familiar text-oriented tools directly to filesystem actors while preserving named streams.

The approved [observable Codex actor](architecture/codex-actor.md) adds a subscription-backed review harness and independently subscribable state-delta and activity-event outboxes. It supersedes the MVP's combined outbox and full-state publications while retaining explicit state queries and host-owned descriptions.

The approved [routing and discovery extension](architecture/routing-discovery.md) adds host-local aliases and host-scoped wildcard sends. Actors provide descriptions at initialization and can update host-owned records; discovery uses each host’s registry actor independently of target inboxes. This supersedes the initial actor-inbox `describe` contract.

The accepted [observable filesystem MVP](architecture/filesystem-mvp.md) is the first implementation slice: three application actors across two native processes, common actor inspection and observation messages, ordinary outboxes, named binary streams and a real-process integration scenario. It supersedes the proposed initial sequence below. Browser execution and checkpoints remain later work.

The [runtime platforms and protocol direction](architecture/runtime-platforms.md) records Rust for the shared native/browser host and routing layer, smol for native async execution, and a language-independent protocol specification. On October 23, 2026, the user confirmed JSON messages between actors, with named references to binary streams transferred through separate channels, including finite file contents. The first native slice fixes its message fields and modest in-memory delivery behavior in the [MVP contract](architecture/filesystem-mvp.md); browser runtime integration and broader delivery guarantees remain open. These updates supersede the original brief's undecided host language; its other unresolved contracts remain open.

The [authorization direction](architecture/authorization.md) records a future async service for resolving actor roles by identity. Authorization is outside the MVP, including stubs; future design choices must remain compatible with that model.

## Purpose and core model

AOS is a technical side project exploring how a small runtime can support agents that are understandable, controllable, and composable. An actor can represent an LLM agent, a tool, an audio device, a model connection, an audit collector, or an infrastructure service.

Each host runs a local actor environment. Its intended responsibilities are name resolution, message routing and queueing, authentication, and permission enforcement; authorization implementation is deferred beyond the MVP. Actors can spawn children and communicate asynchronously using hierarchical addresses such as `/assistant/researcher`.

The original execution model uses subprocesses. Browser-hosted nodes are also a desired direction, so the protocol should accommodate different execution backends. Browser actors would use workers or in-process execution rather than OS subprocesses. The exact division of process lifecycle, scheduling, supervision, and persistence responsibilities between host, SDK, and actors is open.

The guiding preference is to implement services through actor interfaces wherever practical. A gateway, attachment service, or audit collector can be an actor. This does not require bulk media to pass through ordinary actor message queues.

The hierarchy provides a namespace and a way to express scoped access. Whether the same hierarchy also determines supervision, cancellation, and child lifetime must be specified separately.

## Messages and named byte streams

The selected direction is **JSON messages with named references to separate binary streams**. Finite file contents and live sources share this reference shape. A reference contains one required name string; it has no attachment, file-handle or socket-handle variants. Raw local filesystem paths are not portable resource descriptors. The [portable protocol reference](../crates/aos-core/README.md) owns implemented envelope fields and schemas.

An illustrative actor payload can contain a stream reference:

```json
{
  "stream": {
    "name": "/audio/_streams/microphone"
  }
}
```

The host supplies sender identity and causal context; actor-provided JSON does not establish authority. JSON Schema describes representation. Future runtime policy will enforce permissions and resource access, following the [authorization direction](architecture/authorization.md); no authorization implementation or placeholders are part of the MVP.

The stream service resolves names and transfers bytes through a separate channel. Native transport endpoints are adapter information, not portable resource identities. A finite source has an explicit end or failure; a socket closing without a terminal record does not establish successful EOF. The filesystem MVP lists scoped relative entry names but serves contents through named streams, never inline/base64 messages or local handles.

For example, an audio-device actor can advertise a named stream and a model actor can open it. Audio then travels through a binary channel while coordination continues through JSON messages. Framing, buffering, copying and model-provider format conversion still exist; separate channels do not imply direct or zero-copy transfer.

Immutable-content storage, retention, caching, live-source fan-out, missed-data behavior and reconnect remain future contracts. The MVP implements single-use finite file streams with bounded transfer buffers and explicit failure. A reference alone does not preserve a live source or bytes produced while a consumer is absent.

## Observation, audit, and resumable state

Every actor should implement standard interfaces for inspection and progress reporting. State-change events should identify their causal inputs so a UI can explain which message or operation led to a change. Observation events are themselves messages and can be consumed by an audit actor or different visualization tools.

The audit goal is detailed historical inspection: what was sent, what the actor reported, what changed, what operations were attempted, and which outcomes were confirmed. Deterministic execution replay and rollback of the external world are not requirements. A distributed timeline should preserve causal relationships and distinguish recorded facts from missing or uncertain outcomes.

Three related facilities need distinct contracts:

- **Inspectable state:** the serializable view an actor exposes to operators and tools.
- **Checkpoint state:** the serialized logical state needed to resume the actor.
- **Audit and progress events:** records describing activity over time, with retention and reliability policies still to be defined.

An actor must support suspension and resumption from serialized state. The proposed implementation model is cooperative suspension: the actor reaches a safe boundary, represents outstanding work in its checkpoint, and releases or records runtime resources as appropriate. Resumption recreates those resources and continues from the saved logical state.

Checkpointing a stream reference does not preserve a live source or the audio produced while the actor was absent. Likewise, restoring a checkpoint does not undo an external effect. The protocol must define how pending messages, in-flight operations, child actors, and resource references relate to a completed suspension.

The host may know that it routed a message without knowing that an actor applied a state change. Audit records should distinguish host-observed events from actor-reported events. Whether audit completeness is guaranteed across crashes—and what happens when the audit service is unavailable—is open.

## Delivery, authority, and federation

Acknowledgment transfers responsibility: once the actor acknowledges a message, the router can stop retrying it. Acknowledgment and successful completion are separate events.

The durability of that acceptance is unresolved. If accepted work must survive a crash, the actor or a supporting SDK/service must durably record responsibility before acknowledgment. If receipt into memory is sufficient, a crash can lose accepted work. Retries before acknowledgment may produce duplicates. No general exactly-once execution or external-effect guarantee has been established.

Authentication and authorization belong at the routing boundary, and actors can additionally check whether a requested operation is permitted. The selected [authorization direction](architecture/authorization.md) uses an async host service to resolve roles by actor identity. Its implementation, including role lookup and permission checks, is outside the MVP. Scoped authority, inheritance or delegation, and user-approved elevation remain future design questions.

Permission to contact an actor, access its descendants, inspect its state, fetch its resources, and invoke particular operations may need distinct scopes. Authority carried in messages must have trusted provenance. Messaging permission also does not itself provide OS-level isolation for actor code.

A gateway actor exposes another host's available actors as a mounted subtree. It handles the remote connection while presenting a normal actor-facing interface. Connection roles do not determine which actor can initiate a conversation. Discovery, disconnect behavior, path resolution, cross-host resource access, and trust between hosts need explicit contracts.

**WebSocket is the leading transport candidate**, including for initial binary streams. Its modest framing overhead and browser support fit the portability goal. Control traffic, real-time media, and bulk transfers should have enough separation to prevent large transfers from monopolizing latency-sensitive queues.

A browser node can open bidirectional WebSocket connections but cannot expose a listening WebSocket server through the standard browser API. It would participate through outbound links to native nodes or relays. Browser lifecycle restrictions also require reconnect and recovery behavior. Transport adapters should leave room for local IPC and other media transports if needed.

## Remaining design questions

Resolve the questions relevant to each implementation step. The authorization model is documented for future compatibility; its detailed mechanisms are not MVP prerequisites.

| Decision | What needs to be established |
| --- | --- |
| Initial execution environments | Native host, browser host, or both in the first milestone; initial language and SDK |
| Host/SDK/actor boundary | Ownership of spawning, supervision, queues, persistence, and resource transfer |
| Delivery guarantees | Meaning of acceptance, retry limits, duplicate handling, and crash durability |
| Lifecycle contract | Safe suspension, pending work, children, cancellation, and checkpoint compatibility |
| Identity and namespace | Actor identity across restarts, path reuse, remote mounts, and naming ownership |
| Authorization and actor trust | Async identity-based role lookup is selected for later implementation; role definitions, trust, delegation, elevation, revocation, and isolation remain open |
| Audit reliability | Required records, permitted gaps, storage failure behavior, and media retention |
| Resource semantics | Finite-content retention; stream buffering, fan-out, deadlines, and reconnection |
| Protocol discovery and evolution | Schema publication, supported operations, versioning, and compatibility |

Automatic placement, transparent migration, replicated hosts, and cluster consensus have not been selected as requirements. Planned suspension and recovery after an unexpected crash should be treated as separate guarantees.

## Proposed first implementation sequence

1. **Specify the minimum contracts.** Define the message envelope, actor lifecycle, acceptance, observation events, and resource descriptors. Review compatibility with the documented future authorization model. Walk through normal delivery, a lost acknowledgment, suspension during work, and a disconnected stream.
2. **Build a local host and inspector.** Demonstrate parent and child actors exchanging messages, publishing state, and producing a causal audit view. Begin with predictable test actors. Authorization is outside this MVP.
3. **Add checkpoints and resource services.** Demonstrate suspension, process recreation, and resumption; send finite file data and connect a live binary stream. Make failure and retention behavior visible in the inspector.
4. **Connect native and browser nodes.** Expose a subtree through a gateway, resolve resources across the connection, and run an audio-device/model example. Measure audio delay and queue growth during concurrent bulk transfer.

This original sequence is a historical proposal. The accepted [filesystem MVP](architecture/filesystem-mvp.md) defines the first native milestone and explicitly excludes checkpoints and durability; later milestones still need review.

Useful initial architecture documents would cover runtime boundaries, the JSON message protocol and schemas, named stream operations, lifecycle and delivery guarantees, authorization, and the audit/inspection model.

## Existing approaches to consult

These are design references, not selected dependencies:

- [XState inspection](https://stately.ai/docs/inspection) and [persistence](https://stately.ai/docs/persistence): actor events, state changes, causal inputs, and saved actor state.
- [Erlang/OTP supervision](https://www.erlang.org/doc/system/sup_princ.html): parent/child lifecycle and restart semantics.
- [NATS authorization](https://docs.nats.io/learn/security/authorization): permissions over hierarchical messaging subjects.
- [Dapr Actors](https://docs.dapr.io/developing-applications/building-blocks/actors/actors-overview/): managed actor identity, lifecycle, and persistent state.
- [Claim-check pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/claim-check): messages referencing separately stored payloads.
- [WebSocket protocol](https://www.rfc-editor.org/rfc/rfc6455.html) and [browser API](https://websockets.spec.whatwg.org/): framing, binary transfer, and browser-facing connection semantics.
