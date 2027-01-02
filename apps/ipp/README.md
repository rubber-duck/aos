# AOS with IPP output

The browser bundles [Chat](chat/index.ts), which opens on the [shared grid](grid/world.tsx) when the server offers chat providers. With `--project` it also has a [code editor](#code-editor). Agents build and launch other applications. Voice belongs to the Shell and has no application of its own. The [world manager](world/index.ts) gives each application its Area and draws floors, their lights and the messages between them. Each application renders its own content into an IPP world. A separate [standalone canvas](screen/screen.ts) provides a small editable colour sample for the native window launcher and screen benchmark.

## Build and launch

Follow the repository [build setup](../../docs/development/building.md) and install X11 and EGL/GLES on Linux. Set `IPP_ROOT` to an IPP checkout with compatible built products. It defaults to `../ipp`. The app imports the SDK sources and JavaScript from each corresponding product directory, along with these files.

- `target/browser-build/render/runtime.wasm` and its worker
- The built `@ipp/react` package and its React peer in the IPP checkout, including its GUI kit and Liquid Glass skin
- `target/gles-host/gles_host`
- `target/font-assets/noto-sans.ippf` and `licences/fonts/NotoSans-OFL.txt` for the standalone canvas
- `saira-text`, `saira-wide` and `jetbrains-mono` for Cyber Glass: each `.ippf` in `target/font-assets`, each `.ttf` in `target/font-sources` for the pages around the World, and `Saira-OFL.txt` and `JetBrainsMono-OFL.txt` in `licences/fonts`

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

While the Shell starts, both clients show the AOS mark. Each of its four parts lights up when a step has finished: connected, actors started, Shell attached, first frame drawn. [logo.mjs](web/logo.mjs) holds the geometry and timing. The mark is made of the World's tiles and stands on its [ground](web/ground.mjs), in the World's own home view without perspective. It is eight tiles wide, and each foot covers exactly two by two of them. The browser [draws it on a 2D canvas](web/loading.mjs) before anything else has loaded, turns the last part red if startup stops, and stands still with reduced motion. The native client [draws it with IPP](shell-native/loading.mjs). When the Shell is ready, the mark turns flat and flies to the top left in 1.5 seconds, where it stays as the icon of the app drawer. The ground stays where it is, because the World always opens in its home view. In the browser the mark flies over the Shell. IPP's window shows one view at a time, so the native Shell appears once it has landed. The build writes the flat `logo.svg` and `logo-name.svg` for the sign-in page and tab icon.

The Shell arrives with an empty grid. Applications enter once the mark has landed, one after the other. If the last session ended in another view, the camera flies there from the home view first. The first application already loads while the mark is on screen, but its request for a place in the World [waits](web/aos-worker.mjs). Each [arrival](grid/arrival.ts) has two parts. The floor builds up tile by tile, from its middle to both ends. The [panels fade in](grid/fade.tsx) when the floor is finished, and so do blocks and labels. Graph meshes keep their own material, so they grow up from the floor instead. The World Manager returns the time when the floor is finished as `builtAt` with the allocation, and `openArea` passes it on, so an application does nothing for this. With reduced motion nothing waits. The first picture already has every application. The layout is saved only after every saved application has had its turn, so closing the page early does not lose any.

The build emits `work/ipp-app`. Once built, both launchers use its local copies and require no running IPP service. Rebuild and restart after changing the screen. The native launcher needs Node and the system libraries used by the executables. The compiled actor is trusted application code.

## Persistent state

The default native build opens a [Turso database](../../crates/aos-native/TURSO.md) at `/local/databases/aos` with named `sql.get`, `sql.put` and `sql.delete` statements and a [Grafeo knowledge graph](../../docs/architecture/knowledge-graph.md) at `/local/graphs/knowledge` with the `shared` scope. They start even without Chat. Starting a service does not give a browser or agent permission to use it.

The web server uses `$XDG_STATE_HOME/aos/server`, falling back to `~/.local/state/aos/server`. The native window launcher uses `aos/native` under the same base. Pass `--state PATH` to `app-serve` or `app-host`, or set `AOS_STATE_DIR`, to select an exact directory. Keep it private (mode 0700 on Unix), outside the bundles and exported filesystems. Run one owner per directory. To try a separate workspace, select a new directory. Stop the owner before backing up the entire directory, including journals and pinned package builds.

After authentication the [Shell](web/shell-session.mjs) loads the last saved applications, active Area, grid positions, camera, bloom and status settings from the server. An empty layout stays empty. The first launch for a profile uses the URL fragment or server default. Later launches prefer the saved layout. The Shell binds built-in apps by name and requests the exact saved registry builds. Each actor creates its own fresh IPP connections and surfaces. The World Manager applies saved positions in allocation order and uses its normal nearest-free-cell fallback for collisions. Transient input, conversations, worker memory and ongoing operations are outside the layout.

A generated access code rotates while retaining the local operator profile in that directory. A configured `AOS_APP_CODE` or `AOS_APP_HISTORY_CODE` selects a profile specific to that credential and access level. Reuse the same configured code to recover it. The package catalog and general-purpose stores are server-wide. Separate private Turso files hold Shell layouts, Chat checkpoints and [Access Control policy](ACCESS.md). Layout saves are asynchronous and coalesce during motion. If another tab saves a newer revision or restoration is incomplete, the Shell pauses saving and shows a notification. Reload to use the latest saved layout.

## Browser world

With no saved layout, the [default session](http://127.0.0.1:8787/) frames Chat once when providers are available. The [empty world](http://127.0.0.1:8787/#world) opens just the grid and persistent Shell. A server with no chat bundle also starts here. Use `npm run app:web` for the voice-enabled configuration. The [browser launcher](web/apps.mjs) supports these shortcuts.

- **Agents** at the top left lists [your agents and their windows](#agents-and-waiting). **N** starts a new one. On a server without agents the button says **Windows**.
- **W** folds and unfolds what waits for you, at the top right.
- **A** opens [Access control](ACCESS.md). Requests that wait for you are under **Waiting**. Inside the panel, press **A** to approve or **D** to deny the selected pending request.
- **C** toggles [agent chat](#agent-chat). The **Chat** viewpoint frames its transcript. Use a chat-enabled server to send prompts.
- **⌘/Ctrl + .** stops what the agent does in the chat in front. **⌘/Ctrl + Enter** sends your message now instead of when the turn ends. Without text in the line it sends the first waiting message.
- **V** or **Enter** starts and stops a [voice conversation](web/voice-control.mjs) on a voice-enabled server. **M** mutes the microphone during one.
- **Home** restores the world view. **P** looks straight down. **1** through **9** jump to an Area in allocation order. Each jump leaves the camera free. Resizing refits a focused pane until you move the camera.

Drag the exposed top or rim of an Area's floor with the primary mouse button or one finger to move it. The floor follows the hand and settles on whole cells when it is let go. Press **P** for a top-down layout view. The window and its connections follow the Area at the same elevation. At another Area or the room boundary it stops and slides along, and letting go there leaves it at its last valid position. Moving an Area keeps the camera and active application in place. Click or tap to activate it.

Start on the bare grid to orbit by dragging, hold **Shift** and drag or use the right mouse button to pan, and scroll to zoom. App panes, Area controls and Shell widgets capture gestures over them. A drag that starts on a control stays with it until release or cancellation, even outside its bounds. On touchscreens drag with one finger to orbit and use two fingers to pan or pinch. Arrow keys pan and **+** and **−** zoom. The camera stays on the readable side of windows. App controls stay active during navigation except at near-vertical viewing angles.

On a voice-enabled server, select the microphone in the tray or press **V** or **Enter** to start a conversation and grant microphone access. The agent named in the message line is a [cube](../../docs/architecture/visual-language.md#the-agent-that-hears-you-is-a-cube) beside its floor. Your voice runs to it over the ground in white, and the reply comes back in gold. That agent [hears you](../../docs/architecture/media-voice.md#the-agent-that-hears-you). What you say arrives in its chat as your message with the note **spoken**, waits its turn like a typed one, and the voice tells you what came of it. Open another chat to talk to that agent. With no agent in the message line the voice works for itself, and the cube floats in the middle of the view. On a narrow screen the cube is beside the picture while you read a chat. Press **M** or the struck microphone to mute. Select the microphone again or press **Esc** to stop. Hiding the page or losing the server connection also stops browser audio. Working in an application does not. Stopping speech leaves any delegated text work running.

Voice requires a signed-in Codex CLI with realtime access on the Linux server, its required sandbox, a browser with Web Audio and WebRTC, and a network path from the browser to the realtime provider. The access code grants use of the server operator’s Codex account for this demo. Keep it private. One tab at a time can speak to the same sandboxed Codex actor. Its own text work is read-only with no project binding. To serve the app with voice disabled, launch `work/ipp-app/native/aos-native app-serve --bundle work/ipp-app/browser --port 8787` directly.

The [room](world/room.ts) binds its IPP camera directly to the presentation surface when the Shell has no content. Otherwise the [Shell canvas](web/overlay-canvas.mjs) composites that camera and the overlay into one IPP output. [React controls](grid/controls.tsx) instantiate [Rust-generated IPPM meshes](grid/src/lib.rs). A box starts at its minimum corner. Rust rounds X and Z to whole cells and stores Y in quarter-cell ticks. An edge port measures its offset from the smaller X or Z coordinate. A connection uses the same port descriptors at both ends and optional snapped waypoints, resolving each leg in X, Z, Y order. Actors can use the [vertical canvas](grid/windows.tsx) and the [resting glass](grid/rest-glass.ts).

The spatial apps and Shell share [Cyber Glass](grid/cyber-glass.tsx), set in Saira and JetBrains Mono. [What each face is for](../../docs/architecture/visual-language.md#letters-say-whose-word-it-is) is in the visual language. Its [theme](grid/cyber-theme.ts) covers IPP's own controls and the rectangles that apps draw. It keeps the sizes of IPP's Cybertron skin and builds everything from the tiles of the floor. Corners are square. A window is a plain dark surface in a single border, so the grid stays on the floor and text stays easy to read. A button is a block of glass with a front face, a field is a well, and progress is a row of the same cells that a floor has. The main button has a stronger rim. What each light means is in the [visual language](../../docs/architecture/visual-language.md): white is yours, gold is an agent, blue waits for you and nothing else does, red failed and green went well. The [palette and plates](web/cyber-glass.mjs) supply sRGB colors to the browser, the Access control page and actors. Use `ippGrid.palette` for chrome colors and `ippGrid.ink` for linear IPP paint. Both have the colors of the plain look, and in neon the renderer shows the counterpart of each. Actor decorations can override the default tint. The [sign-in page](web/login.css) follows the same look in plain CSS. The standalone benchmark keeps its own.

In a browser the World starts in its neon look: [tubes, holograms and wet ground](grid/neon.ts). With keyboard focus in the World, **B** switches between neon and the plain look without moving the camera. Panels, the Shell and Access control [change with it](grid/look.ts). The button at the top right opens a [panel](web/light-panel.mjs) for [all of the light](../../docs/architecture/visual-language.md#the-light-is-yours-to-set): **L** switches the beacon, which leaves only what works, waits or failed, and two dials set how bright the room is and how much it glows. While the panel is open, the arrow keys move the dials. The colors of the glass are one of several [schemes](web/schemes.mjs), and choosing another one opens the page again. `usual` there is the one that everybody gets. This browser [remembers](web/light.mjs) all of it. In the address, `?scheme=purple` asks for a scheme, `?fx=day` starts in the plain look and [`?fx=off`](http://127.0.0.1:8787/?fx=off#chat) also leaves out bloom, for graphics cards that are slow. The native window always uses the plain look. The World Manager applies the [theme gain](web/cyber-glass.mjs) through IPP's camera. The camera reflection passes run only in the neon look. IPP resolves multisampled edges where supported before applying bloom, then composites the Shell.

Use [`@ipp/window`](../../packages/ipp/window.ts) for a single page header or a stack with per-window status, a sidebar and optional context. The helper returns the available body rectangle and produces hit regions. The [browser renderer](grid/windows.tsx) uses the IPP React kit's `windowStackLayout`, `WindowStack`, `WindowHeader` and `WindowSidebar`. Each mounted window has a flat child canvas. Its projected bounds occlude the planes behind it. The renderer publishes the visible headers and the front body's controls to the manager. Windows, the Shell and Access control share [one set of icons](web/icons.mjs). They are [bent like the tubes of a neon sign](../../docs/architecture/visual-language.md#the-icons), with a little gas inside closed shapes. The same drawing becomes a font for IPP and an SVG for a page, so no icon file is built or served. To add an icon, add its drawing there. It is then available as the finish `<name>Icon`.

In a window layout, give a rectangle a `finish` such as `page`, `key`, `selected`, `primary` or `field`. The same theme paints the Shell, including its opaque dialog backing. A `row` groups data on a dark tile and `current` marks the chosen one. `strong` is for a row that has something to say, such as a problem, and `attention` and `flag` only for what waits for the user. Text on any of them is `ink.text`. Add `press` to say what became of a press: `held`, `done`, `failed` or `unknown`. A held control can show steps with the values of `cells`. That is the finish for progress, with `done`, `total`, `running`, `failed` and `claimed`. A `total` of 1 is a share. `mark` shows the `state` of an agent in the same shapes, calmer once the user has `seen` a failure, and one part with the finish `focus` says which rectangle has the focus and, in `of`, which thing that is. Give a part a `key` if it stands for a thing whose place in the list can change. Use `tip` for a short note. A finish must not share its name with one of IPP's kit themes, because it would replace that theme. The renderer refuses to start if it does. Use `column`, `highlight` and `emptyColumn` to distinguish values, emphasis and zero totals on a chart. Each is a [stack of lamps](../../docs/architecture/visual-language.md#amounts-are-lamps). Make the rectangle as high as the scale and give it a `value` from 0 to 1, and it is a meter that shows its unlit lamps and moves. Without one it ends at its value. The [planar paint](grid/cyber-paint.ts) draws the tiles, their fronts and their light from a kind and three values per part, so IPP animates them between states. It never samples the scene behind a control. Paint is separate from the actor's hit regions and adds no pointer targets.

Every rectangle of a control is drawn by [one ground](grid/ground.tsx), whether it is in a window, in Chat, on a Stage or in the Shell. It [moves](grid/motion.tsx) on IPP's clock, so a busy actor cannot stall it. A control rises under the pointer and sinks when pressed, and with a `press` it stays there until the result is known. Its front does that. The rectangle, its sides and its text stay where they are: nothing flat tilts or shifts. The Shell does this for its own controls. An application takes part by setting `touch: true` on its surface and passing each `app.touch` on to `pane.touch`. These messages carry only the latest position, draw no page again and never press anything. Overlay parts that share a `group` such as `menu:apps` or `dialog` open and close together, from the height that `from` names on one of them: the control that asked for them. A window fades in its content when the layout's `page` name changes. Drive light and progress through a paint's values: a spring on a layout redraws the whole canvas for every picture. IPP adds what a spring contributes to a row of paint values, so never write that row again while the part lives. With reduced motion everything changes at once. The sign-in page and Access control follow the same rules in CSS. To see all controls in all states, or to test them, open a [flat bench](../../scripts/js/flat-bench.mjs).

[Something that opens inside a page](grid/unfold.tsx), such as the tool calls of a reply, pushes the rest aside and comes into view as one movement. Lay out the page as it ends up and describe the gap in the layout's `flow`: the visible range from `top` to `end`, and for each of its `folds` an `id`, whether it is `open`, and its `y` and `height`. The `id` is the action that opens and closes it. Give every part that belongs to this page `flow: true`, and give the arrow `turns` with the same `id`. The renderer compares the two layouts, holds the new one where the last one was and lets go. Closing plays the same way back, and a second press turns it around where it is. Keep the layout's `page` name the same, because a new name fades in a new page. The motion is a clip with the curve of a spring. IPP's springs drive only a canvas part's position, and one property that they cannot drive makes IPP refuse the whole animation.

The floor of an Area is made of opaque, depth-writing [tiles](grid/tiles.ts), one per cell, with a [line](grid/focus-line.tsx) around the one with the focus. The tiles stay apart and breathe with the ground, only in their light. Only those in the front row can stand up, so whatever stands on the floor stays clear of them, and a window hovers a quarter cell above. The one with the focus stands a little higher with everything on it. Tiles are solid: however an Area is dragged, they never enter each other or the ground. The motion itself guarantees that, so nothing looks for collisions while it runs. Drag an Area by its rim and its floor rises while its tiles loosen. It [glides](grid/carry.tsx) from cell to cell on IPP's springs with everything on it, the front ahead and the last tiles trailing. When you let go, the tiles lock in from the edge. With reduced motion the tiles lie still and an Area goes straight to its cell. A separate translucent mesh carries light under the floor. It reaches the supporting plane without drawing a border on it. The `below` prop defaults to ground level. Stacked plates use the top of the previous layer. A floor resting directly on its support has no gap to fill.

An optional axis on a [spatial chart](grid/scene.tsx) puts all tick labels on one angled IPP canvas. Window and column light spills onto horizontal grid planes. The materials shade this contact light locally.

The [ground](web/ground.mjs) is made of flat tiles as large as those of a floor, with the same gap, and each lies exactly below the cell it belongs to. They lie still, so their gaps run straight into those of the floor, and the edges of a raised floor's tiles run on down to the corners of the tiles below. It stays darker than any floor. At rest only a slow swell goes through it: its tiles brighten and dim a little in wide patches, and the floors breathe with them. Nothing travels on the ground unless [something happened](../../docs/architecture/visual-language.md). Tiles too small to tell apart melt into an even face. When the connection to the server is lost, or with reduced motion, the ground lies still.

Under a raised floor the edges of its outer tiles run on down as thin lines, each to the corner of the tile of the ground below it. The lines grow down when the floor opens and are still after that.

Lines and messages between floors run [over the ground](grid/ways.ts) and up the edges of the floors at both ends. An [owner's line](grid/owner-lines.tsx) shows only while one of its two floors has the focus or the pointer. The renderer runs all of it on its own clock.

The [camera](grid/camera.ts) and its pointer targets use the same orthographic projection. IPP animates focus and preset changes unless reduced motion is enabled. [Pointer gestures](web/navigation.mjs) update the camera directly through the world manager. The camera output stays attached during editing. Use [the standalone canvas](http://127.0.0.1:8787/#screen) for a standalone session. The agent benchmark uses that route to keep measuring the edited screen.

## What an assistant sees

The Shell can describe the screen as text and highlight anything on it. The [semantic view](../../docs/architecture/semantic-view.md) explains the design, the permissions and what is still missing.

- Applications describe their own elements with the [semantic vocabulary](../../packages/semantic-vocabulary/README.md). The [text view](web/screen-view.mjs) adds what is off screen, what you point at and a number for each element.
- The [screen service](web/screen-service.mjs) at `/local/shell` in the browser answers `shell.read`, `shell.focus` and `shell.reveal`. Chat agents send the same messages to `/local/shell` on the server, which passes them to the browser that sent the prompt.
- Chat can send `shell.screen {}` to the server Shell to request a protected picture. This requires an IPP build with `presentation.captureProtected` in both the generated client and Host. The image includes other visible applications and conversations. Chat marks its draft editors sensitive. Set `sensitive: true` on a Shell input widget for a private field. IPP masks the field in protected screenshots only. Keep sensitive content out of labels, custom drawings and other visible text.
- Each action needs its own role. Approve `screen-reader`, `screen-highlighter`, `screen-camera` or `screen-capture` in [Access control](ACCESS.md).
- Press **Esc** to remove a highlight.
- The eye in the top bar names every assistant that reads your screen, and small gold marks show what it was given.
- An assistant with the `stage-presenter` role can present things to you and hear what you do with them on a [Stage](#stages).
- The voice assistant can use all of this on the screen where you started talking, with the same approvals.

Use [`@ipp/graph`](../../packages/ipp-graph/README.md) to put 3D graphs in an application, from data or from Mermaid text with layout annotations. The World [builds](grid/diagram.tsx) them from the [matter and light](../../docs/architecture/visual-language.md) of its floors, with [parts](grid/diagram-parts.ts) that come, stay and go by name. The [bench](../../scripts/js/diagram-bench.mjs) draws graphs with nothing else of AOS around them. The Shell [projects](web/projection.mjs) the volumes an application supplies and [intersects](web/navigation.mjs) the camera ray with the shapes to find the nearest node.

## Agent chat

After building, run `npm run app:chat` and open the printed sign-in link. Tunnel port 8787 for another device. This starts the server with `--chat-bundle work/ipp-app/native`. The flag is optional and can also be combined with `--voice-bundle`. With no chat bundle, the session grants no chat actions. Keep the access code private. Sending a prompt can use the operator’s signed-in provider account and quota.

Open **Chats → New chat**. Choose a provider, its model and reasoning effort, then select **Start chat**. The provider and model rows open their respective lists. Reasoning levels appear together when they fit, with a scrolling picker for longer lists. Only the settings offered by that provider are selectable. Codex, Claude, Antigravity and Muse keep the conversation across messages by default. **New chat** opens an independent child actor even when you select the same provider again.

For Codex, **New chat** shows the installed CLI version, masked ChatGPT email and plan when available. It loads the visible models and each model's supported reasoning efforts from the server's signed-in Codex installation. The first selection uses Codex's defaults. Switching models selects that model's default effort. **Refresh** fetches new settings and keeps a still-valid selection. If discovery fails, check the CLI and sign-in on the server, then refresh or choose another provider. Existing conversations keep their settings.

Antigravity and Muse also list their models from the installed tools. They start on **Default**, which leaves the choice to the tool. Antigravity names every effort as a model of its own, so [AOS splits](../../packages/agy/model.ts) the name into a model and its efforts and joins them again when a chat starts. If a list cannot be loaded, **Default** still works and **Refresh models** tries again.

### Inspect AOS and IPP from Chat

On Linux, explicitly enable read-only project inspection on a trusted Chat installation. The regular Chat command leaves it disabled. Use two separate trusted checkouts, the [Studio language prerequisites](../../scripts/self-dev/README.md#additional-browser-prerequisites), installed AOS Node dependencies and a recent `npm run build:app`. The server runs the [reader](../../scripts/self-dev/chat.mjs) and its imports from the selected AOS checkout as the operator. Keep that checkout trusted while the server runs.

```sh
work/ipp-app/native/aos-native app-serve --bundle work/ipp-app/browser \
  --chat-bundle work/ipp-app/native --port 8789 --state work/inspection-state \
  --development "$PWD" --ipp-root "${IPP_ROOT:-../ipp}"
```

Open the printed sign-in link on loopback. Ask a new Chat conversation to compare the running revisions with the checkouts and trace how AOS displays a window through IPP. In [Access Control](ACCESS.md#try-a-request-from-a-server-agent), review the requesting conversation under **Server** and approve only the projects it needs. Each approval allows repeated reads of the corresponding configured project, including local changes. Content can enter the conversation, reach the signed-in provider and remain in its history. Review the trees for sensitive source before enabling this feature. Withdrawal stops future access and cannot recall previously delivered content.

The server-side conversation can discover `/local/development`. Request `aos-reader` for `development.aos` or `ipp-reader` for `development.ipp`. Each action takes an object with an `op`. A successful dispatch produces a separate `development.result` reply. Check it for an error before using the data.

| Operation | Arguments and result |
| --- | --- |
| `info` | Compare `checkoutRevision` and `dirty` with `servedSource`, `servedRevision` and `servedModified`. AOS records its checkout at packaging. Older bundles can identify only the bundled `@ipp` package. IPP identifies the browser renderer. Unknown values are null. |
| `list`, `search` | Optional project-relative `path`. List a directory or give a `query` to filter descendant paths. Search requires a literal, case-sensitive `query` and returns matching lines. |
| `read` | Read `path` as UTF-8. File responses include the SHA-256 `revision`. Pass it back to detect stale reads. |
| `outline`, `diagnostics` | Read the symbols or language diagnostics for `path`. Rust build scripts and procedural macros are disabled. Diagnostics can be incomplete. |
| `inspect`, `definition`, `references` | Provide `path`, one-based `line` and one-based UTF-16 `column`. Inspect returns the declaration at that position. Navigation returns project locations. |

For paged replies, pass `nextOffset` as `offset` until null. The units are UTF-8 bytes for source and records for lists. The [source filter](../../scripts/self-dev/language/files.mjs) covers selected Rust, TypeScript, JavaScript, shader, manifest and documentation files. Language queries use Studio's read-only mirrors. The reader provides no shell, edits, raw language-server protocol or release controls.

`npm run test:app` exercises both grants with a fixture and real language servers. `npm run test:development:live` explicitly uses a signed-in Codex CLI, consumes provider quota and submits two Rust declarations from the configured checkouts. It starts a disposable server, approves only the two reader requests and checks the returned file hashes after a single Chat prompt.

### Provider history

Provider history belongs to the account running the server. To enable it, set a private `AOS_APP_HISTORY_CODE` of 24–256 bytes distinct from `AOS_APP_CODE` before starting the Chat server. Use that code at sign-in. Anyone with it can read saved prompts and replies and continue eligible originals. Keep it separate from the regular sign-in link. A normal login can only open its own live AOS chats. The server needs Node with the built-in SQLite and Zstandard modules.

Open **Chats → Provider history** using the history icon in the Chats header or the labeled action on the empty screen. Choose a provider and search by title, workspace name, model or session ID. Results are ordered by recent activity and paged in groups of 24. Choose a session and a destination, then check the model and effort. Reopening the same source and destination under this login reuses the AOS actor and its current settings.

- **Continue in AOS** creates a separate chat. It loads up to 128 recent public messages (192 KiB total, 8,000 characters per message). The first prompt includes up to 32 KiB of the most recent messages as quoted context. Prior tool state, credentials and hidden reasoning are excluded. This copy lasts for the normal lifetime of the AOS chat. Antigravity can have just a preview in its index. Antigravity and Muse support copies only.
- **Use original → Continue original** is available for eligible unarchived, uncompressed Codex and Claude logs up to 256 MiB. Close other writers first. Opening does not write a turn. Sending resumes a private working copy in the provider sandbox. The server checks its lock, file identity, contents and completed append before adding new records to the original. These checks cannot guarantee exclusion of an external writer that ignores locks. If a turn fails or conflicts, inspect the original before retrying. Delete the linked AOS chat to release its claim. Deleting the chat leaves the CLI log in place.

The [reader](provider-history.mjs) uses the server's Codex state and rollout files, Claude project logs, Antigravity conversation summary and search database, and Muse session index and logs. These are provider-specific local formats. Unavailable, damaged or incompatible histories may be missing or incomplete. The [factory](../../crates/aos-native/src/app_chat/directory.rs) exposes `chat.library` and `chat.resume` to history-enabled controllers. The latter requires a catalog ID, a mode (`copy` or `original`), a model and an effort. A linked original also requires its exact source ID as `writeTo` on each `chat.send`.

### AOS conversations

The stack is a working set of open views. New replies update their status in place. The history icon opens the stack picker. **Move to first** reorders the current view. The rail’s **×** closes the current view while its session keeps running. Reopen it from **Chats**. **Ctrl/Cmd + K** opens the keyboard picker. Search by title, provider, model or ID. Enter opens a unique match. With an empty search field, use the arrows and Enter to select a result. The title and status remain visible at every exposed depth. Scroll or drag the headers to browse more sessions without changing the front window. Select a rear header to bring that session forward. Desktop shows up to two rear headers and phones show one. Switching sessions preserves drafts and transcript positions and leaves the camera alone.

In the stack picker, choose **Show beside** for a second conversation or a fenced block of code or diff from an assistant reply. On desktop this needs nine free cells to the right of the Area. Choose **Views → Compare** to frame the pair. The original conversation keeps the composer. The second pane is read-only and has its own scrolling. Code is a snapshot. On narrow screens the comparison takes the full width and hides text entry. Choose **Switch to chat** to return to the original draft. **Return to stack** closes the comparison and restores the previous stack position. Stack membership and drafts live for the lifetime of the open Chat application.

Type in the composer below the window. **Enter** or the arrow sends the draft. **Shift + Enter** adds a line. The paperclip reads a local UTF-8 text file into the editable draft, including its name. The combined draft must fit the prompt limit. The text goes to the agent only when you send it. **Esc** returns keyboard control to the room. Selecting **Views → Chat** moves the camera once. Scroll using the thumb, track, wheel or by dragging the text. When scrolled up, a down arrow overlays the transcript. Select it or scroll to the bottom to follow new replies. The Shell keeps drafts separately by chat while the window is open.

Chat keeps prompts literal and renders [Markdown](chat/markdown.ts) in agent replies. Supported formatting includes headings, bold, italics, strikethrough, lists, quotes, inline and fenced code, and tables with column alignment. Links show their destinations as text. The renderer does not execute HTML or fetch images. The [transcript](chat/transcript.ts) caches wrapped rows per message and paints only the visible rows. Select the provider and model below the title to expand the session address and reasoning effort. Hover over a message or tap it to reveal its local time inline beside the speaker. Moving away or tapping again hides it without shifting the transcript. The server records when it accepted a prompt and when it observed each reply or streaming update.

[Tool activity](chat/tool-log.ts) reads as plain sentences, such as “Asked Packages to publish a package”. A turn shows the step that matters most and how many there were. Press it to see all of them. The same step again counts up on one line, and a run of files or skills shares one. While the agent works, the last line of the conversation says what it does right now. A step that failed says why, if the reason is one of a few that are safe to show. Time shows from one second on.

The agent [words each step itself](../../packages/agent-runtime/steps.ts) from a short list of fields per tool: the actor and what the message is for, a skill, a role, a file inside the project, or the name of a program. The [server](../../crates/aos-native/src/app_chat/tools.rs) checks these words again and keeps up to 32 steps of a turn, those that failed and the latest ones. Arguments, results and correlation IDs never leave it. What a message is for comes from the actor that receives it. So this text is untrusted, stays on one short line and is never read as Markdown. An agent that sends no words shows the name of the tool. A step without an outcome becomes unknown when the turn ends. Steps remain available during the live session.

### Stop, wait and send now

While an agent works, the input line has a **Stop** control beside **Send**. Stop ends this one turn. The conversation goes on, the part of the reply that was there stays, and the turn says **Stopped by you**. Stopping does not undo anything the agent has already done, and work it gave to another actor goes on there. The [agent framework](../../packages/agent-runtime/README.md#stop-a-turn) describes what happens with each provider. An older agent that cannot stop a turn gets no Stop control.

A message that you send while the agent works waits in a [queue on the server](../../crates/aos-native/src/app_chat/queue.rs). Every screen of the login sees the same one, below the conversation. Each message can be edited, removed or sent now. **Send now** stops the turn and delivers this message next. The others follow in their order.

- Any number of messages can wait. What you do on a [Stage](#stages) waits here too, and things you do there in a row become one message.
- When a turn ends well, the next message goes out. After a stop, a failed turn or a server restart, what waits is kept until you press **Continue** or **Send now**. A new message still goes out at once.
- A message that is open for editing keeps its place, and the ones behind it wait for it. Closing the screen gives it back unchanged.
- In a conversation that writes to a provider’s original file, each message needs your confirmation, so none goes out by itself. **Send now** confirms it.
- The server saves a message before it says that it waits. It notes that a message is on its way before it gives it to the agent. If the server ends in that moment, the message comes back marked **May have been sent**, and only you can send it again. The app gives each message a key, so asking again after a lost answer does not add it twice.

The desktop rail moves into the header on phones. The back arrow opens **Chats**, the history icon lists stack members and code and the pencil starts a new chat. You can switch between multiple sessions with the same provider. Each row uses the first prompt as its title. **Refresh** reloads the list. Select **x** and confirm **Delete** to end a conversation. The live view holds up to 128 recent messages. Deleting a chat removes its metadata and private provider directory. An explicitly linked external journal and queued dialogue have separate lifetimes. The server allows 24 conversations per workspace and 48 live conversations overall.

Sign back in to the same server state directory with the same operator profile to restore your stack. Several screens of one login can each show their own, and the last one that changed is what comes back. The [Chat actor](chat/model.ts) checkpoints open views, order, selection, comparison, scroll positions and unread flags. Closed views stay in **Chats**. Unsent drafts stay local to the live app. A simultaneous independent login gets a separate chat workspace. An HttpOnly cookie selects the workspace of a client, so [it finds its conversations again](../../docs/architecture/shell.md#when-something-breaks). Keep that cookie to recover a secondary workspace.

[Server recovery](../../crates/aos-native/src/app_chat/checkpoint.rs) recreates the same conversation addresses with fresh actors. Each provider owns its session under `providers/room-<workspace>-<id>/` in the private server state directory. AOS saves the native session ID, model settings and turn status. The server reads visible history from the provider and resumes the same ID on the next send. Missing native data blocks continuation. Older ephemeral chats stay readable without a native session. Only explicit copies import quoted context. An explicitly continued original must pass the provider history check again and match the saved journal digest. A changed or unavailable original stays blocked for writing. Running processes and streams end with the server. An unconfirmed turn is marked interrupted and is never automatically submitted again. Waiting messages are kept and wait for you. Stopping an actor cannot undo external effects of an accepted request.

The [dreaming queue](../../crates/aos-native/src/app_chat/dreams.rs) lives at `dreams/<workspace>/pending/` inside the same private state directory. Each published JSON file contains a chat ID, turn key, timestamp, role, text and truncation flag. Accepted user messages and confirmed assistant replies enter separately. The agent’s internal completion envelope keeps up to 8,000 UTF-16 code units inline. For a longer answer, the server verifies and consumes a finite text stream tied to the same agent and review before queuing the complete reply. A failed transfer never queues the preview. The native text stream limit is 2 MiB. An interrupted turn may have only a user record. Tool calls, edits, intermediate output and imported history are excluded. Protect this directory as sensitive conversation data. A future single consumer per workspace can read `*.json` in filename order, deduplicate by filename and unlink each file after processing. There is no automatic expiration or graph processing yet.

The [operator catalog](chat.json) binds a provider ID to a native package, its process profiles, label and context policy. Set `"persistent": false` on an entry to restart the provider process between messages while resuming its native session. It either enables discovery or declares static model and effort values. The [Chat actor](chat/session.ts) resolves providers relative to its server mount and owns discovery, subscriptions, history paging and sends. With the default alias, `/server/session` handles `chat.list`, and `/server/codex` accepts `chat.options` and `chat.create` with `model` and `effort`. The [factory](../../crates/aos-native/src/app_chat/directory.rs) returns an AOS conversation ID. Chat sends `chat.subscribe`, `chat.unsubscribe`, `chat.history`, `chat.send`, `chat.stop`, `chat.queue.*` and `chat.delete` to `/server/codex/<id>` through a [scoped adapter](web/services.mjs). Connections authenticated under the same login receive scoped grants for these actors. No other login can use them. Each conversation runs one turn at a time. The server pages public history by encoded size. A single long reply can span multiple pages. `next` gives the UTF-8 byte offset for the next chunk of the same message. For a new chat the provider thread ID stays internal to the agent. Imported chats also identify their saved source and destination mode.

Creating a chat allocates the actor. Opening, importing or creating a chat all lead to the same `chat.subscribe` call. The [conversation feed](../../crates/aos-native/src/app_chat/feed.rs) sends a snapshot and cursor on first attachment. With a retained `after` cursor it sends the missing updates and continues live. A new actor incarnation or a cursor outside the last 512 updates starts a fresh snapshot. Each browser acknowledges its own deliveries independently. The application service binds subscriptions to the calling app instance and relays `app.event` only from the authenticated server session to the pinned build. Closing the viewer detaches the subscription. The native actor keeps processing the turn. The compatibility `chat.poll` snapshot remains available to authenticated controllers outside the Chat UI.

The authenticated [provider factory](../../crates/aos-native/src/app_chat/options.rs) handles `chat.options` and validates the model and effort together on `chat.create`. Its in-memory cache lasts five minutes for successful queries and ten seconds for failures. Pass `{"refresh":true}` to bypass it. Codex uses a [short-lived catalog actor](../../packages/codex/catalog.ts) on the same sandbox profile as the agent. It reads `initialize`, `account/read` and paginated `model/list` responses without starting a thread. Email masking happens before the result crosses the actor boundary. The session descriptor contains no account details. The chat actor rechecks availability when it opens the provider thread.

Both web hosts use `/local` for themselves. The browser mounts the server as `/server`, and the server mounts tabs as `/browser`, `/browser-2` and so on. The browser's local registry at `/local/_registry` includes the tab's `/apps` and `/world` actors. The remote `/server/_registry` returns the providers and conversations visible to the authenticated controller with browser-relative addresses. The pinned Chat application can request registry lists and descriptions through the same scoped adapter it uses for conversations. A different login cannot enumerate or open those conversations.

The [native adapter](../../crates/aos-native/src/app_chat.rs) installs the chat protocol on the provider actor itself when the user creates a chat. Its server address is `/local/<provider>/<id>`. The CLI starts on the first prompt. The actor has scoped backend grants for its configured process profiles, streams and response mailbox. The model sees [chat tools](../../packages/agent-runtime/chat.ts) for discovery, permission checks and exact actor messages. The default package grant allows `packages.list`. Publication, package launch, other conversations, raw process calls and browser administration are outside that grant.

The server's actor directory at `/local/_registry` lists live actors. The native Chat bundle seeds each new `/local/_packages` registry with compiler-checked `@aos`, `@ipp` and the matching browser `@ipp/sdk`. The private server registry keeps publications and pinned builds across restarts. When a newer bundle has package versions that this registry lacks, the server [adds them](../../crates/aos-native/src/packages.rs) as it starts. A version that is already there never changes, so give a changed package a new version. The one exception is `@ipp/sdk`, which works only with the IPP build it was generated from: a bundle replaces the saved source, and versions that no longer check with it keep their last build. The client also [runs every application](web/renderer-sdk.mjs) with the SDK of its own renderer, so saved builds and open windows still draw after an IPP update. The launcher loads pinned provider builds directly. The native bundle includes the compiler for publications authorized by server policy. An actor can check `allowedActions` with `aos_describe` and use `aos_send` for a permitted operation even when the CLI filesystem is read-only. In [Access control](ACCESS.md), choose `/local` for this tab or `/server` for the login’s server agents. A chat agent can request the built-in `registry-publisher` role. Approval allows repeated publication to the shared package registry. Revocation stops future calls through the grant and leaves existing publications intact.

Use `$aos-build-actor` or `$aos-build-application` in a Chat prompt to load the relevant [authoring guide](../../packages/agent-runtime/README.md#agent-skills). Each includes a manifest and complete starter source available to the provider without a checkout. A successful publication verifies compilation. Launching a native actor requires separate administrator authority. [Access control](ACCESS.md#run-a-published-browser-actor) can grant the separate `registry-launcher` role for `packages.launch` on the server’s `/local/_packages`. Send `{name:"@demo/tally-panel",version:"1.0.0"}` after publication. Only an exact version and a browser root export are accepted. The response includes `browserAddress` (local to that tab), actor `id`, pinned `build` and `status` of `started` or `running`. The same live build is reused in that tab. A new compatible dependency can produce a new build on the next launch. The tab allows up to 16 live registry builds. Each transfer is limited to 16 MiB.

A registry actor starts with `ctx.options.access` and permission to request its own roles. Manager and Shell addresses and resource references are discovery information. Request `allocate-world` and optionally `shell-application` during startup and return without blocking for review. Handle `access.changed` by checking live permissions, connecting to the supplied IPP port once available and opening an Area. Reply even when no permission changed. The host sends `app.layout` to window actors after world access. The [Tally window](../../.agents/skills/aos-build-application/assets/pane/index.ts) and [Beacon](../../.agents/skills/aos-build-application/assets/index.ts) demonstrate both flows. Preconfigured applications continue to use the [application bundle](#areas).

The supplied agents use the required provider sandbox with no project binding. They need installed, compatible CLIs and an existing subscription sign-in. The browser cannot supply an executable, profile, workspace or arbitrary provider message type. The adapter sends `review {prompt}` (up to 8192 characters), returns the `review-accepted` request ID and checks both the originating actor identity and request ID on `review-complete`. The actor pushes public output as it arrives. The confirmed answer extends a matching draft or replaces it when the two differ. The conversation keeps collecting the outcome if the viewer disconnects. A transparent native text field sits in the active IPP Shell slot for input methods, selection and paste.

Run `npm run test:app` for the browser scenarios. Chat tests use a server started with `--chat-fixture` from the repository root. This selects offline CLI fixtures while exercising the same AOS agents, WebSocket link, browser workers, IPP surface and Shell controls.

## Code editor

You and your agents read, review and edit one project in the [code editor](../../docs/architecture/code-editor.md). Name the folder when starting a server with Chat:

```sh
npm run app:chat -- --project /path/to/project
```

Then open [the editor](http://127.0.0.1:8787/#editor), which frames it once. In a World that is open already, **E** opens and closes it, and the number of its floor goes there. Git and the TypeScript language server run in the folder with your rights, and a project can bring its own TypeScript. **Only open projects that you trust.**

**The World shows the code, and a panel at the left edge of the flat Shell leads through it.** It has the files with their functions, the review, problems, what was found, and history. Its button beside **Agents** has the name of the project and closes it, as does **⌘/Ctrl + B**. On a screen below 1000 pixels it lies over the code until you choose something. **⌘/Ctrl + .** leaves only the text, with one line above it that names the file and says what is wrong or changed in it. The same keys or a press on that line bring the rest back.

| To | Do this |
| --- | --- |
| Go somewhere | Press **⌘/Ctrl + K** and type a file name, `file:line`, `:line`, `@symbol` or `/text`. **Enter** goes there and on to typing |
| Follow code | **F12** or **⌘/Ctrl** and a click for the definition, **Shift + F12** for everything that uses it, **⌘/Ctrl + F12** for implementations, **Alt + F12** for its type, **⌘/Ctrl + I** for what it is |
| Come back | **⌘/Ctrl + [** and **]** |
| Fold code | Press the arrow beside a line, or **⌘/Ctrl + Shift + [** for the block around the caret, and again for the next one around that. **⌘/Ctrl + Shift + ]** opens it. **⌘/Ctrl + Shift + −** and **=** fold and open everything, as does the button above the text. In a browser on a Mac, use **⌥** instead of **Shift** |
| See errors | They stand behind their line while you type. **F8** goes to the next one |
| See what changed | **Changes** compares the text with the last commit, or with another git revision that you name |
| Say something | Write in the line at the bottom. It belongs to the line of the caret, or to what you selected. An agent that follows the review gets it |
| Leave the text | **Esc**, which gives the keys back to the World |

**To review with an agent**, open a chat and ask it to look at the code editor with you. It finds `/local/editor` and asks for a role. Approve `editor-reader` to let it see the project and what you look at, `editor-reviewer` to let it point, comment and propose, and `editor-writer` only if it should change files itself. With `screen-reader` and `screen-highlighter` it can also put its frame around lines on your screen.

What an agent proposes waits under **Review** until you accept or reject it, all of it or one change. If an agent wants to show you something while you type, a bar above the text offers it and your view stays where it is.

**To go through code in pieces**, press **Connected** at the bottom of that panel. This is a [prototype for review](../../docs/architecture/code-surface.md). Each function has a panel that fits it, and arrows lead from calls to what they call. **File** brings the single text back.

| To | Do this |
| --- | --- |
| Open a section | Choose a file, a result or a `@symbol`. The mark before a file in the list unfolds its functions. The arrow at the right end of a line opens what that line calls, and **Callers** lists who uses this one |
| Go along the calls | At the bottom of the list, **Used by** has what leads to the section you are in, and **Uses** what it calls. A press goes there, or opens it beside this one |
| Find it on the screen | Hold the pointer over a row, and its section lights up |
| Read a flow | **Next** marks a section as read and goes on. **Lay them out** makes a flow of all changes since the last commit, and an agent can lay one out that you ask for |
| See all of them | The button **Show all sections as an overview**. A press on a card goes there |
| Move the group | Turn the wheel between the panels, or drag there. It also moves by itself, just far enough to show where you are |
| Compare | **Changes** on a section. It turns into its text as soon as you write in it |

The [window](editor/index.ts) keeps only what belongs to one screen. [model.ts](editor/model.ts) follows the session, [buffer.ts](editor/buffer.ts) holds a text with the letters that are still on their way, and [code.ts](editor/code.ts) draws the text. For the sections, [board.ts](editor/board.ts) says where they are on this screen, [section.ts](editor/section.ts) draws one, and [arrows.ts](editor/arrows.ts) finds the way of each arrow. [navigator.ts](editor/navigator.ts) fills the panel of the Shell with the lines of [files.ts](editor/files.ts) and [review.ts](editor/review.ts), and [icons.ts](editor/icons.ts) chooses the icon of a name.

## Activation and Shell

Press **A** with focus in the room or choose **Access control** at the end of the list of agents to open [Access control](ACCESS.md). Review the requesting actor’s explanation alongside the host’s live role definition. Choose the current tab’s browser host or, when Chat is enabled, the server for the signed-in login.

Select an Area, a control in an application or a window in the list of agents to activate it. The World Manager brightens the rim of its floor. Click empty space to clear the selection. Switching applications keeps the camera in place. Choose a destination under **Views** to fly there once. You can still orbit, pan and zoom.

- Chat offers **Chat** and **Area** views. Use **New chat** to choose a provider, model and reasoning effort. **Start chat** opens the conversation. The Shell centres the composer under the window at the default camera position. It stays accessible as the camera moves.
- The [notification actor](web/notifications.mjs) at `/apps/notifications` stacks the three most recent notices below **Waiting** and the tray. Dismiss one with **x**. Notices survive activation changes and closing an application. Reloading starts a new session.

### Agents and Waiting

This is the first step of the [base Shell](../../docs/architecture/shell.md). **Agents** has one row per conversation of this sign-in: its title and provider, what it does right now and since when. The tile has the color of a floor in that state. Gold means it works, blue that it wants something, red that it failed and green that it has finished and you have not looked yet. Whatever needs you stands first when the list opens, and the rows then keep their places until it is closed. The windows an agent opened are below it, with **x** to close them. Windows that no agent opened have a group of their own. Press a row and the camera flies there. **Views** has the named viewpoints of the application in front.

The [server](../../crates/aos-native/src/app_chat/agents.rs) publishes these rows. A screen sends `agents.open` once and gets every row, then the ones that change, at most five times a second. A row holds no prompt, reply or tool argument. The current step has the same words as in the conversation, and the [Shell](web/agents.mjs) shows them. When you use a screen while a finished conversation is in front, it sends `agents.seen`. That counts in every tab of the sign-in and after a restart. The server also records which agent launched a window, from the verified sender. The window has no say in it.

**Waiting** is there only while something needs a decision, the longest wait first. It holds [questions from agents](#stages) and requests for access. It opens by itself when something new arrives. Questions on a card are answered right there, and one on the grid gets a row that takes you to it. A request says what the actor wants in the words of the host's policy, and which agent it is or which agent opened that window, never a title the window chose itself. **Review** opens [Access control](ACCESS.md#review-a-request), which is the only place that can approve. An assistant that reads the screen sees neither the list nor the requests.

The [Shell actor](web/shell.mjs) at `/world/shell` owns the active instance address, contextual registrations, menus and modal state. The browser controller sends `shell.activate` from user input. An application can register while inactive. Only the active instance's widgets and hints mount. The [layout](web/overlay-layout.mjs) keeps the six contribution anchors and groups controls near the four corners. The list of agents is at the upper left, **Waiting** and the tray are at the upper right with notifications below. Below 680 CSS pixels both buttons lose their words. Lower controls share the space beside the primary action or stack above it. Select a row, click outside or press **Esc** to close the list. A modal captures input until closed. A press on a Shell control names what it is for, so it still works, and never means something else, if that control moves as you press. A dialog only takes a press on the layout you saw.

The [launcher](web/apps.mjs) grants each capability on its own resource. `shell.contribute` accepts one widget per anchor and up to three named views per owned instance. `dialog.set` additionally requires the active instance. `shell.persist` permits a background actor to replace up to three rows independently of activation. Posting a notice requires a separate `notifications.post` grant on the notification actor. The notification, reading and voice actors each receive their own `shell.persist` grant. Revoking one leaves the others running. The host checks sender identity and permissions before delivery and the Shell checks them again when composing and dispatching actions. Release, actor stop and permission revocation retire affected registrations.

For a tray control, contribute `{ anchor: "top-right", layout: "tray", items: [{ icon: "bell", text: "Notices", action: "notices", badge: 3 }] }`. The [TrayIcon](../../packages/ipp/shell.ts) control supports a positive integer count, `"dot"` for an uncounted signal, or zero or omission to clear the badge. Counts above nine display **9+** and the hover hint retains the full number. Each icon has a fixed 44-pixel target. The shield is reserved for Access control. Application controls use the existing contribution grants and route through `app.overlay`.

An application can contribute one `layout: "input"` widget at `bottom-center`. Its `input` describes an opaque key, placeholder, character limit, action, label and optional file insertion. `initial` puts a text into the line, for example to edit it. `form` marks one field of several: it can be sent empty, and a press on something else in the window sends it first. `now` names a second action for **⌘/Ctrl + Enter**. `stop` adds a control that ends what the application does, with its action, label and whether it is already at it. A sent text leaves the line at once and comes back if the application does not take it. The [Shell editor](grid/shell-input.tsx) mounts an IPP `GuiTextInput` on the overlay canvas. IPP owns glyph layout, focus, selection, editing and the caret. Its canvas relay mirrors committed text into an invisible platform buffer for IME, clipboard and software keyboards. The Shell retains drafts under the owner, instance and key. Changing destinations replaces the control and invalidates the old focus. If you were typing and the next field is in the same window, it gets the keyboard, and what you type on the way there waits for it. The Shell checks the active instance, current controls, grant and field constraints, then delivers `app.input` with `{instance, key, action, text}`. Validate the binding again inside the actor and reply with `submitted: true` only when the text was consumed. Background widgets cannot mount an editor. The optional shortcut map routes supported keys to `app.press`: **⌘/Ctrl** with **K**, **B**, **.** or **Enter**, and **Enter** and the up and down arrows without it. Inline pointer regions publish relative bounds and opaque IDs for `app.hover`. The app chooses what to show.

### A panel at the side

An application can fill a panel at the left edge of the Shell, for what leads through its window. The [code editor](editor/navigator.ts) does. **This contract is new and not part of the published [`@ipp/shell`](../../packages/ipp/shell.ts) types yet.** The editor keeps [its types](editor/side.ts).

1. Contribute `{ anchor: "top-left", layout: "side", title, icon, toggle, open, tabs, blocks }`. The Shell puts a button with the `title` beside **Agents**, and its press arrives as the action `toggle`. Open or close the panel yourself by contributing again.
2. A block has an `id` and `rows`. A row can have an icon, a text, a note, an end, buttons, and an action for a press. All rows have the same height. Blocks at the `end` stand at the bottom.
3. `app.layout` says as `side` how many `rows` fit, how many letters a row has as `columns`, and whether the panel is `docked`, which means that the World is framed beside it. Send only the rows in view, with `position` and `total` for the bar, because all of it goes in one message of at most 64 KiB. The wheel arrives as `app.scroll` with the `id` of the block.
4. Give a row `about: {id, kind, state}` to say what it stands for. Agents then read it as an element of the window and can point at it.

The panel shows only while its window is in front, and needs the same `shell.contribute` grant as the other anchors. The [Shell](web/side-panel.mjs) checks every row and draws it. It refuses the icons that say that somebody listens, reads or grants access. What does not fit is not drawn, nothing outside of the panel takes a press for the application, and the panel always carries the title of its application.

### An application that draws its text

An application can take the keyboard for a text that it draws itself, as the [code editor](editor/index.ts) does. **This contract is new and not part of the published [`@ipp/shell`](../../packages/ipp/shell.ts) types yet.**

1. Add `typing: { id, label, wanted }` to its `input` widget. The label is what a screen reader says. Raise the number `wanted` to ask for the keyboard, for example when a search has found its place. The Shell grants this only if the line of the same window has the keyboard and is empty.
2. Give the control of the text `select: "name"` in the layout. A press in it arrives as `app.select {id, phase, x, y, clicks, extend, jump}`, in the units of the control. `extend` is Shift and `jump` is ⌘ or Ctrl. Answer with `typing: "text"` to take the keyboard. An answer to `app.press` or `app.input` can do the same. A press on another control takes the keyboard out of the text. Give that control `keeps: true` if whoever types should go on typing, as for a sign that folds a block.
3. Handle `app.type {instance, id, events}`. The events are in order: `{kind: "focus", focused}`, `{kind: "text", text, paste}` and `{kind: "key", key, code, shift, alt, mod, repeat}`. Draw the caret and the selection yourself.
4. Answer with `copy: "text"` to put something on the clipboard. In a client without a clipboard the Shell says so.

**Esc always leaves the text**, and the application never gets it. Its other keys are its own while the text has the focus, except those of the browser window and the shortcuts that the application registered itself. When the connection is lost, the Shell drops letters and says that they were not written.

IPP decides who has the keyboard and writes for input methods and dead keys. It passes on one input per frame, which is too slow for a key that repeats. So the Shell [takes plain keys](web/input-platform.mjs) before IPP does and gives them to the application at once. While something is on its way through IPP, everything goes that way, so the order stays.

With a separate `shell.attention` grant, an owner can call `setAttention(ctx, instance, true)` to show a dot on its window in the list of agents. Chat does not use it, because the list has the state of every conversation anyway. Selecting the window leaves the flag unchanged. Its owner clears it. The Shell only receives a boolean for that instance. Closing the instance or revoking the grant removes the dot.

The native session supplies launch settings, build IDs and allowed routes by application. The [adapter](web/services.mjs) verifies the live caller, pinned build, server-relative path and action before delegating through the authenticated controller. Server checks still apply. The actor can request a redraw through `app.invalidate`. A coalesced `app.refresh` lets it apply pending changes without exposing its event stream to the Shell.

Use [`@ipp/shell`](../../packages/ipp/shell.ts) with a granted `options.shell`. Register or replace the contribution after allocation and when the UI changes. Handle `app.overlay` messages using the returned `instance`, `anchor` and `action`. Targets use Area-local coordinates. View dimensions specify the minimum visible frame in cells. The manager keeps camera authority. An application that changes the size of its Area can set `follows: true` on its `surface`. The Shell then frames its view again, but only while the user is still where the Shell has taken them.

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

## Areas

Each tab has a [world manager](world/world-manager.ts) at `/world`. When [Chat](chat/index.ts) at `/apps/chat` requests space, the manager opens an Area: a floor, a temporary IPP world and an [actor of its own](web/areas.mjs) such as `/world/1`. That actor handles presentation requests. Its messages are called `world.*` because published applications already use these names. Agents do not deal with Areas. They open a [Stage](#stages), and its viewer opens the Area. Chat opens the IPP world on its own binary connection and draws its window directly.

To bundle another trusted application, add its package next to `chat` and include the directory name in [compileApplications](compile.mjs). Open `#app/<name>` to launch that package alone, for example [Chat on its own Area](http://127.0.0.1:8787/#app/chat). The [AOS worker](web/aos-worker.mjs) loads `apps.json` on demand and verifies the builds against the server session. The launcher starts the requested actor at `/apps/<name>` with `options.manager`, `options.reducedMotion` and permission to allocate. For an interactive pane, implement `app.layout` and `app.press` like [Chat](chat/index.ts). The launcher projects the returned control rectangles using the camera and the place of the Area. A 3D actor can render directly without a pane.

| Destination | AOS message | Request | Result |
| --- | --- | --- | --- |
| `/world` | `world.allocate` | Required `width` and `depth`, optional placement and decorations | Instance `address`, app `owner`, applied placement, Area `id`, IPP attachment `receipt`, child `world` and `builtAt`, when its floor is finished |
| Returned address | `world.configure` | Changed placement, decoration, `state`, `seen`, `work` or `waits`. With `allowFallback` it moves to the nearest free place if it no longer fits | Updated allocation with the same world and attachment |
| Returned address | `world.release` | Empty object | Released Area ID after the attachment closes |

An application can own any number of Areas, as long as there is room for their floors. Width and depth are whole cells from 1 to 32. The rectangle must fit between −32 and 32 on X and Z. Specify both `x` and `z` when allocating at a fixed position, or omit both to choose free space near the centre. Fixed requests reject overlaps. Set `allowFallback: true` on allocation to use the nearest free position if the preferred cells are occupied, as Chat and Assistant do. Elevation sets the top of the floor in quarter-cell steps from 0.25 to 12, defaulting to 1. The floor's `color` uses sRGB `#RRGGBB`. Set `connectTo` to the address of the Area that this one belongs to, or to `null`. A dim line leads there while one of the two has the focus or the pointer. It is gone when either Area closes. The optional `title` is metadata of up to 10 printable ASCII characters.

Use the [Area helper](../../packages/ipp/area.ts) with a connected `IppHostClient` on this surface. Keep the handle in the application's live session and pass the current message context when changing it.

```ts
import { openArea } from "@ipp/area";

const area = await openArea(ctx, host, String(ctx.options.manager), {
  width: 8,
  depth: 5,
  elevation: 1.25,
});
await area.configure(ctx, {
  title: "Panel",
  color: "#51dfd0",
  connectTo: other.address, // Another live allocation
});
await area.configure(ctx, {
  state: "busy",
  work: { done: 2, running: true },
});
```

The floor shows what its application does. The [visual language](../../docs/architecture/visual-language.md) says what each light and height means, and the [Area helper](../../packages/ipp/area.ts) has the fields:

| Field | Meaning |
| --- | --- |
| `state` | `busy`, `attention`, `error`, `done` or `null`. It holds until the application sets another one. Setting the same one again shows it again |
| `work` | `{done, running, total}`: the finished steps of the current turn, whether one is running, and how many there will be. Leave `total` out if it is not known |
| `waits` | What waits for the user, as `{id, column, row}`, the newest last. `row` is the first row of tiles in front of the element |
| `queued` | The messages that wait until the application can take them, as `{count, held}`. `held` ones wait for the user first |
| `answer` | Goes with the `waits` without the one that was answered, as `{id, no, shell}`: declined, and answered in the Shell. Without it the mark only goes away |
| `connectTo` | The Area that this floor belongs to. The Shell sets it for windows and Stages of the conversation in front |

Send what changes together with one `area.configure`. What an application other than Chat says about its work is shown weaker, because the host has not seen it. Once the user has looked, `error` and `waits` calm down and `done` is over. Send `seen: true` with a state that the user knew before, for example after a reload. With reduced motion everything is at once in its place.

Chat shows the steps of the open conversation. The server [counts them](../../crates/aos-native/src/app_chat/tools.rs) and sends only the number. Messages that are held back, permission requests and cards of its agent are its `waits`, and the messages of its queue are `queued`.

`area.close(ctx, content)` folds down what stands on the floor, then runs `content` to close it, and then takes the tiles away. If an application ends by itself, its floor stays, broken, until the user closes it from the list of agents.

`area.address` is the address of the Area's actor. Author local IPP entities with `area.world.batch(commands)`. Local `[0, 0, 0]` maps to the minimum X and Z corner on top of the floor. The [spatial attachment](grid/area.tsx) shares the room camera and depth. A child can use the [glass components](grid/scene.tsx), supply its own meshes or attach canvas surfaces. Unmount your renderer and call `await area.close(ctx)` on release or actor stop. This closes the application's IPP session before requesting release.

The manager alone can ask the host's `/local/areas` service to register an Area. Each Area has its own actor with an AOS inbox, inspectable state and grant scoped to the requesting identity. It checks the AOS sender and forwards presentation changes under its own identity. The browser input controller can send `screen.reposition` with only `x`, `z` and `held` to an Area. `held` is true until the user lets go. It only shows and is not part of the Area's state. This shares its mailbox and the manager's placement checks with owner changes. The manager selects the Area by that identity. Release revokes the owner's control grant and unregisters the actor. The rectangle reserves layout space. IPP does not clip child geometry or isolate raw IPP access by world. Only bundle trusted rendering code. An interrupted application can leave allocations until the room closes.

## Stages

An agent opens a [Stage](../../docs/architecture/stage.md) to present something or to ask you, without writing an application. The [server](../../crates/aos-native/src/app_stages.rs) keeps the elements and decides about each change. A screen gets them once with `stages.open` and then only what changed.

- **On the grid**, the [viewer](stages/index.ts) at `/apps/stages` gives each Stage an Area. Graphs stand on its floor, and everything else is written on a panel, which exists only if there is something to write. Nothing is added that the agent did not create, so who made a Stage and how to close it are in the list of agents. The floor is as large as what stands on it. This one application draws all Stages. It has no permission on the server, so it only shows what the page gives it, and a press goes back through the page.
- **As a card**, the [Shell](web/stages.mjs) shows a Stage under **Waiting**. That happens if the agent asked for a card, or if no floor is free.
- **A press counts for what was on your screen.** It carries the revision that was drawn. If an agent has changed that element since, the server refuses it. What you entered yourself does not get in the way.
- **A pressed control stays down until the result is there.** The page holds it at once, and the server says on every screen whether it is done, failed or unknown. If the connection breaks after a press was sent, only this page says unknown. [The rules](../../docs/architecture/stage.md#what-became-of-a-press) are those of the server.
- **Fields** are written in the line at the bottom. Press one to write there. **Enter** goes on to the next empty one, and pressing a button takes along what is in the line.
- **Moving a floor** saves its place on the server, so it stands there on every screen. Closing one from the list of agents ends the Stage.

## Messages on the grid

What actors tell each other [runs over the ground](grid/messages.tsx) between their floors. It leaves and arrives at the front of a floor where it can, [goes around every other floor](grid/ways.ts), and takes a lane of its own if another message is on its way there. An actor without a floor gets a tile beside the other one, where you can see it with only that window in front. It is always the same tile unless something stands there.

| What happens | What you see |
| --- | --- |
| A message that wants no answer | A light runs across and is gone |
| A question | The light leaves a calm line and an open mark at both ends, for as long as somebody waits |
| Its answer | A light comes back along the line, and the mark is filled |
| An error or a refusal | The line turns red and draws back. A broken door stays in front of the receiver for a moment, and the mark is crossed out |
| Nobody can tell what became of it | Line and mark come apart where they are |
| A transfer | A row of tiles moves from one floor to the other until it ends |

- What you did yourself has your color, and what an agent did has the color of agents. The hosts know this for answers to a Stage. A prompt in Chat goes to the conversation that Chat shows, so it begins and ends on the same floor and is not drawn.
- Messages of the same kind on the same way that follow each other within a quarter of a second are one light with a longer tail. Open questions from one floor to another share a line.
- An agent gets answers in its inbox. So its question stays open when its turn ends or is stopped, until the answer comes or cannot come any more.
- A way that was used stays [a little warm](grid/warmth.tsx) for some minutes.
- An agent is at the window that shows its conversation, and has no floor without one. An open question moves along when that changes, or when a floor does.
- What starts and ends on the same floor is not shown, and neither is a message between two actors without one. What Chat and its conversations tell each other is left out, and so are the messages that keep the hosts and the Shell running.
- With reduced motion no light runs. The lines and marks appear where they belong.

**The hosts say what they saw, and nothing else.** The browser host reports [its own messages](web/traffic.mjs), and the server reports those of [the agents of the login](../../crates/aos-native/src/app_chat/traffic.rs). A report has an ID that means nothing elsewhere, both ends, and whether the sender waits for an answer. If the host does not know of anybody who waits, it is a message that wants no answer. Type and content stay with the hosts, and screens of another login get nothing.

**No question stays open by mistake.** A host may drop reports when there are too many at once. But it also keeps the place for each answer, so it knows which questions still wait. One that nobody waits for any longer ends as unknown a second later, even if the report of its end was lost. A screen that connects first gets everything that is still open, and lets go of whatever is not in there.

**Only some transfers are known.** The server sees both actors when one sends a file or another finite stream to the other. Uploads, pipes of processes and media have only one actor that it can name, so they are not shown.

## Browser connection

The native AOS server owns the HTML form, client files, sessions and the `/server/session` actor. The access code is random by default. For local automation, `AOS_APP_CODE` can set a 12–256 byte secret. The server omits the sign-in link when the operator supplies the code. The server issues a random HttpOnly, SameSite=Strict cookie valid for eight hours. Restarting it invalidates its login cookies. This is a loopback development deployment for one operator. Use an isolated local browser origin and trusted local services, since cookies for a hostname can also reach other ports. Public hosting, TLS termination and account enrollment are outside this demo. Each restart requires a fresh login.

The browser needs the cookie for both protected assets and the same-origin WebSocket upgrade. AOS then verifies peer key proofs and grants the client controller access to the build descriptor on the session actor. Optional grants enable the voice controls and the [chat list, factories and conversation actors](#agent-chat). The browser sends the WebRTC offer over AOS and receives the answer on that link. Audio travels directly between the browser and the realtime provider. The browser forwards normalized volume levels to the assistant actor. Before starting IPP, the browser checks the selected world or standalone build against the server session. It checks optional packages before launch. The Shell [stays open when the link is lost](../../docs/architecture/shell.md#when-something-breaks) and connects again by itself. It does not queue what you do meanwhile. A login that has ended or a server with other builds ends it and offers a reload.

The AOS worker runs the Rust WASM router and owns the server link. The page brokers isolated actor workers and hands the canvas to the IPP WASM worker. Each private MessagePort carries binary authoring commands directly between an actor and IPP. The page handles sizing, pointer actions and presentation fences. Ordinary AOS messages carry control data. See the [world contract](../../docs/architecture/ipp-worlds.md) for the distinction between actors, worlds and outputs.

## Verify and measure

`npm run test:app` rebuilds and checks the real hosts, multiple native surfaces, browser sign-in, worker rendering, interactions, reconnect and loss of the server. It also checks a native window when `DISPLAY` is set. `npm run test:ipp` separately exercises the world actor lifecycle with the [existing IPP integration artifacts](../../scripts/js/fixtures/ipp/README.md).

Run `cargo test --locked -p aos-ipp-grid` for coordinate, port and mesh checks. The browser test in `npm run test:app` checks the Shell with no applications, the list of agents and what waits for the user, motion preferences, allocation at the origin, ownership, a turn on the floor of Chat, crashes, actor launch and shutdown, camera gestures and in-place editing. A [test-only actor](../../scripts/js/ipp-world-fixture/index.ts) exercises glass rendering, scoped access, Shell contributions and crashes. [Another test](../../scripts/js/ipp-world.test.mjs) draws the World alone and checks what its floors show. The [code editor](../../scripts/js/ipp-editor.test.mjs) has a user with two browsers, an agent and a phone working on one real project. The regular suite checks microphone denial and cancellation without contacting Codex. For a live check, run `AOS_TEST_VOICE_WAV=/path/to/greeting.wav npm run test:app` with a short, non-sensitive spoken request for a reply. This sends the supplied audio to Codex using the server subscription. It verifies nonzero levels in both directions, exclusion of a second tab and release of the browser tracks. Test the physical microphone and speakers on the target device separately.

The browser Performance timeline records `aos.connected` and `aos.first-frame` from authenticated page navigation. The first frame is the empty Shell. A `screen.open` measure follows for each application that opens at startup. Later `screen.press` and `screen.layout` measures include queueing and end at IPP's completed-frame receipt. Their details separate actor call time from presentation time. The native launcher prints these times after the window acknowledges upload. Neither measurement establishes physical scanout.

After building, `npm run benchmark:ipp` uses a live Codex session with the local provider credentials. It starts a parent actor and a scoped Codex child, copies the drawing API and demo to a temporary writable workspace, and reads one edit request per line. Type `exit` to finish. Each successful turn compiles a fresh browser package, starts a local AOS server, signs in with Chromium and captures the resulting screen. This uses a fresh page per turn and retains the Codex thread. The scratch screen never replaces the demo. Check the printed `work/ipp-trial-*/run.json`, individual session reports, TypeScript snapshots and screenshots. Treat these local files as private.

`setupMs` is separate from each prompt. `acceptedMs` ends at the receipt. `agentMs` includes acceptance and ends at the transport receipt timestamp of the corresponding completion event. `compileMs` measures package compilation and writing the build. `launchToFrameMs` includes server startup, login and browser launch of the UI in an already running Chromium process. `promptToFrameMs` spans submission through observing the completed first IPP frame. A missing frame is a failed render even if the agent finished its edit.
