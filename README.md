# AOS — Actor OS

AOS explores a small actor runtime for autonomous, multimodal agents: hierarchical messaging, permission-aware communication, inspectable state, causal audit histories, and cooperative suspension and resumption. JSON messages reference named byte streams carried through separate data channels.

The first runtime slice runs a filesystem actor, reader and independent observer across two native host processes. Rust provides the portable protocol and routing core; smol provides native execution. Actors exchange JSON control messages and named byte streams over separate WebSocket channels. Every actor supports direct state and health requests plus observation through ordinary outboxes. Host registries provide descriptions independently of actor inboxes, and routing supports host-local aliases and host-scoped wildcards. The console observer shows causal requests and outcomes. Browser execution, authorization, checkpoints and general actor SDKs remain future work.

- [Codex review demo and tool limitations](scripts/codex/README.md)
- [Build and validation](docs/development/building.md)
- [Filesystem operations and common agent tools](scripts/agent-tools/README.md)
- [Measured file tool comparison](docs/benchmarks/filesystem-tools-2026-10-24.md)
- [Cargo compiler actor](crates/aos-native/rust-compiler.md)
- [Rust LSP project actors](crates/aos-native/RUST_LSP.md)
- [Git repository actors](crates/aos-native/GIT.md)
- [Runnable two-process demo and native limits](crates/aos-native/README.md)
- [Host-scoped routing and discovery](docs/architecture/routing-discovery.md)
- [Portable actor protocol](crates/aos-core/README.md)
- [Accepted filesystem MVP](docs/architecture/filesystem-mvp.md)
- [Architecture and original design brief](docs/architecture.md)
- [Future authorization model and MVP exclusion](docs/architecture/authorization.md)
- [Implementation approach](docs/plans/README.md)
- [Agent guide](AGENTS.md)
- [Development workflow](docs/development/workflow.md)
- [Beads setup and recovery](docs/development/coordination.md)

## Working on AOS

Read the architecture before choosing implementation work. Beads owns tasks, dependencies, claims, acceptance criteria, and handoffs; the documents own design and contributor guidance. After following the coordination setup, use `bd ready` to find unblocked work and `bd show <task-id>` to inspect its scope.

After the pinned tools are installed, run `npm ci`, `npm run demo` and `npm run validate`. The validation gate includes real two-process integration tests and native/WebAssembly core compilation. The WebAssembly check does not establish browser runtime behavior. Future contracts remain explicit in the architecture.
