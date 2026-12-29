# Stage

**Accepted and built on 25 December 2026.** It replaces World cards. [What is built](#what-is-built) lists what is still missing.

A Stage is an actor through which agents show you something in the World and interact with you. An agent opens one with a message, changes any part of it and is told what you do with it. Several agents can work on the same Stage without overwriting each other.

| Use | When |
| --- | --- |
| **Stage** | An agent wants to present something or interact with you, at any size |
| **Application** | It needs code of its own that runs without the agent, such as a game, an editor or a simulation |

A Stage never contains code. There is nothing to publish, launch or approve each time.

## Opening one

Send `stage.open` to the `stages` service of the host, such as `/studio/stages`:

```json
{
  "type": "stage.open",
  "payload": {
    "title": "Ingest pipeline",
    "elements": [
      { "id": "map", "type": "graph", "label": "Pipeline", "graph": "flowchart LR\n gateway --> parser --> db[(events-db)]" },
      {
        "id": "stores",
        "type": "group",
        "label": "Stores",
        "children": [
          { "id": "events", "type": "item", "kind": "database", "label": "events-db", "status": "92% full" },
          { "id": "archive", "type": "item", "kind": "database", "label": "archive", "status": "healthy" }
        ]
      },
      { "id": "clean", "type": "button", "label": "Free up space" }
    ]
  }
}
```

The reply is `stage.opened` with the address of the new Stage, its exact `actor` reference and the first `base`. The agent chooses the element IDs. An ID is unique within its Stage and consists of letters, digits, `.`, `_` and `-`.

The elements are those of the [semantic vocabulary](semantic-view.md#the-semantic-vocabulary): `group`, `item`, `text`, `link`, `image`, `button`, `choice`, `input`, `progress`, `table` and `graph`. An assistant therefore reads a Stage the same way it reads an application. An element the screen does not know shows its label. The Stage itself is an element too, with the reserved ID `stage` and the fields `title`, `place` and `size`.

## Changing part of it

**An update names only what changes.** The cost depends on the size of the change, not the size of the Stage.

```json
{
  "type": "stage.update",
  "payload": {
    "base": 1,
    "set": [
      { "id": "events", "status": "97% full", "attention": true },
      { "id": "cache", "type": "item", "label": "cache", "in": "stores", "after": "events" }
    ],
    "remove": ["archive"]
  }
}
```

| Part | Effect |
| --- | --- |
| `set` | Changes the named fields and leaves the others alone. `null` clears a field. An ID that does not exist yet needs a `type` and creates an element |
| `remove` | Removes elements with everything in them |
| `replace` | Makes one subtree look exactly like the one given, with nested `children`. The Stage works out what differs, so unchanged elements keep what was typed or picked |

`in` names the group an element belongs to and `after` its neighbour, or `null` for the first place. Setting either one moves the element. Without `after` a new element goes to the end. Together they count as one field, `in`.

**An update applies as a whole or not at all.** It is refused if the result would not be a valid tree: a missing group, a group inside itself or a choice whose selected option is gone. It is also refused if a field holds something no screen could draw. The Stage checks each element, however deep it is nested, against the rules it [publishes](../../crates/aos-native/src/stage/fields.rs) with its messages, and the error names the element, the field and what it takes, as in `map/cache: to/0/arrow: Use forward, both, none`.

**A graph can be changed node by node.** Mermaid is a short way to write one. The Stage turns it into elements that belong to the graph and are addressed as `graph/node`:

```json
{
  "type": "stage.update",
  "payload": {
    "set": [
      { "id": "map/parser", "size": "large", "emphasis": "high" },
      { "id": "map/cache", "type": "item", "in": "map", "label": "Cache", "to": ["map/db"] }
    ]
  }
}
```

A connection belongs to the node it starts from. `to` lists the nodes it leads to, each as an ID or as `{id, label, dotted, arrow}`, where `arrow` is `forward`, `both` or `none`. It cannot lead to a group. Setting `graph` again replaces all nodes, under the same rules as `replace`.

## Editing together

**One Stage actor applies all updates, one after the other.** That makes checking a condition and applying the change a single step. It also means agents need no locks and no merging.

The Stage remembers who last wrote each field, and at which revision. Three rules build on that:

1. **Different fields never conflict.** A monitor can update `status` while another agent renames the same element. Both can add elements to the same group.
2. **You cannot overwrite what you have not seen.** An update says which revision it is based on, as in `"base": 41`. It is refused if another actor has since written a field it sets, or anything inside a subtree it removes or replaces. Without `base`, the Stage assumes you have seen nothing from other actors. An agent working alone only notices this for what you entered.
3. **You can attach conditions.** `if` checks anything in the Stage, including elements the update does not touch.

```json
{
  "type": "stage.update",
  "payload": {
    "base": 41,
    "if": [
      { "id": "events", "is": { "status": "97% full" } },
      { "id": "stores", "since": 41, "subtree": true },
      { "id": "plan", "exists": false }
    ],
    "set": [{ "id": "plan", "type": "text", "label": "Delete logs older than 30 days" }]
  }
}
```

| Condition | Holds if |
| --- | --- |
| `is` | The fields have exactly these values |
| `since` | The element has not changed after this revision |
| `since` with `subtree` | Nothing in it was changed, added, removed or moved after this revision |
| `exists` | The element is there, or is not |

Use `if` when a decision depends on something the update does not write. `base` alone cannot know about that. A `since` condition that holds also says that you have seen those elements.

**Every reply brings the agent up to date.** `stage.updated` and `stage.conflict` both list what others changed since the agent's `base` and give the next `base` to use. After a refusal the agent can decide again without reading the whole Stage:

```json
{
  "type": "stage.conflict",
  "payload": {
    "base": 44,
    "conflicts": [{ "id": "events", "field": "status", "by": "/studio/monitor" }],
    "changed": [{ "id": "events", "type": "item", "kind": "database", "label": "events-db", "status": "95% full", "in": "stores" }],
    "removed": []
  }
}
```

A revision number alone would not be enough. The agent would use it as its next `base` and so claim to have seen changes that nobody told it about. If the list does not fit into one message, `base` only covers what was listed, and `stage.read` returns the rest.

- **What you enter counts as written by you.** An agent cannot replace your selection or text without having seen it. In a conflict it reads as `"by": "user"`.
- **Sending an update again is safe.** An actor's own writes never conflict with it, and updates set values instead of adding to them. An `if` can fail the second time. The conflict then names the agent itself as the last writer.
- **Text is one value.** Two agents cannot edit different sentences of the same field at once. Split it into elements instead.
- **Another agent needs permission first.** The agent that opened a Stage grants it with `stage.share {with, as}`, as a `reader` or an `editor`, or takes it back with `none`. The other one has to work for the same login on the same host.

## Hearing what you do

**An agent that opens a Stage hears about its buttons, links and questions.** A single choice is sent when you pick it. Several questions, or one that you type, are sent together by the button the agent placed near them. If it placed none, the screen adds **Send**. The event then has all `values`.

An agent asks for anything else with `stage.listen`, and so does any other agent that wants to hear something:

```json
{ "type": "stage.listen", "payload": { "events": [{ "id": "map/db", "on": ["open"] }] } }
```

```json
{
  "type": "stage.event",
  "payload": {
    "stage": "/studio/stages/8c1f0a6b2d4e7f93",
    "title": "Ingest pipeline",
    "revision": 44,
    "observedRevision": 43,
    "label": "events-db",
    "id": "map/db",
    "event": "open",
    "text": "On your Stage \"Ingest pipeline\" (/studio/stages/8c1f0a6b2d4e7f93): open \"events-db\" [map/db]"
  }
}
```

- **Listen for the action the element supports.** Use `open` for a graph node, item or link, `press` for a button, `choose` for a choice or selectable table, and `type` for a submitted input. A group covers its descendants, including future ones. The ID `stage` covers all events, including `closed`.
- **A graph can report any node you pick.** Listen for `open` on `map` for all its nodes or `map/db` for just that node. The grid viewer sends `focus` on the graph when requested and nobody listens for `open` on the chosen node.
- **A successful request replaces all your listeners.** Use `events: []` to clear them. If any binding fails, the Stage keeps the previous set and reports which element and events to check.
- **Each event has the revision of the Stage after it.** It is not a new `base`, because the agent may not know everything you saw.
- **For Chat, the Stage sends structured events through the trusted conversation client.** The readable sentence appears once in history alongside `inbox.events`. The provider receives the sender, message ID, cause and payload as data. The label cannot load a skill or set priority. For a click, `observedRevision` is the frame the user acted on. Events that arrive while the agent works wait with [other messages](../../apps/ipp/README.md#stop-wait-and-send-now) and can share one turn.
- **A press is not over when it is accepted.** It is held until the agent says [what became of it](#what-became-of-a-press).
- **Text the Stage refused holds a press back**, so the agent never gets an answer without it.
- **Closing is not an answer.** It starts no turn unless the agent listens for `closed`.
- **A question at any depth waits for you**, whether it came with `stage.open` or later. It stops waiting when you answer or when an agent writes your answer down in `selected` or `value`. Any other change to a question or a button asks again.

### You confirm only what you saw

**A press carries the revision on your screen, and counts only if what the button is about is still the same.** That is what you read to decide:

- the button, and everything in the group it stands in. Buttons in a row of their own belong to what the row stands with
- the questions it sends, with their options and what is selected
- the titles of the groups around these, the title of the Stage, and what stands directly in those groups

If an agent has since changed, added, moved or removed any of it, the press is refused. The same goes for a choice that is sent when you pick it. The fields `status` and `attention` and `progress` elements only report how something is going, so they can change while you decide, and so can other groups. What you entered yourself does not count as a change either. The rows of a [live table](#live-data) come from its source and are not compared. An agent whose text changes all the time puts it in a group of its own or in a `status`, or its buttons cannot be pressed.

**The Stage says that the press did not count, and what changed**, as in `"Production" just changed, so this did not count. Check it and try again.` The sentence stays on the screen where you pressed, also while the agent goes on, until you do something else there or the question is answered. The agent hears nothing. Screens get it as `refusal` with the Stage, with the element, both revisions and what changed.

The Stage can compare with any earlier revision. Each element keeps the revision at which each of its fields was last written and at which something was last taken out of it, for as long as the element exists. A Stage saved by an earlier version knows only that something was taken out, not what, and then refuses.

## What became of a press

**Accepted is not completed.** A pressed control stays down until the real result is there, and an outcome that nobody knows looks unknown. This holds for buttons, for a choice that is an answer by itself and for the **Send** of the screen, which has the ID `stage`.

The Stage actor on the server owns this state. It keeps the last press of each control with its name, the revision the user saw and one of four states. Every screen gets it with `stages.open` and with each change, so a second or a reloaded screen shows the same.

| State | What is known |
| --- | --- |
| `held` | The Stage has accepted the press, and an agent can still say what became of it |
| `done` | An agent said that what the user wanted has happened |
| `failed` | An agent said that it has not, and why. Or no agent was there to get the press, or the server could not save it |
| `unknown` | An agent had the press, and none can say any more what became of it |

The agent says it in the next `stage.update`, on the element that was pressed:

```json
{ "type": "stage.update", "payload": { "set": [{ "id": "clean", "press": "failed", "reason": "The disk is locked" }] } }
```

`press` is `working`, `done` or `failed`, and `failed` needs a `reason` of a few words. It is a word about the press and not a field of the element. So it cannot conflict with what others write, needs no `base` and does not count as a change. The `stage.event` of a press names it as `press` and says in `result` how to answer.

| Transition | Why it is sound |
| --- | --- |
| Pressed → `held` | The Stage took the press and passes it on. A press with the same name, or a second one while the first is held, is not sent again |
| `held` → `done` or `failed`, by a word | Only agents that may change the Stage can say it. A word that comes before the agent has got this press means an earlier one and is ignored |
| `held` → `done`, by a change | An agent that has got the press changes or removes what was pressed. That is its answer. A change by anybody else, or by one that said `working`, is not |
| `held` → `unknown`, at the end of a turn | The turn that got the press has ended without a word. Nobody else has the task, so waiting for more would be a guess |
| `working` → `held` beyond the turn | The agent has said that it goes on, and its runtime still waits for something in the same work, such as a job or the answer of another actor. When nothing is left to wait for and no word has come, it is `unknown`. So it is when a turn fails or is stopped. If a runtime does not say what it waits for, the press is held for one more turn |
| `held` → `unknown` or `failed`, when the agent goes | It is `unknown` if any agent had the press. It is `failed` if none had, because then nobody acted on it |
| `held` → at rest | The user took the prompt back while it still waited for the agent |
| `held` → `unknown`, at a restart of the server | The new process cannot know what the old one still did. If the prompt still waits and goes out later, the press is held again |
| `unknown` or `failed` → another state, by a word | The agent knows better now, for example in its next turn |
| `done`, `failed`, `unknown` → at rest | `done` ends with the next act of the user on this Stage. The others stay until the control is pressed again or changes |

- **The order is that of the Stage.** It is told that an agent gets a press before the agent has it. The end of a turn goes through the same line as the messages of the agent and names the presses it was about. So it cannot overtake a last word, nor end a press that came later.
- **An agent that may only read the Stage has no say.** It hears of the press, but what it does with that neither holds nor ends it.
- **An agent without prompts** has no turns. For an actor that handles `stage.event` itself, the turn is the handling of that message. It has the press when it begins with that, and not when the message arrives.
- **An agent that knows nothing of this** keeps working. If it changes what was pressed, that is the result. Otherwise the press ends as `unknown`, which is true. A saved Stage without presses opens with all controls at rest.
- **An answer is complete with the press, and an order is not.** A question on a card therefore goes away at once, and a card with a button of the agent stays until its result.

**Until the server answers, the screen speaks for itself.** It gives the press its name and shows it as `held` at once. If the server refuses it, or if it never left the screen, it is `failed`. If the connection breaks after it was sent, it is `unknown`. Only this screen shows that, since no other one knows about it. The state of the server replaces it as soon as it has a newer one. A decision in [Access control](authorization.md) follows the same rules, with the host in the place of the agent.

**A press changes nothing else on the Stage.** The state belongs to the control and is drawn on it, without a label or a badge. The reason is what the control says when you point at it, and assistants read it.

## Where it stands and how it looks

A Stage gets a floor in the grid. Graphs stand on the floor, and all other elements are written on a panel beside them.

**The screen draws nothing that the agent did not create.** A Stage with only a graph has no panel, and the floor is as large as what stands on it. The panel shows the title that the agent gave, a button to close it and, if questions have no button of their own, one to send the answers. Who made the Stage is in the list of agents, where you can close it too.

While it asks something, the floor shows `attention` and the Stage counts under **Waiting**. A Stage is one thing that waits, so it has one flag. The viewer says in front of which column the next step is, so that the [World](visual-language.md) can lead there: the first question without an answer, or else the most important button. You can move it, and it stays where you put it on every screen.

`"place": "shell"` shows it as a card that follows you instead, for a quick question. A card goes away with your answer and comes back if the agent changes it. If you press a button of the agent on it, it stays until the agent has said what became of that. A Stage that finds no free floor is shown as a card too.

The agent says what matters, and the screen works out positions and sizes:

| Field | Meaning |
| --- | --- |
| `arrange` | A group's children in a `column`, `row` or `grid` |
| `emphasis` | `high` or `low` |
| `size` | `small`, `medium` or `large`, for an element or the whole Stage |
| `attention` | The user must not miss this |
| `state` | On a node of a graph: `busy`, `attention`, `error` or `done`. On a link in `to`: `busy` or `error` |
| `disabled` | It cannot be used right now |
| `done`, `total`, `running`, `failed` | The steps of a `progress`, in whole numbers. Leave out a `total` that nobody knows. `value` is a share from 0 to 1 instead |
| `near` | Place the Stage beside an element you see, by its [number](semantic-view.md#naming-elements) |

**Progress is what the agent says about itself.** AOS has not seen it, so it is drawn as claimed: at its new value at once, without a run or a light on it. The floor shows the same steps in its front row.

On the grid, a graph's `size` sets the space available to the whole diagram. On a node, `size` scales its block, figure and label: 2 × 2 tiles, 3 × 3 or 4 × 4. The layout may wrap or shrink to fit. A node with `high` emphasis has a brighter surface and rim. With `low` emphasis its surface and label are muted. The `kind` of a node says what it is, and many words [have a figure](../../packages/ipp-graph/README.md#what-a-node-is) that stands on its block. Without a `kind` the last word of the label counts. With a word that has no figure, the block stays plain. A `state` is [what the agent says](../../packages/ipp-graph/README.md#what-a-graph-does) that a node or a link does. The host checks the word and nothing else. Graphs also take [Mermaid annotations](../../packages/ipp-graph/README.md#layout-annotations) for these settings, platforms, rows and order. Highlighting belongs to the [Shell](semantic-view.md#highlighting), so it works on Stages too.

## Live data

**The agent names the data and never carries it.**

```json
{
  "id": "unhealthy",
  "type": "table",
  "label": "Unhealthy instances",
  "columns": ["name", "health", "cost"],
  "source": { "actor": "/studio/aws", "query": { "type": "instance", "health": "alarm" } }
}
```

- **The source** is any actor that answers `table.read` with `table.rows`. If it has a [state feed](codex-actor.md#independent-observation-feeds), the table follows its changes. Without one it shows the rows as they were read.
- **The Stage** reads the eight rows you are looking at and passes them to the screen. The next page is read when you ask for it.
- **The agent that set `source`** must hold `table.read` on it. The host checks that before and after every read, so a Stage never shows data that agent may not read. The Stage reads with a narrow grant of its own. It holds one for each source, from the first table that uses it until the last one is gone or the Stage closes. A source that ended and came back under the same address is another actor, so the Stage asks for a new grant the next time it changes or its rows are read.

A small table can carry its rows itself, as `item` elements with `cells`.

## No limits

A Stage can hold any number of elements, and there can be any number of Stages. Long content scrolls, and the screen draws what is visible. The grid takes as many floors as fit, and further Stages become cards.

One limit stays because it holds for every message in AOS: 64 KiB. A larger Stage arrives in several updates, and `stage.read` returns it in pages. A single element can have up to 40 KB, so that it always fits into one message. A conversation takes prompts of up to 8 KiB. If you enter more, the prompt says so and the agent reads the rest.

## Reading and drawing

**The Stage keeps its tree as a flat list of elements by ID, each naming its group.** The existing [state feed](codex-actor.md#independent-observation-feeds) then works as a tree delta without a new format:

```json
{
  "type": "state-changed",
  "payload": { "baseRevision": 43, "revision": 44, "set": { "events": { "type": "item", "label": "events-db", "status": "97% full", "in": "stores", "order": 1048576 } }, "remove": ["archive"] }
}
```

There is one difference to know: `stage.update` sends single fields, while the feed sends each changed element in full. A reader never has to merge. The Stage works out `order` from `after`, and children are sorted by it.

- **`stage.read`** returns the Stage, one subtree or only what changed since a revision. While the reply has `next`, there is another page. Only the last one gives a `base`.
- **Every signed-in screen of the workspace shows the Stage** and builds its own picture from the same elements. If a screen goes away, only a picture is lost.
- **A gap in the revisions** means reading again, as for any other actor. A change too large for the feed is announced as a gap.
- **A Stage saved by an earlier version still opens.** What the Stage would refuse today is left out when it is read, such as an unknown arrow or a link to a group. The rest of the link and the element stays.
- **Fast changes** such as progress reach the screen at once and are saved within a quarter of a second. What you enter is saved before the agent hears of it.

## Permissions

- **Opening Stages** takes one grant per host, the role `stage-presenter`.
- **Each Stage is a resource of its own.** The agent that opened it can change it. Any other actor needs permission for that Stage, either to read and listen or also to change it. Permission to change covers the whole Stage. Access to one says nothing about another.
- **A Stage cannot approve anything or ask for secrets.** Its events carry no authority. It shows the verified identity of the agent that opened it.
- **A spoken answer** that an agent writes down for you is shown as written by that agent.
- **It outlives its agent.** It stays, also after a restart, until you or an agent with permission closes it. The Stages of a voice conversation close when it ends.

## What is built

The [service](../../crates/aos-native/src/app_stages.rs) keeps the Stages and the [update rules](../../crates/aos-native/src/stage.rs). They are native code, so a Stage needs no JavaScript runtime of its own. [`@aos/stage`](../../packages/stage/README.md) has the message types and the drawing. The [viewer](../../apps/ipp/stages/index.ts) puts them on the grid, and the [Shell](../../apps/ipp/web/stages.mjs) shows the cards. Chat agents and the voice assistant use them in the browser and the native client.

The update rules are [tested](../../crates/aos-native/src/stage/tests.rs) with several agents that edit at random from outdated copies: no agent overwrites a value it has not seen, no refused update leaves a trace, and a reader of the feed ends up with the same tree.

A press is followed to each of its outcomes on two screens at once, with an agent that answers, one that fails, one that is stopped and a reload in between.

Still missing:

- **Progress in a held button.** An agent can say that it goes on, but not how far it is. That needs a `progress` beside the button.
- **Pictures.** `image` only shows its label. Pixels do not fit into control messages and need a [named stream](packages.md).
- **Sharing across machines.** An agent on another host cannot be let into a Stage yet.
- **Sources for live tables.** Nothing on the application server answers `table.read` yet. The reads, checks and updates are tested against a test actor.

## Left out on purpose

- **Locks.** An agent that stops would leave one behind. Conditions do the same job without waiting.
- **Merging edits made offline.** All updates go through the one actor, so it is never needed.
- **Components an agent brings along.** They would be code, which is what applications are for.

## Decisions

1. **An agent that would overwrite what it has not seen is refused.** The alternative is that the last one wins, which loses edits silently.
2. **Permission to change covers the whole Stage.** Permission for a single subtree would need a change to [authorization](authorization.md).
3. **The grid is the default place**, with `"place": "shell"` for quick questions.
4. **A press has an outcome, and silence is one.** An agent that ends its turn without a word leaves `unknown`. Taking the end of a turn for success would tell the user something that nobody has seen.
