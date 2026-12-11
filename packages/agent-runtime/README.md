# Native agent runtime

`@aos/agent-runtime` owns the work queue, asynchronous inbox, tool dispatch, cancellation and optional voice. Each agent drives its installed CLI directly. AOS opens one review at a time per agent and accepts up to four additional queued reviews. Codex and Claude retain a provider session across reviews. Antigravity and Muse use a fresh session per review. Continuations stay in the original conversation.

| Package | Native transport | Urgent reply while generating |
| --- | --- | --- |
| `@aos/codex` | Codex app-server | `turn/interrupt` for the active turn |
| `@aos/claude` | Claude Code streaming JSON | Interrupt control request |
| `@aos/agy` | Antigravity streaming JSON | Urgent first after the current result |
| `@aos/muse` | Muse Session Protocol over `muse serve` | `turn/interrupt` for the active turn |

The [Antigravity input protocol](https://antigravity.google/docs/cli/headless/) accepts user messages and rejects interrupt controls. A process signal can exit the CLI, so the runtime keeps it running and waits for the generation boundary.

The native streaming CLI does not accept the ACP-only telemetry flag. [Antigravity telemetry preferences](https://antigravity.google/docs/cli/settings/) follow the signed-in account. AOS leaves that setting unchanged.

Spawn an agent through the native package registry. For example, send the following payload to `packages.spawn` on `/js/_packages` in a local JS host running in `serve` mode.

```json
{
  "name": "@aos/agy",
  "version": "^1.0.0",
  "address": "/js/agy",
  "options": {
    "processService": "/js/os/process",
    "filesystem": "/js/filesystem"
  }
}
```

Send `review {"prompt":"Use the AOS read_file tool to read README.md and summarize the project."}` to the address. `review-accepted.request` identifies the work. The asynchronous completion carries its status and up to 8,000 characters of public text. Use `@aos/muse` and `/js/muse` for Muse. Both actors expose the shared AOS messaging tools. An optional filesystem binding also exposes the familiar file tools, read-only by default. The router enforces the actor's grants on each protected operation.

## Worker replies and interruption

Every `aos_send` returns `{"enqueued":true,"messageId":"…"}` once AOS accepts the dispatch. The agent can immediately send more work or finish generating. Exact-address sends expect a direct reply by default. A `review` tracks `review-complete`; a custom `replyType` can name another protocol's terminal event. For a one-way message use `expectReply: false` without a terminal type. Exact-address reviews always wait for completion. Wildcard sends are one-way. The harness registers advertised reply contracts for expected custom replies under the caller's authority. `aos_accept_messages` also registers unsolicited notifications.

Ordinary replies queue until the active generation ends. Set `priority: "urgent"` on a send to allow its correlated terminal reply to interrupt active generation. When the provider supports interruption, AOS targets the active turn and waits for its terminal event before submitting the queued messages. At each boundary, urgent replies come first and messages of equal priority keep their arrival order. When generation has already ended and a reply is outstanding, an arrival wakes the review immediately.

Each inbox message gets a separate text block in the next native prompt. The JSON includes `sender` (the original actor ID and address), `message` (type and payload), `id`, `to`, `reply_to`, `correlation`, `causation`, and the AOS-assigned delivery `priority`. Absent causal links remain null. Match the return receipt's `messageId` to a direct response's `reply_to`; protocols such as `review-complete` can identify the original request in their payload. The mailbox holds up to 128 messages and delivers batches of at most eight. The first delivered block reports evicted notifications in `inboxDropped`. If every slot may be a pending reply and a possible completion cannot be retained, the review fails explicitly.

The original caller receives a single `review-complete` after the agent handles its outstanding jobs and finishes the answer. A silent worker can keep that review open until cancellation. The actor's `_events` feed reports `inbox-queued`, `waiting`, and `resumed` with the provider prefix. Revocation or shutdown ends the live review.

## Optional voice

Add a `voice` object to the text actor’s spawn options to enable Codex realtime voice for that agent. All four text providers share the same separate realtime transport. The host needs a signed-in Codex CLI, the `codex-voice` profile and permission to use the configured services. Omit the binding for text-only use.

```json
{
  "processService": "/js/os/process",
  "voice": {
    "streamService": "/js/_streams",
    "audioService": "/js/os/audio"
  }
}
```

Send `voice.start` with `{"device":"/js/os/audio/virtual"}` to the agent address for a virtual-device test. The native host must have `AOS_AUDIO_VIRTUAL=1` or be running in fixture mode. For a real device use an address from the [audio service](../../crates/aos-native/MEDIA.md). The actor opens audio only after an explicit start. Check `voice.status` for the listening phase. `voice.text` supplies text to the realtime session. `voice.interrupt` flushes playback and `voice.stop` releases media. Neither cancels text reviews. The realtime session can inspect work and dispatch a review only to the bound agent. The separate `@aos/voice` actor remains available for coordinating multiple agents.

## Provider isolation

The host installs its own MCP configuration in the private home. AGY selects a custom agent with an empty native tool list and denies direct file, command and URL operations. Muse selects the AOS MCP toolset and disables native shell and workspace writes. Its driver restricts one-time approvals to advertised AOS tools in the current turn. The small MCP server forwards tool calls over a sandbox-local socket and the AOS process streams. The actor executes them under the active delivery's authority. The sandbox covers the vendor executable, built-in tools and descendants, with private scratch storage and a host-owned HTTPS destination allowlist for provider traffic. See the [native profile guide](../../crates/aos-native/PROCESS.md).

Run `npm run benchmark:inbox` on a built native host to compare serial request/reply with concurrent dispatch through all four text harnesses. The benchmark uses deterministic provider processes, the actual actor transport and independent delayed workers. It validates response IDs, answers and observed worker overlap.

## Local sign-in and official interfaces

These profiles are for one operator running their own CLI and account. Complete login and credential renewal in the vendor's official CLI. The host mounts the specific login file read-only. The vendor executable consumes it inside the sandbox. Model prompts, tool results and responses exchanged with the vendor remain subject to that operator's agreement and plan.

The existing local Codex and Claude adapters use the official Codex app-server and Claude Code CLI. OpenAI, Anthropic and Meta also publish TypeScript SDKs. Google documents its Antigravity SDK for Python. Anthropic distinguishes individual signed-in CLI usage from offering an application to other users. For the latter, review the provider's authentication, hosting and billing conditions before deploying. [Codex app-server](https://developers.openai.com/codex/app-server) · [Claude Code authentication conditions](https://code.claude.com/docs/en/legal-and-compliance) · [Claude personal plan usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

## Verification

Run `node --test scripts/js/agent.test.mjs scripts/js/agent-inbox.test.mjs` after building the host for offline fixture coverage. For signed-in Agy and Muse, `AOS_AGENT_LIVE=1 node --test scripts/js/agent.test.mjs` performs one live task per provider, using a fresh temporary filesystem and a random file value. It checks both the returned value and the correlated AOS file-tool event.

Use `node scripts/js/agent-inbox-live.mjs codex claude agy muse` to exercise urgent delivery and idle wake-up against signed-in providers. Pass any subset to select providers. Each case dispatches a review to a controlled worker and checks the exact random reply, the provider stop reason and the original review ID.

Use `node scripts/js/voice-live.mjs` to check subscription-backed WebRTC setup and shutdown with a virtual device. This opens a live Codex realtime session.
