# AOS performance profile, 28 December 2026

**Start with token cleanup, the browser traffic observer and repeated package compilation.** Token cleanup accounts for most sampled CPU time in a busy browser host and a measurable share in native agent sessions. The traffic display multiplies that cost even when it shows nothing. Rebuilding an unchanged package adds about a second to opening a local Codex session.

This review covers the working tree at `ccc53d0` plus the uncommitted runtime observation changes. The [matched release comparison](observation-fanout.md#release-comparison) covers those changes separately. With three state observers they cut median round-trip time from 188 to 141 µs. **The additional fixes below are proposals.** Two were measured in a disposable build. Neither experiment changed the production checkout.

[Measurement data](aos-performance-2026-12-28.json) · [Methods and coverage](#methods-and-coverage) · [Follow-up release measurements after fixing token cleanup](token-store.md)

## Where to start

| Priority | User-visible path | Measured cost | First change to test |
| --- | --- | --- | --- |
| 1 | [Browser calls and native agent sessions](#token-cleanup) | 74–79% of sampled browser CPU time in token cleanup | Remove whole-store sweeps from ordinary issuance |
| 1 | [IPP traffic display](#browser-traffic-and-discovery) | 0.76 → 6.45 ms per otherwise quiet state request | Filter at the router before constructing notifications |
| 1 | [Agent creation](#package-builds-and-git) | 1,094 ms by version vs 16 ms by saved build | Reuse a verified build when inputs are unchanged |
| 2 | [Editor and file tools](#editor-and-file-access) | 130 file opens for a warm outline, 264 MB of host reads for a 1 MB edit in a paging stress case | Invalidate changed files and read each version once |
| 2 | [Local routing](#routing-and-state) | 27.5% higher throughput in a direct lookup experiment | Index exact local addresses using the existing map |
| 2 | [State updates](#routing-and-state) | 31.5 µs of host CPU saved per 64-row update without observers | Defer delta construction until needed |
| 2 | [IPP graph focus](#ipp-graph-and-stage) | 39–79 ms to prepare a graph on focus changes | Cache layout and routed paths separately from focus |
| Workload dependent | [Graph replicas](#graph-storage-and-transfers) | 7.70 s installing a dense 8,198-record replica | Avoid repeating a full index build on refresh |

These costs overlap. For example, the traffic observer generates more token operations. Re-measure after each change before estimating combined savings.

## Token cleanup

In the profiled build, `TokenStore::issue` called `gc` before looking for a reusable token. Cleanup scanned the entries and checked every reuse key against the entries tree. Even when nothing expired, every issue could pay for the whole store. Native [authorization](../../crates/aos-native/src/authorization.rs#L261) held the token mutex during this work. The [follow-up](token-store.md) measures the change to indexed cleanup with both release hosts.

| Active, unexpired tokens | Native cleanup, µs | Reissuing an identical reply, µs | Unsuccessful cached lookup, µs |
| --- | --: | --: | --: |
| 16 | 0.54 | 0.89 | 0.13 |
| 128 | 8.08 | 8.36 | 1.05 |
| 512 | 46.04 | 46.74 | 5.37 |
| 1,023 | 124.97 | 125.73 | 13.41 |

A new reply at the 1,024-entry capacity took 150 µs in the same release microbenchmark. Fixed logical time kept entries unexpired. Two application profiles corroborate the scaling.

- In a Chromium page profile of the same host workload with optimized WebAssembly, cleanup was on 2,989 of 4,017 CPU sample stacks with traffic observation off and 3,344 of 4,259 with it on. The reuse map cleanup alone accounted for 70.6% and 74.7% respectively. These inclusive percentages overlap. The separate `cached` lookup accounted for less than 0.3%.
- In a native Codex Chat fixture running discovery and work updates, token counts grew from 78 after one turn to 707 after 16 and reached 1,024 by turn 24. A separate 160-turn run sampled after turn 32 attributed 13.56% of host user-cycle samples directly to the reuse sweep and another 1.62% to entry cleanup. A second 160-turn profile gave 13.42% and 1.59%. Both sampled the host process only.

**Proposed fix.** Delete reuse entries when their corresponding tokens leave the store. Keep an expiry index and an eviction order for unreferenced entries. Check the requested token's expiry, identity, policy revision, revocation and dependencies on access. Preserve independent revocation records and credentials held by accepted work. Exercise expiry, policy changes, a store full of held credentials and sustained reply traffic. Compare issue cost and lock wait across the same occupancies.

## Browser traffic and discovery

The [IPP worker](../../apps/ipp/web/aos-worker.mjs#L218) installs [watchTraffic](../../apps/ipp/web/traffic.mjs#L42). [BrowserHost.watchRouting](../../runtime/browser/host.mjs#L226) originally requested every router trace. Each local `get-state` request and reply generated two each of route attempts, span starts, route acceptances and span ends. Eight notifications crossed the delivery path, then the display filtered them all out.

With a real BrowserHost in a Chromium worker, a trusted local actor and a nearly full token store, median time per serial call increased from 0.761 to 6.446 ms. A separate instrumented run counted 16 vs 91 JavaScript/WASM crossings. The probe counted zero displayed signals. This is the cost of the observed call in isolation. Actual impact depends on traffic mix and on whether the viewer is active.

**Follow-up.** The [matched browser traffic benchmark](browser-traffic.md) measures filtering at the router after both token store fixes. The IPP display now requests accepted and enqueued events with its quiet operations excluded. Filtering brought a quiet round trip to 16 calls with the display observer on or off. [Local delivery in Rust](browser-delivery.md) then brought both to 11. Other authorized observers can still request the full trace.

[Browser registry listing](../../runtime/browser/host.mjs#L401) also fetches [complete registration records](../../crates/aos-browser/src/lib.rs#L676), then checks discovery individually. With 6, 26, 56 and 106 registrations it took 0.63, 1.51, 2.78 and 5.18 ms respectively. At 106, the internal records encoded to 379,003 bytes vs 8,795 for references. A separate instrumented run spent 4.44 of 5.47 ms fetching records. Return authorized references in one core call using [local_actors](../../crates/aos-core/src/routing.rs#L250), with existing discovery scope, ordering and registration checks. Test mixed permissions and confirm invisible actors stay invisible.

The cost of crossing the host boundary depends on payload structure too. In a separate local echo probe, a 32,779-byte JSON string payload took 0.75 ms and a 32,156-byte array payload took 1.93 ms. Measure nested records before optimizing byte transport.

**Build configuration also matters.** [The browser build](../../scripts/build-browser.mjs#L20) supplies the [IPP app](../../apps/ipp/build.mjs#L105) with development WebAssembly by default. In a separate matched run without traffic observation, the default binary took 1.991 ms per state call vs 0.753 ms for release. The uncompressed WASM module was 15,481,984 vs 5,143,732 bytes. Use release WebAssembly for shipped apps and performance runs. Keep an explicit debug option and exercise the browser integration suite in both modes. These timings exclude download and startup.

## Package builds and Git

| Warm operation                | By name and version | By existing build ID |
| ----------------------------- | ------------------: | -------------------: |
| Build or fetch `@aos/counter` |              550 ms |              0.30 ms |
| Spawn `@aos/counter`          |              554 ms |              4.44 ms |
| Spawn `@aos/codex`            |            1,094 ms |             15.65 ms |

All compared requests returned the same build identity within each fixture. The [scoped session factory](../../packages/agent-runtime/factory.ts#L115) also took a median 1,127 ms to open a Codex child over six calls, before any provider started. Its process wrote about 7.58 MB per call. This fixture measures the factory route specifically.

[Version-based spawning](../../crates/aos-native/src/js_host.rs#L964) enters [Packages::build](../../crates/aos-native/src/packages.rs#L710). The host resolves the graph, [creates a compiler VM](../../crates/aos-native/src/packages.rs#L601), evaluates TypeScript and the bridge, clones the catalog and saves it again. The counter fixture reread about 12.94 MB and replaced the unchanged 360,165-byte catalog on each named request.

**Proposed fix.** Reuse the existing pin for a caller asking for a specific build. For a version request, re-resolve the version and dependency graph, check source availability, then key reuse by resolved source hashes, platform, export, compiler, bridge and libraries. Skip unchanged catalog writes. Test a new matching dependency, a missing linked source, compiler changes, concurrent builds and restart. A saved pin can remain usable under different conditions from a fresh build.

The [`packages list` CLI](../../crates/aos-native/src/packages/command.rs#L46) [reloads sources](../../crates/aos-native/src/packages.rs#L337). At a fixed 32 packages, linking 0, 1, 8 and 32 versions to one commit increased median CLI latency from 5.1 to 9.3, 29.5 and 100.3 ms. System call tracing counted 0, 2, 16 and 64 successful Git invocations. Each [read](../../crates/aos-native/src/packages/git.rs#L227) issued `ls-tree` and `cat-file`. Batch object reads by repository and commit, preserving per-package missing-source and content checks. The running registry's [in-memory list](../../crates/aos-native/src/packages.rs#L454) has a different cost.

## Editor and file access

| Server | Outline, 1 → 128 open | Empty sync, 1 → 128 open | Direct `documentSymbol`, 1 → 128 open |
| --- | --: | --: | --: |
| Rust | 7.97 → 126.70 ms | 4.71 → 134.19 ms | 4.99 → 5.81 ms |
| TypeScript | 7.10 → 112.39 ms | 4.78 → 108.58 ms | 5.31 → 6.36 ms |
| Python | 8.42 → 110.69 ms | 6.05 → 110.29 ms | 6.16 → 6.89 ms |

The projects stayed fixed. Only the number of open documents changed. [Rust](../../packages/rust/documents.ts#L161), [TypeScript](../../packages/typescript/documents.ts#L288) and [Python](../../packages/python/documents.ts#L159) refresh open files serially. Separate traces counted 130 scoped source opens for an outline across 128 distinct modules, 128 for empty sync and zero for the raw language-server request. Track invalidations from the filesystem and editor, reconcile missed or external changes, and validate hashes on edits. Keep the whole project available to the analyzer. Check external writes, deletes, renames, reconnects and edits racing a refresh.

[Reading a changed Rust file](../../packages/rust/documents.ts#L83) compounds the cost. Every [read-lines](../../crates/aos-native/src/file_ops.rs#L274) rereads, hashes and splits the file. At a fixed 1,024,000 bytes, varying line lengths to require 32, 64, 128 and 256 pages raised median refresh time from 186 to 266, 423 and 821 ms. Host `rchar` rose from 34.8 to 67.6, 133.1 and 264.2 MB. A separate trace at 32 pages showed 33 opens including the initial hash check. These are bytes returned by read calls, including pipes and other host reads, regardless of filesystem cache.

[The agent file tool](../../packages/agent-tools/index.ts#L161) merges adjacent ranges. Eight disjoint single lines in a 1 MiB file took 16.09 ms compared with 2.33 ms for eight adjacent lines. Host reads were 8,389,808 vs 1,048,968 bytes. On 4 KiB input the same cases took 7.20 vs 1.22 ms. Both per-call work and data volume contribute.

**Proposed fix.** Resolve one immutable, authorized source version per file. Hash and index line offsets once, serve multiple ranges together and use the existing stream path for large bodies. Preserve stale-version rejection, scope checks, UTF-8 and LF checks, ordering, truncation metadata and the whole-file hash. Compare cold and warm reads and force edits during paging.

## Agent work and persistence

A local fixture submitted 80 serial reviews in each of two fresh processes per scenario. The first review in each process took 286–328 ms. The rows pool turns 33–80, 96 observations per case. Completion ends at the correlated review-complete event. No external model request ran.

| Fixture | Median acceptance | Median completion | p95 completion | Checkpoints per warm review |
| --- | --: | --: | --: | --: |
| Codex Chat ping | 5.46 ms | 32.61 ms | 37.67 ms | 6 |
| Codex Chat discovery and work update | 5.66 ms | 64.17 ms | 84.11 ms | 11 |
| AGY reading a six-byte file | 5.44 ms | 34.84 ms | 40.64 ms | 6 |

The [SDK](../../packages/aos/index.ts#L743) saves successive [work transitions](../../packages/agent-runtime/index.ts) and [tool accounting](../../packages/agent-runtime/review.ts). In separate 12-turn Codex runs, tracing counted 148 and 268 managed-slot `fsync` calls, consistent with two initial saves plus 6 or 11 per review and a [file and directory sync](../../crates/aos-native/src/persistent_files.rs#L14) per save. These are standalone host checkpoints. Deployed IPP Chat uses another storage path. The traces establish write frequency. They cannot isolate storage's share of latency because token occupancy and history also change.

**Proposed fix.** Combine redundant state changes within the same durable transition. Preserve acceptance before acknowledging the caller, execution and cancellation boundaries, and completion before reporting success. Inject process termination and failed saves at each boundary, then verify restart, work IDs, audit history and notifications. Keep the existing durability guarantees.

## Routing and state

[Router::select](../../crates/aos-core/src/routing.rs#L354) parses an exact local address, then runs the wildcard matcher on every actor. [Pinned references](../../crates/aos-core/src/routing.rs#L329) already use the registration map. The [native routing lock](../../crates/aos-native/src/runtime.rs#L663) covers selection.

| Local actors | Exact address | Pinned reference | Wildcard matching all |
| ------------ | ------------: | ---------------: | --------------------: |
| 16           |       1.12 µs |          0.12 µs |               1.85 µs |
| 256          |      17.23 µs |          0.14 µs |              29.77 µs |
| 1,024        |      63.89 µs |          0.14 µs |             117.91 µs |

A disposable release build selected exact local addresses with the existing map after validation and host selection. With 224 extra idle registrations, a real filesystem `list` round trip fell from 129 to 101 µs at p50. Throughput rose from 7,517 to 9,146 requests/s. The median paired gain was **27.5%** (95% interval +16.5 to +35.3). Validate reserved roots, mounted aliases, malformed paths, unknown addresses, wildcards and stale IDs. An exact address must still select the current registration. A stale reference must still fail.

[Native mutation](../../crates/aos-native/src/runtime.rs#L1435) clones the old state and constructs a JSON delta before [checking interest](../../crates/aos-native/src/runtime.rs#L1406). For 1,024 small rows, constructing just the delta took 44.9 µs when an unrelated counter changed and 264.6 µs when the last row changed. The latter replaced the entire top-level array, producing a 59,367-byte delta.

A second experiment skipped delta construction after updating the revision when there was no state interest. On the 64-row filesystem fixture with no observers, median host CPU fell from 131 to 99 µs per request. Throughput improved **18.5%** (95% interval +5.0 to +39.3). A separate positive control with an observer received every revision. A production change needs a defined ordering between watch attachment, state mutation and snapshot reads. Test concurrent attachment, release, revision continuity and pressure recovery. Avoid cloning unchanged state in replacement paths where ownership already permits a move.

## IPP graph and Stage

[Graph view construction](../../packages/ipp-graph/draw.ts#L94) recomputes [layout](../../packages/ipp-graph/layout.ts#L193) and [link paths](../../packages/ipp-graph/routes.ts#L269). A Chromium worker reused parsed graphs and advanced focus across nodes. The [96-node AOS graph](../../scripts/js/fixtures/graphs/aos.mmd) took 39.2 ms per view, and the [160-node unbundled fixture](../../scripts/js/ipp-graph.test.mjs#L217) took 79.3 ms. Both have 199 edges. Unfocused medians were 39.3 and 79.7 ms. Separate profiles repeating one fixed focus found `Streets.search` on 88.7% and 62.3% of stacks. Changing focus between the first two nodes preserved displayed link paths and block positions.

Cache geometry and paths by graph revision, frame, mode, depth and routing settings. Recompute emphasis and selected detail separately. Check bundled details, labels, hit targets and invalidation on resize or topology edits. These CPU timings exclude parsing, React, GPU work and input dispatch. Deduplicated mesh generation took 3.3 and 11.0 ms. One full 32 × 32 floor in the release [grid](../../apps/ipp/grid) took 0.475 ms for 552,976 bytes. Path search is the stronger lead for these interactions.

The native [Stage tree](../../crates/aos-native/src/stage.rs#L934) applied a one-label change in 1.48–1.72 µs across 16–1,024 elements. At 1,024 elements, producing a full view took 267 µs and serializing the tree directly to JSON took 248 µs. Those are separate operations. The [persistence path](../../crates/aos-native/src/app_stages.rs#L689) already coalesces dirty work. Measure its actual frequency before changing storage.

## Graph storage and transfers

The [Atlas scenario](../../crates/aos-native/src/knowledge_graph/tests/profile.rs) ran three times per configuration with 8,200 records and 768-dimensional vectors. It uses real actors, scoped readers, persistence, credited loopback transfer and replica installation. The Release reader receives 8,198 records. Each process measured 31 update/search pairs after warmup and installed an empty replica. Entries below are independent medians.

| Indexed vectors | Update p50 | Search p50 | Export | Transfer | Install | Full refresh | Peak RSS |
| --- | --: | --: | --: | --: | --: | --: | --: |
| 1,027 | 1.06 ms | 0.53 ms | 32 ms | 36 ms | 430 ms | 528 ms | 115 MiB |
| 8,195 | 2.95 ms | 1.29 ms | 183 ms | 143 ms | 7,698 ms | 8,023 ms | 339 MiB |

[Replica import](../../crates/aos-graph/src/lib.rs#L165) parses the snapshot and commits it into an empty graph with [vector indexes](../../crates/aos-graph/src/storage.rs#L400). In a separate dense run, native user-cycle samples attributed 40.2% directly to AVX2 cosine distance, 11.1% to Grafeo value cloning, 11.1% to property retrieval and 7.8% to HNSW layer search. This profile covers the entire scenario, including seeding. The separate phase timers identify installation as 96% of dense refresh time.

Benchmark incremental updates to an already authorized replica and bulk construction for a cold replica. Rebuild on changes in visibility or missing history. Check scope withdrawal, endpoint visibility, version consistency, search recall and memory before adopting either change. The [larger existing Atlas profile](../architecture/knowledge-graph.md#release-profile-with-768-dimensional-embeddings) provides additional scale points.

Five two-host file runs per size measured 20, 47 and 65 ms for 1, 4 and 16 MiB, from observer readiness through two reads including an empty file, report output and cleanup. Every byte matched. These are end-to-end times on a shared machine. A 64 MiB probe hit the demo [reader's explicit 16 MiB budget](../../crates/aos-native/src/transport.rs#L942). The underlying streaming API takes a caller-selected budget. For larger transfers, profile a streaming consumer independently of this in-memory demo.

The eight native media tests passed in three release runs, including virtual audio, Opus, WebRTC and backpressure. In-memory encode/decode of [media frames](../../crates/aos-core/src/media.rs#L206) took about 1 µs each for 64 KiB and 19/18 µs for 1 MiB in a warm-buffer microbenchmark. This does not establish real-time quality over a network.

## Methods and coverage

Measurements used Linux on a Ryzen 9 5900X with Rust 1.98.1, Node 22.22.2 and headless Chromium 156.0.8078.4. The wider investigations ran on disjoint physical CPU groups on a shared machine. Use within-fixture comparisons. Scheduling, filesystem cache and host load affect absolute results. The [data file](aos-performance-2026-12-28.json) identifies the release executable and records the native experiments, browser batches, editor results and agent summaries. A microbenchmark measures a component in isolation. Profiling locates CPU work. End-to-end timings include waiting.

### Maintained entry points

Run from the root with the repository's [build dependencies](../development/building.md). The Atlas commands select the existing release-only scenarios. Use a fresh process for each configuration.

```sh
cargo build --locked --release -p aos-native
node scripts/benchmark-observation.mjs --release 300
cargo test --locked --release -p aos-native --bin aos-native benchmark_large_atlas -- --ignored --nocapture
for stride in 8 1
do
  ATLAS_RECORDS=8200 ATLAS_DIMENSIONS=768 ATLAS_EMBED_EVERY=$stride \
    cargo test --locked --release -p aos-native --bin aos-native release_atlas_memory_and_latency -- --ignored --nocapture
done
cargo test --locked --release -p aos-native --bin aos-native media::tests:: -- --test-threads=1
```

### Additional probes

- **Native.** Link release libraries with an optimized driver. Double iterations until a batch takes at least 10 ms and report the median of nine batch means using `black_box`. Register one-segment actor names, point both lookup modes at the last actor and check identical results. Set the registration capacity explicitly for the 1,024-actor stress case. Use one test token issuer at fixed logical time, unique reply IDs for population, then time cleanup, lookup misses and repeated issuance. For deltas, change a counter or toggle one field of the last row in an array of objects. For Stage, alternate two labels on the same text element.
- **Diagnostic builds.** Each native experiment compared two modes in one disposable executable. Run ten alternating pairs, 175 warmup and 1,750 timed sequential requests per process using the [loopback client](../../scripts/js/semantic-transport.mjs). Verify final state and revision on each run. Report median within-pair changes and 10,000 bootstrap resamples. The indexed lookup case kept the small state. The deferred-delta case kept the normal registration set. Neither switched off schema checks or authorization.
- **Browser.** Build [aos-browser](../../crates/aos-browser) and [grid](../../apps/ipp/grid) for `wasm32-unknown-unknown` with `--release` and the matching `wasm-bindgen --target web`. For each traffic case start a fresh trusted BrowserHost in a dedicated worker, register one probe, issue 1,200 serial `get-state` calls, then measure nine batches of 100. Drain the recipient and traffic queues. Compare with and without the real traffic hook. The state handler runs in the host. CPU stack percentages come from separate page profiles. For discovery use 40 warmups and nine batches of 20. For graph views use two warmups and nine successive focus targets.
- **Developer tools.** Use disposable projects with 128 tiny modules plus a Rust crate root where applicable. Open 1, 8, 32, 64 and 128 files. Cycle outline, empty sync and raw document symbols for two warmups and 15 measurements with rust-analyzer 1.98.1, typescript-language-server 6.0.2 with TypeScript 6.0.3 and Pyright 1.1.414. Change a single function in a comment-padded file for five samples at each page count. Use separate `strace` runs for opens and Git process counts. Alternate nine measured named/pinned counter pairs after a warmup pair and eight Codex pairs. For the CLI use two warmups and 11 measurements per catalog.
- **Agents.** Use [local provider fixtures](../../scripts/js/benchmark-session.mjs), observe acceptance separately from the correlated completion and read managed state revisions outside the timing window. For file tools take 60 rotated calls per case after four warmups, reading offsets 1 through 8 or 1, 5, …, 29 from 32-byte lines. Check contents, line numbers and hash. Profile user cycles and system calls separately from timings.

This is a repository-wide sample of execution paths. It does not cover every branch or deployment. Live providers, production user data, deployed Chat storage, WAN conditions, sustained real-time audio, GPU presentation, long-term memory growth and the full interactive Shell remain unmeasured. Use application traces to rank the findings by actual call frequency before estimating a session-wide speedup.
