# How a Chat agent can verify and improve a Stage graph

**Session review · 25 December 2026**

This review records the session and the original proposals. The implementation uses [protected Shell screenshots](../architecture/semantic-view.md#what-the-assistant-reads) through `shell.screen`, [Stage styling and listeners](../architecture/stage.md) and [private TypeScript revisions](../architecture/packages.md#authoring-through-the-typescript-editor). The layout report below remains a proposal. See the [follow-up on scoped discovery and inbox delivery](scoped-agent-discovery.md) for the broader tooling discussion.

**Let the agent check what the viewer drew before it promises a fix.** The Stage saved the requested changes, but the viewer ignored some of them. The agent also had no way to change the code that drew the arrows. Start with accurate feedback and a shared renderer fix. Neither requires giving every Chat agent access to the source tree.

## What happened in the last five turns

I reviewed the saved Codex prompts, tool calls, replies and final answers for the LLM Actor diagram from 17:42–17:47 UTC. Both Stage edits succeeded. The agent treated a saved setting or an accepted listener as proof of what a person could see or do.

| Turn | What the agent did | What the evidence supports |
| --- | --- | --- |
| 17:42 | Opened a large Stage with 13 nodes and 18 links. Checked the Stage and the Shell text. | The graph itself defaulted to medium. In the local build the layout used half-cell units and showed only 7 of 14 link captions. The text still contained all 14. |
| 17:44 | Reduced the graph to six nodes and six links. Promised that selecting Priority would show the delivery rules. | The simplified layout fit in two rows. The server accepted a `press` listener on a graph item. A node selection needs `open`. The agent saved the detail graph in tool memory without wiring it to a working event. |
| 17:45 | Assigned five shapes, three sizes and high emphasis to two nodes. Read the fields back at revision 3. | Removing every node's size and emphasis produced an identical graph view. Five shape names yielded four block shapes. Priority wrapped onto a third row. |
| 17:46 | Proposed connecting arrows to shape boundaries. | The complaint is reproducible. Five of six routes ended at the target's base height. The largest gaps were on the two nonrectangular sides. |
| 17:47 | Checked whether it could edit `@ipp/graph`. | Its sole permitted registry action was `packages.list`. None of the six requestable roles provided source editing or pixel capture. There was no failed permission request to retry. |

I reconstructed the three revisions from the saved Stage replies and ran the local browser bundle's `StageView` (build `b7292aaeb3be…`, `@ipp/graph` 3.1.0) with the checkout's mesh functions. A synthetic pick returned no event with the recorded listener and `open` with the corrected one. This checks layout, mesh coordinates and event selection. The journal contains no screenshot or recorded click proving what the user saw or tried.

## Make the next attempt work

**Use the existing controls first.** The [viewer](../../apps/ipp/stages/view.ts) sizes the panel and each graph separately. Changing only the graph to large restored two rows in the six-node example. The larger footprint needs free floor space. Check whether the viewer falls back to a list. These two messages target the existing Stage at the reviewed revision.

```jsonl
{ "type": "stage.update", "payload": { "base": 3, "set": [{ "id": "flow", "size": "large" }] } }
{ "type": "stage.listen", "payload": { "events": [{ "id": "flow/Policy", "on": ["open"] }] } }
```

Use the latest observed base and handle conflicts. Listening replaces the previous set, so preserve any other wanted events. On the [next prompt](../architecture/stage.md#hearing-what-you-do), handle `open` by updating the Stage with the rules and a way back. This costs a turn. For instant detail, put the rules on screen up front or implement the interaction in an application.

**Catch ineffective requests at the source.** Have the [Stage actor](../../crates/aos-native/src/app_stages.rs) validate leaf listeners against the [same event rules as input](../../crates/aos-native/src/stage/answers.rs). Return the item ID and supported events on failure, leaving the old listeners intact. Preserve group and Stage subscriptions for descendants, including future ones. Document node `open`, graph `focus` and button `press` in the description agents read.

**Tell agents which styling works.** [graphOf](../../packages/stage/draw.ts) forwards shape and omits node size and emphasis. [graphElement](../../packages/semantic-ipp/index.ts) also round-trips the graph through Mermaid. [graphView](../../packages/ipp-graph/draw.ts) draws both round and box as boxes, diamond as a hexagon, circle as a pill and cylinder as a store. Recommend graph size, spacing and the existing [hub annotation](../../packages/ipp-graph/README.md#layout-annotations) where appropriate. A hub becomes a box. Report ignored fields and substitutions instead of promising arbitrary styles. If distinct node sizes are wanted later, carry them through conversion, layout, routing and hit testing together.

## Fix the arrow where the route meets the mesh

![Measured gaps at the Priority and LLM blocks alongside a proposed final step up to each side](stage-arrow-contact.svg)

The [router](../../packages/ipp-graph/routes.ts) already chooses among several ports. They sit on a rectangular footprint at the adjacent tile height. The [World mesh](../../apps/ipp/grid/diagram-mesh.ts) insets the block by 0.04 units and ends the tip 0.04 units before the port. That leaves 0.08 units even at a flat wall. At the tip's center height of 0.055, a ray along the last segment reaches Priority after 0.494 units and LLM after 0.333. The sloped faces account for the difference.

Keep the grid search and its obstacle avoidance. Have `@ipp/graph` identify the target face and reserve room for the last turn. Let the World use the same outline for drawing the block and finding contact. For an angled side, step up one bend before the end and approach the widest point horizontally. For a flat face, extend to its surface. Put the tip vertex at contact, with the shaft ending behind it. If the head would cross a label, another block or the last bend, choose another port. This adds short vertical segments and may use more space. Keep platform bundles separate and apply the rule at both ends of a double arrow.

## Give the agent evidence from the screen

**Extend [Shell reading](../architecture/semantic-view.md#what-the-assistant-reads) for one selected graph.** Let the Stage viewer in the prompting tab attach a bounded layout report. Keep it out of `stage.updated` because two viewers can render one Stage differently. A proposed report for revision 3 would read as follows.

```text
Stage revision 3 · graph flow · grid · 3 rows · 1 cell per unit
6 nodes · 6 links · 0 omitted captions
Priority → hexagon · LLM → pill · You + actors → box · Inbox → store
Ignored on graph nodes · size (6) · emphasis (2)
Layout computed · frame presentation unknown
```

Include the viewer build and pinned graph version from the host. Distinguish a computed layout from a presented frame. If there is no matching view, say so. An agent could then report “The viewer ignored the node sizes. I can make the graph larger and check whether it fits in two rows.”

**Avoid repeated discovery.** Each of the five turns started by listing hosts and then local actors. The [Chat instructions](../../packages/agent-runtime/chat.ts) encourage that sequence. The agent could still retrieve earlier tool data. On follow-ups, reuse the Stage reference and request just the relevant subtree with `stage.read {id}` or the current screen element with `shell.read {element}`. Recheck live authority on every operation and rediscover on replacement or a lost binding. Use the existing [screen bridge](../../crates/aos-native/src/app_screen.rs) with screen read authority. Limit updates to the selected view and its existing observation path. Unrelated screen changes should never start a model turn.

**Offer pixels separately.** The current `screen-camera` role moves the camera. For visual judgments, propose a separately approved `shell.capture` for one selected Stage in the prompting tab. Show the requester and scope. Provide an isolated rendering labeled as a preview, or a visible crop only when the Shell can exclude unrelated surfaces and protected UI. Refuse stale targets, revoked access and unsafe captures. Deliver bounded image bytes via a private finite stream to a [Chat image adapter](../../packages/agent-runtime/review.ts) that verifies the source and recipient. Keep bytes out of control messages and activity logs. A preview cannot establish occlusion in the live scene.

## When the user asks for a library change

The [Chat profile](../../packages/agent-runtime/chat.ts) gives the provider no project checkout. The registry described more actions than the agent could call. A request for `registry-publisher` would have asked for the wrong capability. [Publication](../../crates/aos-native/src/packages.rs) adds immutable versions. A new publication cannot change a [pinned viewer](../architecture/packages.md#running-actor-versions) or the World's mesh code. Listing a version also cannot establish which build a viewer uses.

Offer a scoped draft from the exact pinned source through the [planned server TypeScript editor](../architecture/packages.md#authoring-through-the-typescript-editor) when available. Let the agent inspect, edit and test that draft under separate grants. For World changes, send the reproduction and proposed diff to the maintainer's [supervised development workflow](../architecture/ipp-worlds.md#supervised-browser-development). Preview both halves together in an isolated build. Keep publication, adoption by a viewer and host release explicit. Until then the useful handoff is a failing example, measured gap and affected modules.

## Verification and decision

Extend the [Stage tests](../../scripts/js/stage.test.mjs) and [graph tests](../../scripts/js/ipp-graph.test.mjs) with the loop You + actors → Inbox → Priority → Context → LLM → Dispatch → You + actors. Place the first three on the front platform and Dispatch, LLM and Context on the back one, with spacing 1.7 and all links visible. Compare medium and large frames. Check the generated tip against actual mesh triangles within 0.01 layout units, including short links, opposite directions, stepped floors and multiple links sharing a side. Check labels and picks in desktop and phone views.

In the [browser Chat scenario](../../scripts/js/ipp-app.test.mjs), select Priority and verify the correct Stage event, one resulting prompt and the displayed rules. Exercise an invalid listener, two tabs with different layouts, a stale revision, a reconnect and a revoked grant. Verify a draft preview leaves the running viewer unchanged.

**Start with event validation, accurate styling guidance, the scoped layout report and the arrow fix.** Review capture and source authoring separately because they disclose additional data and require new authority.
