# JavaScript actor packages

AOS loads TypeScript packages, checks and emits them with official TypeScript 6, and runs the resulting JavaScript in V8 isolates. Actor edits do not require a Rust rebuild. Packages resolve through `/<host>/_packages`; there is no Node runtime, npm import fallback or filesystem import API inside actors. [Architecture](../docs/architecture/packages.md) owns versioning and lifecycle decisions; [runtime adapters](../runtime/README.md) describe execution and OS services.

| Package | Purpose |
| --- | --- |
| `@aos` | Actor definitions, messaging, state, observation, async authorization, named streams, package publication/spawning and restart |
| `@aos/process` | Raw process stdin/stdout/stderr plus separate JSONL/LSP framing and JSON-RPC helpers. `./edits` holds the multi-file edit proposals shared by the language packages |
| `@aos/filesystem` | Scoped filesystem messages and named stream transfers. `files()` follows every page of a file search |
| `@aos/agent-tools` | Familiar text-file tools, batching, ranges, search and optional language project bindings |
| [`@aos/agent-runtime`](agent-runtime/README.md) | Native text sessions, asynchronous worker inbox and optional Opus/WebRTC voice |
| `@aos/codex` | Subscription-backed Codex text actor with discovery, prebound file tools and optional language tools |
| [`@aos/claude`](claude/README.md) | Native Claude Code actor; subscription Opus, AOS-only tools and host-managed permissions |
| [`@aos/agy` and `@aos/muse`](agent-runtime/README.md) | Sandboxed Antigravity and Muse Code CLI actors with AOS messaging and file tools |
| `@rust` | Rust-analyzer project actors, raw LSP sessions and semantic tool bindings |
| `@python` | Pyright project actors, Python semantic edits and raw sessions |
| `@typescript` | TypeScript/JavaScript and TSX/JSX project actors, semantic edits and raw sessions |
| [`@aos/code-editor`](code-editor/README.md) | The [code editor](../docs/architecture/code-editor.md) that a user and agents share: texts with versions, colors, differences and the review session. Draws nothing |
| [`@aos/semantic-vocabulary`](semantic-vocabulary/README.md) | What an interface means: roles, state and actions an assistant can read. Draws nothing |
| [`@aos/semantic-ipp`](semantic-ipp/README.md) | Draws that vocabulary with IPP, in windows and as 3D graphs |
| [`@aos/stage`](stage/README.md) | What agents present and hear on a [Stage](../docs/architecture/stage.md): message types, a reader’s copy of its tree and the drawing |
| `@aos/counter` | Small persisted, observable actor and generated-package scenario fixture |
| [`@ipp`](ipp/README.md) | Optional retained IPP world actors, registry-pinned UI code and explicit reload |
| [`@ipp/graph`](ipp-graph/README.md) | Graph data, Mermaid in and out with layout annotations, automatic layout, routing and embeddable spatial graph views |

Each directory contains its AOS `package.json` manifest and TypeScript modules. Builds [find packages by name](../scripts/packages.mjs) here, in `applications/`, in `apps/ipp` and in the IPP checkout. [Which repository owns a package](../docs/architecture/package-sharing.md#which-repository-owns-a-package) is an architecture decision. These are AOS packages, not npm workspaces. The launcher bootstraps them into its own catalog. Published source versions are immutable. Give a package a new version when you change source that `main` already has under the current one. `npm run check` fails otherwise. Fresh resolutions use highest matching versions; running actors keep their immutable build graph.

## Run

```sh
npm ci
cargo build -p aos-native --locked
npm run demo:codex:fixture
npm run demo:codex:files -- --root /path/to/source --output /tmp/aos-review
npm run test:js
npx playwright install chromium
npm run test:browser
```

The native Codex text adapter supports app-server versions 0.162.1, 0.172.0 and 0.177.1. The live demo requires existing ChatGPT subscription sign-in and `gpt-6.1-sol` with high reasoning. It does not fall back to API-key billing. It starts two AOS host processes, mounts source read-only, starts the JavaScript Codex actor, and observes both Codex and filesystem activity. The output directory contains a review report, process logs and `runtime/observations.json`. The default profile uses actor discovery; `--file-tools` prebinds the filesystem operations. The existing restriction checks remain, including the explicitly unverified coordinator-helper exclusivity boundary. The retained comparison harness is `npm run demo:codex:native`.

For a persistent package host:

```sh
target/debug/aos-native js --root /path/to/project --state /path/to/aos-state --mode serve
```

The first JSON line gives its loopback endpoint. The host namespace is `/js`; it exposes `_auth`, `_registry`, `_packages`, `_streams`, `filesystem`, `os/process` and a persistent `filesystem/_state` mount. `--repository` optionally selects the AOS distribution containing the packages, runtime bridge and installed TypeScript compiler. This is launcher configuration, not an actor import path. Repeat `--package-root DIR` to add package directories from other repositories.

An actor can [query its delegable grants and delegate project access to a scoped reviewer](../docs/plans/delegation.md#how-an-assistant-delegates-project-access-to-a-subagent) with `ctx.auth.self.delegableGrants`, `ctx.auth.delegate` and `ctx.auth.revoke`.

The [authorization guide](../crates/aos-native/AUTHORIZATION.md) documents `ctx.auth`, actor action declarations, scoped roles and pinned revisions. Native demos explicitly bootstrap trusted services and actors; administrators can launch a scoped actor with `packages.spawn {authority: "scoped", grants: [{role, expectedRevision, scope}], ...}` to install existing roles before startup. A change to the reviewed default fails launch. Omitting `grants` gives a scoped actor no external permissions. Trusted factories can use `grantActorAccess(ctx, address, subject)` to grant an opener access to one created instance through ordinary policy administration.

## Write an actor

An actor export is an object created with `defineActor`. Descriptions are supplied during registration; the native host handles standard health, state and subscription messages independently of the JavaScript work queue.

```ts
import { defineActor, message } from "@aos";

export default defineActor({
  description: {
    actorType: "counter",
    description: "Counts requests across chosen restarts",
    messages: {
      increment: message(["incoming"], "Increment the counter"),
      counted: message(["outgoing"], "Return the new count"),
    },
  },
  initialState: { count: 0 },
  async receive(request, ctx) {
    await ctx.update(state => { state.count++; });
    await ctx.emit("counter.incremented", "Counter incremented");
    await ctx.reply(request, "counted", { count: ctx.state.count });
  },
});
```

`ctx.state` returns a copy. `ctx.update` saves before installing the new managed state and exposed view. Optional `inspect(state)` selects the public view; resources and transient work can stay in module-private state. Set `stateVersion` and provide `migrate(oldState, oldVersion)` when changing the persisted format. The helper does not save closures, promises, sockets or external process sessions. Managed records are limited to 1 MiB; the public view must fit the control-message limit. Large content belongs in resource services.

Agent actors can opt into the [shared work helper](aos/README.md) with `work: {}`. It adds compact current work to inspection, persists bounded task summaries and provides `work.list`/`work.get` without involving the model. Codex and Claude use this convention and expose the same `aos_update_work` progress tool.

Use `ctx.send` for exact or host-scoped wildcard sends, `ctx.call` for an exact-target request that rejects error replies, and `ctx.request` when the caller needs the reply type/source and handles errors itself. Calls keep the default reply deadline (10 s native, 30 s browser) unless the caller supplies `ctx.call(to, type, payload, {timeoutMs})` (1–86,410,000 ms). Expiry stops waiting without cancelling the receiver. Standard `get-state` returns the exposed snapshot, `_observe.state` carries revisioned deltas, and `_observe.activity` carries independent activity. Observers resynchronize after gaps or restarts.

For a subscription, retain the [`ActorRef`](../docs/architecture/routing-discovery.md#names-aliases-and-sends) from the incoming message or the `ctx.request` reply. Pass it directly to `ctx.send`, `ctx.sendTracked`, `ctx.call` or `ctx.request` to reach that registration on either host. For example, `await ctx.send(observer, "counter.changed", { count })` confirms mailbox acceptance. Remove the subscription on `error.message === "ActorGone"`. An actor that later takes the same address needs a fresh subscription. A timeout or disconnect leaves delivery uncertain.

For a [registration watch](../crates/aos-core/README.md#registration-lifetime), use `await ctx.request(registry, "registry.lifetime.subscribe", { target })` with the owning registry and an exact `ActorRef`. Declare `registry.lifetime.changed` as incoming. Match the callback sender against the registry reference in the reply and compare the target, subscription and revision. A fresh registration needs a fresh reference and an explicit subscription.

The `receive` callback runs serially. To launch work that continues after it returns, retain the message context with `await ctx.retain()`, then release it in the background operation's `finally` block. That preserves causal attribution without retaining every historical message. Startup work uses the lifecycle context. Native health and inspection remain available while JavaScript awaits an OS operation.

## Publish, spawn and restart

A source package is `{ manifest, modules }`. Module keys such as `./index.ts` are package members. Imports name declared package dependencies or relative members; the parser and pinned import table determine what is available. Native/browser conditional exports use the same selected module for checking and execution. Literal dynamic imports and declared package exports remain pinned too.

```ts
await ctx.publish({
  manifest: {
    manifestVersion: 1,
    name: "@demo/helper",
    version: "1.0.0",
    description: "A generated child actor",
    exports: { ".": "./index.ts" },
    dependencies: { "@aos": "^2.0.0" },
  },
  modules: { "./index.ts": generatedTypeScript },
});
const address = await ctx.spawn({
  name: "helper",
  package: "@demo/helper",
  version: "^1.0.0",
});
```

The host places the child under the caller's namespace. The `options` object, when needed, is ordinary actor configuration. Packages do not infer filesystem roles from option names. `@aos` is supplied by the host and cannot be overwritten through the public publication interface.

A native factory can opt into `ctx.spawn({ ...spec, stopWithCaller: true })` while handling an incoming request. The host uses the caller recorded on that delivery. The child stops on confirmed local or remote registration loss or on closure of the original remote connection. An ordinary spawn has independent lifetime.

Native actors can use `ctx.publishText(text, { chunked: true })` for large replies. The host spools consecutive UTF-8 parts for the current delivery and returns one ordinary stream reference when complete. Releasing the delivery discards an incomplete publication.

The package actor accepts these messages:

| Message | Payload/result |
| --- | --- |
| `packages.list` | `{}` → `{packages: [manifest, ...]}`. Each has a `source` with its hash, [store](../docs/architecture/package-sharing.md#where-source-is-kept) and commit. `source.held` says why a version [stays on an older graph](../docs/architecture/packages.md#packages-that-come-with-the-host) |
| `packages.publish` | `{package: {manifest, modules}}`, `{packages: [...]}` for several that need each other, or `{stream: {name}}` with one or a list → checked publication result. An optional `note` goes into the commit of packages [kept in git](../docs/architecture/package-sharing.md) |
| `packages.build` | `{name, version, export?}` → immutable `build` ID and dependency `graph` |
| `packages.launch` ([Web Chat](../apps/ipp/ACCESS.md#run-a-published-browser-actor)) | `{name, version}` with an exact version → `{browserAddress, id, build, status}` for a scoped browser actor in the requesting tab |
| `packages.spawn` | `{name, version, export?, address, options?, authority?, grants?}` or `{build, address, options?, authority?, grants?}` → actor `address`, `build`, identity and authorization resource |

The SDK sends large publication source through a named stream. Compilation failure rejects the candidate without publishing it. Exact, caret and tilde versions require all three numeric components. All retained affected downstream source versions are checked before publication; cycles are rejected. A newer AOS does not wait for them: a version that does not build with it [keeps its last good build](../docs/architecture/packages.md#packages-that-come-with-the-host). The first catalog keeps all source versions and build artifacts.

A running actor can request `await ctx.restart(buildId)` after selecting a new build, or `await ctx.restart()` to use the same artifact. The framework waits for pending managed-state updates, runs the stop hook and starts a new instance with restored state. No publication changes a running isolate's modules. New instances have new identities and observation revisions. There is no durable mailbox handoff, automatic upgrade, rollback or restart of external sessions.

## Codex and language project boundaries

`@aos/codex` drives a separate process actor through `@aos/process`; its native host does not contain Codex orchestration. Public session/turn status, tool activity, bounded output and failures are observable. Framework state persists, but restart starts a fresh Codex conversation. The tool-denial hook remains an external Node script; Node is not embedded in the actor VM.

File bindings default to read-only. Writable implementation sessions require a writable host mount and `readOnly: false`. Optional `languages` bindings name a language, factory address and project; the Codex actor opens and closes its own project sessions and derives tools from their advertised schemas. Raw bridge and lifecycle operations are excluded from this model-facing menu. File search accepts a directory or a single file. `captureTrace` enables bounded tool/usage evidence exported through `session-report`; it is transient experiment evidence, not durable audit history. See the [benchmark workflow](../docs/development/building.md#ipp-harness-comparison).

`@rust@1` opens Rust project actors with ergonomic rust-analyzer messages, raw request access, automatic initialization and filesystem synchronization. `mode: "raw"` retains transparent JSON-RPC sessions, including server-initiated requests. The project actor belongs to its opener; independent state and activity feeds expose useful progress. The [Rust package guide](rust/README.md) describes navigation, stale handles, edit proposals, bounds and optional agent-tool bindings. The [Python](python/README.md) and [TypeScript](typescript/README.md) packages expose the same lifecycle, coordinates and bounded result formats, with server-specific diagnostics and semantic editing. They are optional native integrations, independent of the core.

## Process and temporary filesystem helpers

`@aos/process@2` exports raw `Process.open(ctx, service, profile, args?, directory?, timeoutMs?)`. Use `write(bytes)`, `closeInput()`, `read("stdout" | "stderr")`, `status()`, `wait()`, `terminate()` and `close()`. Reads return `bytes`, `pending` or `eof`. For a streaming consumer, `read("stdout", {wait:true})` waits for data or EOF and surfaces failures. `wait(timeoutMs?)` observes a single child exit for up to the requested budget (default one day) and returns `running` if it expires. Drain both outputs concurrently before waiting on a command that may fill its pipes. `FramedProcess` provides JSONL/LSP on top; `JsonRpc` consumes that framed client. `encodeText` and `decodeText` handle complete UTF-8 values without Node globals.

`new Filesystem(ctx, address).temporary()` returns a separate writable scoped filesystem client. Its `closeTemporary()` removes the temporary mount. Managed state uses the persistent filesystem, independently of tmp. See the [concrete OS protocols](../runtime/README.md).

Each package manifest declares its version and dependency ranges. Existing published versions and pinned builds remain immutable. The native service ABI changed: old process/storage adapters are not supported by the new host. This migration does not promise live host-binary upgrades or resumption of old subprocess sessions.
