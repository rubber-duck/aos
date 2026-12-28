# Cost per state observer

Sharing encoded state, reusing translated frames and caching watch authority **improved throughput by 30.4% with three responsive state observers**. Median round-trip time fell by about 47 µs. The separate [profile before sharing](#profile-before-sharing) and prototype explain the costs that motivated this change.

## Release comparison

This pass kept the same schema and validation optimizations in all three native release builds. The [old outboxes](runtime-observation.md#matched-release-comparison) use `aos/0.3`. The two `aos/0.4` builds are the production code immediately before and after the changes below. The comparison with old outboxes includes all differences between the hosts, including the latest frame reuse on ordinary replies. It measures the net implementation change.

Each of 12 rounds ran all three executables in rotating and reversed order. Each process warmed up with 350 requests, then timed 3,500 sequential `list` requests with the profiler off. We kept the Node driver on CPU 1 and the host on CPUs 2–4 of the same Ryzen 9 5900X. The table shows median requests per second and median within-round throughput changes. Parentheses give 95% bootstrap intervals over 10,000 resamples of the rounds.

| Observers | Old outboxes | Before this pass | After | Change this pass | Change vs. old outboxes |
| --- | --: | --: | --: | --: | --: |
| 0 | 10,824 | 10,136 | 10,430 | +2.3% (+1.8 to +3.4) | −3.3% (−5.7 to +0.8) |
| 1 | 7,703 | 7,055 | 7,992 | +13.3% (+10.2 to +16.4) | +3.8% (+2.3 to +14.0) |
| 3 | 6,020 | 4,829 | 6,249 | +30.4% (+26.5 to +35.0) | +6.1% (+0.1 to +22.4) |

Median round-trip latency fell from 95.46 to 92.99 µs without observers, from 127.48 to 111.75 µs with one, and from 187.58 to 140.82 µs with three. On this workload the first observer now adds about 19 µs. Going from one to three adds about 15 µs per extra observer. With no observers the old outboxes measured 89.29 µs. The throughput interval against that older baseline spans zero.

Eight additional pairs per configuration used Linux `perf stat` on the host for 4,000 requests after 400 warmup calls. Host time sums CPU time across threads. User instructions exclude the client.

| Observers | CPU before, µs/request | CPU after, µs/request | Instructions before | Instructions after |
| --- | --: | --: | --: | --: |
| 0 | 80.32 | 76.75 | 189,155 | 174,797 |
| 1 | 138.00 | 116.37 | 465,991 | 284,557 |
| 3 | 223.93 | 172.35 | 1,023,038 | 496,583 |

For a larger change, two disposable release builds added the same 64 changed rows to the filesystem actor's state on every call. The state record averaged 4,060 bytes in the captured fixture, compared with 153 bytes for the normal change. With three observers, eight pairs of 1,250 requests after 150 warmup calls improved from 2,096 to 3,234 requests/s. The paired change was **+53.4%** (95% interval +22.8 to +66.4). Median round trip fell from 413 to 232 µs. This synthetic case includes updating and diffing those rows in both builds.

### What changed

- Each host serializes an opaque state record once per event for matching remote observers. Each recipient gets its own translated addresses, watch ID, sequence, delivery identity and acknowledgement. Local handlers get owned data. Trace and activity records can require per-peer address rewriting.
- The [native transport](../../crates/aos-native/src/transport.rs) sends the validated [translated bytes](../../crates/aos-native/src/wire.rs) directly or wraps them in token frames. [Browser drains](../../crates/aos-browser/src/lib.rs) pass each shared record across WebAssembly once. The [browser transport](../../runtime/browser/token-link.mjs) can reuse an exact envelope for token acquisition and delivery. The host checks control sizes in bytes both before and after translation.
- Watch maintenance and delivery still check authority. [Watch::permitted](../../crates/aos-core/src/observation.rs) reuses the positive decision at an unchanged policy revision. On a change, the watch must still have its original grants. Additional guards are live because they can change independently. The [native listener](../../crates/aos-native/src/observation.rs) stays armed during delivery so an idle watch can be retired. Notifications already in flight can arrive after revocation.

In separate `perf record` runs of 18,000 requests with three observers, direct samples in `Authorization::resolve` fell from 577 to zero. JSON string escaping fell from 688 to 546 samples. These were fixed-period user cycle samples on the native host, with no samples reported lost. Validation ran concurrently with sampling. These counts locate work and do not establish throughput or prove a function is never called.

Across these runs the updated host and larger fixture delivered all 359,200 expected state changes, including warmup, with no gaps or resyncs. An additional capture verified 1,380 frames across both builds, three recipients and both record sizes. It checked the record contents, translated addresses, watch, sequence, request, destination, delivery identity and causal fields. [The integration tests](../../scripts/js/token-auth.test.mjs) also cover token reuse from one browser source to two native watchers, revocation of a cached callback, and recovery after inbox pressure. The throughput measurements use native trusted loopback links. They do not measure browser or token-link throughput.

Five separate runs of `node scripts/benchmark-observation.mjs --release 300` exercised the maintained pressure and tracing cases. Every responsive observer received all 315 revisions per run, including warmup. A peer deliberately rejecting after 50 ms caused 189–190 recorded state losses by the sampling point. The separate trace runs delivered all 315 completed processing spans each time. These short runs use normal CPU scheduling and a different client layout.

## Profile before sharing

Each observer used its own trusted loopback WebSocket and immediately acknowledged pinned deliveries. Linux `perf stat` measured only the native host. The Node client ran on CPU 1 and the host on CPUs 2–4. Each of 12 rounds used a fresh host for each observer count, rotating and reversing the order. The client warmed up with 450 calls, timed 4,500 sequential `list` calls and checked every revision after a 150 ms drain period.

| State observers | Requests/s | Round trip p50, µs | Host CPU, µs/request | User instructions/request |
| --- | --: | --: | --: | --: |
| 0 | 9,340 | 104.41 | 79.38 | 189,312 |
| 1 | 7,011 | 132.91 | 136.52 | 465,098 |
| 3 | 4,853 | 189.69 | 208.68 | 1,019,818 |

Within rounds the first observer added 57.04 µs of host CPU time. Going from one to three added 36.02 µs per additional observer. All 237,600 expected state notifications arrived in order. Separate `perf record` runs over 18,000 calls per configuration reported no lost samples. With three observers, string escaping accounted for 3.66% of direct cycle samples and authorization resolution for 2.74%. Allocation, comparison and copying also appeared prominently. These are whole-host samples. Inlined operations and allocation on behalf of callers require separate measurements.

## Where the original implementation copied data

1. [Source::drain](../../crates/aos-core/src/observation.rs) filters watches, assigns sequences and shares one `Arc<Value>` for an event. [The native publisher](../../crates/aos-native/src/observation.rs) checks each watch and its grants. `Pending::materialize` builds an owned JSON payload per watch, copying the record into it.
2. [The router](../../crates/aos-native/src/runtime.rs) serializes the envelope to enforce the 64 KiB limit. It resolves the exact destination, [translates the envelope](../../crates/aos-core/src/wire.rs) for that peer, serializes it again to enforce the translated size limit, then discards those bytes. Translation can change the length.
3. On the [trusted link](../../crates/aos-native/src/transport.rs), the sender converts the envelope into another JSON value. The socket writer serializes that value into the outgoing text frame. Three observers therefore cause nine full JSON text encodings of the same state record inside different envelopes.

The common part is the state record. Each recipient still needs its destination and actor identity, watch, request, sequence, message ID, trace context, translated source, routing decision and receipt. A sequence can diverge after filtering or loss. Host traces and certain activity records also contain addresses that require translation or redaction inside the record. A single broadcast of the complete frame would violate those constraints.

## Where time goes

The table gives median elapsed microseconds per notification with three observers. Temporary timers measured synchronous operations, including their allocations and lock waits. The larger fixture added 64 changed rows with Unicode text to the state delta. In short captures, the small record averaged 153 bytes in a 776-byte frame and the larger record averaged 4,060 bytes in a 4,683-byte frame. Lengths vary with IDs and revisions.

| Operation | Small change | Larger change |
| --- | --: | --: |
| Build each watch's owned JSON payload | 1.43 | 14.27 |
| Encode for the original size check | 0.99 | 5.11 |
| Encode for the translated size check | 0.88 | 4.67 |
| Convert the envelope to a JSON value for the writer | 2.46 | 14.48 |
| Encode the final text frame | 1.24 | 5.61 |
| Combined payload and encoding time, measured per run | 7.03 | 43.76 |
| Combined time with the translated encoding reused | 3.33 | 24.66 |
| Combined time with reuse and one shared raw record | 2.70 | 4.95 |

There were four timed rounds per mode for small changes and three for larger changes. Combined times are medians of per-run totals. The measurements exclude socket I/O, waiting for acknowledgements and unrelated routing work. They cannot be subtracted directly from round-trip latency.

In five further runs, [permission checks](../../crates/aos-native/src/authorization.rs) averaged about two calls per notification and took a median 9.27 µs in total per notification with three observers. One pass maintains the watches and another checks the live grant immediately before delivery. The original `Watch::allowed` called [Authorization::resolve](../../crates/aos-core/src/authorization.rs), which builds a grant map. This explains the two grant resolutions in the previous version.

## What the prototype saved

Four modes in the same disposable release binary used the same authorization, exact references, size checks and receipts. The control kept the original serialization path. The second mode retained the translated encoding for the socket. The third also used an encoded JSON record inside a typed envelope, encoding the record separately for each observer. The fourth reused that encoded record across the matching watches of one event. No record survived the batch.

With timers and profiling off, the client measured three observers over 12 rounds of 3,500 calls after 350 warmup calls for small changes and eight rounds of 1,250 after 150 for larger changes. Each round exercised all four modes. The table shows median paired throughput changes with 95% bootstrap intervals over 5,000 resamples.

| Comparison | Small change | Larger change |
| --- | --: | --: |
| Reuse the translated frame vs. control | +5.65% (+4.06 to +8.54) | +21.71% (+19.90 to +26.00) |
| Share the record vs. encoding it once per observer in the same typed path | +2.27% (−1.23 to +4.58) | +1.37% (−1.61 to +11.33) |
| Typed envelope, shared record and frame reuse vs. control | +8.07% (+4.57 to +10.00) | +50.55% (+46.45 to +53.75) |

The effect of sharing alone was clearer in host CPU time. It saved 2.17 µs per request for small changes and 9.42 µs for larger changes, measured across host threads using Linux scheduling counters. The throughput intervals for that step include zero. Much of the gain for larger changes came from avoiding repeated JSON tree construction and traversal even within a single recipient's path.

The client checked every revision in all four modes. An additional 3,105 captured frames verified record contents, translated addresses, recipient IDs, watch identity, sequences and causal fields. These experiments used the native trusted transport. The token-bearing transport has its own outer frame, and the [browser host](../../runtime/browser/host.mjs) receives materialized records from WebAssembly. Neither path was benchmarked here.
