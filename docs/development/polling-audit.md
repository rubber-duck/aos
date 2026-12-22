# How AOS waits for changes

The December 2026 audit traced recurring status reads, queue scans and lifecycle checks in AOS. The [observation contract](../architecture.md#observation-audit-and-resumable-state) applies equally to a new viewer and a reconnecting one. Subscribe before taking a snapshot, apply newer revisions and reconcile gaps. For a single local transition, register a waiter before checking the condition. Always recheck authority at the operation.

## Actor observation

- **Graph.** [Watches](../architecture/knowledge-graph.md#watches) push private invalidations to the same `ActorRef` on either side of a mount. Only a failed delivery can schedule a retry. Lease renewals maintain ownership and never fetch changes.
- **Access Control.** [Browser authorization](../../runtime/browser/host.mjs) subscribes to [server authorization](../../crates/aos-native/src/authorization/access.rs) once per operator connection. The initial result carries the count and version. An empty invalidation prompts an authorized count read. [The tray](../../apps/ipp/web/access.mjs) rejects stale versions and the open view refreshes even when the count stays the same. [Chat](../../apps/ipp/chat/index.ts) observes permission changes independently of transcript activity.
- **Browser session.** [The world worker](../../apps/ipp/web/aos-worker.mjs) verifies the session on attachment. Loading an application checks its build identity. Signed authorization snapshots reset a 15-second deadline for a silent server. The worker no longer requests session state on a timer.
- **Child processes.** [The host](../../crates/aos-native/src/process_actor.rs) wakes attached waiters on child exit and retains the terminal result for late callers. A [tool collection](../../packages/agent-tools/process.ts) waits within its yield budget. The explicit tool name `process_poll` remains available. Exit and EOF on the two pipes are independent. See the [process contract](../architecture/os-services.md).
- **Voice.** [The server](../../crates/aos-native/src/app_voice.rs) follows the agent's state and reports termination to the connected browser session. [Negotiation](../../packages/agent-runtime/realtime.ts) waits for SDP, readiness or failure. [Media queues](../../crates/aos-native/src/media/queue.rs) wake on data, capacity and closure. Browser microphone sampling still drives the level meter in the tray.
- **Chat.** [The session client](../../apps/ipp/chat/session.ts) follows one cursor-based subscription. A finite catch-up page or an explicit history query does not start a recurring read.

## Runtime waits and streams

- The [browser worker](../../runtime/browser/actor.mjs) schedules a drain when the [bridge queue](../../runtime/js/actor.js) becomes nonempty. The [native host](../../crates/aos-native/src/js_host.rs) waits for messages, results, shutdown or the nearest timer. The independent [VM watchdog](../../crates/aos-native/src/js_vm.rs) waits for evaluation or deadline changes and can still interrupt stuck code.
- [Long-lived pipe readers](../../packages/os-process/index.ts) use `read-wait`. After the [transport handshake](../../crates/aos-native/src/transport.rs), a silent pipe can remain open until data, EOF, cancellation, revocation or disconnect. A caller that specifically requests a bounded read can still receive `pending` after 250 ms. RPC deadlines run independently of incoming bytes.
- [Host lifecycle](../../crates/aos-native/src/runtime.rs) and [policy changes](../../crates/aos-native/src/authorization.rs) wake checks for owned resources, including mounts, processes, WebSockets, audio, media, language servers and graph watches. Notifications are coalescible. Only a fresh check establishes whether a specific owner or grant still exists. Graph leases schedule the earliest expiry.

## Timing and diagnostics

The [semantic transport](../../scripts/js/semantic-transport.mjs) timestamps completion events on receipt. [Session](../../scripts/js/benchmark-session.mjs), [IPP](../../scripts/benchmarks/ipp-screen.mjs) and [delegation](../../scripts/benchmarks/harness-delegation.mjs) benchmarks match the request against buffered and new arrivals. Disconnect rejects outstanding waiters. The live [inbox](../../scripts/js/agent-inbox-live.mjs) and [voice](../../scripts/js/voice-live.mjs) probes follow actor events.

### Idle worker check

On 18 December 2026, a three-second idle sample on the Linux development host compared the previous timer-based workers with the change-driven workers. The browser probe counted calls to `__aosDrain` inside headless Chromium workers after startup. The native probe sent `echo` to each counter actor, waited for the workers to settle, measured the change in `voluntary_ctxt_switches` for their V8 and watchdog threads under `/proc`, then checked that the actor still replied.

| Three-second sample | One actor before | One actor after | Five actors before | Five actors after |
| --- | --: | --: | --: | --: |
| Browser queue drains | 750 | 0 | 3,737 | 0 |
| Native voluntary context switches | 945 | 0 | 6,629 | 0 |

These are separate measures of idle activity. They exclude rendering, network traffic and unrelated host threads. Exact counts vary with scheduling. For a regression check, look for recurring drains or wakeups on an idle actor and verify prompt delivery after idle.

## Deliberate exceptions

- The [IPP desktop example](../../scripts/js/fixtures/ipp/desktop/index.ts) can only query attachment retirement by receipt. After detach it backs off from 16 to 250 ms with an eight-second budget.
- Token heartbeats, clocks, rendering, active audio pacing, output batching, shutdown and negotiation deadlines, and bounded failure retries serve independent purposes. They do not sample another actor's state on an idle interval.
