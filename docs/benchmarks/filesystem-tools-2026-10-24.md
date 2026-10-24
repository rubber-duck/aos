# Filesystem tool comparison — October 24, 2026

The injected file tools reduced AOS tool calls, total reported tokens and elapsed time against a fresh generic-tool review. They did more reading and used more uncached input. They did not improve token/call counts against the smaller historical review. These are individual observations, not equivalent-coverage or statistical performance guarantees.

All runs used subscription-backed `gpt-6.1-sol` with high reasoning. The matched pair reviewed the same archived tracked source at `793f54e8b1853e9044872964eece739a346e09c3`, with the same user prompt and 50-call investigation limit. The generic run executed first. Tool definitions and host instructions necessarily differed: one session discovered actors, while the other received prebound file tools. No source was preloaded into either prompt.

| Metric | Previous session | Fresh generic AOS tools | Injected file tools |
| --- | --: | --: | --: |
| AOS tool invocations | 38 | 50 | 39 |
| Provider input tokens | 215,802 | 693,379 | 470,373 |
| Cached input tokens | 159,616 | 633,088 | 388,480 |
| Uncached input tokens | 56,186 | 60,291 | 81,893 |
| Output tokens | 1,999 | 3,251 | 3,410 |
| Total reported tokens, including cached input | 217,801 | 696,630 | 473,783 |
| Model turn elapsed | Not recorded | 105.87 s | 90.06 s |
| Full demo process elapsed | Not recorded | 106.90 s | 90.92 s |
| Distinct files read from | 11 | 18 | 26 |
| Named streams consumed | 12 | 22 | 39 |
| Stream bytes consumed | 118,723 | 168,751 | 207,362 |
| Successful underlying actor requests/sends | 37 | 49 | 78 |
| Tool errors | 0 | 0 | 0 |

Against the matched generic run, the injected profile used **22% fewer AOS tool invocations, 32% fewer total tokens, and 15% less turn time**. Uncached input increased **36%**. The model made 3 glob calls and 36 line-read calls; it did not choose grep in this run. Grep, writes, line edits and file mutations are covered separately by deterministic real-process tests. Each successful search/read hides an actor request, a stream-resolution request and a binary download, so underlying actor work increased while model-visible orchestration decreased.

Compared with the historical run, calls rose from 38 to 39 and total tokens rose from 217,801 to 473,783. That earlier review used a discovery-specific prompt and read fewer files. Its elapsed time was not captured; filesystem timestamps are not substituted for a measured duration. The historical source was the same main commit, but the matched benchmark used an archive of tracked files, excluding ignored working-tree artifacts.

Provider usage is the last cumulative usage notification, not a sum of intermediate totals. Cached input remains part of reported input/total tokens; these numbers are not a billing estimate. AOS invocation counts exclude coordinator wrappers and are not inference-round counts. A repeated range or whole-file read counts as another stream; distinct file counts do not establish equal line coverage or review quality. Both runs produced nontruncated reviews, reconstructed observer state deltas, verified independent feeds and cleaned up participants. The existing uncertainty about disabling every Codex coordinator helper remains unchanged.

Reproduce with the implementation branch checked out and Codex subscription sign-in available:

```sh
npm run benchmark:file-tools -- --source-repo /home/dev/aos --source-ref 793f54e --previous /tmp/aos-crh-live-final/codex-report.json --output /tmp/aos-file-tools-new-comparison
```

Use a new output directory. The runner creates a fixed source archive and retains both reports/logs. The [machine-readable comparison](filesystem-tools-2026-10-24.json) includes file lists, final review text, counts, timing, prompt and evidence paths. Raw reports remain in `/tmp/aos-rll-benchmark/{generic,file-tools}/codex-report.json`; historical evidence is `/tmp/aos-crh-live-final/codex-report.json`. Model findings are retained for review, not treated as independently verified bugs.
