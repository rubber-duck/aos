# Credential lookup in release builds

With 1,023 distinct local grants, finding a grant late in token ID order fell from **12.91 µs to 39 ns**. Looking up the same signed credential on import fell from **13.21 µs to 145 ns**. The baseline already includes [indexed garbage collection](token-store.md). Both builds enforce the same authorization checks.

## Why the existing indexes missed these requests

The store could find a token by issuer and ID or reuse a credential by hashing the complete authority, target and reply binding. The [native](../../crates/aos-native/src/authorization.rs#L297) and [browser](../../crates/aos-browser/src/lib.rs#L111) hosts ask for a cached grant before resolving authority. At that point they know the caller, recipient and policy revision. On import, trusting the ID inside an unverified token would violate the [exact signed-byte check](../architecture/authorization.md#token-store-lifecycle). Neither existing key directly answered these queries, so both paths scanned all tokens.

- [Local grants](../../crates/aos-core/src/tokens.rs#L279) use a hash map keyed by subject, target and policy revision. Lookup borrows the strings. Only local grants without a reply binding or observation dependency qualify. When several grants share a key, the store checks those candidates in the original token ID order until it finds one active at the requested time.
- [Import](../../crates/aos-core/src/tokens.rs#L471) uses an ordered map keyed by the exact signed bytes. The index shares the original string allocation. A miss still requires signature and claim verification. Hits still check the issuer, sender, target, reply binding, remote freshness, revocation and expiry.
- [Insertion and removal](../../crates/aos-core/src/tokens.rs#L638) maintain both indexes. Weak references preserve the existing distinction between credentials held by accepted work and those eligible for eviction.

## Release measurements

Each cell gives the median time before and after the change in nanoseconds. Both hits select the last token in the old scan order. The miss uses an absent target among ordinary grants.

| Entries | Local grant hit | Local grant miss | Exact signed hit |
| ------: | --------------: | ---------------: | ---------------: |
|      16 |        125 → 40 |          95 → 26 |          76 → 56 |
|     128 |      1,066 → 40 |         764 → 26 |        770 → 103 |
|     512 |      3,918 → 40 |       3,355 → 26 |      1,315 → 131 |
|   1,023 |     12,906 → 39 |       9,479 → 26 |     13,209 → 145 |

The original negative-lookup test filled the store with reply-only tokens. At 1,023 entries that case fell from 13.36 µs to 4.3 ns because the local grant map was empty. Reusing an identical reply took 275 ns before and 277 ns after. A fresh signed reply at capacity took 18.71 µs before and 18.96 µs after, a 1.4% increase in this run.

**Memory.** A separate native allocator probe measured requested live bytes above an empty store. With 1,024 distinct grants the indexes and representation changes added 149 KiB. With 1,024 replies they saved 399 KiB. An exact-length shared string replaces the signed string's spare capacity, and replies need no local grant entry. The grant hash table retains capacity after cleanup. After warmup, 3,000 lookups in each case allocated nothing. These figures exclude allocator overhead and process memory outside the store.

## Lookup position and credential size

Repeatedly requesting the very first grant in the old scan was cheaper at 1,023 entries, taking 19 ns before and 39 ns after. Rotating through all grants reduced the effect of position. That workload fell from 5.98 µs to 69 ns per local grant lookup.

For signed imports we compared the original scan, an experimental hash map keyed by the full string and the final ordered map. With 1,023 rotating credentials, the ordered map performed best for both sizes. Comparisons can stop at an early differing byte while a full-string hash processes the whole credential every time. All three builds compared every byte on an exact match.

| Credentials                 |     Scan | Hash map | Ordered map |
| --------------------------- | -------: | -------: | ----------: |
| 16, about 618 bytes each    |    59 ns |   136 ns |       53 ns |
| 1,023, about 618 bytes each | 5,454 ns |   169 ns |      140 ns |
| 1,023, about 11.5 KB each   | 6,248 ns | 2,204 ns |      532 ns |

These measurements use short actor names. A longer shared prefix increases comparison costs. The ordered map also has some overhead on repeated first-entry hits, which took 28 ns with the scan and 42 ns with the final index for the smaller credentials at 1,023 entries.

## Application workloads

In the isolated comparison, browser requests with traffic observation enabled took 4.3% less time. With observation off they took 5 µs longer. Native agent completion changed by less than 1%. Four pairs characterize these workloads but are too few to establish a general application speedup.

| Workload                           |   Before |      After |
| ---------------------------------- | -------: | ---------: |
| Browser state request, traffic off | 185.5 µs |   190.5 µs |
| Browser state request, traffic on  | 1,303 µs | 1,246.5 µs |
| Native agent acknowledgement       |  4.90 ms |    4.86 ms |
| Native agent completion            | 54.10 ms |   53.70 ms |

Each build completed 192 measured offline agent turns with the expected response and 11 saves per turn. The browser cases checked the final state, empty queues and absence of errors. The measurements file also contains the first run with concurrent validation for comparison.

With the traffic hook enabled, `TokenStore::cached` appeared on 201 of 4,101 browser CPU sample stacks before the change and 5 of 4,304 after. With the hook off it was rare in both builds (5 of 3,876 and 9 of 3,913). In separate native agent profiles, Linux perf attributed 0.24% and 0.03% of host user cycles directly to that symbol. These samples help explain why application latency changes much less than lookup time.

### Native observation

The [native fan-out test](observation-fanout.md#release-comparison) showed no clear throughput change. Each build delivered all 154,000 expected state notifications in order, with zero resyncs. In five additional runs of the standard release benchmark, every responsive observer received all 315 revisions and every trace run produced 315 spans. Only the deliberately rejecting peer incurred drops.

| State observers | Median round trip before | After | Paired throughput change (95% interval) |
| --- | --: | --: | --: |
| 0 | 92.76 µs | 92.22 µs | +0.59% (−4.91 to +3.20) |
| 1 | 110.99 µs | 110.99 µs | +1.14% (−1.06 to +3.04) |
| 3 | 136.14 µs | 138.77 µs | −0.80% (−5.78 to +1.52) |

## Reproduction

[Per-run results and release binary hashes](credential-lookups.json) were collected on the same Ryzen 9 5900X, using Rust 1.98.1, Node 22.22.2, wasm-bindgen 0.2.129 and Chromium 156.0.8078.4. The baseline uses the exact native and WASM release artifacts from the [cleanup comparison](token-store.md). The runtime difference is confined to [tokens.rs](../../crates/aos-core/src/tokens.rs).

```sh
cargo test --locked --release -p aos-core --test token_store_performance -- --ignored --nocapture
cargo build --locked --release -p aos-native
node scripts/benchmark-observation.mjs --release 300
```

- The [maintained benchmark](../../crates/aos-core/tests/token_store_performance.rs) ran against both versions on CPU 1. Each process doubled the batch until it took at least 10 ms and reported the median of nine batch means. Results use six pairs in alternating order. Logical time stayed fixed. The signed input was copied from the original token before timing.
- The separate position and size experiment ran all six orderings of the three variants. It cycled through the credentials sorted by token ID, then repeatedly requested the first one. The larger fixture added an 8,192-byte resource key to the authority. These lookup runs used separate physical cores from repository validation.
- The [application workloads](token-store.md#reproduction) used the same trusted browser worker, real traffic hook and offline Codex fixture with prebuilt packages. After repository validation finished, four alternating pairs each measured browser calls and agent turns. Each fresh worker warmed up with 1,200 calls before nine batches of 100. The browser results use the median of the four batch medians. Agent latencies pool turns 33–80 of four sessions per build. CPU samples came from separate Chromium page profiles and 160-turn native sessions.
- The fan-out comparison ran ten pairs per observer count after validation. Each process warmed up with 350 requests, then timed 3,500 serial requests. The throughput changes are medians of within-pair changes with 10,000 bootstrap resamples.
- A deterministic comparison exercised 8,000 issuance steps including retained work, eviction, expiry, revocation, policy changes, observation grants and peer disconnects. The grant choices and import outcomes matched the baseline for 32,000 grant queries and 7,810 imports, including 812 expected rejections.
