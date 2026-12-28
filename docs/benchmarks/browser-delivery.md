# Browser delivery after moving local observation into Rust

A visible request and reply now take **19 JavaScript calls into the WASM core**, down from 36. Of those, 11 belong to the application and eight to its two notifications. The [traffic filter](browser-traffic.md) continues to skip both notifications for a routine state read.

## What changed

- [The Rust drain](../../crates/aos-browser/src/lib.rs#L438) groups pending notices by shared event. It builds each local [typed envelope](../../crates/aos-browser/src/lib.rs#L520), checks its serialized size, and calls the same [acceptance path](../../crates/aos-browser/src/lib.rs#L273) used by incoming messages. Local notice IDs use a separate counter from JavaScript sends. The drain takes one clock sample for the batch.
- The response carries accepted headers and a shared record table. [JavaScript](../../runtime/browser/host.mjs#L1197) checks the current registration, gives each handler a private copy and [queues the delivery](../../runtime/browser/host.mjs#L939). Begin and completion remain separate. A failed admission records loss for that watch and leaves other recipients eligible. After inbox pressure clears, a state observer can resynchronize without another publication.
- Mounted observers still use peer address translation, shared state encoding and acceptance at the receiving host. A mixed batch can contain both local admissions and outbound headers.
- [Ordinary sends](../../runtime/browser/host.mjs#L813) can use a known local queue. Rust still checks the sender and target at acceptance or reply validation. Watch registration, wildcard expansion, remote targets and stale references keep explicit selection.

## Release results

Both builds use the same event filters and token indexes. The baseline matches the [previous profile](browser-routing.md) by browser host and WASM hash.

| Local round trip | Calls before → after | Before | After | Paired time change (95% interval) |
| --- | --: | --: | --: | --: |
| `get-state`, observer off | 16 → 11 | 189.5 µs | 165.5 µs | −13.1% (−15.6 to −8.6) |
| `get-state`, observer on | 16 → 11 | 190 µs | 157.5 µs | −16.9% (−20.3 to −15.6) |
| `echo`, observer off | 16 → 11 | 186.5 µs | 156 µs | −16.4% (−17.5 to −13.5) |
| `echo`, observer on | 36 → 19 | 477.5 µs | 335.5 µs | −29.4% (−31.2 to −28.5) |

The estimated extra time per visible notification fell from **145.5 µs to 88.25 µs**. The paired change was −38.7% (−42.5 to −35.9). Each estimate uses half the difference between observed and unobserved echo time within the same round. This separates notification cost from the improvement to ordinary sends.

The observer-off case always ran first within each workload. The slightly lower quiet time with observation enabled may reflect run order. Both quiet cases made the same calls and produced zero notifications.

The traffic observer receives one request and one reply for each visible round trip. Each notification now needs four core operations in this case, consisting of `emit`, `drain`, `begin` and `complete`. The [benchmark](../../scripts/benchmarks/browser-traffic.mjs) counts notifications at the listener, so it also catches missing deliveries that no longer have a separate `accept` call.

### Shared state updates

A separate worker published a revision through `BrowserHost.view` and waited for all observer queues. Each update changed a counter. The larger variant also changed a string with an 8 KiB prefix. Each observer checked the recipient ID, sequence, revision, previous revision, content and trace flags before mutating its own copy.

| Update | Observers | Calls before → after | Before | After | Paired time change (95% interval) |
| --- | --: | --: | --: | --: | --: |
| Counter | 0 | 0 → 0 | 2 µs | 2.5 µs | 0.0% (−33.3 to +50.0) |
| Counter | 1 | 10 → 4 | 143 µs | 79 µs | −44.9% (−45.5 to −44.1) |
| Counter | 3 | 26 → 8 | 333 µs | 149.5 µs | −55.2% (−57.1 to −54.4) |
| Counter + 8 KiB | 0 | 0 → 0 | 12.5 µs | 12.5 µs | 0.0% (0.0 to +10.0) |
| Counter + 8 KiB | 1 | 10 → 4 | 226.25 µs | 142.5 µs | −37.6% (−40.2 to −34.8) |
| Counter + 8 KiB | 3 | 26 → 8 | 483.75 µs | 226.25 µs | −52.8% (−55.0 to −52.6) |

Each build delivered **50,560** expected state notifications in order, including warmup and the counting runs. With three observers the instrumented drain returned one record and three headers per revision. In this workload a publication costs one emit, one drain and two calls per recipient, down from eight calls per recipient plus the shared operations. With no observers the state update makes no calls into WASM.

### Bridge costs

Four additional instrumented runs per build measured 3,600 visible round trips each. The figures below are per notification, including its drain. The instrumentation ran on CPUs 2–4 while validation ran on separate cores. These timings describe the bridge only. They exclude the display callback, queue scheduling and work outside the wrapper.

| Measurement                           |  Before |   After |
| ------------------------------------- | ------: | ------: |
| Input bytes                           |   3,369 |   1,208 |
| Output bytes                          |   1,373 |   1,336 |
| JS serialization, allocation and copy | 33.7 µs | 14.7 µs |
| WASM call including Rust JSON work    | 75.8 µs | 47.9 µs |
| Decode, parse and free                | 14.1 µs |  9.5 µs |

## Validation and method

[Per-run results and hashes](browser-delivery.json) cover eight before/after pairs per workload in alternating order on a Ryzen 9 5900X, Linux CPUs 2–4, Chromium 156.0.8078.4, Rust 1.98.1, wasm-bindgen 0.2.129 and Node 22.22.2. Timing runs followed repository validation. Each case used a fresh Chromium worker. The [traffic benchmark commands](browser-traffic.md#reproduction) reproduce the local traffic workload. It used 1,200 warmup requests, nine timed batches of 100 and a separate 200 requests to check counts. The state experiment used 200 warmup updates, seven timed batches of 100 small or 40 larger revisions, then 100 instrumented updates.

The tables report medians of run medians. Changes are median within-pair percentages with 10,000 bootstrap resamples of the pairs. They measure serial local delivery. They do not measure screen rendering or network latency.

The [local fan-out test](../../scripts/js/browser-host.test.mjs#L630) checks independent payloads, a full observer between two responsive observers, oversized updates, state resync, stale references and ID uniqueness. The [mixed-host test](../../scripts/js/token-auth.test.mjs#L433) checks that revoking a local observer stops its updates while two native observers continue receiving the correct state. The browser-host and token authorization suites also passed against release binaries.
