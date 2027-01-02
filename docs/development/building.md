# Build and check AOS

[Architecture](../architecture.md) · [Workflow](workflow.md) · [Coordination](coordination.md)

The Cargo workspace contains the portable `aos-core` protocol/routing library and the `aos-native` smol adapter with the [observable filesystem demo](../../crates/aos-native/README.md). Node and npm run repository development tools and external fixtures/hooks. The `@aos` actor SDK runs in plain JavaScript, without Node APIs; the native host embeds V8 and loads the official TypeScript compiler installed by npm. Beads and Dolt are only needed for [task coordination](coordination.md), and build and CI commands do not connect to them.

## Setup

Browser host builds also require `wasm-bindgen-cli` exactly `0.2.129`: install with `cargo install wasm-bindgen-cli --version 0.2.129 --locked --root work/build-tools`. `npm run build:browser` builds Rust WASM and emits its browser glue into ignored `work/browser`. CI installs the same version. `npm run test:browser` runs real Chromium host/worker scenarios; `npm run test:ipp` additionally requires the compatible external IPP artifacts described in the [world example](../../scripts/js/fixtures/ipp/README.md).

Development builds optimize the Ed25519 curve backend while retaining application debug information. Unoptimized curve arithmetic in WASM can make token verification slow enough to fall behind live byte-stream traffic; the same Cargo profile applies to native and browser builds.

Install [rustup](https://rustup.rs/) and Node with your preferred version manager. Use the exact versions in the repository:

| Tool | Version | Pin |
| --- | --- | --- |
| Rust | 1.98.1 | `rust-toolchain.toml`, including rustfmt, Clippy, rust-analyzer, and `wasm32-unknown-unknown` |
| Node | 22.22.2 | `.node-version` and `package.json` engines |
| npm | 10.9.7 | `package.json` packageManager and engines |

From the repository root, after selecting the pinned Node version:

```sh
node --version
npm install --global "$(node --print 'require("./package.json").packageManager')"
npm ci
npx playwright install chromium
rustup show
npm run validate
```

`rustup show` installs the [toolchain file's](https://rust-lang.github.io/rustup/overrides.html#the-toolchain-file) missing components and target. Native Rust builds also need a C linker and the platform development tools, such as `build-essential` on Ubuntu or Xcode Command Line Tools on macOS. CI currently validates Linux and installs Chromium system dependencies with `npx playwright install --with-deps chromium`. The first native build downloads a prebuilt V8 archive through the pinned `v8` crate; its cache is reused for later builds. Actor source edits are loaded/compiled at runtime and do not require rebuilding Rust. Remove any local `RUSTUP_TOOLCHAIN` or directory override when reproducing its results.

`npm ci` also installs pinned Pyright 1.1.414, typescript-language-server 6.0.2 and the Lezer Python grammar 1.1.19. Their processes support the optional native Python and TypeScript project packages. TypeScript syntax uses the official TypeScript 6 compiler already installed. No Python interpreter is required for the actor build or maintained Python fixtures; real projects may need an interpreter/environment for Pyright to resolve their dependencies.

Native Codex/Claude profiles now require the Linux process sandbox described in the [profile guide](../../crates/aos-native/PROCESS.md). Install Bubblewrap with the required flags (tested 0.12.0). The optional memory and process limits (`AOS_SANDBOX_LIMITS=1`) also need a systemd user manager with cgroup v2. Unavailable requirements refuse launch. CI builds the pinned Bubblewrap revision, with a narrowly scoped AppArmor user-namespace allowance when Ubuntu requires it. Meson is only a build tool for that system dependency, not an AOS actor/runtime dependency. Required profiles on macOS/Windows currently report unsupported.

The npm engine checks reject mismatched Node or npm versions during installation. `npm ci` installs the exact packages in `package-lock.json`; Cargo commands use `--locked` with `Cargo.lock`. Both lockfiles are tracked. Normal builds do not update dependencies.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run build` | Build the native host binary and workspace libraries with Cargo |
| `npm run format` | Apply Rust, JavaScript/TypeScript/JSON, Markdown, and YAML formatting |
| `npm run format:check` | Check formatting without edits |
| `npm run lint` | Run Biome recommended lint rules and native Clippy with warnings treated as errors |
| `npm run check:types` | Check the types of the [World](../../apps/ipp/grid/tsconfig.json) and of the Shell’s files that are in TypeScript. The [build](../../apps/ipp/build.mjs) turns those into plain modules for the browser. They come in part from a built IPP checkout in `IPP_ROOT`, so without one, as in CI, it only says that it checked nothing |
| `npm run check:rust` | Check all native workspace targets |
| `npm run check:wasm` | Compile-check the shared core for `wasm32-unknown-unknown` |
| `npm run check` | Run package version, formatting, lint, type, native, and WebAssembly checks. The [version check](../architecture/package-sharing.md#what-is-built) needs the full git history |
| `npm run demo` | Run the two-process filesystem/reader/observer scenario and verify exact bytes |
| `npm run test:integration` | Run maintained scenarios that launch both actual host processes |
| `npm test` | Run native workspace, policy, JavaScript actor and Chromium tests |
| `npm run test:js` | Exercise package publication/pins/restarts, JS Codex and LSP through real native services |
| `npm run test:browser` | Run the shared SDK/compiler, worker isolation, browser/native routing and cross-host JWT permission/revocation scenarios in Chromium |
| `npm run test:ipp` | Run desktop/child-world messaging and retained reload on native and browser AOS with external IPP artifacts |
| `npm run demo:codex:fixture` | Run the Codex adapter with a deterministic provider fixture and real AOS hosts |
| `npm run demo:codex -- --root /path/to/source --output /path/to/evidence` | Opt-in live subscription review; requires supported Codex sign-in/model |
| `npm run validate` | Run `check` and `test`, the same gate as CI |

Run smaller commands while editing and the full gate before integration. The Rust commands are ordinary Cargo invocations in `package.json` and may also be run directly. The command chain stops and returns failure when any check fails.

The JavaScript integration runner uses four parallel test workers. Each can start native hosts with embedded TypeScript compilers and language servers; starting every suite simultaneously can exhaust startup deadlines on development machines. This limits test-process concurrency only, without changing actor/tool-call limits, scenario assertions or startup deadlines.

Native tests include core namespace/feed checks, description-schema validation and maintained real two-process scenarios using the same actors and WebSocket transport as the demo. They verify exact binary and empty-file contents, descriptive causal observation, subscription readiness/cleanup, direct actor inspection, scoped-folder failures and interrupted transfers. A further two-process scenario verifies colliding host aliases, registry discovery while a target inbox is busy, description updates/removal and host-scoped wildcard selection. The WebAssembly check establishes compilation only; it does not execute a browser adapter. Follow the [workflow](workflow.md) when expanding supported behavior.

The gate runs real rust-analyzer, Pyright and typescript-language-server and tests Cargo/Git invocations through the generic process service. Raw process streams and temporary filesystems have maintained two-process scenarios; libgit2 and the `git-https` feature have been removed. See the [OS service architecture](../architecture/os-services.md) and [runtime guide](../../runtime/README.md) for interfaces and limits.

## Formatting and dependencies

Use rustfmt for Rust and [Biome](https://biomejs.dev/guides/getting-started/) for JavaScript, TypeScript, and JSON. [Prettier](https://prettier.io/docs/options#prose-wrap) formats Markdown and YAML with Markdown prose kept on single source lines and embedded code-block formatting disabled. `CLAUDE.md` remains a symlink to `AGENTS.md`; format the target file. Generated Cargo/npm files, dependencies, worktrees, and tracker state are excluded from source formatting.

Review formatter changes before committing; `npm run format` edits all included files. During concurrent work, format only your owned files with the corresponding tool and let the integration owner apply the repository gate.

For deliberate dependency changes, use Cargo's dependency commands or `npm install --save-dev --save-exact <package>@<version>`, review the manifest and lockfile diffs, and rerun the gate. Update the Node pin and both engine entries together when changing Node/npm. Keep Rust components and the WebAssembly target in the toolchain file. GitHub Actions versions are pinned by commit in `.github/workflows/check.yml`; review those separately from language dependencies.

## IPP harness comparison

The [IPP driver](../../scripts/benchmark-ipp.mjs) runs fresh subscription-backed Sol/high implementation and self/cross-review sessions through the JavaScript Codex actor. Both profiles have the full AOS harness: discovery, descriptions, messaging, package services, named streams, file/process helpers and image viewing. The language profile adds language packages and TypeScript project tools; the `fs` host omits `@rust`, `@python` and `@typescript` from its fresh package catalog. Both have the same executable profiles, including Node, npm, shell and Python (the project's `.venv/bin/python` when available). Python is project tooling for IPP, not an AOS implementation dependency. Prepare clean `rN-fs` and `rN-language` IPP worktrees on the same commit, with the repository's dependencies and generated type prerequisites. Keep its primary checkout unchanged. The driver does not prepare or reset worktrees.

```sh
node scripts/benchmark-ipp.mjs --round 1 --worktrees /path/to/ipp-worktrees --output /path/to/evidence
node scripts/benchmark-ipp-report.mjs /path/to/evidence
```

The default task is the one-sentence [component gallery request](../../scripts/benchmarks/ipp-components.txt). Use `--feature-file /path/to/task.txt` for another ordinary user request, identical for both profiles. Both receive the same general agent instructions; the driver adds no optimization coaching, tool-call budget, task deadline or prescribed review output format. Performance is measured outside their instructions. Session reports record the actual prompt, general instructions, tool definitions, executable profiles, excluded packages and `full-aos-v2` harness marker. Earlier constrained runs remain separate historical evidence. The removed budget/guidance flags are rejected rather than silently accepted.

`--only implement|review`, `--profile fs|language` and review-only `--target fs|language` select individual cells for a retry. Preserve failed evidence before reusing an output name, and retry failed implementations from a clean source state. A failed implementation stops the combined driver. Sessions run sequentially and retain inputs, tool schemas, provider usage, public output, observer events and raw implementation patches. Tool arguments/results are retained in a bounded trace; `traceDropped` reports omitted records if it fills. Trace capture never stops the agent, and aggregate call/error counts, per-tool counts, result bytes and tool time cover the whole session. Keep startup separate from task wall time; cached input is already included in input tokens and reasoning is included in output tokens. An available language tool is not evidence it was used. Failed and interrupted attempts remain outside completed-task comparisons.

Agent-run build, launch, capture, inspection and repair are part of measured task time and tool usage. Agents should read IPP's contributor guidance, use its existing shared-host tooling, isolate their sessions and stop owned resources. Process helpers continuously drain both output pipes, expose stdin and retain bounded output with explicit dropped-byte counts. PNG/JPEG/GIF/WebP captures up to 1 MiB can be opened through the filesystem and passed by named stream to `aos_view_image`, which returns actual image content. A review's read-only file binding does not sandbox its processes: prohibit source edits in the task and verify the implementation snapshot afterward; allow generated test/build artifacts.

Validate the raw implementations independently after measured runs. The historical checklist workload uses `scripts/benchmark-ipp-quality.mjs WORKTREE OUTPUT` against the prepared IPP shared native Host; other workloads need their own scenario assertions. This project-specific driver uses `/home/dev/ipp` for the Host tooling and checks types, repository rules and real gallery actions, captures frames, and stops each gallery client. Inspect physical interaction and resize frames as well; passing actions alone do not prove visual usability. Independent coordinator validation happens outside measured sessions and supplements each agent's own checks. Preserve raw patches before coordinator formatting, and report quality defects alongside speed. These focused checks do not replace IPP's prescribed regression entry point when integration is requested.

### Language-only comparison

The session runner also accepts `profile: "language-only"` with `roleScoped: true`. It binds the existing TypeScript semantic tools, discovery/description and named-result-stream reading. The model receives no filesystem, process, pipe-writing or arbitrary actor-message tools. Its AOS identity has no filesystem grants; the runner verifies denied filesystem actions before and after the task. The adapter retains private process authority because the native backend's live pipes require it. That internal privilege is not available through the selected model tools; this is not a claim of OS isolation.

The profile filters AOS-supplied tools, not every native client helper. Live Codex 0.162.1 trials exposed `list_mcp_resources` and `list_mcp_resource_templates` despite disabled external MCP servers; the adapter stopped those sessions on unexpected non-AOS activity. Complete Codex tool exclusivity remains unresolved. Deterministic provider fixtures verify the AOS role/tool binding and real semantic edits, but do not prove the native client's effective tool menu.

This is a restricted-capability experiment: current semantic tools can replace existing functions and expressions but do not create files or execute builds or applications. Preserve those limitations in results and assess output independently afterward. Use the same ordinary task, generic access guidance, source revision and tool surface for every model, without task or tool-call budgets. Codex accepts an explicit `model` option for `gpt-6.1-sol` or `gpt-6-astra`, with high effort and no fallback. Claude remains explicitly Opus 5.5/high. Run `node --test scripts/js/language-only.test.mjs` to verify actual semantic edits, denied filesystem actions and the restricted tool menu through both backend protocols.

Claude traces now retain deduplicated per-response input/cache counters and compaction metadata, without private reasoning. Final output usage comes from the terminal result because per-response output counters may be placeholders. Retain raw totals and show uncached input, cache reads, output and model steps separately. A total dominated by repeated cached context does not measure unique source content or subscription charges.

## Native audio dependencies

The [media backend](../../crates/aos-native/MEDIA.md) requires ALSA/Opus development libraries, pkg-config, CMake and a C/C++ toolchain on Linux. Install `libasound2-dev libopus-dev pkg-config cmake g++` on Ubuntu or the corresponding Fedora packages listed in that guide. CI includes these dependencies. Virtual audio and real loopback/browser WebRTC tests run in the normal validation gate; physical audio devices are not required.
