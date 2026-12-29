# Native agent runtime

`@aos/agent-runtime` owns the work queue, asynchronous inbox, tool dispatch, cancellation and optional voice. Each agent drives its installed CLI directly. AOS opens one review at a time per agent and accepts up to four additional queued reviews. All four providers retain the conversation across successful reviews by default. Each session actor owns a separate provider connection, queue, inbox and optional voice binding. Continuations stay in the original conversation.

| Package | Native transport | Urgent reply while generating | Stop a turn |
| --- | --- | --- | --- |
| `@aos/codex` | Codex app-server | `turn/interrupt` for the active turn | The same, and the session goes on |
| `@aos/claude` | Claude Code streaming JSON | Interrupt control request | The same, and the session goes on |
| `@aos/agy` | Antigravity streaming JSON | Urgent first after the current result | Ends the process and resumes the conversation |
| `@aos/muse` | Muse Session Protocol over `muse serve` | `turn/interrupt` for the active turn | The same, and the session goes on |

The [Antigravity input protocol](https://antigravity.google/docs/cli/headless/) accepts user messages and rejects interrupt controls. A process signal can exit the CLI, so for an urgent reply the runtime keeps it running and waits for the generation boundary. Only a [stop](#stop-a-turn) ends the process.

The native streaming CLI does not accept the ACP-only telemetry flag. [Antigravity telemetry preferences](https://antigravity.google/docs/cli/settings/) follow the signed-in account. AOS leaves that setting unchanged.

## Agent skills

Codex, Claude, Antigravity and Muse share a [skill loader](skills.ts). Full and Chat sessions advertise the [actor](../../.agents/skills/aos-build-actor/SKILL.md) and [application](../../.agents/skills/aos-build-application/SKILL.md) guides by default. Try `$aos-build-actor Create an actor that counts completed jobs` or `$aos-build-application Build an Area showing job progress`. A standalone dollar-prefixed name includes its guide once in the initial provider input for that request. The public prompt stays unchanged. Ordinary prompts let the model choose from the summaries. Provider conversations can retain earlier guide text.

- `aos_list_skills({})` returns the session's names and descriptions.
- `aos_read_skill({name:"aos-build-actor"})` returns instructions and available resource names.
- `aos_read_skill({name:"aos-build-actor",resource:"assets/index.ts"})` reads one exact bundled text resource. No host paths, commands or native plugins are resolved.

The actor guide includes a [validated counter](../../.agents/skills/aos-build-actor/assets/index.ts). The application guide has two independent starters. [Tally](../../.agents/skills/aos-build-application/assets/pane/index.ts) paints an IPP window with projected buttons. [Beacon](../../.agents/skills/aos-build-application/assets/index.ts) renders geometry directly and contributes a contextual Shell action and a viewpoint. Each example includes its own manifest.

The launcher can set `options.skills` on a provider or on the session factory. In AOS Web use the `skills` field on a trusted [provider entry](../../apps/ipp/chat.json). Omit the field for both built-ins, pass `[]` to disable, or supply an explicit selection. The language-only profile excludes skills. The following selection enables the actor guide and one private guide for this deployment.

```json
{
  "skills": [
    "aos-build-actor",
    {
      "name": "team-style",
      "description": "Use for team-facing release messages.",
      "instructions": "Read the examples before drafting a release message.",
      "resources": { "examples.md": "Show the change and how to verify it." }
    }
  ]
}
```

Treat all skill text as model-visible. Keep credentials out. Custom definitions use unique lowercase kebab-case names of up to 64 bytes. Limits are 16 skills and 256 KiB serialized across definitions, with a 512-byte description, 16 KiB instructions and up to 32 text resources of 64 KiB each per custom skill. Unknown names, duplicate definitions and overrides of built-ins fail session setup. No skill provides a grant. Reading a resource follows the same tool logging path as other calls.

To update the bundled guides edit the named folders under `.agents/skills`. The [bundler](../../scripts/agent-skills.mjs) selects only those two guides and their explicit starter files. Run `npm run build:skills` and rebuild the provider packages. `npm run check` verifies that the generated module is current. Pinned sessions keep their original code.

## Session children

In the [Chat app](../../apps/ipp/README.md), `chat.create` on a provider factory creates a child. The browser attaches to that child with `chat.subscribe` and a cursor. It uses `chat.send`, `chat.history` and `chat.delete` for explicit operations. The app starts the isolated provider on the first prompt. A browser reconnect under the same login can return to the same live child.

Pass `model` and `effort` in the options to choose them for a session. Without them Antigravity and Muse decide for themselves. Each provider's `./catalog` export is an actor that [lists what the installed tool offers](catalog.ts).

For the native JS host, launch a trusted factory through `packages.spawn` on `/js/_packages`. This example binds Antigravity. Use `codex`, `claude`, `agy` or `muse` for `options.provider`.

```json
{
  "name": "@aos/agent-runtime",
  "version": "^1.1.0",
  "export": "./factory",
  "address": "/js/agy",
  "options": {
    "provider": "agy",
    "processService": "/js/os/process"
  }
}
```

Send `session.open {}` to `/js/agy`. The `session.opened` reply is the exact child `ActorRef` with `id` and `address`, for example `/js/agy/session-1`. Pass the reference to `ctx.call` for reviews, subsequent prompts, work queries and voice commands. Send `session.close {}` to the child to interrupt unfinished reviews and release its resources. The `session.closing` reply acknowledges shutdown. Sibling sessions remain independent.

The trusted factory uses `ctx.spawnScoped` to launch a child with provider process and transport access. It grants the opener access to the child. The child receives no administrator or project assignment. The opener can [discover and delegate a project grant](../../docs/plans/delegation.md#how-an-assistant-delegates-project-access-to-a-subagent) before starting a review. For a local opener declaring `review-complete`, the factory grants a callback to that registration. A remote opener’s host must separately allow that callback. Limit `session.open` to callers trusted to use the configured agent and its tools. The operator sets the provider, optional `providerVersion` range and child options on the factory. The opener cannot override them. The app uses its separate login-scoped factory and private host per conversation.

The native launcher binds private provider storage to the actor's address and package. On restart, launch the same actor against the same state directory to resume its native ID. Codex uses `thread/resume`, Claude uses `--resume`, Antigravity uses `--conversation` and Muse uses `session/resume`. A failed or cancelled review closes the process. A review that was stopped keeps it when the provider confirmed the stop. The next prompt still uses the saved ID. Running work remains interrupted and the host never resubmits it. Actor work checkpoints retain lifecycle status and omit conversation text. Standalone launchers can explicitly set `persistent: false` for one process per review without session reuse. The server Chat application always retains the native conversation and uses this flag only for process reuse.

## Direct agent launch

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

Send `review {"prompt":"Use the AOS read_file tool to read README.md and summarize the project."}` to the address. `review-accepted.request` identifies the work. The asynchronous completion carries its status and up to 8,000 UTF-16 code units of public text. In the Chat profile a longer completion includes a request-bound `textStream` for the entire answer. Use `@aos/muse` and `/js/muse` for Muse. Both actors expose the shared AOS messaging tools. An optional filesystem binding also exposes the familiar file tools, read-only by default. The router enforces the actor's grants on each protected operation.

## Web chat

The server launches web conversations with `toolProfile: "chat"` without mounting a checkout in the provider. On an [operator-enabled development server](../../apps/ipp/README.md#inspect-aos-and-ipp-from-chat), messages to `/local/development` support read-only source and language queries under separate project grants. [Chat instructions and tools](chat.ts) explain the native actor address, browser mount and separate OS and AOS permissions. Codex and Claude receive these as session instructions. Antigravity and Muse receive a separate context block alongside the prompt. The host can discover its own namespace and live peers. The chat profile allows local registry inspection and exact messages to described local targets. The provider adapter keeps its process and stream operations private.

Prefer a known reference. A Stage opener or click supplies the actor ID and address, and a click identifies the element. Keep a screen number scoped to the Shell view and revision that supplied it. To find an unknown capability, query one host and scope. The following calls show the tool arguments.

```js
aos_find({ host: "/local", scope: "actors", text: "3D diagram", limit: 5 });
aos_find({ host: "/local", scope: "packages", prefix: "@ipp/area" });
aos_find({ host: "/local", scope: "screen", text: "SysDiagram" });
aos_describe({ address: "/local/stages", action: "stage.open" });
```

Search returns `matches` and a nullable `cursor`. Repeat the same query with its cursor. Actor search accepts `prefix`, `actorType`, and `accepts` for an exact incoming message. The package catalog returns the import, owning name and version. Screen search requires `shell.read` in the originating tab. An inaccessible scope returns an error. A visible scope can have no matches. Supplying `action` to `aos_describe` returns just the selected definition, current access and matching requestable roles reported by the authorization actor. Supply `actorId` to pin an earlier registration. Rediscover a replaced actor before deciding what to do next.

For a visible actor, `aos_describe` reports its message contract and checks each incoming action against the agent's current role bindings. The resulting `allowedActions` is a snapshot. The router checks the actual send, and the recipient can also enforce its own constraints. A package registry may describe publication even when only listing is granted. See the [web chat deployment](../../apps/ipp/README.md#agent-chat) for the default grants.

When the launcher supplies `options.access` for the local `_auth`, the chat profile adds `aos_list_roles` (optional offset), `aos_request_role` (role, purpose and reason, plus `delegable` and `sharing` when the agent needs to pass the access on) and `aos_role_status` (request ID). The web deployment supplies independent `registry-publisher` and `registry-launcher` roles. Launch sends an exact package name and version to `packages.launch` in the server registry. The new browser actor requests its own grants in the tab that sent the turn. The [operator decision](../../apps/ipp/ACCESS.md) arrives through the requesting Chat execution’s inbox as `auth.access.decision` from `/local/_auth` with `id`, `role` and `status`. Use `aos_role_status` and check current `allowedActions` before continuing. Approval leaves the provider sandbox unchanged.

### Chat dispatch and inbox

```js
aos_send({
  to: "/local/stages",
  type: "stage.open",
  payload: { title: "Pipeline" },
  replyDeadline: "30s",
});
```

A successful tool call returns only `{ enqueued: true, messageId }`. The actor can send more messages or finish its turn. Direct replies, Stage events and local reminders arrive separately. An idle conversation resumes without polling. Normal inputs wait for the next provider boundary. Set `priority: "urgent"` on dispatch to request interruption where supported. Equal priorities preserve arrival order. The conversation takes up to eight inputs at a time, retains up to 128 and reports losses in `inboxDropped`. Refresh authoritative state after a gap. A screenshot becomes an image input beside the corresponding Shell reply after the host verifies the sender and the private stream is consumed.

The optional `replyDeadline` is a positive whole number of milliseconds, seconds or minutes with suffix `ms`, `s` or `m`, up to one hour. Dispatch rejection creates no timer. The first direct reply from the pinned actor, including an acknowledgement, a correlated host error or the host's `_ended` notice clears it. Otherwise a single `reply.timeout` reports the target, original ID and deadline. It does not cancel, retry or discard a late reply. These timers and return paths belong to the live actor. Native dispatch reserves up to 256 outstanding return slots per sender and rejects new work at capacity. The reply or `_ended` frees the slot.

The host sends [`_ended`](../../docs/architecture/authorization.md#accepted-deliveries-and-cancellation) when the work is over and no reply will come. The agent gets it as an input, and an idle conversation resumes, if the work failed, its actor is gone, or the send had a `replyDeadline` or urgent priority. A one-way message that simply completed is settled silently, so it costs no turn.

For an explicitly requested observation, send `_observe.state` or `_observe.activity` to the exact permitted actor with an empty payload and a tool option such as `watch: { task: "Import", event: "state-changed", duration: "1m", once: true }`. Only the matching source, signal, request and watch enter the conversation. Attach before reading a snapshot, compare revisions and reread after a gap or `state.resync`. Send `_unobserve` with the watch ID when done. A single-event watch also ends on its first match. Expiry and cancellation of the initiating turn remove the watch. AOS rechecks permission before delivery. The Chat deployment grants no general observation access.

## Worker replies and interruption

The following completion rules apply to delegated worker reviews outside the Chat profile.

Every `aos_send` returns `{"enqueued":true,"messageId":"…"}` once AOS accepts the dispatch. The agent can immediately send more work or finish generating. Exact-address sends expect a direct reply by default. A `review` tracks `review-complete`; a custom `replyType` can name another protocol's terminal event. For a one-way message use `expectReply: false` without a terminal type. Exact-address reviews always wait for completion. Wildcard sends are one-way. The harness registers advertised reply contracts for expected custom replies under the caller's authority. `aos_accept_messages` also registers unsolicited notifications.

Ordinary replies queue until the active generation ends. Set `priority: "urgent"` on a send to allow its correlated terminal reply to interrupt active generation. When the provider supports interruption, AOS targets the active turn and waits for its terminal event before submitting the queued messages. At each boundary, urgent replies come first and messages of equal priority keep their arrival order. When generation has already ended and a reply is outstanding, an arrival wakes the review immediately.

Each inbox message gets a separate text block in the next native prompt. The JSON includes `sender` (the original actor ID and address), `message` (type and payload), `id`, `to`, `reply_to`, `correlation`, `causation`, and the AOS-assigned delivery `priority`. Absent causal links remain null. Match the return receipt's `messageId` to a direct response's `reply_to`; protocols such as `review-complete` can identify the original request in their payload. The mailbox holds up to 128 messages and delivers batches of at most eight. The first delivered block reports evicted notifications in `inboxDropped`. If every slot may be a pending reply and a possible completion cannot be retained, the review fails explicitly.

The original caller receives a single `review-complete` after the agent handles its outstanding jobs and finishes the answer. A silent worker can keep that review open until cancellation. The actor's `_observe.activity` feed reports `inbox-queued`, `waiting`, and `resumed` with the provider prefix. Revocation or shutdown ends the live review.

## Stop a turn

Send `review.stop {"request":"…"}` with the `request` from `review-accepted` to end that one review. Only the actor that started the review may stop it. The answer is `review.stopping` with the status `stopping`, or `ended` when there is nothing left to stop, for example because the turn finished in the same moment. The outcome follows once in `review-complete`, with the status `cancelled`, `stopped: true` and the text that was there. A second stop for the same review changes nothing. A review that still waits in the queue is taken out.

A stop also works while a tool call or a delegated job is running. The agent no longer waits for it. The stop leaves the other actor running. Worker reviews discard retired replies. Chat keeps its live direct return paths. Whatever the turn already did stays done.

The session stays usable, and the next prompt goes on with the conversation:

- Codex, Claude and Muse get their own interrupt. If the provider does not confirm it within eight seconds, the runtime ends the process.
- Antigravity has no interrupt, so the runtime ends its process at once and resumes the same conversation with the next prompt.
- After the end of a process the provider may not have saved the stopped turn. So the next prompt also quotes it as reference: up to 2,000 characters of the prompt and 4,000 of the reply, for the last three such turns. The quote is only in memory and is lost when the host restarts.
- A session that writes to a provider’s original file always ends its process and gets no quote. Chat then leaves the unfinished turn out of that file.

These rules are checked with [offline fixtures](../../scripts/agents/stop-fixture.mjs) for all four providers. They have not been checked against the signed-in services.

## Words for a step

Every tool call carries a [short sentence](steps.ts) in `<provider>.tool-request`, such as “Asks Packages to publish a package”, and in `<provider>.tool-result`, such as “Asked Packages to publish a package”. The runtime builds it from an allow-list per tool: the last part of an address, the description that the receiver declares for the message type or else the type, a skill or role name, a path inside the project, or a program with its first subcommand. Payload values, results, environment values and full command lines are never part of it. Descriptions come from other actors, so they are cut to one line of at most 96 characters without control characters. A failed call adds one of a few fixed reasons, such as “No access”.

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

Send `voice.start {}` to the agent address to talk over the system's default microphone and speakers. To choose devices, pass `captureDevice` and `playbackDevice`, or `device` for both, with addresses from the [audio service](../../crates/aos-native/MEDIA.md). For a virtual-device test use `{"device":"/js/os/audio/virtual"}` on a native host with `AOS_AUDIO_VIRTUAL=1` or in fixture mode. The actor opens audio only after an explicit start. Subscribe to the agent’s `_observe.state` before starting. Check `voice.status` once and follow `voice.phase` in state updates until listening or failure. `voice.text` supplies text to the realtime session. `voice.interrupt` flushes playback and `voice.stop` releases media. Neither cancels text reviews. The realtime session can inspect work and dispatch a review only to the bound agent. The separate `@aos/voice` actor remains available for coordinating multiple agents.

For a [browser endpoint](../../apps/ipp/README.md#browser-world), set `browser: true` in the voice binding. The authorized controller sends `voice.offer` with a single Opus audio SDP offer in `sdp` and uses the returned `sdp` as its WebRTC answer. Send `voice.connected` after the peer connects. Its reply reports `listening`. The app gateway follows the agent’s state and pushes `voice.ended` for the matching browser session on failure or closure. The browser owns capture, playback and peer cleanup. The controller must also send `voice.stop` to release provider resources. The app gateway does this on disconnect. The answer is confined to the offer reply and excluded from public voice state. With `partners` in the binding, the address of the app gateway, the voice can also [speak for an agent in Chat](../../docs/architecture/media-voice.md#the-agent-that-hears-you). The gateway names it in `voice.offer` and `voice.partner` and reports what became of its work in `voice.news`.

## Provider isolation

The host installs its own MCP configuration in the private home. AGY selects a custom agent with an empty native tool list and denies direct file, command and URL operations. Muse selects the AOS MCP toolset and disables native shell and workspace writes. Its driver restricts one-time approvals to advertised AOS tools in the current turn. The small MCP server forwards tool calls over a sandbox-local socket and the AOS process streams. The actor executes them under the active delivery's authority. The sandbox covers the vendor executable, built-in tools and descendants, with private scratch storage and a host-owned HTTPS destination allowlist for provider traffic. See the [native profile guide](../../crates/aos-native/PROCESS.md).

Run `npm run benchmark:inbox` on a built native host to compare serial request/reply with concurrent dispatch through all four text harnesses. The benchmark uses deterministic provider processes, the actual actor transport and independent delayed workers. It validates response IDs, answers and observed worker overlap.

## Local sign-in and official interfaces

These profiles are for one operator running their own CLI and account. Complete login and credential renewal in the vendor's official CLI. The host mounts the specific login file read-only. The vendor executable consumes it inside the sandbox. Model prompts, tool results and responses exchanged with the vendor remain subject to that operator's agreement and plan.

The existing local Codex and Claude adapters use the official Codex app-server and Claude Code CLI. OpenAI, Anthropic and Meta also publish TypeScript SDKs. Google documents its Antigravity SDK for Python. Anthropic distinguishes individual signed-in CLI usage from offering an application to other users. For the latter, review the provider's authentication, hosting and billing conditions before deploying. [Codex app-server](https://developers.openai.com/codex/app-server) · [Claude Code authentication conditions](https://code.claude.com/docs/en/legal-and-compliance) · [Claude personal plan usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

## Verification

Run `node --test scripts/js/agent.test.mjs scripts/js/agent-inbox.test.mjs scripts/js/agent-stop.test.mjs scripts/js/agent-steps.test.mjs` after building the host for offline fixture coverage. For signed-in Agy and Muse, `AOS_AGENT_LIVE=1 node --test scripts/js/agent.test.mjs` performs one live task per provider, using a fresh temporary filesystem and a random file value. It checks both the returned value and the correlated AOS file-tool event.

Run `AOS_SESSION_LIVE=agy,muse,codex node --test --test-name-pattern='Session children' scripts/js/agent.test.mjs` to check two independent conversations per selected signed-in provider. The test stores a random value in each conversation and verifies recall across separate reviews and sibling closure. Add `claude` when signed in.

Use `node scripts/js/agent-inbox-live.mjs codex claude agy muse` to exercise urgent delivery and idle wake-up against signed-in providers. Pass any subset to select providers. Each case dispatches a review to a controlled worker and checks the exact random reply, the provider stop reason and the original review ID.

Use `node scripts/js/voice-live.mjs` to check subscription-backed WebRTC setup and shutdown with a virtual device. This opens a live Codex realtime session.
