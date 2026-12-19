# Collaborative diagrams in AOS

**Design proposal for review · 19 December 2026**

This proposal extends the [AOS application model](../architecture.md) and [IPP integration](ipp-worlds.md). All diagram messages, limits and new components below await review.

Two people open the same architecture diagram at different zoom levels. While one drags a service, the other renames it and an agent connects it to a queue. The service follows the pointer immediately, its label updates during the drag, and its connector follows it. After release, all three participants see the new position, name and connection. Undoing the drag leaves the rename and connection in place.

**Recommendation.** Run one authoritative AOS actor per open diagram on the native host. Give each viewer an independent IPP canvas. Let people and agents edit the same objects through the same operations. A drag produces local frames, optional shared previews and one committed edit. Start with online editing and explicit conflicts. Independent offline branches would require a different merge and history policy.

**What changes in IPP?** Existing input targets and canvas primitives appear sufficient to test a complete drag. AOS must route gestures into the pane and share the root input context with the Shell. Verify the browser adapter's event filter is available in the target build. Consider an editable stroke component only after measuring the first implementation.

[Protocol](#actor-protocol) · [Worked example](#one-drag-two-other-edits) · [IPP integration](#building-the-ipp-editor) · [Decisions](#decisions-for-review)

## What the user can do

Open a board from a permission-filtered list or follow a reference to an existing one. The board sits on a flat IPP window within a shelf. A toolbar offers Select, Pan, Rectangle, Ellipse, Diamond, Text and Connector. A selection shows resize handles, connection points, label and colour controls. The header shows the board title, collaborators, read-only status and pending edits. A viewer can fit the diagram to the pane without moving the room camera.

Drag to create or move, drag a marquee to select several objects, or use arrow keys to nudge. Drag from an anchor to a highlighted destination to connect. Drag an endpoint to reconnect. Use the same select and connect tools by tapping successive targets. Enter edits a label, Escape cancels the current gesture or draft, and Delete previews any affected edges. A narrow pane moves secondary commands to the Shell. Show remote selections with a name and a distinct outline so identity does not depend on colour.

The first version covers labelled shapes, straight and orthogonal arrows, alignment guides, grid snapping, multi-object edits, undo and redo. Label editing commits a plain string on submit. Character-level co-editing, freehand ink, images, nested groups, imports, automatic layout and offline writes can follow independently. A board represents a drawing. Connecting two boxes that depict AOS actors has no effect on runtime routing or permissions.

## Ownership

```mermaid
flowchart TB
  subgraph Browser["Each browser"]
    I["IPP board"] <-->|input and paint| V["App actor"]
    V <-->|app.call and app.event| C["Controller and services"]
  end
  F["Directory"] -->|open or create| D["Document actor"]
  C <-->|edits and updates| D
  A["Agent"] <-->|edits and updates| D
  D -->|checkpoint| DB[("Document store")]
  classDef client fill:#e7f6f3,stroke:#167467,color:#123937
  classDef server fill:#eaf1ff,stroke:#36609c,color:#102e53
  class I,V,C client
  class F,D,A,DB server
  style Browser fill:#f6faf9,stroke:#91b8b2,color:#123937
```

| Owner | Responsibility | Lifetime |
| --- | --- | --- |
| Native directory | Allocate opaque document IDs, filter discovery, resolve one live writer per ID and arrange scoped access through the host | Independent of any tab |
| Document actor | Serialize operations, validate graph invariants, save the model, publish revisions and manage transient subscribers | Closing a view detaches only that view |
| Browser app actor | Hold the subscribed model, cursor, selection, zoom, drafts, undo targets, gesture state and derived geometry | One local view per open board per app instance |
| IPP and the Shell | Present retained entities, route input, provide chrome, focused text entry and accessible keyboard commands | Local to a presentation and its current attachment |
| Agent | Inspect the logical document, submit a bounded batch and observe the outcome | Needs no IPP session or simulated pointer |

Start with a bundled TypeScript browser app and a native Rust document service alongside [Chat](../../crates/aos-native/src/app_chat/feed.rs). This lets the service use the server's controller bindings, versioned storage and independent delivery tasks. The tradeoff is maintaining an application-specific native service. An actor per shape would turn a group move or delete into coordination across multiple writers. Independent IPP worlds let viewers choose their own camera and focus.

## Actor protocol

Use the [ordinary AOS envelope](../../crates/aos-core/README.md) with object payloads. Register incoming and outgoing kinds, directions and closed JSON Schemas. Negotiate version `1` on directory lookup and subscription. Reject unsupported versions before making changes. Examples omit the envelope. Replies retain correlation and edits carry the causal request through to their published changes.

### Directory and attachment

The directory is `/local/diagrams` on the server and `/server/diagrams` through the browser's configured mount. An actor for document `d7` is a child at `diagrams/d7` relative to the owning host. The address illustrates placement only. The document ID survives a chosen restart. A returned `ActorRef` names exactly one execution.

| Request | Successful reply |
| --- | --- |
| `diagrams.create {v, requestId, title}` | `diagrams.result {documentId, actor}` after saving the empty record, provisioning initial access and registering the actor |
| `diagrams.list {v, after?}` | `diagrams.result {items, next?}` with a bounded page of authorized IDs and titles |
| `diagrams.resolve {v, documentId}` | `diagrams.result {documentId, actor}` for the current authorized execution, loading it if necessary |
| `diagram.subscribe {v, after?, presence}` | `diagram.subscribed {subscription, epoch, mode, cursor, revision, items?, next?, title?, titleVersion?}` with a snapshot or a resume boundary |
| `diagram.page {subscription, next}` | `diagram.pageResult {cursor, items, next?}` from the same frozen snapshot |
| `diagram.ready {subscription, cursor}` | `diagram.result {status:"ready"}` releases queued changes after the client installs its baseline |
| `diagram.unsubscribe {subscription}` | `diagram.result {status:"detached"}` for idempotent release by the original subscriber |

On creation, the trusted host assigns the creator the initial board-scoped editor role through the authorization service. Reserve the mapping from verified creator and request ID with the initial record. Reuse that ID on a matching retry within retention and reject a changed request. Finish interrupted provisioning against the same record. Concurrent resolves for the same document join one load. Return unavailable while provisioning is incomplete. Do not list a partially initialized board. Requesting a reference never starts a subscription or issues a document edit.

Use one subscribe path after create, resolve, reopening and reconnection. Install the subscription and capture its position in the same serialized step. Cursors are opaque and scoped to document and actor execution. They locate stream positions. Object versions below control edit conflicts.

1. With no usable cursor, return `mode:"snapshot"`, title, title version, first page and a cursor at revision R. Bind continuation tokens to subscriber, subscription and R. Fetch the remaining pages on demand. A page must never mix in a newer edit.
2. With the full cached view and a retained cursor, return `mode:"resume"` and echo its position as the baseline. Queue **every** later change through the current head, then continue live. A cursor without the corresponding model is unusable.
3. Install the baseline and send `diagram.ready` with that cursor. Make ready idempotent for this subscription. Be prepared to receive callbacks before its reply. The writer continues during attachment. If the retained range or page lease expires, discard the partial view and subscribe for a fresh snapshot.
4. Push `diagram.changed {subscription, previous, cursor, revision, edit, author, upsert, remove, title?, titleVersion?}`. Upserts contain complete changed records. Apply one revision as a unit when `previous` equals the installed cursor. Ignore already applied revisions for that subscription. On a gap or `diagram.reset`, resubscribe. Ignore late replies and callbacks from replaced attachments.

Run an ordered delivery task per subscriber, independent of the writer, with one outstanding change. A direct observer replies `diagram.received {subscription, cursor}` after applying the change, including when acknowledging a duplicate. For Web, the session awaits `app.received` through the events adapter. Neither response waits for drawing a frame. Never call back into a blocked actor to complete its own request.

On history overflow, send `diagram.reset {subscription, reason}` and release the subscription. A timeout leaves delivery uncertain. Stop the failed task. To detect a lost final update even on a live link, the delivery task sends `diagram.idle {subscription, cursor}` every 15 seconds of document inactivity while attached. It uses the acknowledged cursor and the same callback path. A mismatch or 45 seconds without a change or idle signal marks the view stale and triggers resubscription if authorized. This server push avoids polling the document. Stop on unsubscribe, revocation or link loss. An `ActorGone` retires the exact subscription. A replacement must subscribe again.

### Document and edits

A snapshot contains a versioned title and a set of records. Coordinates are finite diagram units with origin at the top left, positive X right and positive Y down. Bounds are `[x,y,width,height]` with positive extents. Store the order of creation as a stable stacking key within each layer. Render edges behind shapes and labels above their owner. Keep client zoom, pan and IPP identities out of the model.

| Record | Stored data | Independently guarded fields |
| --- | --- | --- |
| Shape | Stable ID, kind, bounds, label, style, stacking key | `bounds`, `label`, `style` |
| Edge | Stable ID, two endpoints, route mode, optional bends, label, style, stacking key | `connection`, `label`, `style` |

An endpoint is `{shape, side, t}` where side is north, east, south or west. Measure `t` from 0 to 1 left to right on horizontal sides and top to bottom on vertical sides. Intersect the ray from the centre through that bounding-box point with the real outline. A connection names its shapes even as they move. Store manual bends in document coordinates. Derive automatic elbows and arrowheads locally from the same versioned geometry rules in each view. Agents can inspect topology without reading pixels.

| Command | Meaning |
| --- | --- |
| `diagram.apply {requestId, epoch, ops}` | Submit one ordered, all-or-none document edit |
| `diagram.undo {requestId, epoch, edit}`, `diagram.redo {requestId, epoch, edit}` | Submit a guarded inverse of one's own retained edit or undo |
| `diagram.outcome {requestId}` | Read the caller's retained result after an uncertain reply |

The subscription supplies `epoch`, an opaque identifier for the current execution. Use a fresh request ID for each intent. One batch can contain the following operations.

| Operation | Inputs and rules |
| --- | --- |
| `shape.add`, `edge.add` | Fresh ID and initial fields. Validate endpoints against the candidate model, including preceding creates in this batch. |
| `bounds.set`, `label.set`, `style.set` | ID, expected field version and replacement value. A group move supplies one bounds operation per selected shape. |
| `connection.set` | Edge ID, expected connection version and complete new endpoints, mode and bends. |
| `items.remove` | Explicit IDs and expected whole-record versions. Include all incident edges. A newly connected edge makes a stale delete fail. |
| `title.set` | Expected title version and replacement text. |

Allocate fresh, opaque item IDs in the client so an agent can name both ends of a connection in one batch. Reject collisions and reuse of retired IDs. Reject missing endpoints, self-loops in v1, unknown style fields, nonfinite geometry, repeated writes to the same field and inconsistent deletes. Treat labels as plain text. Validate every operation against a private candidate and validate the final graph before saving. One effective batch increments the document revision once. Stamp each written field and affected record with that revision. Preserve untouched versions. An empty change returns `unchanged` with no new revision.

Return `diagram.result {requestId, status, edit?, revision?, conflicts?}`. A successful save returns `applied` and a server-issued edit ID. A stale write returns `conflict` with affected IDs, fields and current versions to authorized readers. Other outcomes include `invalid`, `capacity`, `staleEpoch`, `saveFailed`, `expired` and `unknown`. Authorization failures use the host error path. A rejected batch publishes no partial change. An applied reply can precede or follow the corresponding event. Only the ordered feed advances the shared view. A mailbox receipt proves acceptance only.

### One drag, two other edits

Suppose shape `api` has bounds version 12. Alice starts dragging at document revision 18. Bob renames the shape at 19. At 20 an agent connects two existing shapes by sending this `diagram.apply` payload.

```json
{
  "requestId": "connect-52",
  "epoch": "run-4",
  "ops": [
    {
      "op": "edge.add",
      "id": "jobs",
      "connection": {
        "source": { "shape": "api", "side": "east", "t": 0.5 },
        "target": { "shape": "queue", "side": "west", "t": 0.5 },
        "mode": "orthogonal",
        "bends": []
      },
      "label": "Enqueue",
      "style": { "stroke": "#20465B" }
    }
  ]
}
```

Both changes appear beneath Alice's local preview. On release Alice sends this `diagram.apply` payload.

```json
{
  "requestId": "move-73",
  "epoch": "run-4",
  "ops": [
    { "op": "bounds.set", "id": "api", "expected": 12, "value": [320, 96, 144, 64] }
  ]
}
```

The actor can accept the move because the bounds version is still 12. It returns `{"requestId":"move-73","status":"applied","edit":"edit-21","revision":21}` to Alice. Bob's viewer receives the following `diagram.changed` payload. IDs and cursors are illustrative.

```json
{
  "subscription": "bob-view-2",
  "previous": "run-4/20",
  "cursor": "run-4/21",
  "revision": 21,
  "edit": "edit-21",
  "author": "participant-3",
  "upsert": [
    {
      "id": "api",
      "kind": "rectangle",
      "order": 7,
      "bounds": [320, 96, 144, 64],
      "label": "Public API",
      "style": { "fill": "#20465B" },
      "version": 21,
      "versions": { "bounds": 21, "label": 19, "style": 7 }
    }
  ],
  "remove": []
}
```

Keep Alice's local outline pending until the feed covers her applied revision, even if the reply arrives first. Both viewers recompute the incident edge without another server write. If Bob had resized the box at 19, the bounds guard would fail. Alice sees the latest shape and her proposed outline with options to discard or explicitly reapply using the new bounds. If the shape was deleted, cancel the gesture.

Undo checks the original author's identity and the current versions of the fields it would restore. Undoing a create also checks for intervening edits and new incident edges. Undoing a deletion requires its retained tombstones and valid endpoints. A successful inverse produces a new revision and fresh field versions. Redo targets that inverse. Refuse a stale, foreign or expired inverse with a specific reason. This preserves unrelated collaborators' edits without rewinding the document.

### Presence and recovery

Opted-in subscribers send `diagram.preview {subscription, seq, gesture, cursorPoint, selection, bounds?}` or `diagram.leave {subscription, seq}` to clear the preview. The server binds a participant ID and display label to the authenticated session. It sends `diagram.presence {subscription, participant, seq, sample?}` to opted-in viewers. Omitting the sample clears the preview. Send a participant list on ready and publish joins and departures. Express pointer positions and tentative bounds in document coordinates. Draw them as overlays. A preview never reserves an object or supplies the final geometry for a command.

Coalesce movement to at most 20 samples per second per sender while input changes. Keep only the newest pending sample per participant, drop older sequence numbers and expire idle outlines after two seconds using the receiver's clock. Clear them on release, cancel, replacement or detach. Drop previews before delaying a document update. Keep presence outside history, checkpoints and the revision sequence. These are starting limits for measurement.

After a lost reply, query `diagram.outcome` once under the original verified identity. Save the operation identity, normalized request and applied result with the model. A repeated request from that author with the same ID and body returns the retained result. Different content under the same ID is an error. Recheck access before answering. If no record remains, report `unknown`, reconcile the board and require a new explicit intent. Never automatically resend a write on reconnect. An old epoch cannot initiate a new edit.

A browser link loss follows the [existing surface teardown](ipp-worlds.md). Discard transient overlays. On return, reauthenticate, resolve, rebuild local IPP handles and subscribe with any matching cached model and cursor. A newly loaded writer has a new epoch and provides a snapshot. There is no promise that an unsent local draft or transient stream survives a disconnect.

### Storage, limits and inspection

Use one versioned private record per board, keyed by the server, with schema version, title, revision, records, retired IDs, creation identity and bounded receipts and inverses. Start with [the native document store](../../crates/aos-native/src/app_state.rs) and its explicit `save_bounded` limit. Its ordinary save caps data at 48,000 bytes. A separate board limit and single writer are essential. Full-record writes simplify recovery at the cost of write amplification. Measure them before introducing a journal.

Validate, save the candidate against the expected storage version, install it, enqueue one change and return the applied result. A definite failed save leaves the old view in place. On ambiguous storage completion or a version mismatch, stop writes and reload before deciding the outcome. A stopped writer cannot be replaced until it has relinquished the store. A chosen restart restores checked data and requires migration for incompatible schemas. This does not establish crash durability or exactly-once execution.

Start with 32 operations per batch, 32 KiB of encoded data per page or change, 256 recent changes, up to 128 edits of undo and receipt history, a 30-second snapshot lease and 4 MiB per checkpoint. Bound pinned snapshots, subscriber queues and history by bytes as well as counts. Evict old inverses and receipts before rejecting for capacity. Retired IDs still consume space. Use the capacity test to decide whether long-lived boards need another ID scheme.

Check the complete wrapped messages against the [64 KiB control limit](../../crates/aos-core/src/lib.rs). Before saving, reject any edit whose resulting change cannot be delivered. Page snapshots by complete record. Future binary assets travel by named streams, separately from JSON operations and the local IPP binary channel.

Expose only authorized summary data such as revision, element count and health through `get-state`. Keep checkpoint contents private. Record the authenticated initiating actor, request, causation, outcome and resulting revision in activity, without recording keystrokes or preview traffic. Distinguish router acceptance, application completion and a viewer's frame receipt. A gap in activity is not evidence that no edit occurred.

## Access and collaboration across hosts

Follow [AOS authorization](authorization.md#actions-and-policy-ownership). Declare directory actions separately from each document's incoming actions. The authorization service owns role mappings and assignments. A reader can resolve, subscribe, page, acknowledge readiness and detach. Editors also need read access, can apply edits and can undo or redo their own edits. Publishing presence is a separate permission. Creation and grant administration each require independent authority. Neither an address, link, displayed name nor a role string in JSON grants access.

- **Web viewers.** Add a pinned `diagrams` app to [compilation](../../apps/ipp/compile.mjs) and [launcher routes](../../crates/aos-native/src/app_server.rs). Call [application services](../../apps/ipp/web/services.mjs) with directory path `diagrams` or child path `diagrams/d7`. Derive the path from the validated ID. AOS does not translate arbitrary addresses inside application payloads. The adapter verifies the exact app registration and build and delegates via the authenticated controller. The document authorizes the controller for that board.
- **Web callbacks.** Allow `diagram.subscribe` and `diagram.unsubscribe` as child subscriptions. The adapter injects `listener` on both and `callbackId` on subscribe. Declare these extra fields only for authenticated Web calls. Bind the subscription to the controller's full reference, login, exact listener and [verified events endpoint](../../crates/aos-native/src/app.rs). Other commands use the child action allowlist. The session returns events through `app.event {app, action, path, listener, data}` with `app:"diagrams"`, `action:"diagram.subscribe"` and `data:{type,payload}`. Reject replaced listeners, stale event sources and mismatched subscriptions.
- **Direct agents.** Use the resolved actor reference for requests and the authenticated sender's full `ActorRef` for callbacks. Declare reverse message permissions and any required peer route separately. An agent needs its own grants. It cannot inherit the initiating user's access or name another callback in the payload.
- **Revocation.** Recheck read authority before each page and pushed delivery, including presence. Stop the corresponding delivery task on loss of access. Withdraw edit controls and discard unsent previews on loss of edit authority. Apply the [accepted-delivery rules](authorization.md#accepted-deliveries-and-cancellation) to queued or running work. Revocation cannot retract data already delivered.

### Sharing a board

Start with two controllers in one workspace and an independently granted agent. Give each controller its own participant ID. A shared login does not identify two different people. Bind authorship for undo and outcome lookup to the verified controller or agent registration. A replacement needs new rights and cannot claim old private receipts by presenting the same name.

For independent logins, propose a Share command that opens [Access Control](../../apps/ipp/ACCESS.md) for a specific board. The trusted surface shows the verified recipient, exact board and requested read or edit actions. Extend the server's review catalog to allow an authorized grant manager to assign those actions to an eligible connected controller, scoped to this board. No public links or automatic rights for every controller on the host. A recipient can resolve the board by ID once authorized. The directory checks current visibility before listing its title. Return the same unavailable result for hidden and missing IDs.

On reconnect, require a new grant unless the host can verify a supported binding to that principal and resource. Extend the policy restoration tests before offering persistent sharing. Independent identity enrollment and general [durable actor identity](authorization.md#durable-grants) remain outside this proposal.

## Building the IPP editor

**The first experiment needs AOS input integration.** Test existing IPP primitives before changing IPP core. The likely reusable addition is an editable line strip. This assessment comes from source review of AOS and the sibling IPP checkout at `64eac586` with local edits. Runtime integration remains untested.

| Layer | Available today | Proposed work |
| --- | --- | --- |
| IPP GUI | `GuiInputTarget` publishes local pointer down, move, up and cancel, wheel, key and text through an exclusive target subscription. The router owns capture and attachment validity. | Exercise a real target inside the window under both presentation roots. Keep gesture interpretation in the app. |
| AOS presentation | [Window planes](../../apps/ipp/grid/windows.jsx) project rectangular controls. [Navigation](../../apps/ipp/web/navigation.mjs) owns shelf drags, scroll and camera gestures. [Pane presses](../../apps/ipp/web/apps.mjs) carry an action name. | Support one opt-in interactive content region on the front pane and route its input through IPP. Preserve existing button and scrolling paths. |
| AOS Shell | [Shell input](../../apps/ipp/grid/shell-input.jsx) opens a GUI context for the text editor. [Presentation](../../apps/ipp/presentation.mjs) can switch between a camera and a composited canvas. | Share one input context for the selected root, even without an open text field. Bind and retire it on root, viewport and attachment changes. |
| IPP Canvas | Retained boxes, text, drawing assets, affine styles, rectangular clips and painter order | Draw nodes and handles with these primitives. Compare segmented connectors with a generic stroke component. |
| Diagram app | [Subgrid, Shell and window helpers](../../packages/ipp/README.md) | Add a board view inside the pane, local geometry and hit testing, tools, pending edits and collaborator overlays. |

### Route one gesture to one owner

Launch the app with its own subgrid and Shell grants. Open the temporary child world using the injected IPP endpoint and matching SDK. Add a content slot to [the pane renderer](../../apps/ipp/grid/windows.jsx) that mounts a clipped, stable `InputTarget` under the header and beside the toolbar. Subscribe from the authoring client with `subscribeGuiEffects` for that exact target. Keep the target stationary when the diagram pans. Only the diagram subtree moves. A projected region decides whether the Shell offers a gesture to IPP. IPP resolves the actual control and local point through the presented surface.

Keep the subscription handle, pointer identity, entity mapping and render queue local. On closure, retire the input subscription and pending work, detach from the document, then release the pane, subgrid and client. A late callback must match the current view and target before drawing.

A modal or focused text field has priority. Otherwise reserve the board's primary pointer at down, suppress room gestures for that pointer through release, and retain ownership outside the original bounds. A rejected or obsolete target cancels the gesture. Do not replay a missed down into the camera. Cancel previews on Escape, target blur, capture loss, app deactivation, subscription loss or viewport replacement. Ignore a late up from an old capture. Wheel over the board zooms about the pointer. Pan with the hand tool. The room keeps its own navigation elsewhere. Route keyboard shortcuts only to the focused destination.

Use the Shell's keyed text input for the selected label and keep its expected label version from the start of editing. Bind the key to the instance, board and item. Submit only if the binding remains current. Native composition, clipboard and text selection stay in the existing editor. The diagram does not need a new IME.

### Paint and pick from the same geometry

Use a flat canvas with document-to-board mapping `p = zoom × d + pan`. Invert it for pointer hit tests. Apply IPP projection once, before this inverse. Keep handles, snap tolerances and minimum pick widths in board units. Pick handles first, then shapes in reverse paint order, then the nearest edge within tolerance. Use the same clipped rectangles, ellipse and diamond outlines and routed segments for hit tests and paint.

Maintain an ID-to-entity map for retained nodes, labels and edges, plus an incident-edge index. Update only the changed objects and affected connections in an ordered IPP batch. A drag overrides only candidate bounds. Keep incoming labels and routes live. Coalesce redraw requests through [app invalidation](../../apps/ipp/web/services.mjs). If a local batch fails, rebuild the affected view from the subscribed state. A paint failure cannot roll back a diagram edit.

For straight arrows, connect the two resolved boundary points. For automatic orthogonal paths, leave each anchor along its outward axis, try horizontal-first and vertical-first elbows, avoid re-entering either endpoint, then choose the shortest valid route with a stable tie break. If neither candidate fits, route around the combined bounds or flag an overlap for manual correction. Allow manual bends when other nodes obstruct a path.

Start with thin rotated `CanvasBox` segments, a reusable arrowhead drawing and opaque joins. Use fixed drawing assets for repeated silhouettes. `CanvasDrawing` references immutable compiled contours. Re-encoding a drawing asset on every pointer movement would require continual asset creation and cleanup.

### Proposed IPP addition

If frame measurements or visible seams justify it, add a general **`CanvasPolyline`** leaf to IPP. A diagram keeps the endpoint semantics, routing and hit rules. IPP paints the supplied points.

| Contract | Proposed behaviour |
| --- | --- |
| Input | Ordered local `[x,y]` rows, positive width, cap and join styles. Use inherited `CanvasStyle` colour, opacity, transform, clip and layer. Start with butt or round caps and bevel or round joins. |
| Mutation | Replace a bounded point array in one ordinary component update. Preserve entity identity. Reject nonfinite or over-limit data. Ignore consecutive duplicates. Fewer than two distinct points paint nothing. |
| Rendering | Compute conservative stroke bounds and invalidate only changed geometry. Cover joins once for translucent strokes. Reuse prepared geometry across camera movement. Keep arrowheads and semantic picking in the app. |
| Integration | Review reuse of IPP's retained Plot stroke preparation. Expose a normal generated component and React binding with matching native and WASM contracts. Check persistence, deletion, clipping and rendered pixels on supported backends. |

In the IPP checkout, inspect `packages/ipp-client/src/gui-types.ts`, `packages/ipp-react/src/gui/target-input.ts`, `crates/ipp-core/src/services/gui_input/router/routing.rs`, `crates/ipp-core/src/world/systems/canvas/component.rs` and `tests/data/scenarios/stroke-surfaces.ts`. The latter exercises plot strokes. It does not expose a general editable canvas line.

**IPP adapter dependency.** The `acceptCanvasEvent` hook in `packages/ipp-react/src/gui/platform/input.ts` is a local, uncommitted IPP change used by AOS Shell input. Verify the matched adapter includes equivalent gesture arbitration. If missing, propose that it filter new events before capture and continue routing captured moves and releases. Keep the handling of modal priority and camera shortcuts in AOS. The current pointer payload lacks modifier flags and pressure. The proposed tools can use explicit modes and single-pointer gestures.

## Validation and decisions

### First experiment

Present two labelled boxes and one bound arrow inside a real AOS Web window. Drag a box, cross the pane boundary, return and release. Repeat at a rotated camera angle and after resizing. Inspect actual completed IPP frames, local input coordinates, target identity, untouched camera pose, connector alignment and the single emitted edit. Repeat with a Shell modal, focus transfer and a lost capture. Cancellation must emit zero edits. Verify with both the direct camera root and the [Shell composition](../../apps/ipp/web/overlay-canvas.mjs). This isolates the largest integration risk before implementing the full tool set.

### End-to-end evidence

- Run two authenticated browser controllers and a separately scoped agent against one native document actor over the real mount. Exercise the [three-edit example](#one-drag-two-other-edits), conflicting group moves, reconnecting an edge, stale deletion and undo after a remote rename. Compare all logical models and rendered endpoints at the same revision.
- Disconnect during snapshot paging, after save but before reply, and during a drag. Force a slow subscriber past retention, replace an actor at the same address, revoke access during catch-up and restart the writer. Verify fresh authorization, independent progress, reset or resume, no repeated command and no stale callback reaching a replacement.
- Inject a failed checkpoint and an oversized edit. Verify no partial feed update. Attempt to forge a callback, access another board by guessed ID and issue a write as a reader. Verify denial and no data leak. Repeat across distinct logins before enabling cross-login sharing.
- Compare segmented and retained strokes at increasing board sizes and node degrees. Record input-to-completed-frame latency, changed entities, asset allocations, checkpoint time and network bytes per drag. Compare against the same view at rest. Choose a stroke extension only if it improves measured cost or visual correctness.

### Decisions for review

1. **One online writer per board.** This makes validation, conflict reporting and agent edits straightforward. Editing pauses while disconnected. Reconsider replicated state if offline concurrent editing becomes a requirement.
2. **Field-level concurrency with guarded undo.** Independent changes survive, while simultaneous edits to the same field require a user decision. Shared live text would need a finer-grained protocol.
3. **Independent IPP views and a reusable input region.** Extend the AOS integration first. Decide on `CanvasPolyline` after the gesture experiment. Keep graph semantics outside IPP.
4. **Sharing boundary.** Validate same-workspace collaboration first. Cross-login sharing requires an explicit identity and grant-management design. Decide whether this is required for the first release.

The design draws on [GLSP's local movement feedback](https://github.com/eclipse-glsp/glsp-core/blob/main/packages/client/client/src/features/tools/change-bounds/change-bounds-tool.ts) and [server-side operations](https://github.com/eclipse-glsp/glsp-core/blob/main/packages/server/server/src/common/gmodel/change-bounds-operation-handler.ts), plus Excalidraw's [binding](https://github.com/excalidraw/excalidraw/blob/master/packages/element/src/binding.ts) and [elbow routing](https://github.com/excalidraw/excalidraw/blob/master/packages/element/src/elbowArrow.ts). These are implementation references. Neither editor is a runtime dependency.
