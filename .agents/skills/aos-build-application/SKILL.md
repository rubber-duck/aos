---
name: aos-build-application
description: Create interactive AOS Web applications in IPP. Use for browser actors, subworlds, grid placement, spatial windows, Shell controls, camera hints and application packaging.
---

# Build an AOS application

To ask one question or show a short form, progress or a table, send `world.show` to the host's `worlds` service instead. It needs no package. Build an application when the user will keep working in it.

Choose one starter pair. Use [the Tally window](assets/pane/index.ts) and its [manifest](assets/pane/package.json) for forms, controls and dashboards. Use [Beacon](assets/index.ts) and its [manifest](assets/package.json) for 3D geometry with a Shell action. Each example owns its own state. In a harness use `aos_read_skill({name:"aos-build-application",resource:"assets/pane/index.ts"})` and repeat for the matching manifest. Publish the chosen source as `./index.ts`. Read `aos-build-actor` for the registry workflow when available.

## Separate ownership

- The package registry starts a scoped browser actor under `/apps/<generated-name>`. It owns its state and renders into its own child world. The browser's `/world` owns the root grid, chrome, traces and camera. `/world/shell` manages activation, screen overlays, dialogs and user-selected views. Keep application behavior in the actor. Reuse IPP controls and the Cyber Glass theme. Leave the HTML login and the browser controller generic.
- Use a separate server actor for privileged/shared work. From the browser the native host is mounted as `/server`. Only pinned built-ins can use the configured server service routes. Check the actual grants on both hosts. Never embed credentials or assume direct access to an arbitrary tab.

## Attach a view to an actor

Design the owning actor’s protocol first. Creating an actor and selecting an existing actor both give you an address. Use one subscription path for new, reopened and reconnected views. Send commands only on user intent. Switching views or catching up must never resubmit work.

Prefer subscriptions with resumable cursors for observable state. Use the feed’s advertised resume operation with the last applied cursor, or subscribe and reconcile a snapshot for revisioned state. Refresh the snapshot on a gap or expired cursor. Keep actor data and cursors in the application, redraw on changes, and detach when the view no longer needs updates. Verify that two viewers can follow the same work and one can leave without stopping it. If polling is necessary, explain why push is unavailable, the cadence and the stop condition.

## Make the first interaction work

1. Adapt the chosen browser-only manifest and imports. Use the injected IPP endpoint and the target-matched SDK. At registry launch the actor has only self-service access. In `start`, call `ctx.call(String(ctx.options.access),"access.request",{role:"allocate-world",purpose,reason})` and return promptly. Request `shell-application` separately if needed. Implement `access.changed` to recheck `ctx.auth.self.can` for `world.allocate` on `managerResource` and `shell.contribute` on `shellResource`. This callback can repeat even with no grant. Connect once when authorized and reply to every callback. The host supplies the IPP port only with world access. Use `openSubgrid` from `@ipp/subgrid` with the supplied manager. Choose integer width/depth 1–32. Omit both x and z for free placement or fit the rectangle between −32 and 32. Elevation is 0.25–12 in quarter cells. Use up to ten printable ASCII characters for the title and #RRGGBB colors.
2. Draw directly into `area.world` with stable IDs and local coordinates. Respect reduced motion. Update chrome with `area.configure(ctx, changes)`. For a trace supply a live instance address as `connectTo` and a tint as `connector`. Keep session handles outside saved state. Close the scene, subgrid and client in that order even on errors.
3. Use `contribute` from `@ipp/shell` for contextual controls with a granted `options.shell`. Supply at most one widget per anchor and three shelf-local camera hints. Let the user select a view and move freely afterwards. Check instance, anchor and action in `app.overlay`. Update actor state, redraw, refresh the contribution and reply. Keep the scene usable when optional grants disappear.
4. For text input use the Shell's bottom-center input widget. The `input` element draws a field, sends its action when pressed and shows the `value` you pass. Give each destination a distinct key, validate instance/key/action on `app.input` and reply with `submitted:true` only after consuming text. For a pane use `@ipp/window` with `drawElements` from `@aos/semantic-ipp`, as in Tally. The first `app.layout` supplies font and icon handles. Return the rendered planes and shelf-local surface dimensions after layout and every `app.press`. For multiple pages use `windowStack` with stable window IDs and a status on every header, including the front. See `apps/ipp/chat/index.ts` when working in the checkout. Background execution is independent of activation. Persistent tray widgets, notifications and attention require separate grants.

## Make it readable

An assistant reads the screen as text and points at things by element. Give it something to read.

- `drawElements` draws a list of elements (`group`, `item`, `text`, `link`, `button`, `choice`, `progress`, `table`), registers their presses and describes them in one step. Pass its `elements` on with the window's parts and controls. Take each ID from your data. Set `kind` to your own word for an item, such as "database", and `attention` on what the user must not miss.
- For things and their connections use `graphElement` with Mermaid text. It draws a 3D graph, and an assistant reads the same Mermaid. Create the scene with `createGraphScene` from `@ipp/graph`, render `graph.view`, then return `scene.volumes` as `surface.volumes` and `graph.node` in `surface.elements`. On `app.press`, `graph.pressed(scene.pick(action))` gives the node ID.
- Steer the 3D layout with Mermaid comments: `%% @layer id "Label": A, B` puts nodes on one platform, `%% @rows back | front` orders platforms, `%% @order A, B` orders nodes in a row, `%% @hub A` emphasizes one, `%% @spacing 1.5` and `%% @links auto|all|bundled`. Leave them out for an automatic layout.
- When you draw something yourself, derive paint and hit bounds from the same rectangles, and describe it with `element` from `@aos/semantic-vocabulary`.

## Deliver and test

- For AOS Web Chat, inspect the server's `/local/_packages` for the exact dependencies in the manifest. Follow the actor skill to request publication when needed. Send `packages.publish` with `{package:{manifest,modules:{"./index.ts":source}}}`, then verify the reply. Use platform `browser` for an explicit build when granted. Publishing does not install code in a tab. Never launch this browser package with native `packages.spawn`.
- To run it in the requesting tab, request `registry-launcher` on the server for `packages.launch`, naming the package and version in your explanation. After approval send `aos_send({to:"/local/_packages",type:"packages.launch",expectReply:true,payload:{name:manifest.name,version:manifest.version}})`. Check the returned address, build and status. Tell the user about the new actor’s own requests under the shield → /local. A started actor may still have no shelf. Never assume a permission was approved or a window rendered.
- For a bundled application in an authorized checkout put the package in `apps/ipp/<name>`, include it in `compileApplications` in `apps/ipp/compile.mjs`, and configure required capabilities such as `shell:true` in the trusted application settings in `crates/aos-native/src/app_server.rs`. Rebuild the IPP bundles, serve the matching browser and server artifacts, sign in and open `#app/<name>`. If only publication was authorized, hand back the package ID, required bindings and outstanding launch steps.
- Verify on a real browser host. For Tally, click Mark complete and verify the count persists through viewport changes. For Beacon, activate the shelf and select Raise, check the taller amber signal and Lower action, select the Signal view then move the camera. Test narrow layouts, inactive controls, grant withdrawal, and closing the instance without leaving stale UI or allocated worlds. State which checks actually ran.
