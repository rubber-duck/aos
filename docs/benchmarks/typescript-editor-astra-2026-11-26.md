# Native TypeScript editing with Codex Astra

Six fresh subscription-backed AOS sessions used `gpt-6-astra` at high reasoning effort with model fallback disabled. Each condition started with the same six-module shipping package. One task fixed a rounding rule inside a function. The other added a public delivery-speed type, propagated a new option across modules and changed pricing and display behavior. The [fixture and task texts](../../scripts/benchmarks/typescript-quotes.mjs) define the workloads.

## Results

All six submissions passed the public type check and six runtime checks. File access finished the single-function fix fastest. The plain module editor finished the four-module change fastest and used the fewest total tokens on that task.

| Task | Access | Calls | Task time | Tool time | Total tokens | Uncached input | Output |
| --- | --- | --: | --: | --: | --: | --: | --: |
| Rounding fix | Files | 6 | 29.7 s | 0.30 s | 57,007 | 11,331 | 748 |
| Rounding fix | Editor | 12 | 34.2 s | 0.50 s | 62,223 | 9,857 | 782 |
| Rounding fix | Editor + skill | 14 | 31.6 s | 0.49 s | 56,791 | 10,488 | 735 |
| Delivery speed | Files | 18 | 48.5 s | 2.76 s | 112,810 | 7,243 | 1,119 |
| Delivery speed | Editor | 13 | 34.3 s | 0.54 s | 55,695 | 14,394 | 853 |
| Delivery speed | Editor + skill | 21 | 74.5 s | 0.81 s | 101,893 | 6,663 | 2,558 |

On the rounding fix, the file session batched its reads, made one edit and reread it. The plain editor replaced the function, applied its ticket, checked diagnostics and requested two emits. The assisted editor also checked the caller. All three edited only the weight module.

On the delivery-speed change, the plain editor read all six modules and applied four module replacements in a single checked preview. The file session issued four writes and used process tools to invoke a syntax checker. The assisted editor followed references and calls, retried a preview, applied it and requested six emits. The plain editor used 51% fewer total tokens than files on this task, while its uncached input was higher (14,394 versus 7,243). No session used a module alias, so these runs provide no measurement of alias savings.

Summed tool time ranged from 0.30 to 2.76 seconds per session. The rest of the measured turn includes inference, communication and orchestration. The [machine-readable results](typescript-editor-astra-2026-11-26.json) include cached input, reasoning output, setup time, per-tool counts, schema sizes, source changes and each quality check.

## Method

The file condition used AOS's writable filesystem binding. The editor conditions exposed all 17 operations from the version 2 TypeScript editor. A benchmark actor bridged ordinary native AOS messages to the native tsgo `7.1.0-dev.20261126.1` subprocess through the AOS process service. The project lived in its in-memory draft for the editing session. All arms used the full harness with the same general AOS tools and executable profiles. The selected editing surface owned the project source in each condition.

The assisted condition included the [editing skill](../../.agents/skills/aos-typescript-editor/SKILL.md) immediately before the same user task. The plain editor and file conditions had identical prompts. Astra chose the operations and when to finish, with no model tool-call budget or task deadline. The rounding runs used editor, files, then editor with skill. The API-change runs reversed that order. An earlier file-access setup run on the rounding task was excluded from the six measured runs.

The task timer covers submission to observed completion. Actor startup, project setup, result export and independent grading are outside that interval. Tool time sums measured AOS call durations, including progress updates. Provider input includes cached input and provider output includes reasoning. The start of the file host for the rounding task overlapped the end of the preceding editor turn. Measured model turns ran one at a time. A fresh session can reuse provider caches. Each cell has a single observation.

The assisted API-change run initially supplied an empty `symbol` for a top-level addition. The schema rejected that preview. Astra retried and applied the complete change, including the named type imports. The delivered skill adds one clarification about omitting `symbol` for top-level additions. That clarification passed a separate native preview-and-apply check. The exact skill used in the timed runs is retained with the run evidence.

An independent controller read the resulting draft or file tree after completion. TypeScript 6.0.3 compiled each snapshot with strict checking and an external consumer of the public API. Six runtime checks per task exercised the compiled entry point. The rounding checks covered boundaries, per-unit rounding, nonpositive inputs and downstream quotes. The API-change checks covered default and explicit standard, a single express surcharge, propagation through checkout and empty or invalid shipments.

## Reproduce

Use the repository's Node dependencies, a built native host and the supported Codex 0.162.1 app-server with subscription authentication. The build command below prepares the standard library declarations used by the native adapter. Set `AOS_CODEX_BINARY` if the pinned executable is outside the default path.

```sh
npm ci
cargo build -p aos-native --locked
npm run build:tsgo-editor
AOS_AUDIO_VIRTUAL=1 node scripts/benchmark-typescript-editor.mjs --output work/benchmarks/astra-ts-new
node scripts/benchmark-typescript-editor-report.mjs work/benchmarks/astra-ts-new
```

Each run retains tool schemas, requests and replies, provider usage, timings, the final source snapshot and its quality results. The [runner](../../scripts/benchmark-typescript-editor.mjs) accepts `--task rounding|express` and `--access files|editor|skilled` for individual runs and `--skill-file PATH` to replay a saved skill revision. The [report script](../../scripts/benchmark-typescript-editor-report.mjs) grades snapshots and produces a machine-readable comparison.
