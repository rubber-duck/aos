# Token store cleanup in release builds

With a busy token store, a browser state request took **0.196 ms** without traffic observation and **1.32 ms** with it. Both paths spent about three quarters of their CPU samples in token cleanup in the [original profile](aos-performance-2026-12-28.md#token-cleanup). The new implementation removed that sweep from issuance on both hosts.

## Why issuance got slower as the store filled

The old store used every issuance and every import miss as a chance to collect expired and revoked credentials, repair the reuse index, prune revocation records and free a slot at capacity. This let one procedure maintain the store without a background task. It also checked every reuse entry against a tree of resident tokens, even if nothing expired. That took O(n log n) work inside the native authorization lock. At capacity, it could discard the requested token immediately before looking it up.

[Issuance](../../crates/aos-core/src/tokens.rs#L419) now looks up the requested credential and checks its validity first. A hit does no collection. An insertion uses an [expiry index and a queue](../../crates/aos-core/src/tokens.rs#L695) to revisit deferred credentials and collect due entries. Removal deletes the corresponding reuse mapping only if it still identifies this token. The reuse key is the same SHA-256 digest stored as bytes internally. Signed credentials and revocation snapshots are unchanged.

Each resident token has one extra scheduling entry. Accepted work keeps its original token reachable for cancellation even after expiry or replacement. When every slot is held, a miss can still inspect the entire store before reporting capacity. Explicit cleanup drains due entries and revisits deferred tokens. Revocation can still scan for matching grants, and its journal survives credential eviction. Expiration and revocation checks take effect independently of when storage is reclaimed.

## Release measurements

| Workload                              |   Before |    After | Time saved |
| ------------------------------------- | -------: | -------: | ---------: |
| Reissue the same reply, 16 entries    | 0.889 µs | 0.267 µs |        70% |
| Reissue the same reply, 128 entries   |  8.21 µs | 0.277 µs |        97% |
| Reissue the same reply, 512 entries   |  46.0 µs | 0.264 µs |      99.4% |
| Reissue the same reply, 1,023 entries | 128.0 µs | 0.272 µs |      99.8% |
| Sign a new reply, 1,024 entries       | 148.3 µs |  18.6 µs |        87% |
| Browser state request, traffic off    | 0.758 ms | 0.196 ms |        74% |
| Browser state request, traffic on     |  6.54 ms |  1.32 ms |        80% |
| Native agent turn, acknowledgement    |  5.68 ms |  5.08 ms |        11% |
| Native agent turn, completion         | 62.94 ms | 55.66 ms |        12% |

In this comparison, an unsuccessful `TokenStore::cached` lookup still scanned the store. At 1,023 entries it measured 13.55 µs before and 14.11 µs after. The [next release comparison](credential-lookups.md) measures indexes for both local grants and exact signed credentials against this build.

**Browser CPU.** Cleanup appeared on 3,040 of 4,041 sample stacks with traffic off and 3,469 of 4,418 with it on. After the change, no stack in either sample set (3,921 and 4,132 samples) contained `TokenStore::gc`. With traffic off, signing appeared on about 20% of stacks. With traffic on, the [traffic hook](../../apps/ipp/web/traffic.mjs) still adds eight observations per call and increases JavaScript-to-WASM calls from 16 to 91, even with no visible traffic rows.

**Native CPU.** In separate 160-turn sessions, Linux perf sampled the host's user cycles starting at turn 33. The old reuse and entry sweeps accounted for 12.53% and 2.00% of cycles directly attributed to symbols. In the new build, `reclaim` accounted for 0.04%. These are flat symbol shares. They exclude inlined work attributed to other functions.

**Lock contention.** In a separate synthetic test, four threads each issued 1,024 replies against one mutex-protected store. At 1,023 entries, each thread repeatedly reused its own key. Mean wait to acquire the lock fell from 197 to 1.54 µs. At 1,024 entries with distinct new replies, it fell from 239 to 30.6 µs. Each value is the median of six run means. Real requests also take policy and delivery locks.

## Native observation

The [native fan-out workload](observation-fanout.md#release-comparison) showed little change. The first run was noisy during validation, so we repeated all ten pairs after validation finished. Each process warmed up with 350 requests, then timed 3,500 serial `list` requests. The driver used CPU 1 and the host used CPUs 2–4. The table shows median round-trip times and median within-pair throughput changes with 95% bootstrap intervals over 10,000 resamples. All three throughput intervals include zero.

| State observers |    Before |     After |        Throughput change |
| --------------- | --------: | --------: | -----------------------: |
| 0               |  93.12 µs |  93.06 µs |  −0.36% (−4.41 to +4.28) |
| 1               | 111.69 µs | 112.23 µs |  −0.16% (−4.34 to +4.89) |
| 3               | 138.42 µs | 136.81 µs | +2.65% (−0.40 to +12.89) |

Each build delivered all 154,000 expected notifications in revision order with zero resyncs. In five additional runs of the [standard release benchmark](../../scripts/benchmark-observation.mjs), each responsive observer received all 315 revisions and every trace run produced 315 spans. Only the deliberately rejecting peer incurred drops.

## Reproduction

[Per-run measurements and release binary hashes](token-store.json) cover the working tree at `ccc53d0` with the same observation, schema and validation code on both sides. Only [tokens.rs](../../crates/aos-core/src/tokens.rs) changed in the runtime. Tests ran on a Ryzen 9 5900X with Rust 1.98.1, Node 22.22.2, wasm-bindgen 0.2.129 and Chromium 156.0.8078.4. The paired runs reversed execution order to balance warmup effects. During the token, browser and agent runs the validation suite used a separate set of physical cores. The CPU profiles ran separately from timed trials.

```sh
cargo test --locked --release -p aos-core --test token_store_performance -- --ignored --nocapture
cargo build --locked --release -p aos-native
node scripts/benchmark-observation.mjs --release 300
```

- The [release benchmark](../../crates/aos-core/tests/token_store_performance.rs) prefilled the store at fixed logical time. Each process doubled the batch until it took at least 10 ms and reported the median of nine batch means. The table uses the median across six pairs on CPU 1. An independent rerun of the original driver measured 125.8 to 0.273 µs for reuse at 1,023 entries and 145.3 to 18.3 µs for a new reply at capacity.
- The [browser and agent procedures](aos-performance-2026-12-28.md#additional-probes) used four pairs each. In a Chromium worker on CPUs 2–4, each fresh release BrowserHost warmed up with 1,200 serial `get-state` calls followed by nine batches of 100. The table uses the median of the four batch medians. Warmup ended at 1,024 entries except for the old build with traffic on, which held 1,023. Each case drained both applicable queues and checked revision, pending work, errors and visible traffic. A separate Chromium page run sampled CPU stacks.
- The offline Codex fixture used CPUs 0–2 and 12–14 with the same prebuilt packages. Each session performed 80 host discovery and work-update turns. The table pools turns 33–80 across four sessions per build, after reaching capacity. All 192 measured turns per build produced the expected response and saved state 11 times. The timings exclude startup and external model latency.
