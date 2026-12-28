# Codex actor adapter

The native `codex` actor wraps the installed Codex app-server through a small Node JSONL adapter. The harness starts the official CLI through the host's [required Codex sandbox](../../crates/aos-native/PROCESS.md). Its trace writer stays outside that sandbox. AOS owns its inbox, registry description, bounded queue, actor tools and observation. App-server owns the retained model conversation. This implements the accepted [Codex actor design](../../docs/architecture/codex-actor.md), using the [native runtime](../../crates/aos-native/README.md).

```sh
npm ci
npm run demo:codex:fixture
npm run demo:codex -- --root /absolute/path/to/aos --output /absolute/path/to/evidence
npm run demo:codex:files -- --root /absolute/path/to/aos --output /absolute/path/to/evidence
npm run demo:codex -- --lsp-tools --root /absolute/path/to/aos --output /absolute/path/to/evidence
```

The live command uses Codex **0.162.1**, ChatGPT subscription sign-in, **`gpt-6.1-sol`**, and **high** reasoning. It verifies account mode and the returned model/effort; it never silently uses an API key or another model. Sign in through Codex's supported login flow before running. The harness keeps existing managed authentication in place without reading credentials, changes no global configuration, and creates an ephemeral thread in an empty temporary directory with no runtime workspace roots or inherited instruction files. Normal CI never starts a live model or requires credentials.

## Messages and tools

Send `review` with `{"prompt":"Review the available source through AOS."}`. The immediate `review-accepted` response acknowledges in-memory queueing, not completion. The actor later sends an ordinary `review-complete` message with the original request ID, status, text/error and truncation flag. At most four requests wait behind the active turn. Turns run sequentially in one conversation; priority, steering and preemption are not defined. Health and explicit state queries continue during model/tool execution and after a provider failure. A failed provider requires a new actor rather than silently restarting a conversation.

The default discovery demo gives the model four dynamic AOS tools:

| Tool | Behavior |
| --- | --- |
| `aos_discover` | With no host, list mounted host prefixes; with a literal host, query that host's registry |
| `aos_describe` | Fetch the host-owned description for one actor |
| `aos_send` | Send a typed JSON message; `expectReply: true` uses the exact-target request helper, while false only enqueues and accepts host-scoped globs |
| `aos_read_stream` | Resolve a named stream, consume actual binary-channel bytes, and return bounded UTF-8 text with line numbers |

There is no filesystem recipe or source preload in the prompt. The filesystem description explains its available messages. The review must discover it and request streams. The text adapter consumes at most the transport's 16 MiB, then rejects text above 48 KiB or invalid UTF-8; rejected streams are already consumed. The actor limits each turn to 80 tool calls. Public output is capped at 128 KiB and emitted as append events; final response text is capped at 8000 characters with explicit truncation. This keeps ordinary envelopes bounded without repeating the entire session in state.

## Actual tool restriction boundary

`--file-tools` instead injects the [common filesystem tools](../agent-tools/README.md), bound to the mounted source actor. Model calls directly read/search files; the reusable native helper performs the ordinary actor requests and binary transfers. The review tool menu excludes mutations, and the source mount independently remains read-only. Other harnesses can request the full writable tool profile. Host-side tool binding is explicit; the model need not discover the filesystem. Generic discovery remains a separate profile for comparison. Both profiles retain the same documented coordinator-tool restriction limitation.

Run `npm run benchmark:file-tools -- --source-repo /path/to/aos --source-ref COMMIT --previous /path/to/previous/codex-report.json --output /path/to/evidence` to compare profiles. It archives tracked source once, then runs fresh subscription sessions sequentially with identical model/effort and user prompt. `comparison.json` records provider input/cached/output tokens, model calls, read coverage, bytes, review time and total process time. Historical metrics absent from the original artifact remain null. One run per profile does not establish equivalent review coverage or a statistical performance guarantee.

`--lsp-tools` adds the [read-only semantic helper](../agent-tools/README.md#read-only-rust-semantic-tool) to the filesystem profile and observes the LSP child alongside Codex and filesystem activity. The source process runs the pinned rust-analyzer from `rustup which rust-analyzer`. `npm run benchmark:lsp -- --source-ref COMMIT --output /path/to/evidence` runs FS-only and then FS+LSP against one archived tree, with identical user prompts and an additional LSP usage instruction in that profile. It checks the source file hashes after each run, keeps Cargo artifacts outside the source, verifies actual LSP tool use, and writes `comparison.json`. Initialization time is separate; subsequent indexing remains part of review time. The default output is an ignored, persistent `work/benchmarks/tools-<timestamp>/` directory. Raw reports, logs, tool schemas and exact model-visible arguments/results remain there in `tool-trace.jsonl`, alongside provider usage updates and monotonic tool durations. The runner enables this capture with `AOS_TOOL_TRACE`; ordinary sessions do not retain tool bodies. Source-line coverage counts text actually returned to the model, including batch reads, grep context and semantic snippets; repeated lines and payload bytes are reported separately. LSP internal `didOpen` reads are not counted as model-visible source. Inference-round counts remain unknown. Run this benchmark without concurrent builds/tests when comparing elapsed time.

The adapter explicitly disables command execution, image/file viewing, web search, browser/computer control, apps/plugins, model subagents, goals, workspace dependencies and related features. Empty config maps merge with user configuration, so it first reads only configuration to discover inherited MCP server identifiers, then restarts with each server disabled. It verifies the effective configuration before starting a model turn. Unsupported server identifiers fail rather than being interpolated ambiguously. The dynamic-call dispatcher accepts only the selected profile’s AOS names, every approval is denied, and an allowlist hook denies other supported tool calls. Unexpected external-tool notifications fail the session.

**This is not a proven blanket tool sandbox.** In the tested Codex version, coordinator helpers (code-mode execution/wait, collaboration, clock and resource helpers) remain advertised even with relevant features disabled. Disabling the code-mode host also disables dynamic AOS tools. Hook coverage and failure behavior are not universal. The live demo establishes that source review used the observed AOS discovery/messages/streams with external capabilities disabled; it does not establish that every coordinator primitive is unavailable. The report and inspection state carry this limitation explicitly. A strict exclusive-tool boundary remains follow-up work; there is no claim of OS isolation for arbitrary actors.

## Observation and evidence

The independent observer subscribes to both actors' `_observe.state` and `_observe.activity`. Compact Codex state includes session/turn phase, model/effort, queue/call/byte counters and last error. Events expose accepted work, actual app-server turn/tool status, AOS tool requests/results, stream consumption, public output appends, usage when supplied, failure and final review. Raw credentials, private reasoning and full binary/tool bodies are excluded. Filesystem activity preserves requester/cause and distinguishes producer EOF from reader consumption.

`codex-report.json` records initial/final explicit views, revisioned deltas, activity and review output. The scenario checks event-only and state-only subscriptions, waits for each current state revision before unsubscribing and reconstructs actors' state from deltas, verifies all four tool categories and cleans up subscriptions and processes. Failures retain `codex-failure.json` when available plus process logs. These reports are run artifacts, not durable audit storage. The fixture uses real AOS hosts, registry, filesystem, stream channels and observers but a deterministic app-server process. It tests queued turns, missing-file outcomes and provider exit separately from live-model evidence.

## API references

- [App-server protocol and dynamic tools](https://learn.chatgpt.com/docs/app-server)
- [Codex authentication](https://learn.chatgpt.com/docs/auth)
- [Configuration controls](https://learn.chatgpt.com/docs/config-file/config-reference)
- [Hook coverage and limitations](https://learn.chatgpt.com/docs/hooks)
- [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol)
