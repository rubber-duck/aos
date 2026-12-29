# Shared cancellation and explicit operation signals

[Accepted cancellation direction](../architecture/cancellation.md) · [Authorization](../architecture/authorization.md) · [Workflow](../development/workflow.md)

## Purpose and scope

Implement the accepted cancellation contract across native Rust, embedded JavaScript and browser workers: use shared revocation records as the authoritative cancellation source, expose standard `ctx.signal`, require an explicit signal or `null` on context operations, and propagate linked cancellation across host connections. Preserve destination-issued JWT authorization, accepted permission snapshots, completion accounting and ordinary message delivery semantics.

This is a design and implementation proposal, not a statement that the changes already exist. The architecture document separates accepted user decisions from additional implementation choices below. Beads owns assignment, dependencies, executable acceptance criteria and review evidence. No implementation or source publication is authorized by this planning task.

## Current implementation and concrete changes

| Area | Current implementation | Proposed change |
| --- | --- | --- |
| Token state | `crates/aos-core/src/tokens.rs`: immutable claims, signed JWT and `ArcSwapOption<Revocation>` | Keep the shared record; add notification support and explicit projections for acceptance/start/running cancellation |
| Native delivery | `crates/aos-native/src/delivery.rs`: lifecycle status plus `AtomicBool` and one cancellation channel per delivery | Remove the independent live cancellation flag/channel; derive cancellation from referenced shared records and existing lifecycle |
| Browser delivery | `crates/aos-browser/src/lib.rs`: separate `started`, `cancelled`, handler completion and retained counters | Share lifecycle/cancellation evaluation with native; preserve actual lifetime accounting |
| JavaScript context | `packages/aos/index.ts`: `ctx.cancellation.requested/wait`, implicit causal context on operations | Standard `ctx.signal`, required explicit signal selection, explicit separation of causation/authority/cancellation |
| Bridges | Native keeps parallel cause/delivery/reference/completion maps; browser keeps its own cancellation waiter lists | One context record/handle per accepted delivery, shared signal-source subscriptions and a host-controlled JS projection |
| Peer routing | JWT acquisition, acceptance acknowledgement and revocation snapshots; no signal propagation | Negotiate cancellation protocol, carry current scope descriptors and publish authenticated abort records |
| Provider actors | Codex detects cancellation on later callbacks; Claude closes its session and can fail other queued tasks | Subscribe to the active task signal, interrupt only that provider task when supported, finalize honestly and preserve unrelated work |

The existing `Revocation.mode` already has all three authorization modes. The work is removing duplicate state and wiring consistent behavior, not introducing another authorization policy language.

## Behavior and ownership

### One authority for each fact

Policy owns roles and assignments. A token entry owns immutable accepted claims and the reference to its effective revocation record. A signal scope owns immutable references to cancellation dependencies. The inbox owns lifecycle and completion accounting. Transport owns connection state and export/import handles. JavaScript `AbortSignal` objects reflect those host facts; they do not grant or preserve authority.

Cancellation-derived values such as `cancelled`, `cancellation-requested`, `aborted` and diagnostic reason are computed from the relevant shared records. The live delivery enum contains lifecycle phases only: do not preserve a notification-written `CancellationRequested` variant as a disguised cancellation flag. Terminal history may retain the outcome and reason observed at finalization; this is an audit result, not mutable live cancellation authority. Waker lists, source subscriptions, reference counts and link ordering numbers are bookkeeping, not independent cancellation flags.

### Cancellation algebra

For accepted delivery D with token T and selected parent dependency P:

```text
accept(D) requires ordinary token validation and a known, non-aborted P
start(D) requires P not aborted and T.revocation.mode < queued
runningSignal(D) = any(P, runningProjection(T.revocation))
runningProjection(record) aborts only when record.mode == running
```

An absent revocation record is below all modes. For already accepted work, `start` does not re-evaluate current roles or token expiry. For no selected parent, P contributes no cancellation. A parent signal that aborts is an unconditional cancellation dependency for its children: it is not reinterpreted using the child's token mode. Child T remains a separate authorization grant.

Example: an already running parent with `future` or `queued` token revocation remains active and its linked child continues. A `running` revocation aborts the parent's signal and every still-linked descendant. If the child used `null`, the parent's revocation does not cancel it, but revocation of the child's own token still can. A normal parent return, completed reply or release does not abort descendants.

### Required signals and authority

Use a required final options object, with no default and no acceptance of `undefined` at the host bridge:

```ts
export interface OperationOptions {
  signal: AbortSignal | null;
}

async function receive(message: Message, ctx: Context) {
  try {
    await ctx.request(worker, "work", message.message.payload, {
      signal: ctx.signal,
    });
  } finally {
    await ctx.emit("work.finished", "Handler finished", null, {
      signal: null,
    });
  }
}
```

The example illustrates the proposed signature, not the current SDK. Explicit `null` removes only the selected upstream dependency; it does not suppress token validity, scope/action checks, authenticated sender checks or origin ownership checks. Preserve causation metadata on detached operations so observers can still understand their origin.

Separate the incoming accepted caller authority from the actor's self authority in the bridge. A detached outgoing send, private-state update or cleanup operation uses the actor's own permitted operation. For an already running handler, `ctx.auth.caller.*` and accepted administrative authority reject if that delivery's own token has a `running` revocation, even with `null`; `future`, `queued` and expiry preserve the accepted caller claims. Proposed treatment of inherited cancellation: it gates operations that select that inherited signal, but does not revoke otherwise valid caller claims when the actor explicitly selects `null`. This distinction requires review and must have explicit tests. No options argument can change who an operation acts as.

Propose that a `reply` is a result operation whose signal gates submission, without linking new receiver work to the replier. Preserve its original request/participant binding and the existing denial after its own delivery token receives a running revocation; `null` does not add a reply exception. Cancellation reporting that needs independent authority uses an ordinary detached `send` or `emit`. Preserve current request correlation and duplicate suppression without claiming permanent rejection of every late reply: the current closed-request history is bounded. A late reply cannot recreate a pending request or establish that cancelled work was rolled back. Strengthening that bounded history is separate from this change.

Remove the current blanket rule that any operation with a cancelled causal message ID fails. Instead validate the selected cancellation dependency and the specific authority source independently. An expired or fabricated context handle still fails. Retaining a context extends accounting, not permissions.

### API coverage

| Surface | Proposed rule |
| --- | --- |
| `send`, `request`, `call` | Required `OperationOptions`; selected signal follows recipient work |
| `reply`, `emit` | Required options; proposed pre-submission check only. Committed replies/events do not carry a cancellation link into the requester or observers |
| `update`, checkpoint, description publication | Required options; check before submission/commit, then drain and reconcile the real result even if cancellation arrives |
| Discovery, `sleep`, cancellable reads/waits | Required options; pass cancellation into supported underlying operations and distinguish cancelled waiting from stopped work |
| Stream reads/writes/close, publication/upload, package publication, spawn/restart/stop | Required options; document the operation-specific cancellation boundary; preserve named stream and lifecycle contracts |
| `ctx.auth.*`, `ctx.work.*` and exported helper operations | Required options passed through nested operations; no helper silently selects `null` or the current handler signal |
| `retain` | Required options; cancellation checked before acquiring extra responsibility |
| `release` | Proposed cleanup-only signature `{ signal: null }`; releasing bookkeeping must not strand a lease because its work was cancelled |
| Pure properties, local schema builders and pure functions | No signal argument; they do not initiate an async operation |
| Runtime restore/begin/complete/failure finalization | Internal host operations, always run as required by the lifecycle; not public cancellable work |

The `release` restriction and the pre-submission behavior of replies/events are proposed API details requiring review. A task cancellation must not retract an emitted fact or cancel an observer processing it. Output helper behavior is an explicit protocol rule, not a silent choice of `null` by arbitrary SDK helpers. The user requirement is explicit signals on actor-facing operations; internal mandatory finalization cannot be suppressed by actor cancellation. Optional payloads/flags must be reorganized so the compiler cannot silently interpret the options object as payload. Enforce the contract in TypeScript and the version-2 raw JSON bridge. Missing options fail with a structured argument error rather than behaving as detached work; version-1 compatibility is handled separately below.

Cancelling a `request` stops its local wait and propagates to the receiver if linked. Preserve current `send` semantics: its promise acknowledges local submission, not remote acceptance. Check locally known peer/actor capability before submission; asynchronous remote rejection is a correlated host error message to the sender. Request helpers receive the corresponding rejection. Cancelling after `send` resolves still affects linked recipient work; settling the send promise must not release the recipient's signal dependency. Dropping a promise is not cancellation. Aborting a wrapper promise does not establish that the handler, subprocess or external effect stopped.

Managed state is a critical commit boundary. `update` waits for the actor's serialized state queue, then checks its signal before starting the checkpoint. Once the checkpoint is submitted, await its actual result and reconcile `managed.version`, local state, inspection revision and required publication before releasing that queue slot. Do not race the entire transaction against abort and discard a successful commit result. The operation can succeed after its signal aborts; the next linked operation then observes cancellation. If the storage outcome is unknown, keep the state queue closed; once the outstanding write is confirmed settled or fenced, read through the existing restore path and reconcile the in-memory state/version/view to that record. Surface the uncertain result and do not replay the mutation automatically. If settlement/fencing or restore cannot be established, fail the state service and require controlled recovery before further writes. A readback while an old write can still commit is insufficient. Test cleanup `update(..., {signal: null})` after cancellation during a checkpoint and two concurrent contexts sharing managed state.

Each other operation must declare one of three boundaries: check before an indivisible effect, cancellable wait with separate underlying-work ownership, or linked recipient work. A cancelled read must not silently consume bytes into an abandoned promise; arrange cancellation before consumption or retain/drain its result under the owning stream contract. Writes, uploads, spawning and process startup must preserve committed effects/owned resources even if the caller stops waiting.

## Shared source and scope representation

Place the portable machinery in `aos-core`, with native/browser adapters for wakeups and transport. Provisional names are `SignalSource`, `SignalScope`, `SignalRef`, `CancellationReason` and `OperationContext`; concrete APIs belong beside source when implemented.

An authorization-backed source reads the existing atomic revocation reference and exposes the appropriate projection. A scope combines references to parent sources and its delivery token's running projection; it has no independent live cancellation boolean. Keep this representation simple; graph interning is not a prerequisite. Do not build an unbounded graph or use actor addresses as identities. Enforce bounds before adding a dependency or accepting linked work.

For the first implementation, propose accepting only host-registered context signals and explicit `null` as AOS operation inputs. `ctx.signal` is still a real standard `AbortSignal` that can be passed to other JavaScript libraries. The host registry brands its provenance using an unforgeable local association; arbitrary actor JSON never supplies a trusted foreign scope ID. An unregistered `new AbortController().signal`, native `AbortSignal.any(...)` or `AbortSignal.timeout(...)` passed to an AOS operation fails with `UnsupportedSignal` before submission. The TypeScript SDK can expose `ContextSignal extends AbortSignal` with a private brand to catch this early; raw bridge validation remains authoritative.

This is an explicit proposed limitation, not a claim that arbitrary browser composites can be decomposed. General actor-created/composite/timeout inputs are deferred. Supporting them later requires host-registered dependency sets and host-managed timers, so a busy worker cannot hide cancellation of a host parent wrapped inside `AbortSignal.any`. Simply listening for a worker-side composite's abort event is insufficient. Native V8 still supplies standard signal behavior for consumers of `ctx.signal`; implementing unrelated controller/timer factories is not a prerequisite for the first AOS operation contract.

For explicitly connection-bound work on link loss, and for actor shutdown, a shared reason record is needed because there is no authorization revocation to reference. Use a tagged immutable reason (`authorization-revoked`, `actor-stopped`, `origin-unavailable`) rather than fabricating revoked JWTs or reintroducing per-delivery booleans. This generalization is a proposed detail for review. An actor-lifetime source also defines `ctx.signal` in startup/root contexts; message scopes include that lifetime source, while mandatory stop/finalization and cleanup use detached operations. For authorization-driven cancellation, the revocation record remains the only authoritative cancellation data.

Wire reasons are bounded, immutable, safe-to-serialize objects with a stable code, originating host incarnation/source ID, timestamp and public explanation. Authorization reasons may include the revocation ID and mode but no reusable credential or unrelated role catalog. Expose host-origin reasons as an `AbortError` `DOMException` with immutable structured details, so standard `error.name === "AbortError"` handling works; add compatible support in embedded V8. First observed applicable abort wins for a JS signal; stronger later revocations still update host enforcement but never reset or un-abort a signal. No global ordering of concurrent remote reasons is promised. Arbitrary JS reason identity/serialization belongs to the deferred actor-created signal extension.

Use existing runtime-incarnation identity plus a host-generated source serial for local references. A signal transitions once from no applicable abort record to an applicable record; a new independent per-source revision protocol is unnecessary. Keep existing authenticated link ordering for transport replay protection. Registration must use subscribe-then-recheck or equivalent ordering so a record published between checking and waiting cannot be missed. Hold no synchronization lock across JavaScript execution, disk access, signing work that can be moved out safely, or network awaits.

## Local acceptance and dispatch

For local sends, resolve the selected signal to a host-owned scope, validate it, resolve or reuse the sender's destination token, and install the accepted delivery with those references as one coordinated transition. Dispatch performs the token-mode/parent check immediately before marking the handler started. Revocation, queue removal and this transition share one ordering mechanism. There is no per-message role lookup after acceptance.

Use one portable evaluator for native and WASM. Native synchronization can guard transitions with a lock; the single-threaded WASM adapter invokes the same transition logic. JavaScript callback scheduling must retain `queued` status until `begin-message` succeeds, so a callback waiting in a JS promise queue cannot escape queued revocation.

Token/source notifications locate interested inboxes through a bounded subscriber index or schedule a scan. The notification is a hint to re-evaluate authoritative records. Queued removal frees capacity promptly. Running cancellation wakes tasks; inspection computes cancellation status from the shared records rather than storing a status flag on each delivery. The delivery remains outstanding until handler and retained work really release responsibility. Do not report a raced promise as completed while its underlying work is still running.

For handler scopes, ordinary token expiration and GC do not produce aborts. A later applicable `running` revocation must still reach live scopes backed by an expired token, including scopes held only by descendants. Keep weak indexes for revocation matching and strong scope references for live dependencies. The five-minute tombstone horizon is sufficient for rejecting expired token reuse, but insufficient for lifetime management of running scopes. The token store already keeps the authority of accepted deliveries outside its 1,024-entry credential cache. Exported scopes need the same separation, with a bound of their own. Preserve one token object with separate indexes, not duplicate claims. Reserve per-peer/per-actor and global scope/export budgets before acceptance, and exercise unrelated issuance under linked-work pressure. Live references are never exempt from all bounds.

## Cross-host protocol proposal

### Transport and identity

Negotiate a cancellation capability/version alongside the current token-capable peer handshake. Never silently downgrade a linked send to an unlinked send. A peer lacking support can accept explicitly detached messages under its existing authorization contract; linked sends fail before acceptance. Keep cancellation metadata outside actor-controlled JSON and within bounded host control frames.

Export an opaque, connection-bound handle for a local scope. Bind it to both authenticated host incarnations, the connection epoch and the allowed export relationship. A reference is not a bearer grant and does not change routing permissions. A full descriptor from the authenticated exporting peer can introduce its new handle; a bare unknown reference cannot. Handle registration, update and release must be checked against the established peer; forged, cross-peer and previous-incarnation references are rejected. Unknown-handle aborts have the specific ordered-link treatment below.

Conceptual control operations:

| Operation | Meaning |
| --- | --- |
| Delivery with scope descriptor | Carry export handle, per-handle use counter, and current abort record or active state; install its proxy before checking acceptance |
| Publish abort | Publish the effective abort record once; identical duplicates are harmless |
| Release hint | Importer reports no remaining interest through an identified delivered-use watermark; exporter validates it against newer uses |

Use authenticated, ordered control frames over the existing host link. Reuse signing/envelope verification from the token protocol, with a distinct explicit message type and receiver/connection binding; do not treat a captured JWT as a cancellation command. Existing anti-replay link ordering is distinct from a new per-source revision mechanism, which is not needed. Negotiate the new frame schema before sending any added field because current frames reject unknown fields. The transport currently relies on trusted deployment links for confidentiality; this change does not make the development listener a public encrypted federation endpoint.

### Send and abort ordering

After any credential-acquisition await, the exporting host looks up or allocates its handle, installs the source subscription, captures current state, advances the use counter and enqueues the complete descriptor in one non-awaiting step serialized with abort publication. Looking up the handle earlier at local `send` submission is insufficient: a release can retire it while credentials are being acquired. There is no separate bind/resynchronize handshake. On the importer, ordered frame processing installs the proxy and advances its use watermark before any asynchronous delivery/acceptance await; alternatively serialize that entire registration phase per link. An unchained asynchronous frame handler must not allow a following abort to run before installation. A known aborted proxy never becomes active because a stale descriptor says active.

Abort publication is not a droppable notification. Reserve bounded control capacity for one abort per live export when the export is created, separate from ordinary delivery queue capacity. If an abort cannot be retained/enqueued reliably, treat the connection as failed. Closure can signal cancellation for explicitly connection-bound work. For continuing work, the protocol still needs a way to reconcile undelivered aborts with the receiver. Existing native bounded queues and browser socket-buffer errors must take this explicit path. Abort updates use the same ordered link and may be batched without dropping any live handle. Reserve capacity before accepting responsibility, not after a revocation fills the queue.

An abort for an unknown/released handle can be ignored only under this strict ordering contract: every later use carries a fresh current-state descriptor, the source subscription is installed before each use, and abort publication is serialized with outgoing deliveries. A descriptor claiming an arbitrary foreign handle without the authenticated peer's ownership proof is rejected. If an implementation permits independently reordered delivery and abort channels, it must instead retain unknown-handle tombstones; it cannot use the ordered-link simplification. Reconnection never reuses old connection handles.

A cancellation already observed at the destination prevents acceptance or dispatch as appropriate. A cancellation created at the source while a message is in flight can arrive after the destination has begun work; it then cancels running work. This is an asynchronous propagation guarantee, not a distributed atomic acceptance decision. The transport's internal acceptance receipt confirms destination acceptance, not completion or immunity to later cancellation. Plain `send` still only acknowledges local submission; receiver-side rejection is reported separately.

An explicitly pre-acceptance token rejection can retain the existing [credential renewal](../architecture/routing-discovery.md#order-and-loss-on-a-link). Treat the retry as a new use: after credential acquisition, look up or allocate the current handle, capture fresh scope state, advance the use counter and enqueue under the same ordering rule. Never resend a stale descriptor or assume a rejected delivery's handle is still live. Never retry automatically after acceptance, timeout or disconnect. Use structured error codes instead of text matching to distinguish invalid options, aborted signal, unavailable origin, denied authority, expired/revoked credential and unknown outcome.

### Multiple hops and lifetime

For A → B → C, B exports its effective handler scope to C. That scope references the imported A dependency and B's own delivery-token projection. A cancellation at either dependency reaches C; A does not need a direct connection to C. This adds control propagation along existing direct message links without adding transitive actor routing. Namespace parentage and spawned child ownership do not create these links automatically.

Exports and imports retain dependencies while a queued/running/retained delivery, descendant scope or peer export uses them. Parent completion removes only the parent's own reference. A remote release is valid only for that peer's registered handle; it never releases another peer's interest. Bound nodes, fan-out, depth, pending control frames and per-peer exports. Fail a new linked operation before acceptance when capacity is unavailable. Do not quietly detach it.

Keep cancelled source records until all interested references are released and connection ordering/epochs make late frames harmless. Do not garbage-collect live cancellation information on access-token expiry. Release messages travel in the opposite direction to deliveries, so they are advisory and cannot assume global ordering. The importer emits a release hint whenever a proxy reaches zero references, including install-then-reject; include its last delivered-use watermark. The exporter retires only when that watermark equals its latest enqueued use, or on disconnect. Do not add a separate retirement path through acceptance/rejection waiters, which may have already timed out. If the export is retired and the same live local scope is used later, allocate a fresh handle and send a full current-state descriptor. If an importer dropped a proxy while a newer delivery was already in flight, that delivery's descriptor re-establishes the still-live export, and a late release cannot remove the newer interest. Model-check both interleavings before implementation. Duplicate hints are harmless; an unknown delivery outcome retains export responsibility until a valid release hint or disconnect.

Connection teardown releases its export/import registrations under the disconnect policy below. Avoid circular ownership by storing weak reverse indexes; dependency edges point only to sources that already exist, with explicit depth bounds and regression cases for A → B → A. Terminally cancelled connection-bound work can release its imports. Continuing work with a remote cancellation dependency needs a reviewed reconciliation design before this part of the protocol can be implemented.

### Disconnect and reconnect

The [browser session contract](../architecture.md#browser-sessions-and-shared-server-work) establishes the default for delegated server work. Connection closure cleans up resources selected for that connection. A client streaming a shared source owns a consumer endpoint that can be released independently. One missed heartbeat is no evidence of closure. A peer that stays silent for the whole freshness window [is unmounted](../architecture/routing-discovery.md#order-and-loss-on-a-link), a suspended browser tab included. Test both that and an actual closed connection.

The proposed peer protocol uses fresh authenticated connection handles on reconnect. A returning client can query current work and reestablish observation. Reconnecting does not resubmit the initiating request. For explicitly connection-bound work, the proposed cancellation reason on closure is `origin-unavailable`. For server work that survives disconnect, the association between a new connection and any outstanding cancellation dependencies remains open. In particular, specify how a revocation that occurred during disconnection reaches an interested recipient. Releasing an old transport handle does not settle the work outcome.

## JavaScript and Rust interfaces

In browser workers, construct real `AbortController`/`AbortSignal` instances and keep host controllers private. In embedded V8, supply compatible `EventTarget`, abort event, `AbortError`, `reason`, `aborted` and `throwIfAborted` behavior without adding Node or network privileges. Share conformance tests against browser behavior. Do not pass a lookalike object to browser APIs that require the native brand. General standard composition/timeout APIs may be available locally but cannot be passed back into AOS until their provenance/dependencies are host-registered.

Scope registration and initial state installation precede handler invocation. Notifications mirror shared host state into local JS objects; workers cannot synchronously read remote atomic pointers. Signal visibility is therefore cooperative and event-loop dependent. Host operations always check host state, including when JS has not processed the event. A tight CPU loop still needs normal runtime execution limits; cancellation does not provide preemptive per-function unwinding.

Host operations carry separate context handle, selected signal handle/null and operation arguments. Cause remains for attribution and accepted caller lookup. A detached operation must capture its own authorizing context at submission and retain operation ownership independently; cleanup cannot fail later merely because the originating handler's record was released. This does not permit arbitrary reuse of stale `Context` objects after all legitimate references end.

Cleanup and interruption code uses explicit `null`; nested SDK helpers forward the caller's chosen signal consistently within the documented operation boundary. Register host-backed signals once per identity, remove listeners on disposal and handle already-aborted input. Reject unsupported composites before any effect. Losing a local `Promise.race` must not remove the receiver's retained signal subscription or discard a committed mutation result. The implementation must track underlying operation settlement and arrange actual cancellation where supported.

Rust actors use a typed `CancellationRef`/explicit detached enum rather than a JavaScript object. Constructors and operation signatures require the same choice. Native `Delivery` remains an accounting lease; its cancellation query and wait derive from shared sources. Remove per-delivery cancellation channels only after these source subscriptions cover every existing removal/shutdown path.

## Provider and resource behavior

Codex and Claude task execution must listen to the active task's signal immediately, even when the provider produces no callbacks. Use task/turn-specific provider interrupt commands where the installed protocol supports them, and verify command shape against the local CLI protocol and fixtures before implementing. Mark `cancellation-requested` until interruption/termination is confirmed; persist the final work summary and publish observability updates using actor-owned authority and explicit `null`.

Keep unrelated queued tasks and independent sessions alive. Use a single terminal transition keyed by the AOS task ID and provider turn/session generation. Never attribute a late `turn/completed` or result frame to whichever task happens to be active. Do not start the next provider turn until interruption is confirmed or the old process/session is terminated. Cleanup, terminal work accounting and lease release run in `finally`, including when reporting fails. If a provider cannot isolate interruption or fails to stop within a configured cleanup deadline, close the owned provider process as an explicit escalation and report other affected tasks as interrupted/failed. Do not silently classify them as independently revoked. Native process ownership must still reap resources if actor-level cleanup is denied or the actor disappears.

An application task retained in the provider's private queue has already begun its AOS handler and counts as processing for authorization. `queued` token revocation applies to the runtime inbox, not that application queue. A `running` revocation or inherited abort must prevent that retained provider task from starting. Changing that boundary would require a separate application-level queue contract.

Use service-specific cancellation for file reads, process waits, provider turns, LSP requests and stream operations. An accepted filesystem mutation may have completed before cancellation is observed; report uncertainty honestly. Cancelling process start does not mean an already-started process died: either retain ownership and clean it up, or return an explicit uncertain outcome. Cancelling a spawn request does not introduce an implicit permanent parent-child lifetime link. Existing stream tickets and live policy enforcement remain in force; detached message cancellation is not a way to evade stream authorization or owner cleanup.

## Implementation sequence

First define portable source/scope and structured error types, the mode projection rules and local ordering tests. Preserve immutable JWT claims and make revocation notification a property of the shared source. Implement mandatory lifetime handling before deleting flags.

Then share the mode/phase evaluator, signal provenance and lifetime logic between native and WASM, leaving platform scheduling adapters separate. Consolidate only the context bookkeeping needed for signal selection and lease cleanup. The previously discussed broader authorization coordinator, general transport-cache re-ownership and atomic policy-mutation refactor are independent follow-ups, not prerequisites for cancellation. Address the live-token pinning/cache-cap interaction as part of lifetime safety. This keeps the first change focused and reviewable.

Next implement local context signal selection, detached operations after handler cancellation, cleanup finalization and actor shutdown. Add the JS standard interface and required options validation. Use explicit bridge versioning: the host binds bridge version 1 or 2 from the entry module's resolved `@aos` major in the verified immutable artifact, never an actor-supplied operation argument. Reject actor artifacts that mix incompatible `@aos` bridge majors in their graph; ordinary unrelated packages can still resolve multiple versions. Version 1 preserves today's implicit causal cancellation gate and independent downstream sends; missing options in v1 never mean newly detached work. One explicit host-side bug fix also applies to v1: once a checkpoint is submitted, drain its result back to the SDK so it can update its managed version, rather than abandoning that result on cancellation. Version 2 requires explicit selection on public operations and has defined internal rules for restore/begin/complete/checkpoint/view. A v2 actor cannot invoke a v1 shim to bypass v2 validation.

Ship a new major `@aos` interface alongside the retained v1 implementation. Rebuild the first-party SDK/helper/package dependency graph coherently; migrate process, filesystem, language, agent tools, provider, voice and IPP packages, demos and fixtures using package type-checking to find omissions. Pinned v1 artifacts can still launch by build ID and run their old API; they require explicit restart into a compatible build to opt into the new inherited-signal receiver contract. Proposed compatibility rule: reject a linked v2 delivery to a v1-only actor before recipient acceptance rather than silently dropping inheritance; an explicitly detached delivery can use existing messaging. Native Rust and host-system services such as `_registry`, `_streams`, `_packages` and storage declare receiver capability through host registration, not package artifacts, and become capable as their shared context boundary is migrated. Peer capability and recipient capability are separate checks. These precise compatibility choices remain proposals for review.

After local behavior passes, add the negotiated peer scope protocol, native and browser adapters, connection-bound lifetime tracking and multi-hop propagation. Keep the existing acceptance acknowledgement and unknown-outcome semantics. Add inspection of scopes/reasons without credentials.

Finally wire provider interrupts and resource cleanup, migrate all demos/fixtures, and run real-participant integration scenarios. Update source-adjacent APIs, package docs, authorization guide and the interactive architecture explorer to distinguish implemented contracts from remaining proposals.

## Validation strategy

Core tests exercise the complete own-token mode/phase table, parent cancellation, explicit detach, already-aborted sources, stronger matching revocations and first-reason stability. For stronger revocations use tokens depending on multiple assignments or direct store tests: the current role API deletes a revoked binding, so repeated escalation of that deleted binding is not a supported admin operation and no new escalation API is included here. Verify `future` and `queued` do not abort a running handler, expiry does not abort accepted work, and a later applicable running revocation still reaches a descendant after its parent and JWT have expired. Exercise subscribe/recheck wakeup races, queued cancellation versus handler start, bounded allocation, ID ownership and source lifetime after release.

Use real native actors and embedded V8 to demonstrate a linked parent/child request, detached reporting after cancellation, caller checks denied with `null` when own authorization has running revocation, and otherwise-valid caller checks after inherited-only cancellation according to the proposed gate. Include a receiver retained after the parent finishes and the submitted-checkpoint race described above. Test missing/undefined options through v2 TypeScript/raw bridge input; launch pinned v1 artifacts; reject v2 calls into the legacy shim and linked sends to incompatible recipients. Fake or unregistered/composite signals and forged scope references must fail before effects. Verify actual shutdown and disposal, not just promise rejection.

Update intentional behavior assertions explicitly: the cancelled-context send rejection in `crates/aos-native/src/delivery.rs` becomes a linked-send rejection plus a separately authorized detached-send success; the caller permission denial in `scripts/js/token-auth.test.mjs` must remain denied after own-token running revocation even with `null`. Preserve `dropped` and `cancellationRequested` counts, ordinary `future` behavior and queued-start ordering. Add independent observer/event delivery and late reply cases for the proposed output-helper semantics.

Run the same scenarios in native → Chromium and Chromium → native directions, then native A → browser B → native C and A → B → A. Verify cancellation from each token boundary, sibling isolation, `null` branches, queued removal, running notification, reason preservation and independent finalization. Include abort-before-descriptor, descriptor-before-abort, abort-before-handler, delayed release racing a newer send, reuse after export retirement, credential retry during abort/retirement, asynchronous frame handling with delayed acceptance, and saturated abort/control queues. Include duplicate/out-of-order/old-epoch control frames, forged peer references, stale heartbeats without aborting accepted work or adding a new linked-acceptance gate, actual disconnect/reconnect, hidden-tab suspension, peer downgrade, outstanding work beyond token expiry and graph/capacity exhaustion. Assert no automatic replay of externally uncertain operations and no blanket issuance failure caused by cache-only pinning.

Provider fixtures must include silent active turns, interruption acknowledgement, cancellation racing final output, a late completion frame from the preceding turn, reporting failure during finalization, retained tasks not yet started by the provider, unavailable interrupt support, process cleanup escalation and an unrelated queued task. After protocol-level tests pass, a small live Codex/Claude exercise can validate real interruption if requested and authorized; fixtures alone do not establish provider behavior. Preserve the existing subscription/tool isolation policies.

At each coherent implementation stage run focused core/authorization/browser/provider checks, then the repository `npm run validate` gate on frozen combined sources before integration. The maintained browser suite must include cross-host cancellation; compile-only WASM checks are insufficient. Also run the real IPP integration because cancellation/context and stream changes affect its long-lived native/browser world session. This planning task itself requires Markdown, link and whitespace checks only.

## Decisions still proposed for review

The accepted decisions are shared revocation-derived cancellation, `ctx.signal`, explicit signal/null selection, combined caller/token sources and cross-host inheritance. Recommended additional choices for review are: represent opt-in connection-bound cancellation and reconcile continuing cancellation dependencies on reconnect without expanding the credential-freshness gate; accept only host-registered context signals/null initially and defer actor-created/composite inputs; preserve pinned v1 builds with a version-bound legacy shim and fix submitted-checkpoint handling in both versions; keep replies/events independent after submission; gate caller authority by its own token's running revocation independently of inherited cancellation; and require `release({ signal: null })`. No reply exception restores revoked authority. Exact resource limits and provider interruption deadlines remain implementation parameters to validate. The broader auth cleanup proposals and a public revocation-escalation API are outside this implementation sequence. The plan does not claim instantaneous remote cancellation, rollback, or durable recovery from in-memory tracking.
