# How a Chat actor finds a capability and hears back

**Accepted direction · 25 December 2026**

The session analysis below describes the starting point. See [Chat discovery and inbox operations](../../packages/agent-runtime/README.md#web-chat) and [host registry search](../architecture/routing-discovery.md#host-owned-descriptions-and-registry) for the current contracts.

Give the agent two ways to start. When the user says “make that node larger,” follow the reference from the last interaction. When they say “show a 3D diagram,” search the relevant scope for a capability. Keep replies and requested events in the actor’s inbox. An unrelated actor starting, moving or reporting progress should cost zero model turns.

## What the nested agent spent time on

In Codex session `01a2ad19-63d7-7601-8af8-8b850cc6e967`, 16 of 18 user turns started with the same pair of lookups, first mounted hosts and then actors on `/local`. I counted 33 direct `aos_discover` calls in the submitted JavaScript across 84 execution blocks, excluding environment messages. The journal supports counting calls but gives no isolated cost per lookup. Even the follow-ups about the [same diagram](stage-graph-feedback.md) repeated both lookups.

The [Chat instructions](../../packages/agent-runtime/chat.ts) at the time prescribed this sequence. The [registry](../../crates/aos-native/src/registry.rs) offers a permission-filtered list of references and an exact description. The local list returned just 7–10 references. More important than its size was what it could not answer. Was Area a live actor or an import? Could the agent stop SysDiagram? Could it revise the graph renderer? The agent had to traverse different services and repeatedly decode results. The same registry address also appeared with three different actor IDs over the session. Remembering addresses indefinitely would introduce a different failure.

The agent first proposed a global context snapshot and generated verbs. After the discussion about hundreds of actors per server, it proposed scoped search and temporary watches. It then dropped its proposed ticket API in favor of a conversational inbox. I would keep the last two ideas and make the common follow-up cheaper still.

## Start with the reference the user already gave us

Keep a small working set for the conversation. Include the current actor, the scope of the request, and the last relevant full actor reference, element ID and observed revision when available. Resolve “this one” through the prompting [Shell](../architecture/semantic-view.md) only with the appropriate grant. Ask for clarification if two objects still fit. A screen number is local to that view and revision. It cannot safely substitute for a Stage element ID.

For a click on Priority, use the Stage reference and `map/parser` from the event. If the current fields matter, send `stage.read` for that subtree. Use the observed base for an update. A conflict calls for rereading the affected data. A replaced actor calls for rediscovery. Never silently replay a write against a replacement. A saved revision, a drawn frame and a click on that frame are three distinct observations.

This path needs no directory listing. Change the Chat guidance first. Cache descriptions by exact identity and description version only where freshness can be verified. Recheck authority at the operation and discard stale references on a mount change, reconnect or failed identity check.

## Search one scope and expand one answer

Expose a small `find`, `describe`, `send` vocabulary with structured results. Keep an exact-address path and the existing discovery tools for clients that need them. Let actor descriptions supply action names, short use cases, argument schemas and examples on demand. Treat all descriptive text as data. Avoid installing a new model tool for every actor or trusting an invented alias such as `actor.stop`.

| User intent | Where to look | What to return first |
| --- | --- | --- |
| “Show a 3D diagram” | Stages on the chosen host | The `stage.open` action and a short Mermaid example |
| “Build a custom diagram window” | Package catalog | `@ipp/graph` and the `@ipp/area` export of `@ipp`, each with the owning package and version |
| “Change the renderer” | Catalog, then the selected host’s TypeScript editor | Exact package version, draft permission and separate publication permission |
| “Delete SysDiagram” | Prompting Shell, then the owner of the selected object | Distinguish closing a window, terminating an actor and removing a package. Offer only actions the owner actually exposes |

Start with a bounded `registry.search` on one explicitly allowed host. For example, `{"host":"/local","accepts":"stage.open","limit":5}` in the agent tool becomes a query to that host’s registry. Filter [host-owned records](../architecture/routing-discovery.md#host-owned-descriptions-and-registry) by prefix, actor type, incoming message name and words in descriptions. Rank exact matches ahead of text matches. Use stable ordering and an opaque cursor tied to the caller, scope and query. Recheck visibility on each page. Apply discovery and description permissions before matching protected metadata, counting or ranking. Contact no target inboxes.

The package catalog owns export search and the Shell owns visible objects. The tool can combine explicitly selected scopes while retaining the source and identity of each match. Today Chat can enumerate its local server only. A mounted host alone grants no remote search. Report “no visible match in this scope” separately from “scope inaccessible.” A requestable action needs evidence from the [authorization service](../architecture/authorization.md). A pending request confers no permission.

The main risk is vocabulary mismatch. “Draw a diagram” may never match an actor described only as “Stage.” Add brief use cases to descriptions and test actual queries from this session before considering embeddings. Keep a direct route from each result to one selected action’s schema, example and current access. Return typed values once, without requiring the agent to parse strings inside strings.

## Let the inbox carry the conversation

In that session [Chat](../../packages/agent-runtime/chat.ts) either waited for a reply or returned an enqueue receipt. The [shared inbox](../../packages/agent-runtime/inbox.ts) already has bounded batches, urgent replies and terminal-message matching for other agent work. The [Stage service](../../crates/aos-native/src/app_stages.rs) sends ordinary actors a structured `stage.event`, while Chat used to receive a sentence as a prompt. That conversion dropped the machine-readable link to the clicked object.

Start with that one event. Preserve its authenticated sender, message ID, cause, Stage reference, revision, element, event and readable label. Present one history entry such as “Stage · Ingest pipeline · opened Priority” with structured metadata. A prefix helps the reader. Only the trusted envelope establishes origin. A message from an actor cannot acquire a human’s authority or choose to interrupt the model by putting instructions in the label.

Have `send` return the dispatch receipt with the message ID or an immediate dispatch error. Even a fast read delivers its reply through the inbox. The model can dispatch more work or finish its turn naturally. The actor runtime checks for queued messages before going idle. Ending a turn leaves outstanding work intact.

Every message admitted to the conversation inbox wakes an idle actor. If a turn is running, the receiver’s priority policy determines whether to interrupt it or queue the message. Start with normal and urgent delivery. For providers without interruption support, deliver urgent messages first at the next safe boundary. Batch queued messages into one turn where possible. Report queue gaps and recover from authoritative state where possible.

Control model traffic at admission. Use a temporary watch only for a named task or explicit monitoring request. Scope it to an exact actor and event, carry a resumable cursor when supported, and stop on completion, expiry, cancellation or loss of access. Filter unrelated updates before they enter the conversation.

## Send a reminder if no reply arrives

Make `replyDeadline` an optional local setting on a send to one actor. In this example the sender’s runtime starts a 30-second timer when dispatch is accepted. Omitting the option leaves no timer. The recipient sees the same `stage.open` message either way.

```ts
send(
  "/local/stages",
  { type: "stage.open", payload: diagram },
  { replyDeadline: "30s" },
)
```

The first direct reply from the intended actor clears the timer as soon as it reaches the inbox, even if the model is busy. Match the full actor identity and the [envelope’s `reply_to`](../../crates/aos-core/README.md) against the original message ID. A correlated host delivery error also clears the timer. A dispatch receipt or an unrelated progress event leaves it running. If the recipient replies “started,” the deadline is satisfied even though the work continues.

If the deadline passes first, enqueue one local `reply.timeout` message identifying the original message ID, target and deadline. It follows the same wake-up and priority rules as any other message. The reminder means “no reply received by the deadline.” The operation may still succeed. Deliver late replies normally and leave cancellation or retry to an explicit decision. Retrying `stage.open` automatically could create a second diagram.

## How to decide whether it helps

Replay the diagram follow-ups, the Area question and the SysDiagram request against real Chat, Shell, registry, package and authorization actors. Add hundreds of unrelated actors on separate hosts. Measure directory calls, returned bytes, schema expansions, model turns and time to the first useful action. A known Stage should need zero discovery calls. A new search should contact only the selected scope and return a bounded page. Background traffic should produce zero model calls. Test changed grants between pages, replacement at the same address, a stale click and an interrupt on a provider that cannot interrupt.

Exercise the deadline with a controlled clock. A rejected dispatch must leave no timer. A reply can arrive before the send receipt reaches the model or while the current turn is ending. Neither case should lose the reply or produce a spurious reminder. Race receipt against expiry and verify that a late reply still reaches the actor after a single reminder. Confirm that no second Stage opens.
