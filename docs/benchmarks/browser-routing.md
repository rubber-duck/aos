# Profiling local browser observation delivery

**The router already runs in Rust. Most of the extra calls come from how JavaScript connects its operations.** A release experiment moved local notification creation and acceptance into the Rust drain. The median visible round trip fell from **481.5 to 374 µs**. Estimated incremental time per notification fell from **145.5 to 92.25 µs**. This was an isolated experiment with one successful local traffic observer. The experiment left the runtime unchanged.

The [implementation and matched release measurements](browser-delivery.md) cover the subsequent change to the browser host. The counts below describe the earlier route.

## Why nine calls become ten here

The [earlier count](browser-traffic.md#why-91-calls-produced-no-display-update) divided the work into nine calls per notification plus shared drains. The current traffic filter selects one acceptance for the request and one for the reply. Each lands in a separate drain in this workload. That makes 20 extra calls per round trip, taking the total from 16 to 36. Each call to [BrowserHost.core](../../runtime/browser/host.mjs#L92) invokes three WASM exports to allocate input, run the operation and free output. These counts describe logical core operations.

1. [Emit a route record](../../runtime/browser/host.mjs#L196) and [drain the source](../../runtime/browser/host.mjs#L1197) asynchronously. The core filters authorized watches and returns recipients, payloads and shared records.
2. Build an envelope in JavaScript. [trace.send](../../runtime/browser/host.mjs#L740) constructs trace context even for an observation with automatic tracing disabled.
3. [route](../../runtime/browser/host.mjs#L771) checks the source. [enqueueSelected](../../runtime/browser/host.mjs#L813) selects local or remote delivery. [deliver](../../runtime/browser/host.mjs#L874) checks the source and selects again. It also handles peer ingress and replies. An observation to one exact local registration takes this whole path.
4. [accept](../../crates/aos-browser/src/lib.rs#L273) checks the source and [pinned target](../../crates/aos-core/src/routing.rs#L329) internally again. It checks size, credentials, the callback, the watch and capacity before recording a delivery. For the measured local path this already supplies the identity checks done by four separate core calls.
5. [begin and complete](../../runtime/browser/host.mjs#L939) bracket asynchronous execution. A queued delivery can still be cancelled. Completion depends on what the handler actually did.

## Matched release experiments

| Local traffic path | Calls per round trip | Observer off | Observer on | Extra time per notice | Paired round-trip change with observer |
| --- | --: | --: | --: | --: | --: |
| Current | 36 | 191 µs | 481.5 µs | 145.5 µs | Baseline |
| Reuse exact target, skip both source and selection pairs | 28 | 192 µs | 439.5 µs | 122.75 µs | −9.3% |
| Construct and accept inside the Rust drain via the existing JSON operation | 24 | 192 µs | 389 µs | 99 µs | −18.5% |
| Construct and accept inside the Rust drain via a typed envelope | 24 | 190.5 µs | 374 µs | 92.25 µs | −22.8% |

The first experiment used the unchanged release WASM. Both Rust experiments generated the observation envelope in the core, ran acceptance there, and returned accepted envelopes to the ordinary JavaScript queue. The typed variant passed a Rust `Envelope` into the same acceptance logic, with an explicit size check. The four remaining calls per notice were `emit`, `drain`, `begin` and `complete`.

The typed path reduced estimated per-notice cost by 36.3% in the median paired comparison (95% bootstrap interval 28.8–39.9%). The extra difference between the two Rust variants was inconclusive. The interval for their paired round-trip change spans −12.0% to +4.1%.

## Where time goes

A second set of runs timed each core operation for the current route. The two sender and target pairs cost about 25 µs together. Acceptance was the most expensive operation. Times are µs per notification.

| Core operation | Calls | Encode and copy in | WASM call | Decode and free | Total |
| --- | --: | --: | --: | --: | --: |
| `emit` | 1 | 5.1 | 6.6 | 0.8 | 12.5 |
| `drain` | 1 | 2.7 | 12.8 | 5.1 | 20.6 |
| `trace.send` | 1 | 3.4 | 3.5 | 1.5 | 8.3 |
| `source` | 2 | 5.1 | 4.4 | 1.5 | 10.9 |
| `select` | 2 | 5.0 | 5.9 | 2.3 | 13.9 |
| `accept` | 1 | 6.3 | 34.0 | 1.5 | 41.8 |
| `begin` | 1 | 2.7 | 1.8 | 0.7 | 5.2 |
| `complete` | 1 | 2.9 | 5.5 | 0.8 | 9.2 |
| **Total** | **10** | **34.0** | **74.4** | **14.1** | **122.5** |

Input includes JS serialization, UTF-8 encoding, WASM allocation and copying. Output includes decoding, JS parsing and freeing WASM memory. The middle column includes Rust JSON processing inside [aos_call](../../crates/aos-browser/src/lib.rs#L1216). The timers cover the bridge only. They exclude JavaScript envelope construction, size checks, cloning, scheduling and the display callback. They do not measure raw function-call latency in isolation.

The current path moved about 3,369 input bytes and 1,373 output bytes per notification. The typed experiment moved 1,277 in and 1,323 out. The largest saving came from keeping the notification inside Rust for acceptance after the drain. The JavaScript handler still needs a copy of the envelope.

A separate release adapter with internal timing hooks attributed about 24% of time inside the notification WASM calls to parsing input, 61% to running the operations and 15% to preparing responses. Within the WASM portion of `accept`, input parsing, decoding the typed envelope and serializing it again for the size check together occupied roughly 47%. The policy and [token path](../../crates/aos-browser/src/lib.rs#L111) occupied 32%. Source and target checks, record lookup and trace validation together occupied about 4%. The identity checks themselves are cheap relative to how often the bridge asks for them.

The internal hooks increased measured WASM time from 74.4 to 93.4 µs per notice. Treat those percentages as approximate. The [size check](../../crates/aos-browser/src/lib.rs#L819) still matters when constructing a typed envelope internally. Avoid serializing the same content twice by measuring a validated encoding once where feasible.

Separate Chromium CPU profiles sampled the actual worker at a requested interval of 150 µs for three runs of 5,200 requests per case. With observation enabled, the drain callback and its callees appeared on 16,284 of 37,462 sample stacks (43.5%) in the current path and 8,304 of 30,339 (27.4%) with typed delivery. With observation off, neither version recorded that callback. These are inclusive shares of each profile, independent of the wall-clock results.

The phase measurements use four runs of 3,600 instrumented round trips in cross-origin isolated workers. Cell medians were calculated independently, so rows need not sum to the totals. Profiling ran separately from the eight uninstrumented timing rounds. The reported speedups use only the uninstrumented rounds.

## Recommended boundary

Start with exact local observations. Keep filtering, source and target validation, credential and watch checks, capacity, acceptance and loss accounting together in the Rust core. Return accepted deliveries to JavaScript for scheduling. Keep actual handler start, failure and completion observable at their execution boundaries. Remote observations still need peer translation, queue management and transport.

The fixture assumes one live, local traffic listener. It uses the current host ID sequence and a shared drain timestamp for accepted work. A production version needs collision-free message IDs, one outcome per recipient on partial failure, and tested ordering under concurrent observers, revocation, capacity changes and retirement. Preserve per-recipient payload isolation and avoid expanding shared records into large repeated responses for fan-out. These trials make no performance claim for remote observers, fan-out or arbitrary application messages.

## Method

[Run medians, operation counts, timer breakdown and CPU samples](browser-routing.json) cover the [browser benchmark](../../scripts/benchmarks/browser-traffic.mjs) with the IPP traffic filter and both token optimizations. Each visible round trip used a trusted sender and a local echo actor, one request and one reply. The worker waited for the response and actor queues. Rendering is outside the measurement.

Eight rounds used all four variants with balanced ordering on CPUs 2–4. In each variant a fresh Chromium worker ran without the display, then another ran with it. Each warmed up for 1,200 requests and timed nine batches of 100. A separate 200 requests counted operations and checked acceptance type, direction, exact registration, sequence, trace flags, endpoint addresses and the absence of unfinished deliveries. The sequence check started after the 4,200 expected warmup and timed notices. With the observer disabled no notices were expected.

Times are medians of run medians. Extra cost per notice is the median of each run's on-minus-off time divided by two. It includes the display callback, queueing and other host work. Changes are medians of within-round percentages. Intervals use 10,000 bootstrap resamples of the eight rounds.

The release host ran on a Ryzen 9 5900X with Rust 1.98.1, wasm-bindgen 0.2.129, Node 22.22.2 and Chromium 156.0.8078.4. The baseline uses the exact WASM and host from the [filter comparison](browser-traffic.json). The probes ran on private copies of the host and adapter. The Rust variants changed only the browser adapter.
