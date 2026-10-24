# Implementation approach

[Architecture](../architecture.md) owns the design, including unresolved choices. This document describes how to investigate and validate it. Beads owns the sequence, dependencies, milestones, and acceptance criteria. Host/routing work follows the [Rust platform direction](../architecture/runtime-platforms.md). Actor messages use JSON with references to separate binary and streaming channels; actor SDKs, browser integration, and detailed protocol contracts remain under review.

## Accepted MVP strategy

Implement the [observable filesystem MVP](../architecture/filesystem-mvp.md) first. Keep protocol, routing and observation state machines in the portable Rust core and native I/O in a smol adapter. A source process hosts a folder-scoped filesystem actor; a client process hosts reader and independent observer actors. Confirm outbox readiness before the reader lists files, obtains a named stream and reads actual bytes. Use the same actors and transport for the runnable demo and maintained integration tests.

The validation gate must launch both real processes with bounded readiness/completion waits and cleanup on all exits. Assert exact nontrivial binary and empty-file bytes, standard state/health/description replies, descriptive causal observer activity, subscription cleanup, unknown names, missing files, traversal/absolute/symlink escape rejection and interruption without false EOF. Browser execution, authorization and checkpoints remain outside this slice. The exploration sections below describe future work beyond it.

## Approved routing and registry extension

Follow the [host-scoped routing and discovery contract](../architecture/routing-discovery.md). Extend portable host records and pattern selection first, then native alias translation and the per-host registry actor. Preserve named stream and observation behavior across aliases. Maintained two-process scenarios must exercise colliding host prefixes, requester-relative registry results, description initialization/update/removal, lookup while a target inbox is busy, exact/one-level/recursive recipient sets, changed membership on later sends and rejection of missing/wildcard host prefixes. Core sends must not gather responses. The Codex actor adapter is a subsequent task.

## Contract exploration

The [Cargo](../architecture/rust-compiler.md), [Rust LSP](../architecture/rust-lsp.md) and [Git](../architecture/git.md) services use the existing actor registry, independent observation feeds and named streams. Validate them with real native tools and disposable projects/repositories across two AOS processes, including busy-state inspection, failure and resource cleanup. Protocol fixtures supplement real-tool tests for deterministic edge cases. Their native execution does not establish OS isolation.

Extend the [filesystem tools contract](../architecture/filesystem-tools.md) through real actor messages and bidirectional named streams. Exercise mutations on temporary roots, retain read-only review mounts, and compare generic versus prebound tools on the same source and model. Save actual usage and elapsed-time evidence with coverage differences.

The [Codex actor extension](../architecture/codex-actor.md) first separates state deltas from activity events and adds nested scoped reads. Then wrap app-server with explicit tool restrictions, responsive actor inspection and queued input. Exercise the real AOS participants with a deterministic server fixture in CI, and separately run the requested subscription-backed model against project source. Preserve discovery, named-stream and observer evidence; never infer live operation from a mock.

Resolve the initial execution environments and host/SDK/actor responsibilities before committing to APIs or persistence mechanisms. Specify the minimum message envelope, identity, acceptance, lifecycle, observation, and resource contracts together. Review their compatibility with the [future async role lookup design](../architecture/authorization.md); authorization implementation and stubs are outside the MVP, and its detailed mechanisms do not block that work. Walk through normal delivery, a lost acknowledgment and duplicate, suspension with pending work, a disconnected stream, and an uncertain external outcome. Record decisions in their owning architecture topic and retain unresolved alternatives explicitly.

## Local runtime and inspection

Use predictable parent and child test actors with a real router and the selected execution backend. Observe message routing, acceptance versus completion, inspectable state, and causally linked audit events. Do not add authorization checks or stubs to the MVP. Add allowed/denied operation scenarios when authorization is implemented later. Keep reusable scenarios independent of process launch details so additional drivers can exercise another backend later. An initial inspector should make the selected contracts and failure outcomes observable.

## Checkpoints and resources

Exercise cooperative suspension with pending work, actor recreation, and resumption through the selected checkpoint contract. Test static attachment access and retention separately from live-stream buffering, fan-out, disconnect, and recovery. Fixtures should expose loss or uncertainty rather than implying that checkpointing preserves a live source or reverses external effects. Capture the relevant host observations and actor reports when failures occur.

## Federation and browser participation

Once local contracts are demonstrated, exercise a mounted remote subtree across a real connection, including identity, authority, reconnect, and cross-host resource access. A browser participant must account for outbound-only WebSocket connection establishment and browser lifecycle restrictions. Use an audio-device/model scenario to observe media behavior and measure delay and queue growth during concurrent bulk transfer. Select transport and environment coverage from the accepted contracts; do not infer latency guarantees before measurement.
