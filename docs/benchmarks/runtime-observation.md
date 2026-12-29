# Runtime observation measurements

For the latest results after serialization and authorization changes, see the [production release comparison](observation-fanout.md#release-comparison). The figures below document the earlier implementation.

The [runtime observation plan](../plans/runtime-observation.md) calls for measuring the cost of the new contract, including what happens when nobody is listening. With both hosts equally optimized and no observers, the new runtime added about **5–6 µs per request** on the native filesystem workload. Throughput fell by about **5–6%**. The much larger gains below from fixing validation include work the old runtime also did.

## Workload

A WebSocket client calls `list` on a native filesystem actor with an empty root. Each call changes its public state. Each observer connects on its own link. The baseline uses the previous host and its state outbox. The new host uses `_observe.state` on the exact filesystem actor. Both used the same requests, local transport and acknowledgement policy. The client sends no incoming trace context.

The short comparisons warm up with 15 requests, then time 300 sequential requests. The client samples events and resident memory 150 ms after the last reply. Short workload tables show medians across five runs with a fresh process for each configuration. Memory growth is relative to the end of warmup. These runs are sensitive to machine load and have too few samples to establish steady-state memory use or reliable tail latency.

## Matched release comparison

The baseline is the pre-observation `aos/0.3` host with its original state and activity outboxes. A disposable build applied the same immutable actor descriptions, compiled validators, single filesystem payload check, delivery lookup and `TCP_NODELAY` setting used by the current `aos/0.4` host. Source checks confirmed identical shared validator code, registration lookup, validation call, delivery lookup and control socket setting. Each filesystem loop has one payload check. The current executable is the unmodified optimized release build. Both used `cargo build --locked --release -p aos-native` with Rust 1.98.1, the same native dependency versions and Node 22.22.2 on the same Ryzen 9 5900X.

Each pair used a fresh process for each version, 500 warmup calls and 5,000 measured calls. Both versions ran first equally often. The client verified the final state and revision of 5,500 outside the timed interval. The fixed placement runs used CPU 1 for the client and CPUs 2–4 for the host. Columns for each version show medians across processes. Changes are medians of differences or ratios **within pairs**. Intervals are 95% percentile bootstrap intervals over 10,000 resamples of the pairs.

### No observers

| Scheduling and measurement | Pairs | Previous requests/s | Current requests/s | Paired throughput change (95% interval) | Paired p50 change |
| --- | --: | --: | --: | --: | --: |
| Fixed placement, profiler off | 16 | 10,936 | 10,349 | −5.24% (−6.32% to −4.25%) | +5.16 µs |
| Fixed placement, `perf stat` | 24 | 9,873 | 9,406 | −4.74% (−5.49% to −4.03%) | +5.41 µs |
| Normal scheduling, `perf stat` | 24 | 9,340 | 8,811 | −6.00% (−7.30% to −1.95%) | +5.62 µs |

With the profiler off, median round trip rose from 89.32 to 94.38 µs. The paired p95 change was +5.60 µs. With fixed placement, `perf stat` measured 74.18 versus 79.08 µs of host CPU time per request (+6.60% paired), 131,873 versus 152,062 user cycles (+15.58%) and 154,524 versus 189,450 user instructions (+22.67%). The native host used more instructions in all 48 profiled pairs. Client round trip also includes transport, scheduling and decoding. CPU work and elapsed latency measure different costs.

### What still runs without observers

The host still propagates trace context and maintains active work, timings, outcomes and capacity for observers that attach later. A separate diagnostic executable varied those paths in ten rounds of the same workload with fixed placement. Each row compares a temporary mode with all features enabled in that same executable. Each mode still completed every request and advanced the state to revision 5,500.

| Diagnostic change | Paired p50 change | Paired host CPU time change | Paired user instructions/request change |
| --- | --: | --: | --: |
| Use fixed IDs, keep the same trace fields | −0.93 µs | −1.11 µs | −2,322 |
| Omit outgoing trace context | −2.31 µs | −2.08 µs | −12,062 |
| Skip delivery and capacity measurements | −2.04 µs | −2.09 µs | −7,181 |
| Omit context and skip those measurements together | −5.86 µs | −5.71 µs | −42,267 |

Trace context added 127 JSON bytes per reply. Fixed IDs left reply size unchanged and the p50 interval for that experiment included zero (−3.88 to +0.05 µs). The effects interact, particularly in the instruction counts. Do not sum these rows or treat the last row as equivalent to the old outbox implementation. None of the diagnostic switches are in the runtime.

### Active state observers

The client subscribed each additional connection to the old state outbox or the current actor's `_observe.state` before warmup. The observers acknowledged immediately. The table shows 16 pairs per configuration with fixed placement and the profiler off. Each row compares the two implementations with the same number of state observers.

| State observers | Previous requests/s | Current requests/s | Paired throughput change (95% interval) | Paired p50 change |
| --- | --: | --: | --: | --: |
| 0 | 10,936 | 10,349 | −5.24% (−6.32% to −4.25%) | +5.16 µs |
| 1 | 7,906 | 7,295 | −6.59% (−10.13% to −5.58%) | +10.51 µs |
| 3 | 6,133 | 4,964 | −19.75% (−20.90% to −18.03%) | +36.89 µs |

Another 12 pairs with counters per active configuration gave −8.16% throughput with one observer (interval −10.29% to +0.89%) and −20.61% with three (−21.23% to −19.35%). Each implementation delivered all 616,000 expected updates including warmup across these profiled and unprofiled active runs. The client checked every consecutive revision after allowing 150 ms for delivery. Neither implementation required a resync.

In a separate one-observer measurement over 2,000 calls after 500 warmup calls, a state notice averaged 374 JSON bytes on the previous host and 791 on the current host, before WebSocket framing. With three observers the current host also executed about 393,000 additional user instructions per request. The [per-observer profile](observation-fanout.md) measures repeated serialization, record sharing and permission checks separately.

The comparison measures the net change from the original AOS outboxes to runtime observation on this loopback workload. The earlier host already computed state deltas. Both hosts keep their respective wire protocols. Results do not establish the cost for actors with different message sizes, handler durations or network delays.

## Effect of optimizing the initial implementation

Each of 12 rounds ran all three optimized Rust executables in rotating and reversed order. Each process handled 500 warmup and 5,000 measured requests with zero observers. The client ran on CPU 1, the native host on CPUs 2–4 and concurrent validation jobs on other cores. Linux `perf stat` measured only the native host during the timed loop. The table shows medians across processes. The last column gives the median percentage change within pairs from the initial observation implementation to the current one. It can differ from comparing the column medians directly.

| Measurement | Before observation | Initial observation | Current | Paired change |
| --- | --: | --: | --: | --: |
| Requests/s | 4,895 | 4,508 | 8,487 | +86.7% |
| Round trip p50, µs | 197.85 | 211.93 | 112.81 | −46.8% |
| Round trip p95, µs | 227.65 | 254.83 | 134.09 | −46.4% |
| Host task clock, µs/request | 171.89 | 183.87 | 86.12 | −53.7% |
| User cycles/request | 519,922 | 566,129 | 157,680 | −72.4% |
| User instructions/request | 1,032,229 | 1,127,170 | 189,431 | −83.2% |

Throughput improved in every round against both earlier builds. The median paired gain over the pre-observation build was 75.6%. That comparison includes improvements to pre-existing validation costs. It cannot measure the isolated cost of observation on an otherwise equally optimized runtime.

With normal CPU scheduling and no concurrent validation jobs, the optimized host also won all ten pairs against the initial observation build. Median throughput rose from 4,856 to 8,603 requests/s. The median paired gain was 78.4%, with a 95% bootstrap interval of 66.3% to 82.9% over 5,000 resamples. Median round trip fell from 200.71 to 110.96 µs and p95 from 239.70 to 136.89 µs. Instructions per request fell by 83.2% again.

### Validation and trace generation

Both hosts [compile incoming validators](../../crates/aos-core/src/schema.rs) at registration and share them with the immutable description. Native validation takes a reference under the router lock and checks the payload after releasing it. The filesystem actor validates once. The native Chat handoff rechecks the accepted delivery after queueing without repeating the JavaScript host's schema check. In separate `perf record` runs over 28,000 calls per version, JSON map subtree cloning accounted for 8.33% of direct cycle samples before optimization and fell below the 0.1% reporting threshold afterwards.

The [trace implementation](../../crates/aos-core/src/observation.rs) hashes ID components directly and encodes only the needed bytes. It shares the root hash between trace and send IDs and links a causal send directly to the processing span. In ten alternating pairs of 100,000 native operations, median generation time fell from 200 to 114 ns for a root, from 901 to 318 ns for a reply to an untraced request and from 551 to 241 ns with inherited context. These timings include allocation. The comparison checked identical native IDs for the same inputs. In a separate end-to-end comparison holding the schema and socket optimizations constant, switching trace generators alone had no clear throughput effect (−0.04% paired median, bootstrap interval −3.01% to +4.06%). Browser tests check trace relationships and flags. These timings measure native code.

### Outbound link pressure

The [native control transport](../../crates/aos-native/src/transport.rs) sends small frames for registration lifetime tracking and state observations in close succession. When these measurements were taken, it waited for the recipient to acknowledge a pinned publication before sending the next one. It now [sends ahead of the receipts](../architecture/routing-discovery.md#order-and-loss-on-a-link). Nagle's algorithm and delayed TCP acknowledgements could hold back the first notice for about 40 ms. At 5,800 updates/s the producer can generate over 230 changes in that interval, exceeding the 128-slot link queue even with a responsive observer.

To isolate the socket setting, each release variant ran five trials with one observer and five with three, using 1,000 calls after 15 warmup calls. The clock starts just before the first warmup request. Each of the 20 observer connections acknowledges immediately.

| Socket behavior after schema and trace optimization | Median first notice, one observer | Median first notice, three observers | Runs reporting state drops |
| --- | --: | --: | --: |
| Default TCP buffering | 41.11 ms | 39.42 ms | 10 of 10 |
| `TCP_NODELAY` on control links | 0.41 ms | 0.44 ms | 0 of 10 |

The final build also delivered all 80,240 notices across 16 observer streams in eight longer trials, each with 5,000 measured calls and 15 warmup calls. No drops or resync notices occurred. Higher network latency or a slow receiver can still cause pressure.

A separate test held the first acknowledgement for 350 ms. Previously the observer could stop at revision 129 of 315 because the rejected update never reached the remote inbox. That inbox could not signal readiness. Each full link now retains one weak wakeup per blocked source. When a slot opens, the source rechecks the live watch and permissions before sending `state.resync`. Across 12 delayed observer streams, each received one resync for revision 315 after the first 129 deltas. The [regression test](../../scripts/js/observation.test.mjs) exercises this without relying on a delay timer or another state change. Observers still need to read a fresh snapshot after a gap.

### Current short release workload

The [release benchmark](../../scripts/benchmark-observation.mjs) ran five times with normal CPU scheduling. Each configuration received 315 accepted calls including warmup. Use the longer paired trials above for comparisons across builds.

| Subscriber | Requests/s | Median ms | p95 ms | p99 ms | RSS KiB | Growth KiB |
| --- | --: | --: | --: | --: | --: | --: |
| None | 6,335 | 0.151 | 0.200 | 0.369 | 25,148 | 1,028 |
| One state observer | 5,443 | 0.176 | 0.212 | 0.359 | 25,736 | 716 |
| Three state observers | 3,865 | 0.234 | 0.377 | 0.962 | 26,180 | 700 |
| One observer rejecting after 50 ms | 6,009 | 0.163 | 0.191 | 0.250 | 26,352 | 1,664 |
| Caller observing traces | 1,937 | 0.496 | 0.660 | 0.886 | 25,336 | 716 |

All 20 responsive state streams received 315 notices through revision 315 with zero drops or resyncs. The rejecting observer produced 190 recorded state losses in each run at the sampling point. Negative receipts can arrive later and a failed resync can count as a loss. Each trace run delivered all 315 completed processing spans. Median queue p50/p95/p99 were 0.030/0.043/0.052 ms and handler times were 0.037/0.062/0.088 ms.

## Original release profile without observers

The matched Linux builds used `cargo build --locked --release -p aos-native`, Rust 1.98.1, Node 22.22.2 and a Ryzen 9 5900X. The two source snapshots were taken immediately before and after the observation changes on the same development branch. The client made 500 warmup and 5,000 timed calls per process. No observer was registered, including for metrics. Linux `perf stat` attached to the native host only for the timed loop. Client time includes transport and decoding. User-space cycles and instructions exclude the client and kernel.

In 12 pairs, the client ran on CPU 1 and the host on CPUs 2–4, with each version running first six times. The first two columns are medians across processes. The last column is the median of the change within each pair, so it can differ from subtracting the first two columns.

| Measurement                 |  Previous |       New | Paired change |
| --------------------------- | --------: | --------: | ------------: |
| Requests/s                  |     5,238 |     4,960 |        −4.72% |
| Median round trip, µs       |    186.33 |    195.95 |         +9.46 |
| Host task clock, µs/request |    163.35 |    172.39 |         +7.82 |
| User cycles/request         |   516,533 |   553,328 |       +36,802 |
| User instructions/request   | 1,032,747 | 1,127,203 |       +95,102 |

Median round trip and instruction count increased in all 12 pairs. Throughput fell in nine. The 95% bootstrap interval for the median paired throughput change was −5.86% to −1.43% using 5,000 resamples of the pairs. A second comparison with normal CPU scheduling over ten pairs gave −4.99% throughput, +10.02 µs median round trip and +94,785 instructions per request.

### Where the extra time goes

Separate `perf record` runs sampled user cycles over 28,000 calls after 700 warmup calls on each release host. There were 18,791 samples before and 20,378 after, with no reported sample loss. In the new host, the self samples included 9.30% in `_int_malloc`, 8.20% in cloning JSON map subtrees, 6.88% in `cfree` and 0.26% in `Source::transition`. The old host also spent substantial time copying and freeing JSON. These shares describe the whole host. Inlining and shared allocator costs make them insufficient to attribute the difference.

The original [filesystem loop](../../crates/aos-native/src/filesystem.rs) validated the same `list` twice, once on entry and again after the temporary-folder branches. Each [validation](../../crates/aos-native/src/runtime.rs) went through `Context::description` and `Host::record`, cloning the registration and its entire JSON description under the router lock before selecting one definition. The [runtime controls](../../crates/aos-core/src/schema.rs) add nine definitions and the old contract loses four. The description grew from 28 to 33 entries, or 9,005 to 9,988 bytes serialized. The selected `list` entry alone serialized to 257 bytes. These sizes characterize the JSON trees, not the number of bytes allocated.

To isolate the effect, temporary release builds ran eight rounds of 3,500 timed requests per variant after 400 warmup calls. Each control used the same diagnostic binary as its corresponding variant. The first two rows compare the new and previous hosts with the same validation strategy. The remaining rows change one aspect of the new host against its own diagnostic control.

| Experiment | Paired median round trip change | Paired user instructions/request change |
| --- | --: | --: |
| New versus previous, original validation | +10.26 µs | +95,529 |
| New versus previous, both copying only the selected entry | +4.51 µs | +11,442 |
| New host, omit outgoing trace context | −2.77 µs | −21,382 |
| New host, bypass delivery accounting and capacity recording | −0.80 µs | −6,599 |
| New host, copy only the selected entry, validate twice | −66.88 µs | −805,850 |
| New host, copy only the selected entry, validate once | −74.76 µs | −893,841 |

Narrowing the lookup on both hosts removed about 88% of the additional instructions and 59% of the additional user cycles, using the median fraction across rounds. The much larger savings within the new host include work already present in the previous host. The experiments overlap and their savings cannot be added. They were diagnostic changes in isolated builds.

Even with an empty observer list, the [host](../../crates/aos-native/src/runtime.rs) generates and propagates trace context. Reply JSON grew by 127 bytes per call in a separate 2,000-call comparison. The [execution tracker](../../crates/aos-core/src/observation.rs) timestamps transitions and updates active work, counters and histograms before checking for trace observers. This lets a late observer see outstanding work. The runtime skips creating live span notifications when there is no interest.

## Original short release comparison

| Host | Observers | Requests/s | Median ms | p95 ms | p99 ms | RSS KiB | Growth KiB |
| --- | --: | --: | --: | --: | --: | --: | --: |
| Previous | 0 | 4,013 | 0.239 | 0.303 | 0.411 | 24,672 | 640 |
| New | 0 | 3,986 | 0.245 | 0.296 | 0.372 | 25,196 | 932 |
| Previous | 1 | 3,224 | 0.302 | 0.384 | 0.487 | 25,716 | 1,108 |
| New | 1 | 3,191 | 0.305 | 0.397 | 0.646 | 26,224 | 1,276 |
| Previous | 3 | 2,730 | 0.337 | 0.482 | 0.745 | 26,672 | 1,640 |
| New | 3 | 2,879 | 0.330 | 0.454 | 0.725 | 28,028 | 2,580 |

The short zero-observer result was down 0.7%. Prefer the longer paired runs for estimating the regression. With a remote observer rejecting each delivery after 50 ms, the new host completed 3,976 requests/s and recorded 189–190 losses at the sampling point. Subscribing the caller to traces yielded 1,653 requests/s and all 315 completed processing spans in every run. Median queue p50/p95/p99 were 0.031/0.045/0.053 ms and handler times were 0.141/0.179/0.231 ms.

Even responsive observers missed some deltas at release speeds. The new host reported drops in two of five single-observer runs and four of five three-observer runs. The previous host also delivered fewer than 315 updates in some runs. In ten follow-up runs on the new host, event counts stayed unchanged between 150 and 850 ms after the last reply. The 20 streams received 14 resync notifications in total and each ended at revision 315, matching `get-state`. Diagnostic logging in separate runs confirmed full outbound channels. The client counted notices and checked revisions without rebuilding each observer's view. Drop counters can include failed resync attempts.

## Original short debug comparison

The original debug measurements used the same machine after application tests and builds finished.

| Host | Observers | Requests/s | Median ms | p95 ms | p99 ms | RSS KiB | Growth KiB |
| --- | --: | --: | --: | --: | --: | --: | --: |
| Previous | 0 | 1,289 | 0.728 | 0.843 | 2.598 | 51,644 | 640 |
| New | 0 | 1,202 | 0.799 | 0.968 | 1.142 | 52,548 | 1,072 |
| Previous | 1 | 812 | 1.199 | 1.395 | 1.797 | 52,764 | 772 |
| New | 1 | 818 | 1.107 | 1.415 | 3.207 | 53,248 | 1,092 |
| Previous | 3 | 611 | 1.522 | 2.563 | 3.967 | 53,212 | 580 |
| New | 3 | 585 | 1.653 | 2.142 | 3.757 | 54,264 | 788 |

All responsive state observers received all 315 updates in each run, including warmup. Without observers, median throughput fell by 6.7%. The runtime tracks active work, accumulates measurements and propagates trace context even in that case. Throughput changed by less than 1% with one observer and fell by 4.3% with three. In a separate five-run comparison during concurrent application tests and builds, throughput without observers fell from 884 to 687 requests/s (22%). The difference between runs makes shared machine load a significant source of uncertainty. Memory samples over this short run cannot establish steady-state usage.

### Debug pressure and timing

- With one remote observer delaying each mailbox rejection by 50 ms, calls still completed at a median 919 requests/s. The source reported 189 to 190 state losses at the sampling point. More rejections were still in flight, so this is a lower bound. The observer never accepted data. Recovery requires actual capacity to return.
- A separate run subscribed the caller to all filesystem traces. Median throughput was 338 requests/s. All five runs reported 315 accepted calls and 315 completed processing spans. Median queue p50, p95 and p99 were 0.315, 0.466 and 0.614 ms. Handler times were 0.881, 1.232 and 1.638 ms. Live trace fan-out is expensive. Use filters and stable sampling when the full trace is unnecessary.
- The [native tests](../../crates/aos-native/src/observation.rs) and [mounted browser test](../../scripts/js/token-auth.test.mjs) fill a real inbox and release it after the last delta. They check recovery without another edit. The runtime reuses the mailbox capacity for the per-source pending update queue. Overflow advances only matching watch sequences. Lost state causes a resync notice and a fresh snapshot replaces the stale view.
- The [export test](../../scripts/js/observation.test.mjs) routes a completed OTLP JSON span to a separate actor, checks the metrics and logs mapping and counts rejection by an unavailable destination. An authorized destination actor owns the collector transport. This test makes no external network request.

## Reproduce the current workload

Run from the repository root with the [build environment](../development/building.md) available.

```sh
cargo build --locked -p aos-native
node scripts/benchmark-observation.mjs 300
```

The [benchmark](../../scripts/benchmark-observation.mjs) prints one JSON record per configuration. Run it on an idle machine for performance comparisons and retain the output alongside the build revision. The [actor guide](../../packages/aos/README.md#instrument-and-export) describes the signals and exporter.

For the short release workload, use the same command with `--release`. Each record includes the selected profile, the time from the first warmup request to each observer’s first notice, the last observed revision and the number of resyncs.

```sh
cargo build --locked --release -p aos-native
node scripts/benchmark-observation.mjs --release 300
```
