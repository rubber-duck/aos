# Runtime platforms and protocol direction

Platform decision: October 15, 2026. JSON message decision: October 23, 2026. TypeScript actor and package direction: October 29, 2026. Original platform task: `aos-qui.1`.

## Selected direction

The host and routing layer will be Rust, with shared logic targeting native execution and browser WebAssembly. The user selected the smol async direction. Use smol for the native adapter; the browser host drives synchronous Rust WASM state transitions from the browser event loop and owns asynchronous worker, transport and storage operations. The earlier TypeScript/Node host recommendation was rejected. TypeScript authoring with plain JavaScript actor execution is the selected next direction, alongside Rust system actors and a language-independent host protocol. Native JavaScript actors use V8 through the pinned rusty_v8 crate, one isolate/thread per actor. The browser SDK uses the browser engine inside an opaque-origin sandboxed iframe worker with network-blocking CSP. The shared async bridge keeps messaging and OS operations outside actor code; see the [runtime guide](../../runtime/README.md) for limits. Inspector UI technology remains open.

The [package and compiler architecture](packages.md) owns package-based loading and the initial official TypeScript 6 compiler, with a transition to official TypeScript 7.x when WASM support is ready. It separates package resolution/builds from host-owned actor execution. The shared SDK/compiler and isolation are exercised in real Chromium. The November 12 [IPP integration](ipp-worlds.md) adds a browser host adapter with WASM routing, schemas and accepted authority, browser-owned actor queues, WebSocket links and IndexedDB state. Its `_packages` interface obtains immutable browser-target builds from a configured native registry over named streams; it does not silently resolve imports from npm or local files. Offline browser publication and a general external-language actor SDK remain separate work.

Define the actor messaging protocol from a language-independent specification using JSON messages. The user selected JSON to keep the protocol simple. Messages reference named binary streams transferred through separate channels, including finite files; binary content is not embedded in routine control messages. This applies to actor communication within a host and between hosts.

The native host includes [Turso SQL](../../crates/aos-native/TURSO.md), the [Grafeo knowledge graph](knowledge-graph.md) and embedding provider support by default. These [Cargo features](../../crates/aos-native/README.md) can be disabled. The browser host bundles neither database. A trusted launcher configuration activates each database and selects its statements or graph scopes and providers. Actor permissions govern each SQL statement separately. Managed-state files and browser IndexedDB remain independent.

## Portability evidence

A scratch compile check on Rust 1.98.1 with an unconditional smol 2.0.2 dependency failed for `wasm32-unknown-unknown` in its errno dependency, which rejects that OS target. The smol facade includes native filesystem, process, networking, and OS I/O dependencies. Portable Rust futures do not imply portable OS services.

A second scratch library passed `cargo check` for native Linux and `wasm32-unknown-unknown`. Native code used `smol::LocalExecutor` and `smol::block_on`; browser code used `async_executor::LocalExecutor` driven by `wasm_bindgen_futures::spawn_local`, plus `web_sys::WebSocket` bindings. This establishes compile feasibility for the split, not browser runtime correctness, transport interoperability, or performance.

Keep OS I/O, timers, process spawning, storage, and executor integration at platform boundaries. Browser adapters must yield to the browser event loop and accommodate local, non-Send futures. Native adapters can impose Send bounds where they actually cross threads. Do not use blocking native executor entry points on the browser event loop. Browser hosts initiate WebSocket connections to native listeners or relays.

## JSON protocol direction

Use JSON for the routing/control envelope and actor messages. JSON Schema can describe message structure. The first slice specifies envelope fields, message declarations and description schemas in the [portable protocol reference](../../crates/aos-core/README.md); broader protocol evolution remains open.

The native slice validates typed envelopes against mounted host identities and actor payloads against their current host-owned schemas. The [routing/discovery extension](routing-discovery.md) defines host aliases, destination-owned wildcard expansion and per-host registries. JSON Schema validation does not authorize operations or resource access. Trusted sender and authority context must come from authenticated host/link state, not unverified sender assertions.

The schema describes representation. A companion protocol contract still owns message bounds, framing, negotiation, acceptance versus completion, retries, duplicate handling, disconnect outcomes, authentication/authorization, and resource lifetimes. Separate binary channels do not imply zero-copy transfer or preservation of a disconnected live stream.

## Accepted initial scope

The [observable filesystem MVP](filesystem-mvp.md) selects two native host processes on one machine for the first slice. Browser execution, checkpointing and suspension are excluded. The core retains its native/WebAssembly compilation boundary. JSON control messages reference named byte streams, including finite files. The common actor protocol and observation controls are specified in that topic.

## Earlier proposed scope — deferred

Demonstrate the same Rust routing core running natively and in a browser worker, exchanging messages over a real WebSocket connection. Use deterministic test actors, hierarchical addressing, bounded queues, and causal observation events. Include native/browser codec interoperability, malformed-input rejection, schema-evolution fixtures, and disconnect behavior. A small cooperative snapshot/recreate experiment should validate the state interface without promising crash-durable queues or resumption of arbitrary futures.

The host now implements [async role lookup and scoped permission checks](authorization.md). New platform adapters must preserve trusted caller context and enforce protected operations through that interface.

Live audio/model integration now follows the accepted [media and voice contract](media-voice.md). General federation/discovery, durable delivery, complete resource services and arbitrary untrusted actor isolation remain separate work. Actor execution backends, acceptance durability, and the exact milestone boundary remain decisions for this task and the following contract tasks.

## References

- [smol dependencies](https://github.com/smol-rs/smol/blob/master/Cargo.toml)
- [Browser future scheduling](https://docs.rs/wasm-bindgen-futures/latest/wasm_bindgen_futures/fn.spawn_local.html)
