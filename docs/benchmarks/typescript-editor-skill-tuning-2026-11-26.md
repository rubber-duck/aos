# Native Astra comparison of TypeScript editor skill revisions

The workload adds EUR pricing to an existing USD shipping package and propagates currency through checkout, batch and return estimates, HTTP requests, storage, events, manifests and receipts. The starting package has 13 modules. [Source fixture and user task](../../scripts/benchmarks/typescript-currency.mjs)

## Results

The tuned skill used 11,847 fewer provider tokens per session on average than the previous skill, a 12.6% reduction. Both paired runs used fewer tokens with the tuned skill, with savings of 24.2% in block 1 and 2.1% in block 2. All eight submissions changed 12 of the 13 modules and passed the strict public API check and all twelve runtime checks.

| Condition | Block 1 total tokens | Block 2 total tokens | Mean uncached input | Mean output | Mean calls | Mean task time |
| --- | --: | --: | --: | --: | --: | --: |
| Files | 159,373 | 141,870 | 26,160.5 | 2,349 | 36.5 | 76.3 s |
| Plain editor | 91,008 | 114,504 | 17,557 | 2,575 | 38 | 71.5 s |
| Previous skill | 89,402 | 98,105 | 18,750.5 | 2,683 | 33.5 | 74.0 s |
| Tuned skill | 67,776 | 96,037 | 16,825.5 | 2,105 | 27.5 | 59.5 s |

### What changed in the tool traces

| Editor condition | Aliases bound, blocks 1 / 2 | Alias references reused, blocks 1 / 2 | Emits, blocks 1 / 2 |
| --- | --: | --: | --: |
| Plain editor | 0 / 0 | 0 / 0 | 14 / 14 |
| Previous skill | 0 / 0 | 0 / 0 | 14 / 14 |
| Tuned skill | 13 / 13 | 13 / 48 | 0 / 0 |

Skipping the 14 emits removed 11,552 bytes of tool replies in each comparison with the previous skill. Replaying the tuned sessions with full module names isolated the literal alias savings. In block 1, aliases saved 66 bytes in arguments and 1,225 bytes in replies. In block 2, they saved 739 bytes in arguments and 2,459 bytes in replies. Both replays reproduced the submitted source. On this workload, skipping routine emits removed more tool data than shortening names.

Astra also chose different verification strategies between runs. The second tuned session read modules 23 times and applied two previews. The first read them 13 times and applied one. Compared with the previous skill, tuned uncached input rose from 8,432 to 13,101 in block 1 and fell from 29,069 to 20,550 in block 2. The observed token savings are for the two guidance changes together. Two runs per condition on one migration leave their separate provider-token effects and the size of gains on other workloads open. [Per-run metrics and quality checks](typescript-editor-skill-tuning-2026-11-26.json)

## How the comparison ran

Each session started a fresh native AOS host and subscription-backed Codex Astra session using `gpt-6-astra` at high reasoning effort, with model fallback disabled. File access used the AOS filesystem binding. All editor conditions exposed the same 17 operations on an in-memory draft backed by the native tsgo 7.1 nightly. Every arm had the same user task, starting source and general AOS tools. The model chose how to implement and verify the change.

The previous-skill control used the exact installed skill from before this tuning. The updated skill directs the agent to bind a short name on the first useful read of a module it expects to reuse. It reserves emits for specific questions about generated output. The corresponding skill text preceded the task in the two assisted conditions. [Previous skill](../../scripts/benchmarks/typescript-editor-skill-before-tuning.txt) · [Tuned skill](../../.agents/skills/aos-typescript-editor/SKILL.md)

Two blocks ran sequentially. The first used previous skill, files, plain editor, tuned skill. The second reversed that order. Fresh sessions can reuse provider caches. Total tokens are cumulative provider usage, including cached input and reasoning output. Uncached input is input minus cached input. Elapsed time covers task submission through observed completion and excludes startup, grading and report export.

The trace counts a binding when a successful editor call supplies an alias in `as`. It counts a reuse when a subsequent successful operation uses that alias in `module` or `from`, including nested edits and imports. Emit counts and reply sizes come from actual tool calls. A separate native replay repeated each alias-using trace with its original aliases and again with full module names. It verified the original replies against the recorded trace and both final drafts against the submitted source. The byte difference includes the cost of binding aliases and covers serialized editor arguments and replies. Provider prompts, tokenization and cache accounting are outside this replay. [Alias replay](../../scripts/benchmarks/typescript-alias-replay.mjs)

An external consumer compiled each final source snapshot under strict TypeScript 6.0.3. Twelve runtime checks exercised the public entry point, including rate boundaries, existing USD callers, EUR through each application path, legacy and new storage records, events, manifests and both label formats. [Runtime checks](../../scripts/benchmarks/typescript-currency-checks.cjs)

## Reproduce

With the [native benchmark prerequisites](typescript-editor-astra-2026-11-26.md#reproduce) and an authenticated Codex 0.162.1 binary, run from the repository root.

```sh
for block in 1 2; do
  AOS_AUDIO_VIRTUAL=1 node scripts/benchmark-typescript-editor.mjs --task currency --block "$block" --output work/benchmarks/astra-currency-new || break
done
node scripts/benchmark-typescript-editor-report.mjs work/benchmarks/astra-currency-new
```

Each trial retains the actual prompt, tool schemas, raw requests and replies, provider usage, elapsed time, final source snapshot, and independent check results.
