# Browser traffic observation in release builds

With the IPP traffic display attached, a local `get-state` round trip fell from **1,231.5 to 191 µs**. It now generates **zero observer notifications** and the same 16 JS/WASM calls as running without the display. A visible `echo` round trip still reports both directions and fell from **1,203.5 to 491 µs**.

The [subsequent routing change](browser-delivery.md) further reduces the calls needed for local traffic. The measurements below isolate the earlier filtering change.

## Why 91 calls produced no display update

The [IPP worker](../../apps/ipp/web/aos-worker.mjs#L218) attached a traffic observer even for routine state reads. It opened an unrestricted `_observe.traces` watch on the router. Both the request and its reply generated `route.attempt`, `span.started`, `route.accepted` and `span.ended`. The browser delivered all eight through ordinary actor inboxes. Only then did the listener discard six events by type and the remaining two by operation.

| JS calls into the WASM core per round trip | No observer | Original observer | Filtered state read | Filtered echo |
| --- | --: | --: | --: | --: |
| `trace.send` | 2 | 10 | 2 | 4 |
| `source` and `select` | 7 | 39 | 7 | 15 |
| `emit` | 0 | 8 | 0 | 2 |
| `drain` | 0 | 3 | 0 | 2 |
| `accept`, `begin` and `complete` | 3 | 27 | 3 | 9 |
| `wait`, `reply.sent`, `reply-validate` and `unwait` | 4 | 4 | 4 | 4 |
| **Total** | **16** | **91** | **16** | **36** |

Each extra notification cost nine calls, including emission and delivery. Three drain calls accounted for the rest. The [follow-up routing profile](browser-routing.md) breaks down these calls and measures accepting local notifications inside WASM. In a separate Chromium page CPU profile of the quiet workload, the drain and dispatch callback appeared on 2,534 of 4,011 sample stacks before filtering and 0 of 3,935 after. The profile used a 250 µs sampling interval. Those shares describe time in the callback and its callees. They cannot be added to the worker latency results.

## Where filtering happens

[IPP](../../apps/ipp/web/traffic.mjs#L13) supplies the quiet operation names. [BrowserHost](../../runtime/browser/host.mjs#L251) asks only for `route.accepted`, `route.enqueued` and, since the World shows what became of a question, `route.settled`. That third notice per visible request came after the measurements below. The [router](../../runtime/browser/host.mjs#L37) combines active watch filters when they change and tests membership before timing a send, building a record or calling WASM to emit it. Message execution and accounting still run. The [core](../../crates/aos-core/src/observation.rs#L401) enforces authorization, filtering and sampling for each watch. A separate full trace observer still receives all eight events. Releasing it restores the quiet path.

[Chromium coverage](../../scripts/js/browser-host.test.mjs#L473) compares the actual call sequence, exercises overlapping filters and checks visible requests, replies and failures. The [two-host test](../../scripts/js/browser-host.test.mjs#L10) checks the outbound enqueue and inbound acceptance under colliding host aliases.

The display still owns decisions about private paths, self-traffic, Chat, batching and reduced motion. A non-quiet operation can still produce a notice that the Shell chooses to hide. This work leaves the native Chat projection unchanged.

## Matched release results

Both builds include [indexed token cleanup](token-store.md) and [credential lookup](credential-lookups.md). The older 6.446 ms figure in the [original profile](aos-performance-2026-12-28.md#browser-traffic-and-discovery) predates those fixes. Each build here used its matching browser host, traffic listener and WASM bindings.

| Worker workload | Before | After | Paired time change (95% interval) |
| --- | --: | --: | --: |
| `get-state`, display observer off | 190.5 µs | 194 µs | +0.3% (−1.1 to +2.1) |
| `get-state`, display observer on | 1,231.5 µs | 191 µs | −84.4% (−85.2 to −83.9) |
| `echo`, display observer off | 189 µs | 188 µs | −1.3% (−5.7 to +5.5) |
| `echo`, display observer on | 1,203.5 µs | 491 µs | −59.6% (−61.7 to −57.5) |

On the filtered build, enabling the display changed quiet request time by −0.8% (−5.1 to +2.2) across paired runs. The interval spans zero, so these runs cannot resolve a cost for quiet requests. For visible requests, the two extra deliveries and display processing added 305.5 µs per round trip in the median pair.

The worker waited for the reply, receiver and traffic queues. Every quiet case completed with no displayed signals. Visible traffic reached the Shell callback with the correct endpoints and reply direction. The measurement excludes rendering and the final wait for the display batch to flush.

## Native checks

The shared trace filter also runs on native hosts. The [paired fan-out workload](observation-fanout.md#release-comparison) used ten alternating pairs of fresh native hosts per observer count, 350 warmup requests and 3,500 timed filesystem `list` requests. Each build delivered all 154,000 expected state updates in order with zero resyncs.

| State observers | Before | After | Paired throughput change (95% interval) |
| --- | --: | --: | --: |
| 0 | 94.91 µs | 95.77 µs | −0.7% (−1.9 to +3.4) |
| 1 | 123.51 µs | 121.33 µs | +1.4% (−2.2 to +4.6) |
| 3 | 154.03 µs | 154.60 µs | +0.2% (−4.7 to +8.1) |

Across five additional runs of the standard release benchmark, every responsive state observer received all 315 revisions and every trace run produced 315 spans. Only the deliberately rejecting peer recorded drops.

## Reproduction

[Measurements and artifact hashes](browser-traffic.json) include per-run medians and exact instrumented counts. The [benchmark](../../scripts/benchmark-browser-traffic.mjs) launches a [fresh Chromium worker](../../scripts/benchmarks/browser-traffic.mjs) per case. Run from the repository root with the pinned wasm-bindgen CLI on the path.

```sh
cargo build --locked --release --target wasm32-unknown-unknown -p aos-browser
wasm-bindgen --target web --out-dir work/browser/release target/wasm32-unknown-unknown/release/aos_browser.wasm
node scripts/benchmark-browser-traffic.mjs
cargo build --locked --release -p aos-native
node scripts/benchmark-observation.mjs --release 300
```

The machine used a Ryzen 9 5900X, Rust 1.98.1, wasm-bindgen 0.2.129, Node 22.22.2 and Chromium 156.0.8078.4. The browser ran on CPUs 2–4 after repository validation. In each of eight alternating pairs, both versions ran with the observer off and on. Each worker warmed up for 1,200 requests, then timed nine batches of 100 serial requests. The table reports the median of the run medians. A separate 200 requests counted calls into `BrowserHost.core` and accepted notifications. Counts agreed across runs. Percentage changes use the median within-pair ratio, which can differ from the ratio of the two medians. Intervals use 10,000 bootstrap resamples of the pairs.
