# AOS framework work tracking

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

`work.accepted`, `work.started`, `work.progress`, terminal outcomes and `work.interrupted` are ordinary activity phases on `_events`. Current work changes publish standard revisioned deltas on `_state-changes`. Subscribe, fetch a snapshot and reconcile buffered deltas; resynchronize on a revision gap or actor identity change. Consumers must track their connection/freshness; these timestamps do not establish a latency guarantee.

`workProgressTool` and `workInstructions` supply the common `aos_update_work` interface used by Codex and Claude. It changes only the active task's summary, next step and request for input; it cannot change lifecycle status or claim tool evidence. The harness records acceptance/start, observed tool activity and provider completion. Terminal text is a bounded provider-output summary. The latest `session-report` and its trace remain transient and separate.

On stop or restore, unfinished records become `interrupted` and keep their last summary with an explanatory error. Restoration never retries a task or resumes its provider session. Completed summaries remain available when the same actor address/package slot is reused. Retention is bounded, and neither summaries nor activity outboxes constitute a durable event audit log.
