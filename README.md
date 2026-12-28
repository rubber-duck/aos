# AOS — Actor OS

AOS explores a small actor runtime for autonomous, multimodal agents: hierarchical messaging, permission-aware communication, inspectable state, causal audit histories, and cooperative suspension and resumption. JSON messages reference named byte streams carried through separate data channels.

The first runtime slice runs a filesystem actor, reader and independent observer across two native host processes. Rust provides the portable protocol and routing core; smol provides native execution. Actors exchange JSON control messages and named byte streams over separate WebSocket channels. Every actor supports direct state and health requests plus observation through runtime controls on its registration. Host registries provide descriptions independently of actor inboxes, and routing supports host-local aliases and host-scoped wildcards. The console observer shows causal requests and outcomes. TypeScript actors now run as plain JavaScript in embedded V8 through the `@aos` SDK. Package publication, dependency pinning, chosen restarts and durable managed state are supported. Codex and LSP orchestration use separate native process actors. The shared SDK/compiler run in isolated browser workers; the native host now enforces [scoped authorization](crates/aos-native/AUTHORIZATION.md) through `@aos` and `_auth`. A complete browser host and general crash recovery remain future work.

- [AOS architecture guide](docs/architecture.html) — trace browser and server interactions, look up built-in actors, and see what survives a restart.
- [Interactive actor explorer](docs/actor-explorer.html) — browse actors, message schemas, packages and walkthroughs in an offline HTML document.
- [AOS app with server login, browser canvas and native IPP windows](apps/ipp/README.md)
- [AOS Studio, browser and native rebuilds, and recovery](scripts/self-dev/README.md)
- [JavaScript actor packages and Codex demo](packages/README.md)
- [Execution adapters and native OS actor protocols](runtime/README.md)
- [Legacy Codex adapter and tool limitations](scripts/codex/README.md)
- [Build and validation](docs/development/building.md)
- [Filesystem operations and common agent tools](scripts/agent-tools/README.md)
- [Measured file tool comparison](docs/benchmarks/filesystem-tools-2026-10-24.md)
- [Filesystem, temporary folders and process services](docs/architecture/os-services.md)
- Language project actors: [Rust](packages/rust/README.md), [Python](packages/python/README.md), [TypeScript](packages/typescript/README.md)
- [Runnable two-process demo and native limits](crates/aos-native/README.md)
- [Host-scoped routing and discovery](docs/architecture/routing-discovery.md)
- [Portable actor protocol](crates/aos-core/README.md)
- [Accepted filesystem MVP](docs/architecture/filesystem-mvp.md)
- [Architecture and original design brief](docs/architecture.md)
- [Authorization review, trust assumptions and verification](docs/authorization.md)
- [Authorization design and enforcement](docs/architecture/authorization.md)
- [Implementation approach](docs/plans/README.md)
- [Agent guide](AGENTS.md)
- [Development workflow](docs/development/workflow.md)
- [Beads setup and recovery](docs/development/coordination.md)

## Working on AOS

Read the architecture before choosing implementation work. Beads owns tasks, dependencies, claims, acceptance criteria, and handoffs; the documents own design and contributor guidance. After following the coordination setup, use `bd ready` to find unblocked work and `bd show <task-id>` to inspect its scope.

After the pinned tools are installed, run `npm ci`, `npx playwright install chromium`, `npm run demo` and `npm run validate`. The validation gate includes real two-process integration tests, JavaScript actor/package scenarios, real rust-analyzer, Chromium worker execution and native/WebAssembly core compilation. The WebAssembly check does not establish browser runtime behavior. Future contracts remain explicit in the architecture.
