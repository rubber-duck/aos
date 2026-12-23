# World actors

**First version built on 23 December 2026. The design is still open for review.** [What is built](#what-is-built) lists where it differs from the first proposal.

A World actor lets an agent put a small piece of interface in front of you with one message: a question, a form, progress or a table of live data. The agent says what it needs, and the Shell decides how it looks.

This is not a way to build applications. For something like a map of your AWS infrastructure, an agent writes an application instead. The [semantic view](semantic-view.md) describes how an assistant sees and works with both.

## Showing something

```json
{
  "type": "world.show",
  "payload": {
    "title": "Deploy",
    "elements": [
      {
        "id": "target",
        "type": "choice",
        "label": "Where should this go?",
        "options": ["Staging", "Production"]
      },
      { "id": "note", "type": "input", "label": "Release note" }
    ]
  }
}
```

The reply arrives at once with the new World's address. When you submit, the agent receives:

```json
{
  "type": "world.answered",
  "payload": {
    "world": "/studio/worlds/8c1f0a6b2d4e7f93",
    "title": "Deploy",
    "status": "answered",
    "values": { "target": "Staging", "note": "Fixes login" }
  }
}
```

| Message | Sent by | Effect |
| --- | --- | --- |
| `world.show` | Agent, to `/local/worlds` on its host | Creates a World as an actor of its own and shows it |
| `world.update` | Agent, to the World | Adds, replaces or removes elements by ID |
| `world.record` | Agent, to the World | Saves an answer it heard you say |
| `world.answered` | World, to the agent | Reports your values |
| `get-state` | Agent, to the World | Reads its elements, status and answer |
| `world.close` | Agent, to the World | Removes it |

## Elements

| Type | The agent supplies | You can |
| --- | --- | --- |
| `text` | Text | Read it |
| `choice` | Options, and whether several are allowed | Pick |
| `input` | A label and a kind, such as text, number or date | Type |
| `progress` | A value, or nothing if it is unknown | Watch |
| `table` | Columns and a data source | Browse and optionally select rows |

All five come from the shared [semantic vocabulary](semantic-view.md#the-semantic-vocabulary), so an assistant reads a World the same way it reads an application. Elements appear in the order given. A single choice submits when you pick it. Anything else gets one submit button. A type the Shell does not know shows its label.

**There are no layout, styling or nesting options.** The only hint is `near`, which takes an element's number from the [semantic view](semantic-view.md#naming-elements) and shows the World beside it. The World passes the number on with its agent's identity, so the Shell can look it up. If a design needs more than about ten elements or its own look, it should be an application.

## Live data

**The agent names the data and never carries it.**

```json
{
  "id": "unhealthy",
  "type": "table",
  "label": "Unhealthy instances",
  "columns": ["name", "health", "cost"],
  "source": {
    "actor": "/studio/aws",
    "query": { "type": "instance", "health": "alarm" }
  }
}
```

- **The source** is any actor that answers `table.read` with `table.rows`. If it has a [state feed](codex-actor.md#independent-observation-feeds), the table follows its changes. Without one it shows the rows as they were read.
- **The World** reads the eight rows you are looking at and passes them to the screen. The next page is read when you ask for it.
- **The agent** must hold `table.read` on the source itself. The host checks that before and after every read, so a World never shows data its agent may not read. The World reads with a narrow grant of its own, and the agent's grant does not have to be one it can pass on.

## Speed

- One message shows a World. There is no package to publish, launch or approve.
- The reply confirms acceptance. It does not wait for drawing or for you.
- The Shell draws all five with its own IPP adapter, so no code is loaded.
- Typing, scrolling and hover stay on the screen. Only submitted values are sent.

Starting target: visible within 100 ms of the Shell receiving the message. Confirm or change this by measuring it.

## Rules

- **Answers are saved.** An agent that was away can read them later, also after the server restarts. The first submission wins, including when two screens show the same World, and `world.update` cannot change it.
- **An answer belongs to the question you saw.** If the agent changes the question while you answer, the old answer is refused. The Shell also ignores a press in the first moments after a change.
- **Dismissing is not an answer.** It starts no new turn. The agent sees it when it reads the World.
- **Spoken answers are labelled.** An agent can record what it heard you say. The World marks that answer as reported by the agent.
- **A World cannot grant permission.** Its answers carry no authority. Approvals appear only in the trusted client through `_auth`.
- **A World cannot ask for secrets.** There is no password input. Every World shows its agent's host-verified identity.
- **A World outlives a chat agent.** You can still read and close it. A voice conversation's Worlds close when it ends.

## Permissions

An agent needs one grant to show Worlds on a host. Each World is its own protected resource, and its agent receives access to that World only. Changing World A gives no rights over World B. These rules work with today's [grants](authorization.md). The role is `world-presenter`.

Every signed-in screen of the workspace that sent the prompt shows its Worlds. No other workspace sees them.

## Left out on purpose

Earlier drafts had presentation settings, replaceable components, nested Worlds and 3D placement. Applications cover those needs better, and each one would make this slower to use. Highlighting belongs to the [Shell](semantic-view.md#highlighting), so it works everywhere.

## What is built

The [World service](../../crates/aos-native/src/app_worlds.rs) keeps the Worlds and the [Shell](../../apps/ipp/web/worlds.mjs) draws them. All five elements, `near`, live tables and saved answers work for chat agents and the voice assistant, in the browser and the native client.

| Limit | Value |
| --- | --- |
| Elements in a World | 10 |
| Open Worlds in a workspace | 6 |
| Worlds kept in a workspace, including answered ones | 16 |
| Worlds on a host | 64 |

- **No actor offers table data yet.** Nothing on the application server answers `table.read`, and agents there can only launch browser packages, so they have no source to name. The reads, the access checks and the updates are tested against a test actor.
- **Speed.** The Shell needs about 20 ms to compose a new World, which it draws before it redraws any application. The rest is drawing. On the Linux test machine the total was 0.6 to 1.2 s in a browser that draws in software, and about 0.4 s in the native client, which copies each picture there. The 100 ms target is still to be checked on a Mac or in a browser with a graphics chip.
- **Cards that do not fit fold to their title.** The newest opens first, then the others from the oldest. Press a folded card to open it.

## Decisions for review

1. Are these five element types the right start? **Built as: yes.** Add one only when agents keep building applications for the same small need.
2. Does table data reach the screen through the World, checked against the agent's own access? **Built as: yes.** It costs one extra step but keeps permission checks in one place.
