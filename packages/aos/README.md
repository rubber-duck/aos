# AOS actor framework

## Observe a registration

Use `@aos` 2 with bridge 2 and wire `aos/0.4`. Rebuild older actors from their sources. State and activity no longer have separate addresses. Ask the actor's host registry for its exact `ActorRef`. The runtime installs interest before the application queue and delivers `_observation` as data to the observer's ordinary inbox. Registration retirement, permission loss and disconnection end a watch. Acquire the next registration explicitly.

```ts
import { defineActor, ObservedState, type ActorRef } from "@aos";

let view: ObservedState;

export default defineActor({
  description: {
    actorType: "monitor",
    description: "Follow a worker's public progress",
    messages: {},
  },
  initialState: { revision: 0 },
  async start(ctx) {
    view = new ObservedState(ctx, ctx.options.source as ActorRef);
    await view.attach();
    await ctx.update((state) => {
      state.revision = view.revision;
    });
  },
  async receiveObservation(event, ctx) {
    if (await view.receive(event))
      await ctx.update((state) => {
        state.revision = view.revision;
      });
  },
  async receive() {},
  async stop() {
    await view.close();
  },
});
```

`ObservedState` needs `_observe.state` and `get-state`. It attaches before reading the snapshot, ignores covered deltas, applies consecutive revisions, and refreshes on a gap or `state.resync`. A failed refresh leaves `view.stale` true. Attach again on the same live registration to retry. Keep a domain history with its own cursor when every change matters.

For other signals, keep the result of `await ctx.observe(ref, "traces", { operations: ["render"], sample: 10 })`. The example selects traces by a stable one-in-ten decision. Match `event.message.payload.watch` and `event.from` in `receiveObservation`. Release with `await ctx.unobserve(watch)`. The host checks callbacks against the opening request even if an update arrives before its reply. A renewed interest replaces its old ID. Applications still own ordinary commands named `subscribe` or `unsubscribe`.

| Signal | Action | Filter fields | Data |
| --- | --- | --- | --- |
| State | `_observe.state` | None | Public deltas and resync notices |
| Activity | `_observe.activity` | `kinds` | Semantic kind, payload and causal context |
| Metrics | `_observe.metrics` | None | Opening aggregate, then coalesced cumulative measurements |
| Traces | `_observe.traces` | `kinds`, `operations`, `excludeOperations`, positive integer `sample` | Live starts, self-contained ends and delivery transitions |
| Logs | `_observe.logs` | Minimum numeric `severity` | Structured records, timestamp and trace context |

Trace filters match exact names. `kinds` selects `record.type` and `operations` selects `record.operation`. For router traces these are the routing event and message type, respectively. `route.accepted` says with `asks` whether a requester waits for an answer. `route.settled` then has the `messageId` of that request and its `outcome`: `answered`, `failed` or `unknown`. Omitted or empty lists leave that dimension unrestricted. `excludeOperations` wins over explicit inclusions. All conditions, including sampling, must match. For example, `{ kinds: ["route.accepted", "route.enqueued"], excludeOperations: ["get-state", "state"] }` skips both halves of a routine state read. Filters narrow a single authorized watch and leave other observers independent.

## Instrument and export

AOS captures queue and handler time automatically. Use the current handler context for application details. Retain the delivery explicitly for background work. Keep names stable and omit credentials and private data from attributes.

```ts
await ctx.span("editor.index", async () => {
  await ctx.log("index.started", 9, { workspace: "local" });
  await index();
  await ctx.measure("counter", "index.completed", 1);
});
```

The host router publishes its own trace records on `/<host>/_router`. A send can have multiple processing spans, with a different recipient and outcome on each. An enqueued send alone cannot establish that the receiver ran. The host uses a monotonic clock for queue and handler duration. Export timestamps use wall time. Histograms include their upper bounds and an overflow bucket. Counters and histograms restart with the registration. IDs appear on traces and logs, outside metric dimensions.

Use `LatencyWatchdog` in an independently scheduled observer. Supply the watch ID, operation and the workload's `minSamples`, `consecutive`, `queueMs` and `handlerMs` policy. Its `observe(event)` compares cumulative windows even with trace sampling disabled. Publish the resulting assessment under the watchdog's own identity. A sequence gap or insufficient evidence yields `unknown`. Silence alone cannot diagnose a stalled actor.

`otlp(event)` returns a path and OTLP/HTTP JSON body for metrics, logs and finished spans. State, activity and screen content stay outside this mapping. `new OtlpExporter(rootContext, destinationRef, batchSize)` batches these requests and calls the authorized destination's `otlp.export` action with `{ path, body }`. The destination owns the collector connection, credentials and network policy. AOS opens no implicit network connection. Forward observations with `exporter.observe(event)`. Monitor `rejected` and `dropped` on the exporter and per-signal losses at the source. No replay or durable audit is implied.

## Agent work tracking

Enable the optional agent convention with `defineActor({ work: {}, ... })`. The framework adds `work` and `workHistory` to the inspection view and declares `work.list`/`work.get` messages. Those view keys and message names are reserved for the helper. Other actors keep their existing behavior. See the [shared SDK guide](../README.md) and [accepted contract](../../docs/architecture/agent-work.md).

```ts
await ctx.work.accept(request.id, request.message.payload.prompt as string);
await ctx.work.start(request.id);
await ctx.work.progress(request.id, {
  summary: "Found the duplicate connection path.",
  next: "Test the new guard.",
  needsInput: null,
});
await ctx.work.operation(request.id, "run_tests", "call-1", "running");
await ctx.work.operation(request.id, "run_tests", "call-1", "succeeded");
await ctx.work.finish(request.id, "completed", { text: "The reconnect test passed." });
```

`ctx.work` shares the same serialized persistence transaction as `ctx.update`. Work is saved alongside the actor's state, outside its custom `inspect(state)` projection. A failed save leaves the previous view and history in place. It works without subscribers and does not depend on trace capture. Old managed records without work data restore with an empty work history. Current records use a separate format version of 1.

The current `work` view contains `id`, `objective`, `status`, `activity`, `summary`, `summarySource`, `summaryTruncated`, `summaryUpdatedAt`, `next`, `needsInput`, `createdAt`, `updatedAt`, `completedAt`, `error` and `lastOperation`. Status is `queued`, `running`, `completed`, `failed`, `cancelled` or `interrupted`. The summary source distinguishes `harness`, `agent` and `provider-output`; truncation is explicit when final output exceeds the summary bound. Tool activity does not refresh the summary's own timestamp. `lastOperation` records a tool/call ID, reported status, bounded error and timestamp; it is not proof of external effects or a complete list of concurrent operations. Reporting `needsInput` does not suspend a provider process.

One work item runs at a time, with at most eight unfinished records. The default history retains up to 32 terminal records; `work: { retained: 16 }` changes that limit (1–64). A 512 KiB serialized work-store bound can prune older terminal records sooner. Active/current work is not pruned. `workHistory` reports retained count, active count, configured terminal limit and the number pruned. The record shares the existing 1 MiB managed-state limit with ordinary actor state. Objectives are shortened to 512 characters, summaries to 1,600, and errors/next/input requests to 512; model progress exceeding its schema limits is rejected. No transcript or full tool result is stored here.

`work.list {offset?,limit?}` returns up to eight compact entries, newest first, with `nextOffset`, `retained` and `pruned`. Offsets describe the current collection, not a frozen snapshot; consumers can deduplicate by ID. `work.get {id}` returns one retained record; unknown or pruned IDs return an error. The framework handles these in the actor's JavaScript message queue. Native `get-state` reads the exposed compact copy without waiting for provider inference. Full historical records are omitted from state deltas.

`work.accepted`, `work.started`, `work.progress`, terminal outcomes and `work.interrupted` are ordinary activity phases on `_observe.activity`. Current work changes publish standard revisioned deltas on `_observe.state`. Subscribe, fetch a snapshot and reconcile buffered deltas; resynchronize on a revision gap or actor identity change. Consumers must track their connection/freshness; these timestamps do not establish a latency guarantee.

`workProgressTool` and `workInstructions` supply the common `aos_update_work` interface used by Codex and Claude. It changes only the active task's summary, next step and request for input; it cannot change lifecycle status or claim tool evidence. The harness records acceptance/start, observed tool activity and provider completion. Terminal text is a bounded provider-output summary. The latest `session-report` and its trace remain transient and separate.

On stop or restore, unfinished records become `interrupted` and keep their last summary with an explanatory error. Restoration never retries a task or resumes its provider session. Completed summaries remain available when the same actor address/package slot is reused. Retention is bounded, and neither summaries nor activity observations constitute a durable event audit log.
