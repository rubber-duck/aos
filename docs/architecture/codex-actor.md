# Observable Codex actor

Accepted October 23, 2026. This extends the [filesystem MVP](filesystem-mvp.md) and [host registry](routing-discovery.md) with a subscription-backed Codex app-server actor. It also replaces the MVP's combined observation outbox and full-state publications.

The later [filesystem service and common tool extension](filesystem-tools.md) adds a second tool profile: prebound file operations for agent harnesses. The discovery-based review below remains the baseline scenario; the injected profile performs the same actor/stream work through reusable helpers.

## Independent observation feeds

Actors retain arbitrary private state and expose a compact JSON inspection view. Explicit `get-state` returns that view and its revision. State publications contain only changed fields with a base revision and new revision. A consumer applies a delta only to the matching base revision; missing revisions require another explicit state query. Subscriptions do not implicitly query or cache snapshots.

Each source has two ordinary system outbox actors: `_state-changes` for state deltas and `_events` for descriptive activity. They use the same outbox implementation and subscription protocol. Each independently subscribes to its source on first interest and unsubscribes on last removal. Sources know the two feed destinations, never the observer list. Observers may subscribe to either or both. An activity event can occur without changing state; filesystem requests/results and Codex tool/turn activity belong in this feed. Outboxes distribute asynchronously under the runtime's bounded delivery policy; they are not durable audit storage.

State changes and activity remain ordinary outgoing messages in the existing description map. Description ownership and initialization/update stay with the host. Actor identity and causal request relationships survive observation forwarding. Producer completion remains distinct from receiver consumption.

## Codex boundary

A native actor owns a Codex app-server process and conversation. Actor inbox requests drive turns; further work queues while a turn is active. Health and state inspection remain responsive. Advanced interrupt/preemption rules remain deferred. The model receives only AOS discovery, description, messaging and named-stream tools. The adapter must disable or deny unrelated tools and verify its effective configuration; a prompt alone is not enforcement. The session runs outside the source checkout without inherited project instructions. This restriction concerns the Codex tool surface and does not establish OS isolation for arbitrary actor code.

The proof of concept uses the requested `gpt-6.1-sol` model with high reasoning through existing ChatGPT subscription authentication. It does not substitute another model or API-key billing. Credentials are never inspection state or demo evidence. An unavailable account/model or unsupported restriction is a concrete reported blocker.

Inspectable state includes compact session/turn status, counters and errors. Public app-server progress, tool requests/results, output text and completion become bounded activity events, including append events where useful. The adapter does not expose hidden reasoning, credentials or repeatedly copy the entire conversation into state. A separate observer watches both the Codex and filesystem actors.

## Review scenario

The filesystem actor offers read-only relative directory enumeration and finite streams under the configured project root, including nested source folders. It does not expose local paths or file handles as resources. The reviewer discovers the filesystem actor from host registry records, reads its description, lists entries, requests named streams and consumes bytes through the stream service before reporting a code review. Source is not preloaded and a file recipe is not embedded in the prompt.

Normal CI uses deterministic app-server fixtures alongside real AOS hosts, actors and streams. An opt-in live run must separately establish actual subscription access, model selection, tool restriction, source reads, useful observation and review output. A mocked run is not evidence of live Codex operation. Authorization, its stubs, browser execution, checkpoints and durable audit retention remain outside this slice.
