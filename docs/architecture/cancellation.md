# Cancellation signals

[Authorization](authorization.md) · [Routing](routing-discovery.md) · [Implementation proposal](../plans/cancellation.md)

## Accepted direction and implementation status

The user accepted the following direction in the November 2026 design discussion and requested a complete implementation plan and independent Claude review. This document records that direction; the runtime still implements the earlier per-delivery cancellation flags and asynchronous `ctx.cancellation` interface. Required signal arguments, standard `ctx.signal` and inherited cross-host cancellation are planned, not implemented. The implementation proposal labels additional choices that still need design review.

Authorization-driven cancellation is derived from the token's shared revocation record. The record contains reason, timestamp and mode (`future`, `queued`, `running`). There is no additional authoritative cancellation boolean on each delivery. Existing queue/execution/completion tracking remains necessary for scheduling and accounting; it is not another source of revocation state. Notifications wake consumers to inspect the shared record.

## Effective handler signal

Each message handler receives `ctx.signal` using the standard JavaScript `AbortSignal` interface. Its effective signal combines the caller's explicitly propagated cancellation dependency with cancellation required by the token authorizing this delivery. Authority is resolved separately for each recipient and is never inherited merely by forwarding a cancellation reference.

| Own token revocation | New acceptance | Already queued | Already running |
| --- | --- | --- | --- |
| No record | Normal authorization rules | May start | Continues |
| `future` | Rejected | May start | Continues |
| `queued` | Rejected | Removed before start | Continues |
| `running` | Rejected | Removed before start | `ctx.signal` aborts |

An inherited aborted signal prevents linked queued work from starting and aborts linked running work independently of its own token's mode. Only `running` token revocation aborts an executing handler through the token dependency. Ordinary token expiry prevents new acceptance and does not abort accepted work. Cancellation notification, handler termination and completion are distinct facts. No signal can undo completed effects or forcibly unwind arbitrary synchronous JavaScript or native code.

## Explicit operation signals

Context operations take a required cancellation selection: a signal or explicit `null`. There is no implicit default to the current handler's signal. The proposed TypeScript spelling is a required options argument containing `signal: AbortSignal | null`.

```ts
await ctx.send(worker, "do-work", payload, { signal: ctx.signal });
await ctx.send(audit, "work-cancelled", report, { signal: null });
```

Passing a signal to a send links the operation and recipient work to it. Passing `null` detaches the new operation from the caller's cancellation dependency. This supports reporting and cleanup during cancellation. It never disables authorization checks, recreates revoked caller authority, revives an expired context or transfers the incoming caller's token to a new send. Detached sends use the sending actor's own current authority. Accepted caller permission checks remain bounded by the original accepted grant and its cancellation rules, regardless of a signal argument. Operation-specific commit boundaries and whether reply/event helpers link their consumers are additional proposals in the plan.

The SDK exposes a read-only signal; the host owns the controller for host-derived signals. Browser signals are local reflections of host state, and native V8 requires the corresponding JavaScript API support. Host enforcement remains authoritative when a worker notification is delayed or ignored. Public API coverage and internal finalization are proposed in the plan; actor-created and composite signal inputs are explicitly proposed for deferral.

## Cross-host propagation

Messages sent with a signal propagate a host-managed reference across the existing host connection. The receiver exposes a local signal linked to that reference and its own delivery authority. Passing that combined signal onward propagates cancellation dependencies through further work. Passing `null` starts a separate cancellation branch.

Only authenticated host control messages establish or update remote signal references; actor JSON cannot assert another host's cancellation state. A reference grants no resource permissions. Cancellation can precede delivery, and acceptance and handler startup must account for already cancelled dependencies. Local ordering is enforceable; hosts cannot promise simultaneous cancellation across a network partition.

Parent handler completion alone does not cancel child work. A linked child must retain the references needed to observe a later applicable revocation even after its parent completes or the original JWT expires. Signal synchronization and lifetime are therefore not limited to the five-minute token-cache lifetime. The plan proposes how hosts retain and release remote references. Durable recovery and general federation remain open.

Under the [browser session contract](../architecture.md#browser-sessions-and-shared-server-work), an observed client disconnect requests cancellation only for work explicitly tied to that connection. Closing a tab releases its own stream endpoint or subscription. A shared producer can continue serving other clients. An actual actor stop, token revocation or explicit cancellation still follows its own contract. How a client selects connection-bound work and how hosts reconcile cancellation state across reconnect remain design questions.

This direction supersedes the earlier blanket statement that accepted downstream requests have independent cancellation lifetimes. Explicitly detached requests remain independent. Namespace nesting and spawning alone do not create a cancellation or supervision relationship.
