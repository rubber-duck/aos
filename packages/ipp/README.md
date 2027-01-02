# IPP world actors

`@ipp` gives a registry-published application its AOS context and a real IPP SDK world client. [Architecture](../../docs/architecture/ipp-worlds.md) owns world lifetime, attachment and reload decisions. [Test fixtures](../../scripts/js/fixtures/ipp/README.md) exercise an agent, desktop and UI across native and browser hosts.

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

Full managed state is available through `get-state`; changes use `_observe.state` and activity uses `_observe.activity`. Stored world references are decimal strings for lossless u64 values. State persistence does not checkpoint an external IPP host, reverse partial SDK mutations or replay in-flight messages.

For the bundled IPP application, [`@ipp/area`](area.ts) opens an Area: a place on the grid with a spatial child world, allocated by the [world manager](../../apps/ipp/README.md#areas). Each Area has an AOS address of its own for decoration and release. The manager owns the floor and the temporary world. The application opens its own IPP session for each child and renders directly into it. Close each handle on release or actor stop.

Use [`@ipp/shell`](shell.ts) to offer contextual widgets, keyed text input, shortcuts, camera viewpoints and modal dialogs or to post notifications. `setAttention` requests or clears a per-instance indicator with its own grant. The [Shell integration](../../apps/ipp/README.md#activation-and-shell) describes the separate AOS grants and activation rules.

Use [`@ipp/window`](window.ts) for a single page with `windowHeader` or multiple flat surfaces with `windowStack`. Supply stable window IDs, titles, statuses, a front ID and a browsing position. Pass the returned stack to the [IPP kit renderer](../../apps/ipp/grid/windows.tsx) and retain the clamped position returned by render. Pass an optional second layout to `render` for a neighboring read-only comparison in the same child world. The application owns selection and per-window state even when a canvas leaves the visible range. [Chat](../../apps/ipp/chat/layout.ts) uses the returned content rectangle to place its transcript alongside a desktop rail or under a phone header.

Use [`@ipp/letters`](letters.ts) to lay out text. `widthOf(text, { size, face })` is exact, `wrap` breaks paragraphs into lines, `cut` shortens one line and `lengthIn` says how many of its letters fit. They need no World. Give the same `face` to the part that shows the text: `name`, `label` or `code`, or none for text that is read. [What each face is for](../../docs/architecture/visual-language.md#letters-say-whose-word-it-is) is part of the visual language. The [widths](faces.ts) and the [code that adds them up](font-metrics.ts) come from IPP. `node scripts/letters.mjs` brings them again after IPP has changed a font, and the build refuses widths that belong to other fonts.
