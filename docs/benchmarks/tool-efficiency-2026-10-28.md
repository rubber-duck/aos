# Review tool optimization results

Recorded October 28, 2026. The optimized FS+LSP session used 25% fewer total provider tokens, 54% fewer tool calls and 30% less review time than its [previous session](lsp-tools-2026-10-26.md). FS-only used 49% fewer calls but 86% more total tokens, with almost unchanged time and broader source coverage. Both produced two findings, verified after the runs. These are individual sessions with different coverage, not a controlled estimate of an interface's speedup.

## Changes exercised

Implementation commit `61a068d` adds merged multi-file/range reads, grep context and files-only search, correct requested-range completion metadata, compact paginated LSP results, session-local symbol references, bounded semantic source snippets and `read_symbol`. Review profiles expose five read-only file tools; writable tools remain available to other harnesses. File tool definitions shrank from 5629 to 2757 serialized bytes, including the new batch tool. The generic actor protocols and named-stream content path remain in use.

Both runs used subscription-backed `gpt-6.1-sol` with high reasoning through Codex 0.162.1. Each reviewed the same 91-file archive of `64e5cd6800081d66820a0561fec4237fb6776009`, with the previous user prompt and 50-call requested limit. FS+LSP additionally received semantic tool guidance. Runs were sequential, FS first; no project builds/tests overlapped this pair. Source hashes remained unchanged. Both completed without tool failures, reconstructed observed state and cleaned up their participants.

## Before and after

| Metric | Previous FS | Optimized FS | Previous FS+LSP | Optimized FS+LSP |
| --- | --: | --: | --: | --: |
| Total provider tokens | 494,918 | 921,894 | 668,477 | 499,445 |
| Cached input tokens | 427,264 | 800,000 | 583,424 | 421,248 |
| Uncached input tokens | 64,632 | 117,880 | 81,593 | 75,132 |
| Output tokens, including reasoning | 3,022 | 4,014 | 3,460 | 3,065 |
| Model-facing calls | 37 | 19 | 50 | 23 |
| Review time | 171.79 s | 173.95 s | 162.11 s | 114.15 s |
| Whole process time | 172.69 s | 175.13 s | 163.41 s | 115.85 s |
| Distinct files requested through file read tools | 22 | 27 | 24 | 19 |
| Confirmed reported findings | 1* | 2 | 1* | 2 |

*The historical finding was supported by code inspection; this run's four new findings also have focused executable reproductions. Historical sessions both found the same local-stream alias bug. Neither optimized session reported it, so the new findings do not establish higher overall recall.

Cached input remains part of provider totals. These counts are not billing estimates. Optimized LSP uncached input decreased by 7.9%, substantially less than its total-token decrease. Model calls exclude coordinator wrappers and do not measure inference rounds, which remain unknown.

## What the sessions actually did

FS-only made 15 `read_files`, two glob and two grep calls. It received source lines from 38 files when search context is included: 7136 unique lines, with 272 repeated lines among 7408 returned. Tools returned 384,872 serialized result bytes. The filesystem helper performed 92 successful internal actor calls and consumed 358,012 stream bytes, versus 74 calls and 219,174 bytes previously. Batching reduced model-facing calls while the session requested more underlying work. Much of the larger source context was then repeatedly counted as cached input. The evidence supports broader reading as a contributor to the increased token usage; it does not isolate every cause.

FS+LSP made 12 batch reads, one single-file read, three globs and seven semantic calls. It received source lines from 20 files: 3954 unique lines and 185 repeated lines among 4139 returned. Tools returned 263,113 serialized result bytes. Its semantic calls obtained five outlines, references using a symbol handle with inline source snippets, and a function body through `read_symbol`. No manual coordinates were needed for those follow-ups. Pagination and continuation were exercised in maintained tests; these live semantic results all fit their requested pages.

The LSP helper made seven RPCs including initialization; source attachment and `read_symbol` need filesystem operations but no additional LSP RPC. It performed 62 internal actor calls, downloaded 118,695 bytes and uploaded 90,329 bytes. Separate file helpers performed 66 calls and consumed 212,244 bytes. LSP setup through initialization was 55.35 ms; subsequent indexing is included in review time. Summed tool durations were 2.52 seconds, versus 1.48 seconds for FS-only; they are not whole-session time and can overlap. Most elapsed time occurred outside the measured tool handlers.

Exact historical result text and line coverage were not retained, so old versus new payload-byte and repeated-line comparisons are unavailable. Current model-visible coverage excludes full-file `didOpen` transfers that only rust-analyzer saw. File counts indicate some content returned, not complete files reviewed.

## Findings checked after the benchmark

All four behaviors reproduced against a separate extracted copy of the frozen source using the actual implementation. Probe tests assert the observed behavior; they are evidence of defects, not fixes or regression prevention.

| Session | Finding | Verification |
| --- | --- | --- |
| FS-only | Git unstage treats a literal path as a pattern (`git_actor.rs:760`) | Staging changes to `a[1].txt` and `a1.txt`, then unstaging only `a[1].txt`, resets both index entries. This corrects the review's claim that it affects the other file “instead.” |
| FS-only | Append joins an unterminated last line (`file_ops.rs:318`) | Actual line edit turns `last` plus an insertion of `next\n` at line 2 into `lastnext\n`. |
| FS+LSP | Duplicate reply reaches the ordinary inbox (`runtime.rs:296`) | Delivering two replies before polling the request future again puts the second reply in the caller inbox. |
| FS+LSP | Failed unsubscribe loses its retry path (`outbox.rs:93`) | A full source mailbox makes upstream unsubscribe fail; a retry succeeds while the source's state feed remains active. |

These defects were not changed by the optimization work. Full review answers and verification notes are in the [result JSON](tool-efficiency-2026-10-28.json).

## Evidence and next experiment

Raw evidence persists under `work/benchmarks/aos-qvb-2026-10-28/`: exact `tool-trace.jsonl` files, actor reports, process logs, source manifest/archive, full line coverage, validation log, probe sources and probe logs. Tool traces contain the exact public tool arguments/results, schemas, provider usage updates and monotonic durations. They exclude private reasoning and managed credentials. This local directory is ignored by source Git; the maintained summary and review answers are committed. It is retained evidence, not a replicated backup.

`npm run validate` passed before the live pair, including real two-process file/LSP helper scenarios, native tests, WASM compilation, formatting and lint. Focused verification of all four findings passed afterward. The previous FS-only run overlapped a short build/test, unlike this pair. Provider cache/scheduling, session choices, broader FS coverage and fixed execution order still limit interpretation. Complete exclusion of Codex coordinator tools remains unproven, as documented by the adapter.

Keep the interface improvements. The next useful experiment is a matched source-reading budget or fixed review targets, with repeated counterbalanced runs. That would test whether batching saves work for the same investigation; a 50-call limit alone lets a batched session read much more. For the current pair, the LSP path improved across tokens/calls/time, while FS batching improved only the call count.

```sh
npm run benchmark:lsp -- --source-ref 64e5cd6800081d66820a0561fec4237fb6776009
```
