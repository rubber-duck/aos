# Build and check AOS

[Architecture](../architecture.md) · [Workflow](workflow.md) · [Coordination](coordination.md)

The Cargo workspace contains the portable `aos-core` protocol/routing library and the `aos-native` smol adapter with the [observable filesystem demo](../../crates/aos-native/README.md). Node and npm run repository development tools; they do not select an actor SDK or inspector UI. Beads and Dolt are only needed for [task coordination](coordination.md), and build and CI commands do not connect to them.

## Setup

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
rustup show
npm run validate
```

`rustup show` installs the [toolchain file's](https://rust-lang.github.io/rustup/overrides.html#the-toolchain-file) missing components and target. Native Rust builds also need a C linker and the platform development tools, such as `build-essential` on Ubuntu or Xcode Command Line Tools on macOS. CI currently validates Linux. Remove any local `RUSTUP_TOOLCHAIN` or directory override when reproducing its results.

The npm engine checks reject mismatched Node or npm versions during installation. `npm ci` installs the exact packages in `package-lock.json`; Cargo commands use `--locked` with `Cargo.lock`. Both lockfiles are tracked. Normal builds do not update dependencies.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run build` | Build the native host binary and workspace libraries with Cargo |
| `npm run format` | Apply Rust, JavaScript/TypeScript/JSON, Markdown, and YAML formatting |
| `npm run format:check` | Check formatting without edits |
| `npm run lint` | Run Biome recommended lint rules and native Clippy with warnings treated as errors |
| `npm run check:rust` | Check all native workspace targets |
| `npm run check:wasm` | Compile-check the shared core for `wasm32-unknown-unknown` |
| `npm run check` | Run formatting, lint, native, and WebAssembly checks |
| `npm run demo` | Run the two-process filesystem/reader/observer scenario and verify exact bytes |
| `npm run test:integration` | Run maintained scenarios that launch both actual host processes |
| `npm test` | Run native workspace, Rust documentation and Node adapter-policy tests |
| `npm run demo:codex:fixture` | Run the Codex adapter with a deterministic provider fixture and real AOS hosts |
| `npm run demo:codex -- --root /path/to/source --output /path/to/evidence` | Opt-in live subscription review; requires supported Codex sign-in/model |
| `npm run validate` | Run `check` and `test`, the same gate as CI |

Run smaller commands while editing and the full gate before integration. The Rust commands are ordinary Cargo invocations in `package.json` and may also be run directly. The command chain stops and returns failure when any check fails.

Native tests include core namespace/feed checks, description-schema validation and maintained real two-process scenarios using the same actors and WebSocket transport as the demo. They verify exact binary and empty-file contents, descriptive causal observation, subscription readiness/cleanup, direct actor inspection, scoped-folder failures and interrupted transfers. A further two-process scenario verifies colliding host aliases, registry discovery while a target inbox is busy, description updates/removal and host-scoped wildcard selection. The WebAssembly check establishes compilation only; it does not execute a browser adapter. Follow the [workflow](workflow.md) when expanding supported behavior.

The native gate also runs real Cargo, the pinned rust-analyzer, and libgit2 operations through two-process actor scenarios using disposable projects and local repositories. The default Git backend needs no OpenSSL or SSH setup. Optional `cargo build -p aos-native --features git-https` enables public HTTPS with platform OpenSSL development dependencies; authenticated remotes and SSH are not implemented. The [service guides](../../crates/aos-native/README.md#native-development-services) describe each interface and its limits.

## Formatting and dependencies

Use rustfmt for Rust and [Biome](https://biomejs.dev/guides/getting-started/) for JavaScript, TypeScript, and JSON. [Prettier](https://prettier.io/docs/options#prose-wrap) formats Markdown and YAML with Markdown prose kept on single source lines and embedded code-block formatting disabled. `CLAUDE.md` remains a symlink to `AGENTS.md`; format the target file. Generated Cargo/npm files, dependencies, worktrees, and tracker state are excluded from source formatting.

Review formatter changes before committing; `npm run format` edits all included files. During concurrent work, format only your owned files with the corresponding tool and let the integration owner apply the repository gate.

For deliberate dependency changes, use Cargo's dependency commands or `npm install --save-dev --save-exact <package>@<version>`, review the manifest and lockfile diffs, and rerun the gate. Update the Node pin and both engine entries together when changing Node/npm. Keep Rust components and the WebAssembly target in the toolchain file. GitHub Actions versions are pinned by commit in `.github/workflows/check.yml`; review those separately from language dependencies.
