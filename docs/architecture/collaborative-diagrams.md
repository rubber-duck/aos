# Collaborative diagrams in AOS

**Design proposal for review · 19 December 2026**

This proposal extends the [AOS application model](../architecture.md) and [IPP integration](ipp-worlds.md). All diagram messages, limits and new components below await review.

Mira pastes a Mermaid flowchart. AOS offers an editable scene with clients above the actors they call and storage below. She drags a service across the Actors plane while Leon, looking straight down in Plan, renames it. An agent connects the service to a queue on another level. The arrow follows the drag. Undoing the move preserves both the rename and the connection.

**Use one shared graph with a three-dimensional layout.** One server-side TypeScript document actor per open board owns meaning, geometry and edit order. Every viewer owns a camera. Plan, Spatial and a slice through one level all edit the same objects. Flat drawings start on one plane. A spatial drawing can use the full volume, including rotated objects and paths between arbitrary ports. A change of viewpoint never rewrites the drawing.

**Implement Mermaid parsing and automatic layout in the TypeScript actor application.** The app can reuse the same [graph and layout modules](diagram-layout.md#typescript-application-modules) for server jobs, local previews and agent-authored diagrams. IPP presents geometry and handles interaction. The Rust host supplies ordinary actor services.

![One Mermaid graph viewed from above and from an oblique angle. The oblique view separates Clients, Actors and Storage by height.](diagram-views.svg)

[Shared model](#shared-graph-layout-and-view) · [Actor protocol](#actor-protocol) · [Automatic 3D layout from Mermaid](diagram-layout.md) · [IPP requirements](#building-the-ipp-editor) · [Decisions](#decisions-for-review)

## What the user can do

Open a board from a permission-filtered list, follow a reference or import a [Mermaid flowchart](diagram-layout.md#worked-example). The header shows the title, collaborators, read-only status and pending edits. Offer Select, Pan, Orbit, Shape, Text, Group and Connector, with secondary controls in the Shell on narrow panes. A selection exposes ports, size, rotation, position, pinning and style.

- **Plan** looks down on the XZ plane. Draw a flat flowchart, snap to guides, edit labels, use a marquee or nudge a selection. Choose an active height. Show other levels as context, with a level picker when footprints coincide. A drag changes X and Z and preserves each selected object's height and rotation.
- **Spatial** opens an oblique orthographic view with orbit, pan, fit and optional perspective. Create on the active plane. Drag an existing object on the parallel plane through its centre. Pull the height handle to change levels, enter coordinates or choose another axis, face or rotation ring explicitly. Show the destination, alignment guides and a shadow on the reference plane. A pointer alone cannot determine depth.
- **Focus** isolates a group, level or selected path. Show boundary stubs to hidden endpoints. An exploded view temporarily increases level spacing and moves labels and connectors with their owners. Use it for inspection. Return to actual coordinates before editing geometry. Collapse and expand groups locally.
- **Live** is an optional overlay in either view. A viewer can explicitly bind diagram IDs to independently authorized, read-only AOS observations. Show activity on edges and stale or missing observations distinctly. Keep bindings, timestamps and samples out of shared geometry, presence, exports and undo. Stop and clear them on revocation. Drawing or importing an actor name never resolves it or changes routing, permissions or execution.

Drag from a highlighted port to another port, or tap both in order. Drag an endpoint to reconnect. Use explicit bends to override routing. Enter edits a plain-text label. Escape cancels the gesture or draft. Delete previews affected connections. Provide a searchable outline with the same select, connect, move, rotate and level controls for keyboard users and obscured items. Show collaborator names as well as colours.

The first useful editor includes shapes, solids, groups, cross-level connections, guarded undo and redo, and an automatic layout preview. Online editing pauses on disconnection. Freehand ink, images, character-level co-editing, offline branches and round-trip source synchronization are separate extensions.

## Shared graph, layout and view

| State | Owner | Contents |
| --- | --- | --- |
| Graph | Document actor | Stable IDs, shapes, named ports, directed or undirected edges, groups, labels and optional import identities |
| Layout | Same actor and revision | Positions, extents, orientations, pin constraints, port anchors, route modes and paths in diagram units |
| View | Each application instance | Camera, projection, active plane, zoom, slice, exploded spacing, label visibility, focus and selection |

Use one canonical layout initially. This makes a move visible to every collaborator and avoids reconciling multiple arrangements. A separate automatically flattened export can be derived later. Plan projects the actual layout, so two objects above one another can coincide. A slice and outline keep both reachable. A camera bookmark, if shared, must be opt-in for recipients.

Use a right-handed frame with +X right, +Y up and +Z towards the front. Plan looks along −Y with −Z at the top. Its screen axes are (+X, +Z). A new flat board has Y = 0. Positions are centres, sizes are full positive local extents and rotations are unit quaternions in `[x, y, z, w]` order. Specify one uniform conversion to IPP metres at the view boundary. Keep shelf placement, IPP entity IDs, device pixels and room coordinates out of the document. Validate finite ranges, quantize positions to 1/1024 diagram unit and normalize nonzero rotations to a canonical sign before comparing values.

## Ownership

```mermaid
flowchart TB
  subgraph Browser["Each browser"]
    I["IPP scene"] <-->|input and paint| V["App actor"]
    V <-->|app.call and app.event| C["Controller and services"]
  end
  F["Directory"] -->|open or create| D["Document actor"]
  C <-->|edits and updates| D
  A["Agent"] <-->|edits and updates| D
  D <-->|snapshot and proposal| L["Layout actor"]
  D -->|checkpoint| DB[("Managed state")]
  classDef client fill:#e7f6f3,stroke:#167467,color:#123937
  classDef server fill:#eaf1ff,stroke:#36609c,color:#102e53
  class I,V,C client
  class F,D,A,L,DB server
  style Browser fill:#f6faf9,stroke:#91b8b2,color:#123937
```

| Owner | Responsibility | Lifetime |
| --- | --- | --- |
| TypeScript directory actor | Allocate opaque document IDs, filter discovery, resolve one live writer per ID and arrange scoped access through a trusted launcher | Independent of any tab |
| TypeScript document actor | Serialize operations, validate graph invariants, save the model, publish revisions and manage transient subscribers | Closing a view detaches only that view |
| TypeScript layout actor | Parse bounded input, score placements and route edges against a frozen graph | One active job per worker with bounded memory and a finite lease |
| Browser app actor | Hold the subscribed model, cursor, camera, active plane, drafts, undo targets, gesture state and derived geometry | One local view per open board per app instance |
| IPP and the Shell | Present retained entities, route input, provide chrome, focused text entry and accessible keyboard commands | Local to a presentation and its current attachment |
| Agent | Inspect the logical document, submit a bounded batch and observe the outcome | Needs no IPP session or simulated pointer |

Package the editor as a bundled TypeScript browser application and the directory, document and layout actors as [AOS package exports](packages.md#package-ownership) built for the native host. Implement the actors with [`defineActor` and `message`](../../packages/aos/index.ts). Importing an ordinary TypeScript module shares code. A separate actor provides an independent execution context. Keep all shapes in the same writer so a group move is one edit.

Use a trusted factory to launch scoped actors with exact package versions, bindings and minimum grants. The [native JavaScript host](../../crates/aos-native/src/js_host.rs) runs each actor in its own V8 isolate and thread. It currently requires administrative authority for `ctx.spawnScoped`. Prelaunch a small bounded set of layout actors and one document for the first experiment. Dynamic creation needs a trusted launch path. Keep administrative rights out of the editor, document and layout actors.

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

Keep an ordered queue per subscriber with one outstanding change. Dispatch with `ctx.send` and return control to the writer. A direct observer sends `diagram.received {subscription, cursor}` as a new message after applying the change, including when acknowledging a duplicate. For Web, the session awaits `app.received` through the events adapter and forwards the acknowledgement to the document. Neither response waits for drawing a frame. The writer must never wait inside its handler for an acknowledgement that needs the same inbox.

On history overflow, send `diagram.reset {subscription, reason}` and release the subscription. A timeout leaves delivery uncertain. Stop the failed task. To detect a lost final update even on a live link, the delivery task sends `diagram.idle {subscription, cursor}` every 15 seconds of document inactivity while attached. It uses the acknowledged cursor and the same callback path. A mismatch or 45 seconds without a change or idle signal marks the view stale and triggers resubscription if authorized. This server push avoids polling the document. Stop on unsubscribe, revocation or link loss. An `ActorGone` retires the exact subscription. A replacement must subscribe again.

### Document and edits

A snapshot contains a versioned title and the following records. Each has an opaque ID, kind, creation order, record version and independent field versions. Every record and its ports must fit a page. An optional immutable source key identifies an imported item. The [layout design](diagram-layout.md#import-contract) defines its scope.

| Record | Stored data | Independently guarded fields |
| --- | --- | --- |
| Shape | Rectangle, ellipse, diamond, text, box or cylinder with pose, size, ports and optional group | `pose`, `size`, `ports`, `group`, `pins`, `label`, `style` |
| Group | Logical container, optional parent group and layout hint such as a preferred height | `group`, `hint`, `label`, `style` |
| Edge | Source and target ports, direction, route mode, optional manual bends, derived automatic route, label and style | `connection`, `label`, `style` |

**Geometry.** A shape's `pose` is a position and rotation. Flat shapes lie in local XZ with a small positive pick thickness. A cylinder's axis is local Y. Each port has an ID unique to the shape, a point normalized by its local half-extents on the actual boundary, and an outward unit normal. Scale the point, rotate it and translate it by the pose. Transform the normal by the inverse transpose and renormalize. Offer standard face centres by default. Validate anchors against the silhouette, including curved sides. Resizing keeps IDs. Removing a port requires reconnecting or removing all its edges in the same edit.

**Containment.** Group membership forms a forest. World-space poses are independent of group membership. Derive enclosures from member bounds. Reparenting preserves the pose. A group transform expands to one atomic change over its descendants. Guard the membership set and all affected poses, sizes and manual paths against the starting revision. Transform internal manual bends with the group and keep external bends fixed. A pin fixes the specified position axes for layout. Manual moves are allowed and update the pin's reference position. A level hint guides layout without constraining a free drag.

**Connections.** Endpoints are `{shape, port}`. Direction is forward, both or none. Preserve parallel edges, feedback and self-loops. Store manual bends as absolute [x, y, z] points. Straight paths need only endpoints. For orthogonal paths the writer maintains [derived interior points and routing status](diagram-layout.md#routing-between-ports) in the edge record. Changing a derived path updates the record version and the feed, leaving the authored connection version intact. Recompute affected paths on undo. During a drag, approximate them locally. Draw from the committed paths after the feed catches up. A slice cannot change a route.

| Command | Meaning |
| --- | --- |
| `diagram.apply {requestId, epoch, ops}` | Submit one ordered, all-or-none document edit |
| `diagram.undo {requestId, epoch, edit}`, `diagram.redo {requestId, epoch, edit}` | Submit a guarded inverse of one's own retained edit or undo |
| `diagram.outcome {requestId}` | Read the caller's retained write result after an uncertain reply |

The subscription supplies `epoch`, an opaque identifier for the current execution. Use a fresh request ID for each intent. One batch can contain the following operations.

| Operation | Inputs and rules |
| --- | --- |
| `shape.add`, `group.add`, `edge.add` | Fresh ID and initial fields. Validate references against the candidate model, including preceding creates. |
| `pose.set`, `size.set`, `ports.set`, `group.set`, `hint.set`, `pins.set`, `label.set`, `style.set` | ID, expected field version and replacement value. A multi-selection supplies one operation per field. Include extra `requires` field versions when the gesture depends on them, for example size during a resize about a fixed face. |
| `group.transform` | Group ID, expected document revision, pivot, rotation and translation. Expand and validate the entire transform within the batch limit. |
| `connection.set` | Edge ID, expected connection version and complete new endpoints, direction, mode and bends. Guard both ports fields if relying on the original anchors. |
| `items.remove` | Explicit IDs and expected whole-record versions. Include all incident edges. Reparent or delete members of a removed group. A newly connected edge makes a stale delete fail. |
| `title.set` | Expected title version and replacement text. |

Allocate fresh, opaque item IDs in the client so an agent can name both ends of a connection in one batch. Reject collisions, reuse of retired IDs, dangling references, cyclic containment, unknown style fields, invalid geometry, repeated writes to the same field and inconsistent deletes. Treat labels as plain text. Validate every operation against a private candidate and validate the final graph before saving. One effective batch increments the document revision once. Stamp each written field and affected record with that revision. Preserve untouched versions. An empty change returns `unchanged` with no new revision.

Return `diagram.result {requestId, status, edit?, revision?, conflicts?}`. A successful save returns `applied` and a server-issued edit ID. A stale write returns `conflict` with affected IDs, fields and current versions to authorized readers. Other outcomes include `invalid`, `capacity`, `staleEpoch`, `saveFailed`, `expired` and `unknown`. Authorization failures use the host error path. A rejected batch publishes no partial change. An applied reply can precede or follow the corresponding event. Only the ordered feed advances the shared view. A mailbox receipt proves acceptance only.

### One drag, two other edits

Suppose box `api` has pose version 12. Alice starts dragging it in Plan at document revision 18. Bob renames the box at 19 in Spatial. At 20 an agent connects two existing shapes by sending this `diagram.apply` payload. The named ports already exist at different heights.

```json
{
  "requestId": "connect-52",
  "epoch": "run-4",
  "ops": [
    {
      "op": "edge.add",
      "id": "jobs",
      "connection": {
        "source": { "shape": "api", "port": "out" },
        "target": { "shape": "queue", "port": "in" },
        "direction": "forward",
        "mode": "straight",
        "bends": []
      },
      "label": "Enqueue",
      "style": { "stroke": "#20465B" }
    }
  ]
}
```

Both changes appear beneath Alice's local preview. On release Alice sends this `diagram.apply` payload. Plan preserved Y = 96 and the original rotation.

```json
{
  "requestId": "move-73",
  "epoch": "run-4",
  "ops": [
    {
      "op": "pose.set",
      "id": "api",
      "expected": 12,
      "value": { "position": [320, 96, 144], "rotation": [0, 0, 0, 1] }
    }
  ]
}
```

The actor can accept the move because the pose version is still 12. It returns `{"requestId":"move-73","status":"applied","edit":"edit-21","revision":21}` to Alice. Bob's viewer receives the following `diagram.changed` payload. IDs and cursors are illustrative.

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
      "kind": "box",
      "order": 7,
      "pose": { "position": [320, 96, 144], "rotation": [0, 0, 0, 1] },
      "size": [144, 48, 64],
      "ports": [{ "id": "out", "point": [1, 0, 0], "normal": [1, 0, 0] }],
      "group": null,
      "pins": [],
      "label": "Public API",
      "style": { "fill": "#20465B" },
      "version": 21,
      "versions": {
        "pose": 21, "size": 7, "ports": 7, "group": 7,
        "pins": 7, "label": 19, "style": 7
      }
    }
  ],
  "remove": []
}
```

Both views resolve `api.out` to [392, 96, 144] and redraw the straight link. No edge field changed. Keep Alice's outline pending until the feed covers her applied revision, even if the reply arrives first. If Bob had lifted or rotated the box, the pose guard would fail, including a height change invisible from above. Show the difference in Spatial and offer to discard or explicitly reapply the planar displacement to the latest pose. Cancel if the shape disappeared.

Undo checks the original author's identity and the current versions of the fields it would restore. Undoing a create also checks for intervening edits and new incident edges. Undoing a deletion requires its retained tombstones and valid endpoints. A successful inverse produces a new revision and fresh field versions. Redo targets that inverse. Refuse a stale, foreign or expired inverse with a specific reason. This preserves unrelated collaborators' edits without rewinding the document.

### Layout and import protocol

The document actor handles **Arrange** on an existing board and **Import Mermaid** through the same protocol. Both generate a private preview against a frozen revision. The [TypeScript layout actor](diagram-layout.md#layout-actor-protocol) receives only the authorized inputs and cannot publish edits. It runs the expensive computation outside the writer and the IPP input loop. A browser can preview a draft locally using the same modules. Only the server proposal can be committed.

| Request or event | Behaviour |
| --- | --- |
| `diagram.layout.start {requestId, subscription, epoch, baseRevision, input, mode}` | Require an attached, ready editor with layout permission at the current revision. Return `{status:"accepted", job}` after reserving capacity. Input is `{kind:"board", ids?}` or `{kind:"mermaid", stream:{name}}`. Mode is `auto`, `flat` or `spatial`. |
| `diagram.layout.result {subscription, requestId, job, status, baseRevision, proposal?, summary?, diagnostics?, next?}` | Private push through the subscription. Report ready, invalid, conflict, failed, cancelled or expired. Ready names an immutable proposal, algorithm version, changed counts, chosen layout, comparison and first page token. |
| `diagram.layout.page {subscription, proposal, next}` | Return `{baseRevision, upsert, remove, next?}` for that proposal. Reconstruct the preview over the matching baseline. Keep the subscribed document live and visually distinguish the preview. |
| `diagram.layout.cancel {subscription, job}` | Release the caller's job or proposal. Discard late completions. A cancellation cannot retract a completed edit. |
| `diagram.layout.commit {requestId, subscription, epoch, proposal, baseRevision}` | With a fresh write ID, recheck authority and matching author, subscription, document, epoch, proposal lifetime and exact revision. Return the ordinary `diagram.result`. Store the accepted graph, poses and routes as one guarded edit. |

Bob can request an automatic layout of the [sample flowchart](diagram-layout.md#worked-example) via `diagram.layout.start` after registering the input stream. To rearrange the existing board instead, supply `{"kind":"board"}` as the input and a fresh request ID.

```json
{
  "requestId": "import-74",
  "subscription": "bob-view-2",
  "epoch": "run-4",
  "baseRevision": 21,
  "input": {
    "kind": "mermaid",
    "stream": { "name": "/uploads/_streams/flow-74" }
  },
  "mode": "auto"
}
```

Bind previews to the exact subscription. Discard the private preview on disconnect. The document and committed edits remain independent of it. Limit each subscription to one active job or proposal. Deduplicate starts by author, subscription and request ID while retained. Include the request ID even if the result arrives before the acceptance reply. Direct clients acknowledge the terminal event with `diagram.layout.received {subscription, job}`. Web uses `app.received`. Neither advances the document cursor. A lost terminal delivery retires the subscription. Reattach normally and explicitly request a new preview if needed.

Reject stale proposals with `conflict`, even after an unrelated edit in this first design. Never overwrite another participant's recent move or pin. On commit check retained write receipts before requiring a live proposal so a lost reply can be resolved through `diagram.outcome`. Undo restores the prior authored records using ordinary field guards. For an imported create, subsequent manual edits or links can therefore block undo of the import.

Treat layout as a dedicated bounded operation. It can replace more than 32 fields without streaming partial edits to the board. Validate the entire candidate and reserve room for its inverse before saving. For a change larger than one delivery, record a snapshot boundary in the revision history and send `diagram.reset` to affected viewers. A resume across that boundary must take a fresh paged snapshot. Keep the old scene visible but read-only until the new baseline is complete. A failed parse, expired preview, invalid route constraint or capacity failure leaves the board untouched.

### Presence and recovery

Opted-in subscribers send `diagram.preview {subscription, seq, gesture, revision, selection, point?, plane?, poses?}` or `diagram.leave {subscription, seq}` to clear the preview. The server binds a participant ID and display label to the authenticated session. It sends `diagram.presence {subscription, participant, seq, sample?}` to opted-in viewers. Omitting the sample clears the preview. Send a participant list on ready and publish joins and departures. Express the hit point, construction plane and tentative poses in diagram coordinates. Omit the point on a miss. Reproject for each local camera. Indicate the level of a collaborator outside the visible slice, suppress stale object previews and keep overlays out of picking. Camera following is opt-in and separate from an edit. A preview never reserves an object or supplies the final geometry for a command.

Coalesce movement to at most 20 samples per second per sender while input changes. Keep only the newest pending sample per participant, drop older sequence numbers and expire idle outlines after two seconds using the receiver's clock. Clear them on release, cancel, replacement or detach. Drop previews before delaying a document update. Keep presence outside history, checkpoints and the revision sequence. These are starting limits for measurement.

After a lost reply, query `diagram.outcome` once under the original verified identity. Save the operation identity, normalized request and applied result with the model. A repeated request from that author with the same ID and body returns the retained result. Different content under the same ID is an error. Recheck access before answering. If no record remains, report `unknown`, reconcile the board and require a new explicit intent. Never automatically resend a write on reconnect. An old epoch cannot initiate a new edit.

A browser link loss follows the [existing surface teardown](ipp-worlds.md). Discard transient overlays. On return, reauthenticate, resolve, rebuild local IPP handles and subscribe with any matching cached model and cursor. A newly loaded writer has a new epoch and provides a snapshot. There is no promise that an unsent local draft or transient stream survives a disconnect.

### Storage, limits and inspection

Use [TypeScript managed state](packages.md#framework-state-and-observation) with one stable address and package slot per board. Keep the title, revision, records, retired IDs, creation identity and bounded receipts and inverses in a single versioned record. Declare `stateVersion`, provide `migrate` for changes and project only safe summary fields through `inspect`. Keep subscription handles, IPP objects, job queues and drafts outside managed state.

Recheck guards against the current state inside a single awaited `ctx.update`. Install the validated candidate and receipt together. After the save succeeds, enqueue one domain change or reset and return the applied result. The SDK's inspection delta covers only the summary. Keep the resumable diagram feed separate. A definite failed save leaves the old view in place. On ambiguous storage completion or a version mismatch, stop writes and reload before deciding the outcome. A stopped writer cannot be replaced until it has relinquished the store. This does not establish crash durability or exactly-once execution.

Start with 32 expanded operations per ordinary batch, 32 KiB of encoded data per page or change, 256 recent changes in memory, up to 128 edits of undo and receipt history and a 30-second snapshot lease. The [native managed-state backend](../../crates/aos-native/src/persistent_files.rs) limits the complete encoded record to **1 MiB**, including wrappers. Count the graph, tombstones, receipts and inverses against that budget. Evict older history first and reject an oversized candidate with `capacity`. A named stream does not increase checkpoint capacity. Measure full-record writes and review a larger storage design before increasing this limit.

Check complete wrapped messages against the [64 KiB control limit](../../crates/aos-core/src/lib.rs). Page snapshots and proposal diffs by complete record. Count derived path updates in the delivery budget. Use the same snapshot boundary for any oversized revision, including undo. Reject an unpageable record before saving. Keep previews in bounded memory outside the checkpoint, initially for 60 seconds after completion. Store accepted import identities, constraints, routing version and geometry so reopening never runs a layout solver. Source files and binary assets travel by named streams separately from control JSON and the local IPP binary channel.

Expose only authorized summary data such as revision, element count and health through `get-state`. Keep checkpoint contents private. Record the authenticated initiating actor, request, causation, outcome and resulting revision in activity, without recording keystrokes or preview traffic. Distinguish router acceptance, application completion and a viewer's frame receipt. A gap in activity is not evidence that no edit occurred.

## Access and collaboration across hosts

Follow [AOS authorization](authorization.md#actions-and-policy-ownership). Declare directory actions separately from each document's incoming actions. The authorization service owns role mappings and assignments. A reader can resolve, subscribe, page, acknowledge readiness and detach. Editors also need read access, can apply edits and can undo or redo their own edits. Publishing presence and requesting layout are separate permissions. Layout commit additionally requires edit authority. Reading a private proposal requires its author binding, subscription and current board access. Import requires an authorized source stream. Creation and grant administration each require independent authority. Neither an address, link, displayed name nor a role string in JSON grants access.

- **Web viewers.** Add a pinned `diagrams` app to [compilation](../../apps/ipp/compile.mjs) and [launcher routes](../../crates/aos-native/src/app_server.rs). Call [application services](../../apps/ipp/web/services.mjs) with directory path `diagrams` or child path `diagrams/d7`. Derive the path from the validated ID. AOS does not translate arbitrary addresses inside application payloads. The adapter verifies the exact app registration and build and delegates via the authenticated controller. The document authorizes the controller for that board.
- **Web imports.** Use the [browser SDK's upload operation](../../runtime/browser/host.mjs) where its ownership rules permit. Bind the UTF-8 upload to this app registration, authenticated controller, document and request. An upload owned by one actor cannot be assumed readable by the layout actor. Verify the consumer binding or arrange a scoped handoff through the app service. Require explicit EOF and release resources on completion, failure or cancellation. The JSON call path alone does not establish that handoff.
- **Web callbacks.** Allow `diagram.subscribe` and `diagram.unsubscribe` as child subscriptions. The adapter injects `listener` on both and `callbackId` on subscribe. Declare these extra fields only for authenticated Web calls. Bind the subscription to the controller's full reference, login, exact listener and [verified events endpoint](../../crates/aos-native/src/app.rs). Other commands use the child action allowlist. The session returns events through `app.event {app, action, path, listener, data}` with `app:"diagrams"`, `action:"diagram.subscribe"` and `data:{type,payload}`. Reject replaced listeners, stale event sources and mismatched subscriptions.
- **Direct agents.** Use the resolved actor reference for requests and the authenticated sender's full `ActorRef` for callbacks. Declare reverse message permissions and any required peer route separately. An agent needs its own grants. It cannot inherit the initiating user's access or name another callback in the payload.
- **Revocation.** Recheck read authority before each page and pushed delivery, including presence and private layout results. Stop the corresponding delivery task on loss of access. Withdraw edit controls and discard unsent previews on loss of edit authority. Apply the [accepted-delivery rules](authorization.md#accepted-deliveries-and-cancellation) to queued or running work. Revocation cannot retract data already delivered.

The TypeScript actor can check the current request with `ctx.auth.caller`. An asynchronous layout result comes from a worker, so that check alone cannot establish the original viewer's continued access. Verify the authenticated subscription and current delivery grant at the controller or host boundary before releasing data. Require this check for direct subscriptions as well. If a trusted check is unavailable, stop delivery. Prove these bindings with real revocation tests before enabling cross-login collaboration.

### Sharing a board

Start with two controllers in one workspace and an independently granted agent. Give each controller its own participant ID. A shared login does not identify two different people. Bind authorship for undo and outcome lookup to the verified controller or agent registration. A replacement needs new rights and cannot claim old private receipts by presenting the same name.

For independent logins, propose a Share command that opens [Access Control](../../apps/ipp/ACCESS.md) for a specific board. The trusted surface shows the verified recipient, exact board and requested read or edit actions. Extend the server's review catalog to allow an authorized grant manager to assign those actions to an eligible connected controller, scoped to this board. No public links or automatic rights for every controller on the host. A recipient can resolve the board by ID once authorized. The directory checks current visibility before listing its title. Return the same unavailable result for hidden and missing IDs.

On reconnect, require a new grant unless the host can verify a supported binding to that principal and resource. Extend the policy restoration tests before offering persistent sharing. Independent identity enrollment and general [durable actor identity](authorization.md#durable-grants) remain outside this proposal.

## Building the IPP editor

**Use a real IPP scene for both views.** Give the diagram its own camera inside the app. Compose that output into the pane on its allocated subgrid. Plan selects an orthographic camera above the same entities. Spatial changes the camera and exposes depth controls. This costs a camera pass and requires input mapping through the pane, but keeps navigation independent of the World Manager and bounds the diagram visually. A later in-room presentation could attach geometry directly to the shelf. The [world contract](ipp-worlds.md) gives the room camera to the World Manager and provides no geometric clipping at a shelf boundary.

This inventory comes from source review of AOS and the sibling IPP checkout at `64eac586` with local edits. The complete AOS presentation path still needs a working experiment.

| Boundary | Available today | Proposed work |
| --- | --- | --- |
| Scene and composition | [Subgrids](../../apps/ipp/grid/subgrid.jsx), [mesh controls](../../apps/ipp/grid/controls.jsx), camera outputs, `FlatSurface`, spatial and output attachments. [Presentation](../../apps/ipp/presentation.mjs) can switch between a direct room camera and [Shell composition](../../apps/ipp/web/overlay-canvas.mjs). | AOS mounts a camera output in a stable [pane slot](../../apps/ipp/grid/windows.jsx), scales its viewport, tracks the exact attachment receipts and retires it on detach. Validate nested composition and depth isolation under both roots. |
| Spatial input | IPP supports opt-in `PickingGeometry`, `GeometryPickQuery`, explicit child-camera paths and `CameraProjectQuery` onto a world plane. Hits identify a world, entity incarnation, part, path, position and publication. | AOS bridges the selected presentation to the scoped app viewport. Resolve pointer coordinates, child view and capture together. Expose only hits from that instance. Test projections before adding engine APIs. |
| Controls and text | IPP `GuiInputTarget` handles local pointer events, wheel, keys and text. [Shell input](../../apps/ipp/grid/shell-input.jsx) opens a GUI context for the editor. [Navigation](../../apps/ipp/web/navigation.mjs) handles room gestures. | Share one input context for the selected root, arbitrate gestures before room navigation and keep native composition and clipboard support in the existing label editor. |
| Paths and annotations | [Shelf connectors](../../apps/ipp/grid/src/lib.rs) use specialized meshes. IPP Plot prepares strokes, camera-facing labels and projected spacing. Canvas supports retained text, boxes, clips and immutable drawings. | Prototype with meshes and projected text. Provide reusable paths and annotations for arbitrary scene entities in IPP, with the contracts below. |
| Editor | [Application, subgrid and Shell helpers](../../packages/ipp/README.md) | The diagram app owns graph interpretation, snapping, grouping, layout choices, route planning, undo, local selection, level visibility and collaborator overlays. IPP receives geometry and styles. |

### Route one gesture to one owner

1. Launch the app with its subgrid and Shell grants. Open the temporary world with the injected endpoint and matching SDK. Mount a separate diagram scene and camera through the pane. Keep an instance-local table from presentation binding, attachment path, entity incarnation and part to the corresponding diagram ID and port. Retain the transform and viewport used for that frame.
2. Give modals and focused text fields priority, then GUI handles and the diagram region. Let the room handle input elsewhere. On down, reserve the pointer while resolving the target. For a tool, use the IPP GUI target and `subscribeGuiEffects`. For geometry, map the pointer to normalized, top-left coordinates in the explicit child camera. A root query cannot guess which child was intended. Do not send both actions or replay a rejected down to room navigation.
3. Pick with the active camera and matching view. A hit's optional `viewPlane` faces the camera. Use the chosen construction plane for placement, including on an empty scene. Project down and subsequent moves onto the same plane, preserve the grab offset and snap in document space. For an axis, choose a plane containing that axis and project the displacement onto it. If the ray is nearly parallel, freeze the last valid position and offer a numeric or alternate-view control.
4. Capture until release or cancellation, even outside the pane. Continue mapping outside coordinates against the captured view. Wheel zooms around the pointer. Pan and orbit only the diagram camera. Freeze camera motion during an object drag. Cancel on Escape, focus or capture loss, app deactivation, subscription loss, resized viewport, replaced root or attachment. Ignore late replies and releases. Reconcile a stale publication before committing. A successful latest-state query alone cannot identify the displayed frame.
5. Keep the gesture, render queue and IPP handles local. On close, retire input, cancel previews, detach from the document, then release the scene, pane, subgrid and client. Bind the Shell's text input key to the instance, board and selected record and guard the label version from the start of editing.

The current `acceptCanvasEvent` hook in `packages/ipp-react/src/gui/platform/input.ts` is a local IPP change used by AOS. Verify the matched adapter ships equivalent filtering before capture and continues routing captured moves and releases. Use explicit tool modes so the first gesture path needs neither pointer pressure nor modifier flags.

### Paint and pick from the same geometry

Maintain an ID-to-entity map for retained nodes, ports, labels, edge segments and controls. Index incident edges and their spatial bounds. Update only affected entities in one ordered IPP batch per local frame. Coalesce redraw requests through [app invalidation](../../apps/ipp/web/services.mjs). If a local batch fails, rebuild from the subscribed state. A paint failure cannot reverse a committed edit.

Use meshes for solids and thin planes for flat shapes. Render ports and handles at a readable projected size. Test handles first, then the nearest eligible surface or path. Pick geometry is separate from visual transparency and ordinary visibility. Use `PresentationGate` to exclude hidden branches from both drawing and picking. Exclude decorative slabs, ghosted levels, movement previews and collaborator cursors from hits. Derive a visible surface proxy for each shape and a tolerance around each displayed line. Favor the nearest depth, with creation order and stable ID as ties. Offer explicit cycling for coincident items. Show arrows and dashed interruptions at depth crossings so a crossing never implies a junction.

### Proposed IPP additions

The following are proposed interfaces. The first experiment can use existing IPP primitives. Prioritize a correct composed-view interaction path, then replace the most expensive or visually inaccurate fallbacks.

| Capability | Reusable contract | First implementation and test |
| --- | --- | --- |
| Camera viewport interaction | An IPP adapter helper binds a selected root, exact camera attachment path, publication, viewport and normalized pointer. Map into the child even over empty space and beyond its bounds during capture. Support world point to screen projection with depth and clip status for batches of handles. | First compose existing queries and known transforms in AOS. Verify screen → plane → screen under DPI changes, perspective, clipping and replaced attachments. Add only missing mapping or projection support in IPP. Stale input must fail closed. |
| Mutable 3D polyline | A retained `SpatialPolyline` takes bounded local XYZ points, width in world units or output pixels, joins, caps, depth policy and optional distance along the path for dashes or pulses. Replacing points preserves identity. Expose segment identity and screen-space tolerance for picking. | Start with segment meshes and separate arrowheads. Check zero-length spans, near-plane clipping, translucent joins, bounds, occlusion and pick alignment across zoom. Compare allocations with the existing mesh path. A 2D `CanvasPolyline` is optional for purely planar overlays. |
| Anchored annotations | Project a world anchor to camera-facing text, optional leader and selectable outline. Expose measured bounds, screen offset, minimum readable size, depth-tested or overlay policy and deterministic collision priority. | Start with projected Canvas text and a stable priority for selection, ports, names and detail. Reuse IPP Plot's label and text preparation where practical. Test overlap, occlusion and jitter through an orbit. Use versioned font metrics for layout, never one viewer's screen measurements. |
| Manipulation tools | Reusable axis, plane, ring and scale handles in the IPP GUI kit. Report begin, constrained update, end and cancel in a supplied local frame. Separate visual width from pick tolerance. | Start with app-drawn handles and existing projection. Test rotated bases, side-on axes and keyboard equivalents. The app supplies snap targets and decides when to emit one edit. |

Review `packages/ipp-client/src/types.ts`, `packages/ipp-client/src/gui-types.ts`, `packages/ipp-react/src/gui/target-input.ts`, `tests/rendering/scenarios/cameras-and-picking.ts`, `tests/rendering/scenarios/composed-camera.ts` and `docs/architecture/rendering.md` in IPP. The composed-camera scenario exercises a child hit, a plane projection and stale attachment rejection. It does not establish that the exact AOS stack works. New component contracts need matching native and WASM bindings, retained updates, teardown and completed-frame tests.

## Validation and decisions

### First experiment

Present the [worked example](diagram-layout.md#worked-example) in a real AOS Web pane. Connect ports on different levels, orbit to see the vertical segment, drag the middle box across the pane boundary and release. Repeat in Plan, with the camera oblique and after a resize. Inspect completed frames, hit IDs, grab offsets, endpoint alignment, level visibility and the unchanged room camera. Expect one edit per completed drag and zero after cancellation. Repeat with a modal, a hidden foreground object, stale attachment and both presentation roots.

### End-to-end evidence

- Run two authenticated browser controllers in Plan and Spatial and a separately scoped agent against one TypeScript document actor on the native host over the real mount. Exercise the [three-edit example](#one-drag-two-other-edits), hidden height conflicts, group changes, stale deletes, port removal and guarded undo. Compare models and resolved world endpoints at the same revision. Cameras and screen positions should differ.
- Parse the [layout fixtures](diagram-layout.md#how-to-evaluate-the-layout) and compare flat and spatial results. Preview while another editor moves a pinned node. Verify rejection without a partial move. Accept a fresh proposal larger than a delta, force a snapshot reset, undo it and compare all restored records. Cancel during input transfer and after computation. Revoke access to the stream independently of board access.
- Disconnect during snapshot paging, after save but before reply, and during a drag. Force a slow subscriber past retention, replace an actor at the same address, revoke access during catch-up and restart the writer. Verify fresh authorization, independent progress, reset or resume, no repeated command and no stale callback reaching a replacement.
- Inject a failed checkpoint and an oversized edit. Attempt to forge a callback, access another board or proposal by guessed ID, import as a reader and discover a runtime actor through an imported label. Verify denial and no data leak. Repeat across independent logins before enabling cross-login sharing.
- Measure input-to-completed-frame latency, changed entities, allocations, route calculation, checkpoint time and network bytes as board size and node degree increase. Compare mesh and retained strokes at rest and during drag. Measure the extra camera pass and label costs separately.

### Decisions for review

1. **One shared spatial layout.** Plan and Spatial edit the same geometry. Accept overlapping footprints in Plan with explicit level selection, or fund a separate editable arrangement and its reconciliation rules.
2. **One online writer and field guards.** Independent changes survive. Same-pose conflicts require a decision. A whole-revision guard for layout trades more retries for a clear guarantee about what is applied.
3. **Automatic layout.** Start with an application-owned TypeScript flowchart parser, layered placement and 3D routing. Review the supported syntax, placement quality and worker budgets using the [comparison fixtures](diagram-layout.md#how-to-evaluate-the-layout).
4. **IPP integration.** Test the private camera and input path first. Review the new path, annotation and manipulation contracts against measured fallback limitations. Keep diagram semantics in AOS.
5. **Sharing boundary.** Validate same-workspace collaboration first. Independent logins require the proposed grant-management path. Decide whether this is required for the first release.

The design draws on [GLSP's local movement feedback](https://github.com/eclipse-glsp/glsp-core/blob/main/packages/client/client/src/features/tools/change-bounds/change-bounds-tool.ts) and [server-side operations](https://github.com/eclipse-glsp/glsp-core/blob/main/packages/server/server/src/common/gmodel/change-bounds-operation-handler.ts), plus Excalidraw's [binding](https://github.com/excalidraw/excalidraw/blob/master/packages/element/src/binding.ts) and [elbow routing](https://github.com/excalidraw/excalidraw/blob/master/packages/element/src/elbowArrow.ts). These are implementation references. Neither editor is a runtime dependency.
