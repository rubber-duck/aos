# Claude actor

`@aos/claude` runs the installed native Claude Code through `os/process`. It has no npm SDK or interpreter dependency. The package shares discovery, file, process, stream and language tools with the Codex actor and publishes compact state deltas separately from public activity events.

Install Claude Code and sign in through `claude auth login` using a subscription. Run the host as a non-root user, including inside containers: Claude refuses permission bypass as root. The initial adapter requests `claude-opus-5-5` with high effort and verifies subscription authentication through `claude auth status` before initialization, then checks `bypassPermissions`, the SDK tool-server origin and the effective tool list. Initialization can omit optional authentication fields; it must not contradict the verified subscription. API credentials and alternate provider overrides are removed by the host's Claude process profile. No fallback model or API billing is configured. The installed protocol was investigated against Claude Code 2.1.288; incompatible handshakes fail instead of silently granting more tools.

Only the AOS tool bridge is configured. Built-in operational tools, inherited MCP servers and skills are disabled. Claude's internal `EndConversation` control can remain. The bridge implements SDK-style MCP messages inside the actor over the native CLI pipes; it does not launch an MCP server process. CC approval prompts are bypassed while AOS RBAC decides whether actor operations are allowed. The native Claude process additionally runs under a required host-owned [sandbox profile](../../crates/aos-native/PROCESS.md). Authorized AOS execution of unrestricted process profiles remains broader OS access.

```sh
npm run demo:claude -- --root /path/to/source --output /path/to/evidence
npm run demo:claude -- --root /path/to/source --profile language --output /path/to/evidence
```

These demonstrations create a scoped AOS role. They default to read-only file helpers; use `--writable` with `--prompt-file` for implementation work. Process permissions independently allow commands. `review` queues a task and replies with `review-accepted`; `review-complete` reports its outcome. `session-report` returns paginated evidence through a named JSON stream. Inspection includes the exact tool definitions, reported model, raw and normalized token usage, tool calls/results, and whether trace records were omitted. Provider cost figures are estimates, not subscription charges.

The session runner saves completion before exporting detailed evidence, journals received report pages, and marks export completeness separately from task success. If export fails, retain `report.json`, `report-pages.jsonl`, `events.jsonl` and `failure.json` together; a completed task does not imply a complete trace. Its final role check queries the relevant decisions rather than requesting the growing administrative catalog.

Run `node --test scripts/js/claude.test.mjs` after building the host for maintained protocol/role/observation tests. A deterministic native-process fixture supplies model messages while actual AOS filesystem, process, language and authorization services perform the operations. These tests do not establish live model access. See the [architecture](../../docs/architecture/claude-actor.md) for the boundary and validation requirements.

For restricted semantic experiments, the shared session runner supports `profile: "language-only"` with scoped roles. The actor option `toolProfile: "language-only"` restricts model-visible tools to language operations plus discovery, descriptions and result-stream reading. Pair it with filesystem-denying roles; tool filtering alone does not change AOS permissions. Backend process authority remains private to the adapter. Traces retain deduplicated input/cache usage by response ID for accounting audits; final result output counters remain authoritative.

The native `num_turns` counter is retained as `provider.turns`, but is not treated as a model-response count. `provider.observedModelSteps` counts distinct assistant response IDs with usage; reconcile their input/cache fields against final usage before using that count for analysis. Per-response output may be a placeholder, so final output remains authoritative.
