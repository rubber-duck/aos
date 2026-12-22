# World actors

**Design proposal for review · 22 December 2026.** Not built. The [vocabulary and Shell view](semantic-view.md#what-is-built) it relies on are.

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
    "world": "/studio/worlds/42",
    "values": { "target": "Staging", "note": "Fixes login" }
  }
}
```

| Message | Sent by | Effect |
| --- | --- | --- |
| `world.show` | Agent, to the host's World service | Creates a World as a [child actor](../architecture.md#jobs-as-child-actors) and shows it |
| `world.update` | Agent, to the World | Adds, replaces or removes elements by ID |
| `world.answered` | World, to the agent | Reports your values, or that you dismissed it |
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

- **The source** is any actor that answers `table.read` with a page of rows and publishes changes through its [state feed](codex-actor.md#independent-observation-feeds).
- **The World** reads the rows you are looking at and passes them to the screen.
- **The agent** delegates its own read access to the World, so a World can never show data its agent may not read. This uses existing [delegation](authorization.md#delegation-and-retirement) and needs a grant that can be passed on.

## Speed

- One message shows a World. There is no package to publish, launch or approve.
- The reply confirms acceptance. It does not wait for drawing or for you.
- The Shell draws all five with its own IPP adapter, so no code is loaded.
- Typing, scrolling and hover stay on the screen. Only submitted values are sent.

Starting target: visible within 100 ms of the Shell receiving the message. Confirm or change this by measuring it.

## Rules

- **Answers are saved.** An agent that was away can read them later. The first submission wins, including when two screens show the same World, and `world.update` cannot change it.
- **Spoken answers are labelled.** An agent can record what it heard you say. The World marks that answer as reported by the agent.
- **A World cannot grant permission.** Its answers carry no authority. Approvals appear only in the trusted client through `_auth`.
- **A World cannot ask for secrets.** There is no password input. Every World shows its agent's host-verified identity.
- **A World outlives its agent.** It stays readable, shows that its agent has gone and can be closed by you.

## Permissions

An agent needs one grant to show Worlds on a host. Each World is its own protected resource, and its agent receives access to that World only. Changing World A gives no rights over World B. These rules work with today's [grants](authorization.md).

## Left out on purpose

Earlier drafts had presentation settings, replaceable components, nested Worlds and 3D placement. Applications cover those needs better, and each one would make this slower to use. Highlighting belongs to the [Shell](semantic-view.md#highlighting), so it works everywhere.

## Decisions for review

1. Are these five element types the right start? **Recommended: yes.** Add one only when agents keep building applications for the same small need.
2. Does table data reach the screen through the World, using delegated access? **Recommended: yes.** It costs one extra step but keeps permission checks in one place.

## First slice

Build `text`, `choice`, `input` and `progress`, then `table`. The slice succeeds when:

- an agent shows a choice with one message and receives the answer;
- the agent can restart and still read an answer given while it was away;
- a second submission does not replace the first;
- an agent cannot update or close another agent's World;
- a table shows live rows that never pass through the agent, and shows none when the agent lacks access to them;
- the measured time to appear is recorded.
