# AOS — Actor OS

Working system-design brief · September 22, 2026

[Interactive architecture guide](architecture.html) · [Actor explorer](actor-explorer.html)

AOS is an actor runtime for autonomous, multimodal agents. It combines hierarchical messaging, permission-aware communication, inspectable state, detailed audit histories, and suspension/resumption from serialized state. Finite media and live byte streams travel through separate data channels referenced by name in ordinary JSON messages.

This document captures the current design direction. The current implementation direction below records selected platforms and message encoding; remaining recommendations and unresolved guarantees are identified explicitly.

## Current implementation direction

The [knowledge graph actor](architecture/knowledge-graph.md) embeds Grafeo for scoped embedding search, traversal, watches and read-only snapshot replicas. The native host owns delivery and checks live export grants throughout a snapshot transfer.

The accepted [IPP world integration](architecture/ipp-worlds.md) adds optional registry-pinned UI packages, retained world sessions, desktop-owned attachment and explicit reload. A browser AOS adapter runs the shared Rust router and authorization core in WASM and isolated JavaScript actors in workers, mounting a native host over the existing protocol. The integration guide distinguishes supported operations and trusted development links from broader federation and browser service parity.

Chat uses [scoped capability search and a conversation inbox](plans/scoped-agent-discovery.md). Reuse known identities and revisions. Search one authorized host, catalog or prompting Shell at a time. The owner filters results and authority is checked again on use. A pinned Chat send returns dispatch acceptance. Direct replies, requested events and optional sender-side deadline reminders are separate inputs. An admitted input wakes an idle conversation. Receiver-selected urgency may interrupt a supported provider, otherwise inputs wait for the next turn boundary. A reminder neither cancels work nor excludes a later reply. These queues and timers are local to the live actor.

The [semantic view](architecture/semantic-view.md) lets a permitted assistant read the screen as text and highlight elements through the Shell. A separate permission lets Chat request a protected screenshot of the prompting Shell. Applications describe themselves with a [shared vocabulary](../packages/semantic-vocabulary/README.md), and graphs read as Mermaid. The Shell implements reading, highlighting and moving the view, and shows when an assistant reads. Chat agents and the voice assistant present things to the user on a [Stage](architecture/stage.md), an actor whose elements several agents can change at the same time without overwriting each other, and which tells them what the user does. Operating applications this way remains a proposal. The Shell runs in a browser and, as a first version, in a [native client](architecture/semantic-view.md#the-native-client). The [base Shell](architecture/shell.md) lists agents with their windows and gathers what waits for the user. One message line for all agents is proposed. One [visual language](architecture/visual-language.md) says what color, height, light and motion mean in all of them.

The [code editor](architecture/code-editor.md) lets the user and their agents review and edit one project together. Its session is an actor on the server that owns the open texts, the review and where everybody is, and a window in the World shows it. It is built, and its decisions wait for review. A [proposal](architecture/code-surface.md) shows code as connected sections instead of files, and has a prototype.

The [shared agent runtime](../packages/agent-runtime/README.md) runs native Codex app-server, Claude Code streaming JSON, Antigravity streaming JSON and Muse Session Protocol sessions. AOS owns reply attribution, priority, waiting and review completion across provider turns. Each text agent can opt into [voice](architecture/media-voice.md) over the existing Codex realtime and WebRTC transport. The separate voice coordinator remains available.

The accepted [process isolation contract](architecture/os-services.md) puts portable sandbox policies in host-owned `os/process` profiles. The Linux backend enforces required profiles for Codex, Claude and the [Antigravity and Muse Code CLI actors](../packages/agent-runtime/README.md); unsupported platforms fail closed. Actor tool permissions and OS containment remain separate boundaries.

The accepted [OS service consolidation](architecture/os-services.md) replaces dedicated Cargo, Git and storage system actors with generic process and filesystem facilities. Processes expose stdin/stdout/stderr as named byte streams; TypeScript helpers own protocol framing. The filesystem provides standardized temporary space, while the earlier durable managed-state requirement remains. The native implementation now uses this boundary; dedicated Cargo, Git and record-storage services have been removed.

The accepted [actor package and compiler direction](architecture/packages.md) introduces an AOS-owned `_packages` service with versioned manifests, dependency resolution and affected downstream rebuilds. Minor releases must pass the affected downstream build gate before publication. The registry can also [keep a package's source in a local git repository](architecture/package-sharing.md). Sharing it on GitHub from AOS is accepted and not built yet. Running actors keep their code and dependency versions until they choose to restart through a lifecycle event. Start with the official TypeScript 6 JavaScript compiler and transition to TypeScript 7.x when its official WASM integration is ready and validated. The first implementation supplies embedded V8 actors, the shared `@aos` SDK, separate process/filesystem services and TypeScript Codex/LSP packages. See the [package guide](../packages/README.md).

Cargo and Git run through configured profiles on the [generic process service](architecture/os-services.md). The retained [native Rust LSP factory](architecture/rust-lsp.md) provides regression coverage; TypeScript Rust project actors use raw process streams with package-level framing and expose rust-analyzer-specific semantic messages alongside raw LSP access. The optional native [Rust](../packages/rust/README.md), [Python](../packages/python/README.md) and [TypeScript](../packages/typescript/README.md) project packages share lifecycle and result conventions while binding directly to their own servers.

The [filesystem service and common agent tools](architecture/filesystem-tools.md) extend scoped access with writes and file operations, and bind familiar text-oriented tools directly to filesystem actors while preserving named streams.

The planned [workspace manager](architecture/rust-lsp.md#workspace-manager) catalogs approved repository sources and starts workspace actors on demand. Each workspace represents one checkout of one repository. A single scoped read grant covers files and semantic queries there. Builds, tests, program runs and debugging have separate authority. The planned [agent tools and skills](architecture/agent-skills.md) let actors expose typed calls and suggest optional, independently published guides. Hosted Chat currently supports [read-only project inspection](architecture/authorization.md#read-only-development-from-chat).

The [runtime observation contract](plans/runtime-observation.md) supersedes the [Codex actor](architecture/codex-actor.md) outboxes. Both hosts own observation per registration, including the router. Applications retain ownership of domain history and visibility.

The approved [routing and discovery extension](architecture/routing-discovery.md) adds host-local aliases and host-scoped wildcard sends. Actors provide descriptions at initialization and can update host-owned records; discovery uses each host’s registry actor independently of target inboxes. This supersedes the initial actor-inbox `describe` contract.

The planned [host protocol negotiation](architecture/routing-discovery.md#host-protocol-compatibility) selects a shared version and contract fingerprint for communication, identity, authorization, routing and discovery. Ordinary service actors advertise their own capabilities independently. Hosts may run different platform builds.

The accepted [observable filesystem MVP](architecture/filesystem-mvp.md) is the first implementation slice: three application actors across two native processes, common actor inspection and observation messages, runtime observation, named binary streams and a real-process integration scenario. It supersedes the proposed initial sequence below. Browser execution and managed-state persistence were outside that initial slice and are now covered by the package and IPP integration contracts; general crash recovery remains open.

The [runtime platforms and protocol direction](architecture/runtime-platforms.md) records Rust for the shared native/browser host and routing layer, smol for native async execution, and a language-independent protocol specification. On October 23, 2026, the user confirmed JSON messages between actors, with named references to binary streams transferred through separate channels, including finite file contents. The first native slice fixes its message fields and modest in-memory delivery behavior in the [MVP contract](architecture/filesystem-mvp.md); browser integration now follows the [IPP world contract](architecture/ipp-worlds.md), while broader delivery guarantees remain open. These updates supersede the original brief's undecided host language; its other unresolved contracts remain open.

The accepted [authorization direction](architecture/authorization.md) separates actor/host action declarations from authorization-owned roles, role-to-action mappings and scoped assignments. The host provides authorization primitives through `@aos`. The [durable identity design](architecture/authorization.md#durable-grants) assigns a role to an `ActorId` within a scope identified by `ResourceId`. An optional `ActorRef` constraint limits a grant to one execution and always prevents onward delegation. Routers currently exchange destination-issued authorization JWTs. The accepted [gateway design](architecture/authorization.md#local-authorization-on-gateway-links) keeps authorization credentials local to each host. Action contracts evolve separately from live policy revisions.

## Purpose and core model

AOS is a technical side project exploring how a small runtime can support agents that are understandable, controllable, and composable. An actor can represent an LLM agent, a tool, an audio device, a model connection, an audit collector, or an infrastructure service.

Each host runs a local actor environment. Its intended responsibilities are name resolution, message routing and queueing, authentication, and permission enforcement; authorization follows the accepted action/role boundary. Actors can spawn children and communicate asynchronously using hierarchical addresses such as `/assistant/researcher`.

The original execution model used subprocesses. The host now also supports plain JavaScript in embedded V8 isolates, with actor code authored as TypeScript packages. Rust actors own OS access; TypeScript Codex and LSP actors communicate with separate native process actors. The browser host uses the shared Rust routing/authorization core, isolated actor workers and host-owned IndexedDB state. Generalized subprocess SDKs, complete platform service parity, supervision and crash recovery remain open.

The guiding preference is to implement services through actor interfaces wherever practical. A gateway, attachment service, or audit collector can be an actor. This does not require bulk media to pass through ordinary actor message queues.

The hierarchy provides a namespace and a way to express scoped access. Whether the same hierarchy also determines supervision, cancellation, and child lifetime must be specified separately.

The accepted [media and voice contract](architecture/media-voice.md) extends named byte streams with bounded data channels and timed audio tracks, native in-memory/WebRTC backends, `os/audio` devices and a TypeScript voice coordinator observing and delegating to Codex and Claude.

### Jobs as child actors

To start a job, the receiving actor spawns a child for that unit of work. The child has its own address and declares the messages it accepts. For example, a reviewer can spawn one child per repository review and return its address. One authorized client can observe that review while another sends it a message to narrow the review to a particular file. A different kind of job defines the operations that make sense for it.

This pattern uses ordinary actor discovery, messaging, inspection and permissions. AOS leaves the job protocol to the actor author. Clients need permission for each protected operation, including the client that initiated the job. Namespace placement alone determines neither supervision nor cancellation. The optional [agent work helper](architecture/agent-work.md) is available to actors that want to publish progress summaries.

An application can dedicate a child actor to one task. A [grant to the child](architecture/authorization.md#durable-grants) can survive an authorized restart, or the issuer can constrain it to the child’s current execution. Applications choose when to end a task, stop an execution, retire an identity or revoke a grant. Task completion and parent retirement do not implicitly revoke grants to other actors.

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

The host supplies sender identity and causal context; actor-provided JSON does not establish authority. JSON Schema describes representation. The host enforces declared actor actions, scoped resource checks and live role policy through the [authorization direction](architecture/authorization.md).

The stream service resolves names and transfers bytes through a separate channel. Native transport endpoints are adapter information, not portable resource identities. A finite source has an explicit end or failure; a socket closing without a terminal record does not establish successful EOF. The filesystem MVP lists scoped relative entry names but serves contents through named streams, never inline/base64 messages or local handles.

For example, an audio-device actor can advertise a named stream and a model actor can open it. Audio then travels through a binary channel while coordination continues through JSON messages. Framing, buffering, copying and model-provider format conversion still exist; separate channels do not imply direct or zero-copy transfer.

Immutable-content storage, retention, caching and automatic reconnect remain future contracts. The [media contract](architecture/media-voice.md) defines bounded loss, explicit connections and live audio behavior. The runtime implements single-use finite file streams and bounded ongoing process stdin/stdout/stderr streams, with explicit EOF and failure. A reference alone does not preserve a live source or bytes produced while a consumer is absent.

### Named resource groups

**Accepted direction, pending implementation.** A message still targets an actor. It can also identify the resources the operation will use in an optional envelope field `resources?: Record<string, ResourceRef[]>` alongside `message`. Each name identifies a group. Even a single destination is a one-element array. The existing [`ResourceRef`](../packages/aos/index.ts) identifies a resource in one host’s policy. It grants no access. The [current envelope](../crates/aos-core/src/protocol.rs) has no such field.

The target’s registered protocol declares each input group’s name, resource type, cardinality and required action. For example, a copy can require `read` on each member of `sources` and `write` on the single member of `destination`. The caller supplies references. The host resolves them and checks the actor operation and every required resource action before accepting the message. An operation that declares no groups keeps its existing checks. A required group cannot be omitted. The handler uses the resolved resources in the accepted envelope. A payload cannot substitute another target.

[Routing](architecture/routing-discovery.md#routing-named-resource-groups) maps these references between local proxies and the owner’s resources. A reply can expose resources through declared result groups. Actor references, [authenticated causes](#authenticated-message-references) and named binary streams keep their own semantics. See [copying two files across hosts](plans/delegation.md#copying-two-files-across-hosts).

### Authenticated message references

**Today** the host sets the sender and correlation ID on a new message. For a message sent from a handler, `causation` identifies the incoming message. That ID lets a recipient trace the relationship. It cannot retrieve or authenticate the earlier contents.

**Accepted direction, pending implementation.** An actor can reference a message it received when composing a new `send` or `call`. With `{ cause: message }`, the host sets `causation` to that message’s ID. The authorized receiver gets a read-only `ctx.cause` with the original ID, sender and recipient executions, message type, resolved resource groups and payload. The actor can enrich the payload, change the operation or initiate several distinct operations from one message. Each has its own ID, sender, authorization and reply handling. Omitting the reference keeps ordinary tracing without disclosing the earlier message.

The host resolves the reference from a live delivery to the actor execution making the new call or send, including a delivery retained for background work. It uses the original accepted contents even if the actor edited its local copy. At acceptance the host records the disclosure rules of the versioned protocol addressed by the sender. These identify each allowed local destination and operation. Updating the recipient’s description cannot widen disclosure of an earlier delivery. The host denies disclosure by default. For example, the Coordinator can reference `access.request` only to local `_auth` for `approval.resolve` and `access.decide` only there for `approval.commit`. Reject an invalid, released or unauthorized reference before accepting the new message. Keep the bounded snapshot available through that new delivery’s lifetime even if the intermediary finishes first. A copied envelope, trace ID or restored checkpoint cannot recreate a reference.

The host attests to the original delivery. The intermediary chooses which message to reference. The recipient must decide whether its contents justify the new operation. The reference conveys no caller permissions, credentials, earlier causal chain or [cancellation dependency](architecture/cancellation.md). It stays on the local host. Across a gateway, causal IDs support tracing and the receiving host authenticates its own gateway. See [the Coordinator submitting an authorizer’s decision](plans/delegation.md#submitting-an-authenticated-decision).

## Observation, audit, and resumable state

Design the owning actor’s protocol first. Creation allocates an actor. A viewer that creates, opens or reconnects to an actor follows the same observation path. Keep commands separate from observation so attaching a viewer never repeats a command. Prefer push subscriptions with resumable cursors for observable state. Document why any polling fallback is necessary, how often it runs and when it stops.

Keep the subscriber’s [full actor reference](architecture/routing-discovery.md) for callbacks, whether local or mounted. An `ActorGone` delivery error retires that subscription. A replacement at the same address must subscribe explicitly. The [actor lifetime interface](architecture/routing-discovery.md#actor-lifetime-subscriptions) lets an authorized observer query or watch one exact registration through `_registry` without sending work to the actor.

The host intercepts authorized `_observe.{state,activity,metrics,traces,logs}` and `_unobserve` controls on exact registrations before application enqueue. It publishes typed `_observation` data asynchronously to ordinary mailboxes. Observe state before reading a snapshot, apply consecutive revisions and resynchronize on gaps. Diagnostics are best effort. Host measurements, actor reports and optional watchdog assessments have separate provenance. Chat can maintain its own resumable cursor. Shell owns screen access and reader indication.

The accepted [agent work-view contract](architecture/agent-work.md) adds a shared `@aos` helper for compact current work and persisted per-task summaries. Codex and Claude publish those updates through the existing state-delta and activity feeds. Work history survives subsequent tasks and chosen restarts; unfinished work is marked interrupted rather than implicitly resumed.

Every actor should implement standard interfaces for inspection and progress reporting. State-change events should identify their causal inputs so a UI can explain which message or operation led to a change. Observation events are themselves messages and can be consumed by an audit actor or different visualization tools.

The audit goal is detailed historical inspection: what was sent, what the actor reported, what changed, what operations were attempted, and which outcomes were confirmed. Deterministic execution replay and rollback of the external world are not requirements. A distributed timeline should preserve causal relationships and distinguish recorded facts from missing or uncertain outcomes.

Three related facilities need distinct contracts:

- **Inspectable state:** the serializable view an actor exposes to operators and tools.
- **Checkpoint state:** the serialized logical state needed to resume the actor.
- **Audit and progress events:** records describing activity over time, with retention and reliability policies still to be defined.

The accepted [`@aos` framework direction](architecture/packages.md#framework-state-and-observation) puts actor helpers in the top-level package, with defaults for persisting managed state across restarts and automatically publishing changes to its exposed view through the existing state-delta protocol. Full inspection queries and the separate activity-event feed remain available. The native implementation saves versioned records through ordinary persistent filesystem operations, restores them on chosen restart and requires explicit migration across state-schema versions. Mailbox contents remain transient. [External text agent sessions](architecture/agent-work.md) use provider-native storage and separate session identifiers.

An actor must support suspension and resumption from serialized state. The proposed implementation model is cooperative suspension: the actor reaches a safe boundary, represents outstanding work in its checkpoint, and releases or records runtime resources as appropriate. Resumption recreates those resources and continues from the saved logical state.

Checkpointing a stream reference does not preserve a live source or the audio produced while the actor was absent. Likewise, restoring a checkpoint does not undo an external effect. The protocol must define how pending messages, in-flight operations, child actors, and resource references relate to a completed suspension.

The host may know that it routed a message without knowing that an actor applied a state change. Audit records should distinguish host-observed events from actor-reported events. Whether audit completeness is guaranteed across crashes—and what happens when the audit service is unavailable—is open.

## Delivery, authority, and federation

The host authorizes each delivery once at acceptance and retains its message and resolved context through processing and completion. Acceptance and completion are separate events. Explicit revocation can remove queued work and request cancellation of running handlers; see the [delivery and cancellation contract](architecture/authorization.md#accepted-deliveries-and-cancellation). The current runtime does not automatically retry messages.

The durability of that acceptance is unresolved. If accepted work must survive a crash, the actor or a supporting SDK/service must durably record responsibility before acknowledgment. If receipt into memory is sufficient, a crash can lose accepted work. Retries before acknowledgment may produce duplicates. No general exactly-once execution or external-effect guarantee has been established.

**Hosts are the [cross-host trust boundary](architecture/authorization.md#cross-host-delegation).** Each host represents its peer with a [local gateway actor](architecture/routing-discovery.md#local-gateway-actors). Grants to that actor determine what the peer can do here. The originating gateway exposes a [local proxy resource](architecture/routing-discovery.md#proxy-resources) for each independently protected remote object. Ordinary local grants on those proxies determine which callers can use each project, session or stream. `_auth` has no concept of a remote host.

Under the gateway design, production links must authenticate the peer and protect the integrity and confidentiality of control traffic and separate data channels. [Ephemeral browser hosts](architecture/routing-discovery.md#browser-gateways) may share a login while retaining separate gateways. Routing binds the connection to the gateway and translates mounted addresses. Discovery exposes permitted resources and actions under the mount. A remote actor reference identifies a route and records whom the peer says acted. The gateway is the local caller for authorization at the destination. Either end can initiate a conversation.

**Implementation status.** Native and browser hosts currently mount peers in the router and support grants to exact remote actor registrations. Durable identities, optional execution constraints and the gateway model are accepted directions awaiting implementation. The [delegation plan](plans/delegation.md) traces a project read, approval and an independent worker on a third host.

**WebSocket is the leading transport candidate**, including for initial binary streams. Its modest framing overhead and browser support fit the portability goal. Control traffic, real-time media, and bulk transfers should have enough separation to prevent large transfers from monopolizing latency-sensitive queues.

A browser node can open bidirectional WebSocket connections but cannot expose a listening WebSocket server through the standard browser API. It would participate through outbound links to native nodes or relays. Browser lifecycle restrictions also require reconnect and recovery behavior. Transport adapters should leave room for local IPC and other media transports if needed.

Today AOS Web supports operator review through Access Control. The issuing host [records which approval produced each use grant](architecture/authorization.md#approval-provenance-and-revocation). An operator can stop future decisions and [withdraw selected grants](../apps/ipp/ACCESS.md#stop-approvals-or-withdraw-access) independently.

The planned [Administrator role](architecture/authorization.md#administrative-permissions) combines individually grantable permissions. The host checks update permission on the specific actor before replacing its code under its existing identity. The replacement can exercise that identity’s durable grants. Access Control tags this permission High by default. The design allows an OS operator to restore lost administrative access through [host-local setup](architecture/authorization.md#administration-and-recovery).

The accepted [peer enrollment design](architecture/routing-discovery.md#peer-enrollment-and-removal) uses a one-time code on [headless hosts](plans/delegation.md#headless-pairing) and [phones](plans/delegation.md#connecting-a-new-host-with-a-trusted-passkey). The code selects a pending request for an authorized operator to confirm. Routing requires effective connection authority throughout the session. A dropped link leaves enrollment intact. **Forget** withdraws the connection grant and permanently retires the local gateway. Pairing again starts with a fresh identity.

Native and browser hosts now [pin role revisions](architecture/authorization.md#pinned-role-revisions) on runtime assignments. Launch and approval carry the reviewed revision through issuance. An explicit migration can preserve or narrow one branch in place. Review affected assignments and descendants before invalidating a revision. Expansion needs a [new grant ID](plans/delegation.md#automatic-upgrade-or-reacquisition). The wider design extends pins to durable grants and general approval authority. An optional [deadline](architecture/authorization.md#grant-deadlines) limits a grant and its delegated descendants. The issuer retains [approval outcomes](architecture/authorization.md#recovering-an-approval-outcome) so an interrupted decision cannot create duplicate grants. Durable policy, grant deadlines and outcome recovery await implementation.

The accepted [Access Control design](architecture/authorization.md#administrator-and-coordinator) separates administration and request handling inside one application. The **Administrator** verifies operator intent and delegates bounded approval grants through local `_auth`. The **Coordinator** references the original request when asking `_auth` to resolve its effects. It routes offers to eligible authorizers and references the original decision at commitment. `_auth` authenticates each delivery independently and matches both to one request revision. It holds no approval or administrative authority. The [phone approval diagram](architecture/authorization.md#project-access-by-passkey) shows these actors handling setup and a project request.

Each authorizer evaluates its own inputs. In the proposed flow, an [automatic authorizer](architecture/authorization.md#automatic-authorizers) can decide for an eligible actor it launched. An authorizer may approve access for itself if its grant covers that recipient and the requested effects. The first valid decision wins even during a human prompt. To authorize an assignment through a gateway on another host, that gateway needs explicit approval authority there.

Each host’s Access Control application can tag permissions [Low, Medium or High](architecture/authorization.md#per-host-approval-tiers) to help operators configure approval grants. Operators can override the suggestions. Editing a tag changes no authority. `_auth` knows nothing about tiers and evaluates ordinary grants. For example, a development server can grant pairing approval to a trusted GUI while a production server reserves it for a [trusted passkey](plans/delegation.md#connecting-a-new-host-with-a-trusted-passkey). The peer needs separate grants to use resources.

The proposed [WebAuthn authorizer](architecture/authorization.md#webauthn-authorizer) supports YubiKeys and mobile passkeys. A user can [review an assistant’s project request on a phone](plans/delegation.md#approving-project-access-from-a-phone) directly with the server, even after the laptop disconnects. The actor split, scoped authorizers, permission tags and approval of new peer enrollments remain unimplemented. See the [authorization review](authorization.md) for deployment assumptions.

### Hosts, users and login sessions

The [session design sketch](architecture/host-sessions.md) proposes a system actor for each running AOS host, a durable local actor representing a user and a temporary actor for each login. A host can run as an application. It can maintain authorized peer connections without an interactive login. Apps and agents need explicit grants. Signing out ends interactive access while separately authorized work can continue on a running host.

### Browser sessions and shared server work

Accepted November 22, 2026. The primary web deployment is a thin client. The host serves the static application and provides login. A browser session can run local actors and delegate work to server actors. Standalone browser builds remain useful for demos. This is the deployment direction. Each tab runs a distinct host. In the [browser gateway design](architecture/routing-discovery.md#browser-gateways), a durable server actor for an account and workspace delegates access to each authenticated tab’s gateway execution. Each tab keeps its own routes and private streams. Login and session-resumption mechanisms remain open.

Delegated server work continues by default when a browser disconnects. On reconnect, the client can resume observing and interacting with existing server work under its current permissions. Other authorized clients can inspect or edit the same work concurrently. Starting an operation confers no exclusive control. The actor handling an edit determines its concurrency behavior and can return a conflict to the sender. A client can explicitly tie selected work or resources to its connection, such as its own outbound media stream. The [cancellation contract](architecture/cancellation.md#cross-host-propagation) scopes cleanup to that connection.

After a persistent server restarts, clients reauthenticate and the server rebuilds their effective permissions from current policy for their persistent identities. The [host identity contract](architecture/routing-discovery.md#host-identity-and-durability) distinguishes this from recovery of actor execution.

## Remaining design questions

Resolve the questions relevant to each implementation step. Authorization implementation follows the accepted model; resolve remaining identity, delegation and transport details against the affected boundaries.

| Decision | What needs to be established |
| --- | --- |
| Actor execution environments | Rust native/WASM routing with V8 and isolated browser-worker actors; browser service parity and a general subprocess SDK remain open |
| Host/SDK/actor boundary | `@aos` provides managed-state persistence and observation defaults; detailed storage, lifecycle, supervision, queue and resource responsibilities remain open |
| Package resolution and publication | [Initial package/compiler, manifest/resolver, publication gate and chosen pinned restart](architecture/packages.md) are implemented; retention, distributed package transfer and work handoff remain open |
| Delivery guarantees | Meaning of acceptance, retry limits, duplicate handling, and crash durability |
| Lifecycle contract | Safe suspension, pending work, children, cancellation, and checkpoint compatibility |
| Identity and namespace | Storage and recovery of [durable identities](architecture/routing-discovery.md#actor-and-resource-identities), authorization of software updates, migration of existing assignments and naming ownership |
| Authorization and actor trust | Native and browser hosts implement scoped RBAC, delegation to actor registrations, router-managed JWTs, peer key proofs and tracked revocation. Local gateway actors for cross-host access, scoped authorizers and trusted voice confirmation need implementation. External identity enrollment, durable policy storage, other OS sandbox backends and general untrusted actor isolation remain open |
| Audit reliability | Required records, permitted gaps, storage failure behavior, and media retention |
| Resource semantics | Finite-content retention; stream buffering, fan-out, deadlines, and reconnection |
| Protocol discovery and evolution | Canonical contract representation, handshake transition, support lifetime for older versions and service-specific compatibility |

Automatic placement, transparent migration, replicated hosts, and cluster consensus have not been selected as requirements. Planned suspension and recovery after an unexpected crash should be treated as separate guarantees.

## Proposed first implementation sequence

1. **Specify the minimum contracts.** Define the message envelope, actor lifecycle, acceptance, observation events, and resource descriptors. Review compatibility with the documented authorization model. Walk through normal delivery, a lost acknowledgment, suspension during work, and a disconnected stream.
2. **Build a local host and inspector.** Demonstrate parent and child actors exchanging messages, publishing state, and producing a causal audit view. Begin with predictable test actors.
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
