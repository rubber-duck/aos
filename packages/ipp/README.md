# IPP world actors

`@ipp` gives a registry-published application its AOS context and a real IPP SDK world client. [Architecture](../../docs/architecture/ipp-worlds.md) owns world lifetime, attachment and reload decisions. [Examples](../../examples/ipp/README.md) exercise an agent, desktop and UI across native and browser hosts.

Import `defineWorldActor` from `@ipp`. Supply an ordinary actor description, initial managed model, `connect(transport)` using the target-matched SDK, explicit IPP system selection and `mount(session)`. The session contains `ctx`, `host`, `world`, `reference`, the current `model`, serialized `update`, and `run` for GUI callbacks. Declare stable entity symbols using `own`; provide `remove` to reconcile obsolete owned declarations after reload. `unmount` retires subscriptions and may save uncommitted GUI fields before the connection closes. Raw SDK changes remain the application's responsibility.

The generated SDK is an ordinary AOS dependency. `scripts/ipp-sdk.mjs` imports an existing IPP generated client directory, including the official copied SDK sources, into an `@ipp/sdk` manifest and records a SHA-256 source digest. Publish that package before the application. It is not bundled into the AOS core. Choose a new immutable SDK version for changed source or another target; the example helper uses `1.0.0` for a fresh registry. The connected IPP host checks its contract against the SDK. Browser actors connecting to a native IPP host use that native host's SDK layout.

| Message | Behavior |
| --- | --- |
| `world.info {}` | Current retained world reference, model, phase and attachment |
| `world.attach {parent, placement?}` | Ask the parent actor's `world.attach-child` protocol to place this child |
| `world.detach {}` | Ask the parent to retire the exact stored attachment receipt |
| `world.reload {package, version, export?}` | Build first, then choose an actor restart with that immutable graph |
| `world.close {}` | Close the actor/session while retaining the IPP world |
| `world.destroy {}` | Destroy an explicitly detached world and stop the actor |

The default adapter opens `os/websocket` with `options.url` and optional `options.socketService`. It carries IPP messages in length-framed named byte pipes, including across AOS host aliases. The initial native socket adapter supports binary `ws:` connections with a 1 MiB message bound. It does not claim TLS or arbitrary network transport support. A custom `transport(ctx)` can supply another IPP `MessageTransport` while preserving binary message boundaries. The desktop owns actual placement; the framework's attachment protocol does not infer parenthood from actor paths.

Full managed state is available through `get-state`; changes use the ordinary `_state-changes` outbox and activity uses `_events`. Stored world references are decimal strings for lossless u64 values. State persistence does not checkpoint an external IPP host, reverse partial SDK mutations or replay in-flight messages.
