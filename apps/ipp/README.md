# AOS with IPP output

The browser bundles [Chat](chat/index.ts), which opens on the [shared grid](grid/world.jsx) when the server offers chat providers. Agents build and launch other applications. Voice belongs to the Shell and has no application of its own. The [world manager](world/index.ts) allocates space and draws shelves, lights and traces. Each application renders its own content into an IPP world. A separate [standalone canvas](screen/screen.ts) provides a small editable colour sample for the native window launcher and screen benchmark.

## Build and launch

Follow the repository [build setup](../../docs/development/building.md) and install X11 and EGL/GLES on Linux. Set `IPP_ROOT` to an IPP checkout with compatible built products. It defaults to `../ipp`. The app imports the SDK sources and JavaScript from each corresponding product directory, along with these files.

- `target/browser-build/render/runtime.wasm` and its worker
- The built `@ipp/react` package and its React peer in the IPP checkout, including its GUI kit and Liquid Glass skin
- `target/gles-host/gles_host`
- `target/font-assets/noto-sans.ippf` and `licences/fonts/NotoSans-OFL.txt` for the standalone canvas
- `target/font-assets/shure-tech-mono.ippf`, `licences/fonts/ShureTechMono-OFL.txt` and `licences/fonts/ShureTechMono-Nerd-Font-README.md` for Cyber Glass

Run these commands from the AOS repository root.

```sh
npm run build:app
npm run app:chat
```

Open the **AOS sign-in** link printed by the server, or enter the generated code on [the login page](http://127.0.0.1:8787/). For another device, tunnel port 8787 to its loopback interface. The server accepts `127.0.0.1` or `localhost`. Use a browser with WebGL 2, module workers and OffscreenCanvas. The app fills the viewport without requesting browser fullscreen privileges.

For one-click development sign-in, append `#code=<URL-encoded access code>` to the loopback URL or use `#chat&code=<URL-encoded access code>` to request a particular view. Treat the full link as a credential. The browser removes the code from the current history entry before submitting it through the login form’s existing endpoint. An already authenticated tab keeps its session.

For native output, run `npm run app:native` in a graphical session. Use **N** to open another independent window and **Esc** to close the focused window. The last window closes the host. Set `EGL_DIR` if the system EGL libraries are outside `/lib64`. The native launcher also exports `createApp()`. Its `open({display:false})` returns an offscreen output with `resize`, `press` and `close`. Call `app.close()` on shutdown. The Linux adapter copies completed IPP GLES captures into X11 windows through a bounded binary pipe. Readback cost grows with pixel count. This path suits an event-driven screen and is expensive for animation.

The [native client](../../docs/architecture/semantic-view.md#the-native-client) shows the same Shell as the browser, without one. Start the server with `npm run app:chat`, then run this in a graphical session:

```bash
npm run app:shell
```

Enter the access code when asked, or set `AOS_APP_CODE`. For a server on another machine, open a tunnel with `ssh -L 8787:127.0.0.1:8787 HOST` first. Pass a different local address as the argument. On macOS add `--egl-dir` with the folder of ANGLE's libraries. Access requests appear in this terminal. The client has not run on macOS yet and is meant for debugging on Linux.

The build emits `work/ipp-app`. Once built, both launchers use its local copies and require no running IPP service. Rebuild and restart after changing the screen. The native launcher needs Node and the system libraries used by the executables. The compiled actor is trusted application code.

## Persistent state

The default native build opens a [Turso database](../../crates/aos-native/TURSO.md) at `/local/databases/aos` with named `sql.get`, `sql.put` and `sql.delete` statements and a [Grafeo knowledge graph](../../docs/architecture/knowledge-graph.md) at `/local/graphs/knowledge` with the `shared` scope. They start even without Chat. Starting a service does not give a browser or agent permission to use it.

The web server uses `$XDG_STATE_HOME/aos/server`, falling back to `~/.local/state/aos/server`. The native window launcher uses `aos/native` under the same base. Pass `--state PATH` to `app-serve` or `app-host`, or set `AOS_STATE_DIR`, to select an exact directory. Keep it private (mode 0700 on Unix), outside the bundles and exported filesystems. Run one owner per directory. To try a separate workspace, select a new directory. Stop the owner before backing up the entire directory, including journals and pinned package builds.

After authentication the [Shell](web/shell-session.mjs) loads the last saved applications, active shelf, grid positions, camera, bloom and status settings from the server. An empty layout stays empty. The first launch for a profile uses the URL fragment or server default. Later launches prefer the saved layout. The Shell binds built-in apps by name and requests the exact saved registry builds. Each actor creates its own fresh IPP connections and surfaces. The World Manager applies saved positions in allocation order and uses its normal nearest-free-cell fallback for collisions. Transient input, conversations, worker memory and ongoing operations are outside the layout.

A generated access code rotates while retaining the local operator profile in that directory. A configured `AOS_APP_CODE` or `AOS_APP_HISTORY_CODE` selects a profile specific to that credential and access level. Reuse the same configured code to recover it. The package catalog and general-purpose stores are server-wide. Separate private Turso files hold Shell layouts, Chat checkpoints and [Access Control policy](ACCESS.md). Layout saves are asynchronous and coalesce during motion. If another tab saves a newer revision or restoration is incomplete, the Shell pauses saving and shows a notification. Reload to use the latest saved layout.

## Browser world

With no saved layout, the [default session](http://127.0.0.1:8787/) frames Chat once when providers are available. The [empty world](http://127.0.0.1:8787/#world) opens just the grid and persistent Shell. A server with no chat bundle also starts here. Use `npm run app:web` for the voice-enabled configuration. The [browser launcher](web/apps.mjs) supports these shortcuts.

- **S** hides or restores the status bar. Click the bar to choose 24-hour time, 12-hour time or no clock, and to show or hide the connection indicator. Click it again to close settings. The Shell saves these settings with the remote layout and uses browser preferences as a first-run fallback.
- **A** opens [Access control](ACCESS.md). The shield beside the clock shows the number of pending requests. Inside the panel, press **A** to approve or **D** to deny the selected pending request.
- **C** toggles [agent chat](#agent-chat). The **Chat** viewpoint frames its transcript. Use a chat-enabled server to send prompts.
- **V** or **Enter** starts and stops a [voice conversation](web/voice-control.mjs) on a voice-enabled server.
- **Home** restores the world view. **P** looks straight down. **1** through **9** jump to a shelf in allocation order. Each jump leaves the camera free. Resizing refits a focused pane until you move the camera.

Drag the exposed top or rim of a shelf with the primary mouse button or one finger to move it in whole cells. Press **P** for a top-down layout view. The window and its connections follow the shelf at the same elevation. Crossing occupied cells or the room boundary leaves the shelf at its last valid position. Moving a shelf keeps the camera and active application in place. Click or tap to activate it.

Start on the bare grid to orbit by dragging, hold **Shift** and drag or use the right mouse button to pan, and scroll to zoom. App panes, shelf controls and Shell widgets capture gestures over them. A drag that starts on a control stays with it until release or cancellation, even outside its bounds. On touchscreens drag with one finger to orbit and use two fingers to pan or pinch. Arrow keys pan and **+** and **−** zoom. The camera stays on the readable side of windows. App controls stay active during navigation except at near-vertical viewing angles.

On a voice-enabled server, select the microphone in the tray or press **V** or **Enter** to start a conversation and grant microphone access. A small meter shows microphone and reply volume. Select the microphone again or press **Esc** to stop. Hiding the page or losing the server connection also stops browser audio. Working in an application does not. Stopping speech leaves any delegated text work running.

Voice requires a signed-in Codex CLI with realtime access on the Linux server, its required sandbox, a browser with Web Audio and WebRTC, and a network path from the browser to the realtime provider. The access code grants use of the server operator’s Codex account for this demo. Keep it private. One tab at a time can speak to the same sandboxed Codex actor. Its text work is read-only with no project binding. To serve the app with voice disabled, launch `work/ipp-app/native/aos-native app-serve --bundle work/ipp-app/browser --port 8787` directly.

The [room](world/room.ts) binds its IPP camera directly to the presentation surface when the Shell has no content. Otherwise the [Shell canvas](web/overlay-canvas.mjs) composites that camera and the overlay into one IPP output. [React controls](grid/controls.jsx) instantiate [Rust-generated IPPM meshes](grid/src/lib.rs). A box starts at its minimum corner. Rust rounds X and Z to whole cells and stores Y in quarter-cell ticks. An edge port measures its offset from the smaller X or Z coordinate. A connection uses the same port descriptors at both ends and optional snapped waypoints, resolving each leg in X, Z, Y order. The [shelf renderer](grid/subgrid.jsx) routes traces between facing edges on the common floor. Actors can use the [vertical canvas](grid/windows.jsx) and [glass material](grid/glass.js).

The spatial apps and Shell share [Cyber Glass](grid/cyber-glass.jsx), an IPP Liquid Glass skin with Shure Tech Mono at a 0.54 em advance. The [palette](web/cyber-glass.mjs) supplies sRGB colors to the browser and actors. Use `ippGrid.palette` for chrome colors and `ippGrid.ink` for linear IPP paint. Actor decorations can override the default tint. The standalone benchmark and HTML login keep their own presentation.

The spatial camera enables bloom by default. With keyboard focus in the world, **B** toggles bloom without moving the camera. Start at [Chat without bloom](http://127.0.0.1:8787/?fx=off#chat) for comparison. The World Manager applies the [theme gain](web/cyber-glass.mjs) through IPP's camera. The demo leaves the camera reflection passes disabled. IPP resolves multisampled edges where supported before applying bloom, then composites the Shell.

Use [`@ipp/window`](../../packages/ipp/window.ts) for a single page header or a stack with per-window status, a sidebar and optional context. The helper returns the available body rectangle and produces hit regions. The [browser renderer](grid/windows.jsx) uses the IPP React kit's `windowStackLayout`, `WindowStack`, `WindowHeader` and `WindowSidebar`. Each mounted window has a flat child canvas. Its projected bounds occlude the planes behind it. The renderer publishes the visible headers and the front body's controls to the manager. Windows and the Shell share a [Tabler outline font subset](assets/README.md) and [named glyphs](grid/symbols.js). IPP renders these locally using the same text pipeline as labels.

In a window layout, give a rectangle a `finish` such as `page`, `key`, `selected`, `primary` or `field`. The same skin paints the Shell, including its opaque dialog backing. A `row` groups data on a smoked plate. Use `column`, `highlight` and `emptyColumn` to distinguish values, emphasis and zero totals on a chart. The [planar paint](grid/cyber-paint.js) shades the rim and reflections locally, without sampling the scene behind the control. Paint is separate from the actor's hit regions and adds no pointer targets.

Each shelf has an opaque, depth-writing slab with a selection line filtered in screen pixels. Tile seams continue down the sides at the same world coordinates. A separate translucent mesh carries light under the slab. It reaches the supporting plane without drawing a border on it. The `below` prop defaults to ground level. Stacked plates use the top of the previous layer. A shelf resting directly on its support has no gap to fill.

An optional axis on a [spatial chart](grid/scene.jsx) puts all tick labels on one angled IPP canvas. Window and column light spills onto horizontal grid planes. The materials shade this contact light locally.

Fixed vertical wires carry signals inside the cubes and more faintly under the shelves. Each packet takes four seconds from the first light to the last of the tail. The bright dot waits at the foot until the line has emerged, travels continuously from tail to tip, then dims at the ceiling as the line drains. Signals accelerate through the middle and slow on approach. The gaps in the trail move with the packet. At a distance the shader merges gaps too small to resolve and keeps the surrounding glow continuous.

The [glass shader](grid/glass.js) gives each wire a separate schedule, varying the wait and line length between trips. The schedule repeats seamlessly after 128 seconds. Interactions brighten signals already in flight without restarting them.

Rust encodes cumulative route distance into the connector mesh. A narrow trace carries a brighter signal across corners and changes of elevation. A small dot at each endpoint brightens as the signal passes through it. Free vertical spans face the camera around their snapped axes to remain visible through an orbit. Terminal segments stay flush with the ports. The `delay` prop on `Connection` sets a shared timing offset for the trace and both ports. In the orthographic view, the shader tests the camera ray against rows of fixed wires inside the glass. The renderer runs the grid animations locally. Reduced motion at startup keeps the lights static and camera jumps immediate.

The [camera](grid/camera.js) and its pointer targets use the same orthographic projection. IPP animates focus and preset changes unless reduced motion is enabled. [Pointer gestures](web/navigation.mjs) update the camera directly through the world manager. The camera output stays attached during editing. Use [the standalone canvas](http://127.0.0.1:8787/#screen) for a standalone session. The agent benchmark uses that route to keep measuring the edited screen.

## What an assistant sees

The Shell can describe the screen as text and highlight anything on it. The [semantic view](../../docs/architecture/semantic-view.md) explains the design, the permissions and what is still missing.

- Applications describe their own elements with the [semantic vocabulary](../../packages/semantic-vocabulary/README.md). The [text view](web/screen-view.mjs) adds what is off screen, what you point at and a number for each element.
- The [screen service](web/screen-service.mjs) at `/local/shell` in the browser answers `shell.read`, `shell.focus` and `shell.reveal`. Chat agents send the same messages to `/local/shell` on the server, which passes them to the browser that sent the prompt.
- Each action needs its own role: `screen-reader`, `screen-highlighter` or `screen-camera`. Approve them in [Access control](ACCESS.md).
- Press **Esc** to remove a highlight.
- The eye in the top bar lights up and names the assistant while one reads your screen.
- An assistant with the `world-presenter` role can put a question, form, progress or table on your screen as a [World](../../docs/architecture/world-actors.md).
- The voice assistant can use all of this on the screen where you started talking, with the same approvals.

Use [`@ipp/graph`](../../packages/ipp-graph/README.md) to put 3D graphs in an application, from data or from Mermaid text with layout annotations. The Shell [projects](web/projection.mjs) the volumes an application supplies and [intersects](web/navigation.mjs) the camera ray with the shapes to find the nearest node.

## Agent chat

After building, run `npm run app:chat` and open the printed sign-in link. Tunnel port 8787 for another device. This starts the server with `--chat-bundle work/ipp-app/native`. The flag is optional and can also be combined with `--voice-bundle`. With no chat bundle, the session grants no chat actions. Keep the access code private. Sending a prompt can use the operator’s signed-in provider account and quota.

Open **Chats → New chat**. Choose a provider, its model and reasoning effort, then select **Start chat**. The provider and model rows open their respective lists. Reasoning levels appear together when they fit, with a scrolling picker for longer lists. Only the settings offered by that provider are selectable. Codex, Claude, Antigravity and Muse keep the conversation across messages by default. **New chat** opens an independent child actor even when you select the same provider again. Antigravity and Muse use the provider’s default model and reasoning settings.

For Codex, **New chat** shows the installed CLI version, masked ChatGPT email and plan when available. It loads the visible models and each model's supported reasoning efforts from the server's signed-in Codex installation. The first selection uses Codex's defaults. Switching models selects that model's default effort. **Refresh** fetches new settings and keeps a still-valid selection. If discovery fails, check the CLI and sign-in on the server, then refresh or choose another provider. Existing conversations keep their settings.

### Provider history

Provider history belongs to the account running the server. To enable it, set a private `AOS_APP_HISTORY_CODE` of 24–256 bytes distinct from `AOS_APP_CODE` before starting the Chat server. Use that code at sign-in. Anyone with it can read saved prompts and replies and continue eligible originals. Keep it separate from the regular sign-in link. A normal login can only open its own live AOS chats. The server needs Node with the built-in SQLite and Zstandard modules.

Open **Chats → Provider history** using the history icon in the Chats header or the labeled action on the empty screen. Choose a provider and search by title, workspace name, model or session ID. Results are ordered by recent activity and paged in groups of 24. Choose a session and a destination, then check the model and effort. Reopening the same source and destination under this login reuses the AOS actor and its current settings.

- **Continue in AOS** creates a separate chat. It loads up to 128 recent public messages (192 KiB total, 8,000 characters per message). The first prompt includes up to 32 KiB of the most recent messages as quoted context. Prior tool state, credentials and hidden reasoning are excluded. This copy lasts for the normal lifetime of the AOS chat. Antigravity can have just a preview in its index. Antigravity and Muse support copies only.
- **Use original → Continue original** is available for eligible unarchived, uncompressed Codex and Claude logs up to 256 MiB. Close other writers first. Opening does not write a turn. Sending resumes a private working copy in the provider sandbox. The server checks its lock, file identity, contents and completed append before adding new records to the original. These checks cannot guarantee exclusion of an external writer that ignores locks. If a turn fails or conflicts, inspect the original before retrying. Delete the linked AOS chat to release its claim. Deleting the chat leaves the CLI log in place.

The [reader](provider-history.mjs) uses the server's Codex state and rollout files, Claude project logs, Antigravity conversation summary and search database, and Muse session index and logs. These are provider-specific local formats. Unavailable, damaged or incompatible histories may be missing or incomplete. The [factory](../../crates/aos-native/src/app_chat/directory.rs) exposes `chat.library` and `chat.resume` to history-enabled controllers. The latter requires a catalog ID, a mode (`copy` or `original`), a model and an effort. A linked original also requires its exact source ID as `writeTo` on each `chat.send`.

### AOS conversations

The stack is a working set of open views. New replies update their status in place. The history icon opens the stack picker. **Move to first** reorders the current view. The rail’s **×** closes the current view while its session keeps running. Reopen it from **Chats**. **Ctrl/Cmd + K** opens the keyboard picker. Search by title, provider, model or ID. Enter opens a unique match. With an empty search field, use the arrows and Enter to select a result. The title and status remain visible at every exposed depth. Scroll or drag the headers to browse more sessions without changing the front window. Select a rear header to bring that session forward. Desktop shows up to two rear headers and phones show one. Switching sessions preserves drafts and transcript positions and leaves the camera alone.

In the stack picker, choose **Show beside** for a second conversation or a fenced block of code or diff from an assistant reply. On desktop this needs nine free cells to the right of the shelf. Choose **Views → Compare** to frame the pair. The original conversation keeps the composer. The second pane is read-only and has its own scrolling. Code is a snapshot. On narrow screens the comparison takes the full width and hides text entry. Choose **Switch to chat** to return to the original draft. **Return to stack** closes the comparison and restores the previous stack position. Stack membership and drafts live for the lifetime of the open Chat application.

Type in the glass composer below the window. **Enter** or the arrow sends the draft. **Shift + Enter** adds a line. The paperclip reads a local UTF-8 text file into the editable draft, including its name. The combined draft must fit the prompt limit. The text goes to the agent only when you send it. **Esc** returns keyboard control to the room. Selecting **Views → Chat** moves the camera once. Scroll using the thumb, track, wheel or by dragging the text. When scrolled up, a down arrow overlays the transcript. Select it or scroll to the bottom to follow new replies. The Shell keeps drafts separately by chat while the window is open.

Chat keeps prompts literal and renders [Markdown](chat/markdown.ts) in agent replies. Supported formatting includes headings, bold, italics, strikethrough, lists, quotes, inline and fenced code, and tables with column alignment. Links show their destinations as text. The renderer does not execute HTML or fetch images. The [transcript](chat/transcript.ts) caches wrapped rows per message and paints only the visible rows. Select the provider and model below the title to expand the session address and reasoning effort. Hover over a message or tap it to reveal its local time inline beside the speaker. Moving away or tapping again hides it without shifting the transcript. The server records when it accepted a prompt and when it observed each reply or streaming update.

[Tool activity](chat/tool-log.ts) is grouped by reply. Select the disclosure to inspect tool names, outcomes, elapsed time and result sizes when reported. The [native adapter](../../crates/aos-native/src/app_chat/tools.rs) correlates best-effort request and result events and keeps up to 32 call summaries per turn. Missing outcomes become unknown at completion. Arguments, raw results and correlation IDs stay out of these summaries. These summaries remain available during the live session.

The desktop rail moves into the header on phones. The back arrow opens **Chats**, the history icon lists stack members and code and the pencil starts a new chat. You can switch between multiple sessions with the same provider. Each row uses the first prompt as its title. **Refresh** reloads the list. Select **x** and confirm **Delete** to end a conversation. The live view holds up to 128 recent messages. Deleting a chat removes its metadata and private provider directory. An explicitly linked external journal and queued dialogue have separate lifetimes. The server allows 24 conversations per workspace and 48 live conversations overall.

Sign back in to the same server state directory with the same operator profile to restore your stack. The [Chat actor](chat/model.ts) checkpoints open views, order, selection, comparison, scroll positions and unread flags. Closed views stay in **Chats**. Unsent drafts stay local to the live app. A simultaneous independent login gets a separate chat workspace selected by an HttpOnly cookie. Keep that cookie to recover the secondary workspace.

[Server recovery](../../crates/aos-native/src/app_chat/checkpoint.rs) recreates the same conversation addresses with fresh actors. Each provider owns its session under `providers/room-<workspace>-<id>/` in the private server state directory. AOS saves the native session ID, model settings and turn status. The server reads visible history from the provider and resumes the same ID on the next send. Missing native data blocks continuation. Older ephemeral chats stay readable without a native session. Only explicit copies import quoted context. An explicitly continued original must pass the provider history check again and match the saved journal digest. A changed or unavailable original stays blocked for writing. Running processes and streams end with the server. An unconfirmed turn is marked interrupted and is never automatically submitted again. Stopping an actor cannot undo external effects of an accepted request.

The [dreaming queue](../../crates/aos-native/src/app_chat/dreams.rs) lives at `dreams/<workspace>/pending/` inside the same private state directory. Each published JSON file contains a chat ID, turn key, timestamp, role, text and truncation flag. Accepted user messages and confirmed assistant replies enter separately. The agent’s internal completion envelope keeps up to 8,000 UTF-16 code units inline. For a longer answer, the server verifies and consumes a finite text stream tied to the same agent and review before queuing the complete reply. A failed transfer never queues the preview. The native text stream limit is 2 MiB. An interrupted turn may have only a user record. Tool calls, edits, intermediate output and imported history are excluded. Protect this directory as sensitive conversation data. A future single consumer per workspace can read `*.json` in filename order, deduplicate by filename and unlink each file after processing. There is no automatic expiration or graph processing yet.

The [operator catalog](chat.json) binds a provider ID to a native package, its process profiles, label and context policy. Set `"persistent": false` on an entry to restart the provider process between messages while resuming its native session. It either enables discovery or declares static model and effort values. The [Chat actor](chat/session.ts) resolves providers relative to its server mount and owns discovery, subscriptions, history paging and sends. With the default alias, `/server/session` handles `chat.list`, and `/server/codex` accepts `chat.options` and `chat.create` with `model` and `effort`. The [factory](../../crates/aos-native/src/app_chat/directory.rs) returns an AOS conversation ID. Chat sends `chat.subscribe`, `chat.unsubscribe`, `chat.history`, `chat.send` and `chat.delete` to `/server/codex/<id>` through a [scoped adapter](web/services.mjs). Connections authenticated under the same login receive scoped grants for these actors. Each conversation accepts one outstanding turn at a time. The server pages public history by encoded size. A single long reply can span multiple pages. `next` gives the UTF-8 byte offset for the next chunk of the same message. For a new chat the provider thread ID stays internal to the agent. Imported chats also identify their saved source and destination mode.

Creating a chat allocates the actor. Opening, importing or creating a chat all lead to the same `chat.subscribe` call. The [conversation feed](../../crates/aos-native/src/app_chat/feed.rs) sends a snapshot and cursor on first attachment. With a retained `after` cursor it sends the missing updates and continues live. A new actor incarnation or a cursor outside the last 512 updates starts a fresh snapshot. Each browser acknowledges its own deliveries independently. The application service binds subscriptions to the calling app instance and relays `app.event` only from the authenticated server session to the pinned build. Closing the viewer detaches the subscription. The native actor keeps processing the turn. The compatibility `chat.poll` snapshot remains available to authenticated controllers outside the Chat UI.

The authenticated [provider factory](../../crates/aos-native/src/app_chat/options.rs) handles `chat.options` and validates the model and effort together on `chat.create`. Its in-memory cache lasts five minutes for successful queries and ten seconds for failures. Pass `{"refresh":true}` to bypass it. Codex uses a [short-lived catalog actor](../../packages/codex/catalog.ts) on the same sandbox profile as the agent. It reads `initialize`, `account/read` and paginated `model/list` responses without starting a thread. Email masking happens before the result crosses the actor boundary. The session descriptor contains no account details. The chat actor rechecks availability when it opens the provider thread.

Both web hosts use `/local` for themselves. The browser mounts the server as `/server`, and the server mounts tabs as `/browser`, `/browser-2` and so on. The browser's local registry at `/local/_registry` includes the tab's `/apps` and `/world` actors. The remote `/server/_registry` returns the providers and conversations visible to the authenticated controller with browser-relative addresses. The pinned Chat application can request registry lists and descriptions through the same scoped adapter it uses for conversations. A different login cannot enumerate or open those conversations.

The [native adapter](../../crates/aos-native/src/app_chat.rs) installs the chat protocol on the provider actor itself when the user creates a chat. Its server address is `/local/<provider>/<id>`. The CLI starts on the first prompt. The actor has scoped backend grants for its configured process profiles, streams and response mailbox. The model sees [chat tools](../../packages/agent-runtime/chat.ts) for discovery, permission checks and exact actor messages. The default package grant allows `packages.list`. Publication, package launch, other conversations, raw process calls and browser administration are outside that grant.

The server's actor directory at `/local/_registry` lists live actors. The native Chat bundle seeds each new `/local/_packages` registry with compiler-checked `@aos`, `@ipp` and the matching browser `@ipp/sdk`. The private server registry keeps publications and pinned builds across restarts. Rebuilding the application bundle leaves this catalog in place. The launcher loads pinned provider builds directly. The native bundle includes the compiler for publications authorized by server policy. An actor can check `allowedActions` with `aos_describe` and use `aos_send` for a permitted operation even when the CLI filesystem is read-only. In [Access control](ACCESS.md), choose `/local` for this tab or `/server` for the login’s server agents. A chat agent can request the built-in `registry-publisher` role. Approval allows repeated publication to the shared package registry. Revocation stops future calls through the grant and leaves existing publications intact.

Use `$aos-build-actor` or `$aos-build-application` in a Chat prompt to load the relevant [authoring guide](../../packages/agent-runtime/README.md#agent-skills). Each includes a manifest and complete starter source available to the provider without a checkout. A successful publication verifies compilation. Launching a native actor requires separate administrator authority. [Access control](ACCESS.md#run-a-published-browser-actor) can grant the separate `registry-launcher` role for `packages.launch` on the server’s `/local/_packages`. Send `{name:"@demo/tally-panel",version:"1.0.0"}` after publication. Only an exact version and a browser root export are accepted. The response includes `browserAddress` (local to that tab), actor `id`, pinned `build` and `status` of `started` or `running`. The same live build is reused in that tab. A new compatible dependency can produce a new build on the next launch. The tab allows up to 16 live registry builds. Each transfer is limited to 16 MiB.

A registry actor starts with `ctx.options.access` and permission to request its own roles. Manager and Shell addresses and resource references are discovery information. Request `allocate-world` and optionally `shell-application` during startup and return without blocking for review. Handle `access.changed` by checking live permissions, connecting to the supplied IPP port once available and opening a subgrid. Reply even when no permission changed. The host sends `app.layout` to window actors after world access. The [Tally window](../../.agents/skills/aos-build-application/assets/pane/index.ts) and [Beacon](../../.agents/skills/aos-build-application/assets/index.ts) demonstrate both flows. Preconfigured applications continue to use the [application bundle](#actor-subgrids).

The supplied agents use the required provider sandbox with no project binding. They need installed, compatible CLIs and an existing subscription sign-in. The browser cannot supply an executable, profile, workspace or arbitrary provider message type. The adapter sends `review {prompt}` (up to 8192 characters), returns the `review-accepted` request ID and checks both the originating actor identity and request ID on `review-complete`. The actor pushes public output as it arrives. The confirmed answer extends a matching draft or replaces it when the two differ. The conversation keeps collecting the outcome if the viewer disconnects. A transparent native text field sits in the active IPP Shell slot for input methods, selection and paste.

Run `npm run test:app` for the browser scenarios. Chat tests use a server started with `--chat-fixture` from the repository root. This selects offline CLI fixtures while exercising the same AOS agents, WebSocket link, browser workers, IPP surface and Shell controls.

## Activation and Shell

Press **A** with focus in the room or choose the shield beside the clock to open [Access control](ACCESS.md). Review the requesting actor’s explanation alongside the host’s live role definition. Choose the current tab’s browser host or, when Chat is enabled, the server for the signed-in login.

Select a shelf, a control in an application or an open instance in the upper-left menu to activate it. The World Manager brightens the shelf rim. Click empty space to clear the selection. Switching applications keeps the camera in place. Choose a destination under **Views** to fly there once. You can still orbit, pan and zoom.

- Chat offers **Chat** and **Shelf** views. Use **New chat** to choose a provider, model and reasoning effort. **Start chat** opens the conversation. The Shell centres the composer under the window at the default camera position. It stays accessible as the camera moves.
- The [status actor](web/status.mjs) at `/apps/status` runs as soon as the browser connects to the world. It uses the AOS link state and local browser time. The controller can send `status.configure` with any subset of `{ "visible": true, "connection": true, "clock": "24h" }`. The clock also accepts `"12h"` and `"off"`. Turning off the clock or bar stops the minute timer.
- The [notification actor](web/notifications.mjs) at `/apps/notifications` stacks the three most recent notices below the top-right status bar and browser-local clock. Dismiss one with **x**. Notices survive activation changes and closing an application. Reloading starts a new session.

The [Shell actor](web/shell.mjs) at `/world/shell` owns the active instance address, contextual registrations, menus and modal state. The browser controller sends `shell.activate` from user input. An application can register while inactive. Only the active instance's widgets and hints mount. The [layout](web/overlay-layout.mjs) keeps the six contribution anchors and groups controls near the four corners. The application switcher and **Views** share the upper left on wide screens. Below 680 CSS pixels, **Views** moves to the lower left and progress can sit under the active name. The clock and connection indicator stay at the upper right with notifications below. Lower controls share the space beside the primary action or stack above it. Select a menu item, click outside or press **Esc** to close a menu. A modal captures input until closed. The Shell discards clicks from obsolete control layouts. A clock tick keeps the same targets, so clicks stay valid.

The [launcher](web/apps.mjs) grants each capability on its own resource. `shell.contribute` accepts one widget per anchor and up to three named views per owned instance. `dialog.set` additionally requires the active instance. `shell.persist` permits a background actor to replace up to three rows independently of activation. Posting a notice requires a separate `notifications.post` grant on the notification actor. The status and notification actors receive separate `shell.persist` grants. Revoking either leaves the other running. The host checks sender identity and permissions before delivery and the Shell checks them again when composing and dispatching actions. Release, actor stop and permission revocation retire affected registrations.

For a tray control, contribute `{ anchor: "top-right", layout: "tray", items: [{ icon: "bell", text: "Notices", action: "notices", badge: 3 }] }`. The [TrayIcon](../../packages/ipp/shell.ts) control supports a positive integer count, `"dot"` for an uncounted signal, or zero or omission to clear the badge. Counts above nine display **9+** and the hover hint retains the full number. Each icon has a fixed 44-pixel target. The status actor reserves the shield for Access control. Application controls use the existing contribution grants and route through `app.overlay`.

An application can contribute one `layout: "input"` widget at `bottom-center`. Its `input` describes an opaque key, placeholder, character limit, action, label and optional file insertion. The [Shell editor](grid/shell-input.jsx) mounts an IPP `GuiTextInput` on the overlay canvas. IPP owns glyph layout, focus, selection, editing and the caret. Its canvas relay mirrors committed text into an invisible platform buffer for IME, clipboard and software keyboards. The Shell retains drafts under the owner, instance and key. Changing destinations replaces the control and invalidates the old focus. The Shell checks the active instance, current controls, grant and field constraints, then delivers `app.input` with `{instance, key, action, text}`. Validate the binding again inside the actor and reply with `submitted: true` only when the text was consumed. Background widgets cannot mount an editor. The optional shortcut map routes supported keys to `app.press`. Inline pointer regions publish relative bounds and opaque IDs for `app.hover`. The app chooses what to show.

With a separate `shell.attention` grant, an owner can call `setAttention(ctx, instance, true)` to request a dot in the application menu. Chat keeps unread replies and failures local by default. To request a single dot for all of them, open a conversation, select the model line and choose **Request unread dot in Shell**. Select the shield to inspect and decide the request. Selecting the application leaves the flag unchanged. Select a conversation to acknowledge it. The Shell only receives a boolean for that instance. Closing the instance or revoking the grant removes the dot.

The native session supplies launch settings, build IDs and allowed routes by application. The [adapter](web/services.mjs) verifies the live caller, pinned build, server-relative path and action before delegating through the authenticated controller. Server checks still apply. The actor can request a redraw through `app.invalidate`. A coalesced `app.refresh` lets it apply pending changes without exposing its event stream to the Shell.

Use [`@ipp/shell`](../../packages/ipp/shell.ts) with a granted `options.shell`. Register or replace the contribution after allocation and when the UI changes. Handle `app.overlay` messages using the returned `instance`, `anchor` and `action`. Targets use shelf-local coordinates. View dimensions specify the minimum visible frame in cells. The manager keeps camera authority.

```ts
import { contribute } from "@ipp/shell";

await contribute(
  ctx,
  area.address,
  [{ anchor: "bottom-right", items: [{ text: "Refresh", action: "refresh" }] }],
  [
    {
      id: "summary",
      label: "Summary",
      target: [4, 1, 2],
      yaw: 10,
      pitch: 20,
      width: 10,
      height: 6,
    },
  ],
);
```

## Actor subgrids

Each tab has a [world manager](world/world-manager.ts) at `/world`. When [Chat](chat/index.ts) at `/apps/chat` requests space, the manager allocates a temporary IPP world and a [world instance actor](web/instances.mjs) such as `/world/1`. The instance handles presentation requests. Chat opens the IPP world on its own binary connection and draws its window directly.

To bundle another trusted application, add its package next to `chat` and include the directory name in [compileApplications](compile.mjs). Open `#app/<name>` to launch that package alone, for example [Chat on its own shelf](http://127.0.0.1:8787/#app/chat). The [AOS worker](web/aos-worker.mjs) loads `apps.json` on demand and verifies the builds against the server session. The launcher starts the requested actor at `/apps/<name>` with `options.manager`, `options.reducedMotion` and permission to allocate. For an interactive pane, implement `app.layout` and `app.press` like [Chat](chat/index.ts). The launcher projects the returned control rectangles using the camera and shelf transform. A 3D actor can render directly without a pane.

| Destination | AOS message | Request | Result |
| --- | --- | --- | --- |
| `/world` | `world.allocate` | Required `width` and `depth`, optional placement and decorations | Instance `address`, app `owner`, applied placement, shelf `id`, IPP attachment `receipt` and child `world` |
| Returned instance | `world.configure` | Changed placement or decoration fields | Updated allocation with the same world and attachment |
| Returned instance | `world.release` | Empty object | Released shelf ID after the attachment closes |

An application can own several instances. The manager supports 24 live allocations per room. Width and depth are whole cells from 1 to 32. The rectangle must fit between −32 and 32 on X and Z. Specify both `x` and `z` when allocating at a fixed position, or omit both to choose free space near the centre. Fixed requests reject overlaps. Set `allowFallback: true` on allocation to use the nearest free position if the preferred cells are occupied, as Chat and Assistant do. Elevation sets the top of the shelf in quarter-cell steps from 0.25 to 12, defaulting to 1. The shelf `color` and optional trace `connector` use sRGB `#RRGGBB`. Set `connectTo` to another live instance address and `connector` to the desired tint. Set either to `null` to hide the trace. Traces follow placement changes and disappear when either instance closes. The optional `title` is metadata of up to 10 printable ASCII characters.

Use the [subgrid helper](../../packages/ipp/subgrid.ts) with a connected `IppHostClient` on this surface. Keep the handle in the application's live session and pass the current message context when changing it.

```ts
import { openSubgrid } from "@ipp/subgrid";

const area = await openSubgrid(ctx, host, String(ctx.options.manager), {
  width: 8,
  depth: 5,
  elevation: 1.25,
});
await area.configure(ctx, {
  title: "Panel",
  color: "#51dfd0",
  connectTo: other.address, // Another live allocation
  connector: "#ffcd67",
});
```

`area.address` is the AOS instance address. Author local IPP entities with `area.world.batch(commands)`. Local `[0, 0, 0]` maps to the minimum X and Z corner on top of the shelf. The [spatial attachment](grid/subgrid.jsx) shares the room camera and depth. A child can use the [glass components](grid/scene.jsx), supply its own meshes or attach canvas surfaces. Unmount your renderer and call `await area.close(ctx)` on release or actor stop. This closes the application's IPP session before requesting release.

The manager alone can ask the host's `/local/instances` service to register an instance. Each instance has its own AOS inbox, inspectable state and grant scoped to the requesting identity. It checks the AOS sender and forwards presentation changes under its own identity. The browser input controller can send `screen.reposition` with only `x` and `z` to an instance. This shares its mailbox and the manager's placement checks with owner changes. The manager selects the shelf by that identity. Release revokes the owner's control grant and unregisters the instance. The rectangle reserves layout space. IPP does not clip child geometry or isolate raw IPP access by world. Only bundle trusted rendering code. An interrupted application can leave allocations until the room closes.

## Browser connection

The native AOS server owns the HTML form, client files, sessions and the `/server/session` actor. The access code is random by default. For local automation, `AOS_APP_CODE` can set a 12–256 byte secret. The server omits the sign-in link when the operator supplies the code. The server issues a random HttpOnly, SameSite=Strict cookie valid for eight hours. Restarting it invalidates its login cookies. This is a loopback development deployment for one operator. Use an isolated local browser origin and trusted local services, since cookies for a hostname can also reach other ports. Public hosting, TLS termination and account enrollment are outside this demo. Each restart requires a fresh login.

The browser needs the cookie for both protected assets and the same-origin WebSocket upgrade. AOS then verifies peer key proofs and grants the client controller access to the build descriptor on the session actor. Optional grants enable the four voice controls and the [chat list, factories and conversation actors](#agent-chat). The browser sends the WebRTC offer over AOS and receives the answer on that link. Audio travels directly between the browser and the realtime provider. The browser forwards normalized volume levels to the assistant actor. Before starting IPP, the browser checks the selected world or standalone build against the server session. It checks optional packages before launch and repeats the checks every ten seconds. A closed link, rejected request or timeout tears down the surface and offers reconnection. There is no offline mode.

The AOS worker runs the Rust WASM router and owns the server link. The page brokers isolated actor workers and hands the canvas to the IPP WASM worker. Each private MessagePort carries binary authoring commands directly between an actor and IPP. The page handles sizing, pointer actions and presentation fences. Ordinary AOS messages carry control data. See the [world contract](../../docs/architecture/ipp-worlds.md) for the distinction between actors, worlds and outputs.

## Verify and measure

`npm run test:app` rebuilds and checks the real hosts, multiple native surfaces, browser sign-in, worker rendering, interactions, reconnect and loss of the server. It also checks a native window when `DISPLAY` is set. `npm run test:ipp` separately exercises the world actor lifecycle with the [existing IPP integration artifacts](../../scripts/js/fixtures/ipp/README.md).

Run `cargo test --locked -p aos-ipp-grid` for coordinate, port and mesh checks. The browser test in `npm run test:app` checks the status bar with no applications, the bare grid with the bar hidden, saved preferences, motion preferences, allocation at the origin, ownership, trace cleanup, actor launch and shutdown, camera gestures and in-place editing. A [test-only actor](../../scripts/js/ipp-world-fixture/index.ts) exercises glass rendering, scoped access, Shell contributions and traces between applications. The regular suite checks microphone denial and cancellation without contacting Codex. For a live check, run `AOS_TEST_VOICE_WAV=/path/to/greeting.wav npm run test:app` with a short, non-sensitive spoken request for a reply. This sends the supplied audio to Codex using the server subscription. It verifies nonzero levels in both directions, exclusion of a second tab and release of the browser tracks. Test the physical microphone and speakers on the target device separately.

The browser Performance timeline records `aos.connected` and `aos.first-frame` from authenticated page navigation. Later `screen.press` and `screen.layout` measures include queueing and end at IPP's completed-frame receipt. Their details separate actor call time from presentation time. The native launcher prints these times after the window acknowledges upload. Neither measurement establishes physical scanout.

After building, `npm run benchmark:ipp` uses a live Codex session with the local provider credentials. It starts a parent actor and a scoped Codex child, copies the drawing API and demo to a temporary writable workspace, and reads one edit request per line. Type `exit` to finish. Each successful turn compiles a fresh browser package, starts a local AOS server, signs in with Chromium and captures the resulting screen. This uses a fresh page per turn and retains the Codex thread. The scratch screen never replaces the demo. Check the printed `work/ipp-trial-*/run.json`, individual session reports, TypeScript snapshots and screenshots. Treat these local files as private.

`setupMs` is separate from each prompt. `acceptedMs` ends at the receipt. `agentMs` includes acceptance and ends at the transport receipt timestamp of the corresponding completion event. `compileMs` measures package compilation and writing the build. `launchToFrameMs` includes server startup, login and browser launch of the UI in an already running Chromium process. `promptToFrameMs` spans submission through observing the completed first IPP frame. A missing frame is a failed render even if the agent finished its edit.
