# Rust compiler actor

Accepted October 24, 2026. The initial `/<host>/rust/compiler` actor wraps native Cargo processes for one host-configured project. It exposes build, check, test, clippy, formatting, metadata, and cleanup as ordinary JSON actor requests, with a completion reply containing exit status and named references to stdout and stderr. The actor owns process execution; callers do not supply shell command strings.

The project root is selected by the host when starting the actor. Commands run in that root with structured options and a finite execution deadline. Cargo, rustc, build scripts, tests, configuration, and dependencies execute with the native host user's privileges. A configured project root identifies the project; it is not an OS sandbox and does not prevent Cargo configuration or project code from accessing other files or the network. Authorization and isolation are separate future work.

One operation runs at a time. Additional work receives a busy error, while health, current state, and observation subscriptions remain responsive. Completion means the Cargo process exited or was stopped and its captured output is available; a successful send alone does not mean compilation succeeded. Failure, timeout, signal termination, output truncation, and output-collection errors remain explicit. Termination cannot undo effects already made by Cargo or project code.

The actor exposes compact state deltas and separate causal activity events through ordinary `_state-changes` and `_events` outboxes. Output bytes use the existing bounded, single-use named-stream service rather than expanding control messages or inspection state. Stream activity is attributed to the actual producer, retaining existing filesystem behavior for filesystem streams.

Shutdown stops the owned Cargo process and waits for it to be reaped. On Unix, commands use a dedicated process group and cleanup kills that group, including ordinary compiler/build-script descendants. Descendants that deliberately detach into other groups, externally killed hosts, and crash recovery are outside this guarantee. Other platforms only guarantee direct-child cleanup. The namespace does not implicitly define general child supervision.

Concrete request fields, bounds, commands, and the maintained two-process scenario are documented in the [compiler module guide](../../crates/aos-native/rust-compiler.md).
