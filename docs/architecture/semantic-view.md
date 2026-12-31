# Semantic view and Shell

**Mostly built, as of 25 December 2026. The rest is a proposal for review.** [What is built](#what-is-built) says which is which.

You ask an agent to build an application that shows your AWS infrastructure. Later you look at part of it and ask "why is this one red?" The assistant should know which one you mean, answer, and point at the cause.

**Every application reports a compact semantic view of itself, through a [shared semantic vocabulary](#the-semantic-vocabulary) that its components build on.** The Shell combines these reports with what you are doing and gives a permitted assistant one readable view of the screen. Through the Shell, the assistant can also highlight anything on screen.

```mermaid
flowchart LR
  P["Applications and Stages"] -->|semantic nodes| S["Shell"]
  U["You"] -->|point, select, move| S
  S -->|screen as text| A["Assistant"]
  A -->|focus, reveal| S
```

It works like an accessibility tree for agents. **It describes interfaces and never builds them.** Applications are written as code, and what an agent wants to show or ask goes on a [Stage](stage.md). The three share one element vocabulary and one way to [name elements](#naming-elements).

There is one Shell per screen. It runs in a [browser](../../apps/ipp/README.md) or in the [native client](#the-native-client), with the same code and the same messages.

## What the assistant reads

`shell.read` returns text. This is real output from the [test application](../../scripts/js/fixtures/semantic-panel/index.ts), with the pointer resting on a node:

```text
screen 3
pointed at: 12 item "Parser" in 8 graph "Ingest pipeline"
1 application "Ingest" [focused]
  2 choice "Time range" · selected Hour · options Hour, Day
  3 group "Stores" · count 2
    4 database "events-db" · storage 92% [needs attention]
    5 database "archive" · healthy
  6 progress "Backfill" · value 0.4
  7 button "Free up space"
  8 graph "Ingest pipeline"
    flowchart LR
      9[("Archive")]
      10[("events-db")]
      subgraph services ["Services"]
        11["Gateway"]
        12["Parser"]
        13["Indexer"]
      end
      11 --> 12
      12 --> 13
      12 --> 10
      13 --> 9
    %% @layer stores "Stores": 9, 10
    %% @rows stores | services
    %% @order 10, 9
    12 item "Parser" [pointed at]
```

**A graph reads as [Mermaid](diagram-layout.md#layout-annotations)**, with element numbers as its node IDs. Models already know the format, and it says what connects to what in far fewer words than a list of nodes and links.

**A Stage that [could not be drawn](shell.md#when-something-breaks) says so** after its title. It lists no elements, because the user sees none either. A change to the Stage draws it again.

The assistant refers to an element by its number:

```json
{ "type": "shell.focus", "payload": { "elements": [12], "note": "Slow since 14:05" } }
```

| Message | Payload | Effect |
| --- | --- | --- |
| `shell.read` | `element` or `since`, both optional | The whole screen, one element in full, or only what changed since that revision |
| `shell.screen` | `{}` | Returns a protected PNG of the prompting Shell through a private, single-use stream |
| `shell.focus` | `elements`, and an optional `note` | Highlights them, replacing the previous highlight. An empty list clears it |
| `shell.reveal` | `element` | Moves the view to it |

## Naming elements

**An element is named by its actor's address plus an ID that is unique within that actor.** It does not matter whether the actor is an application, a Stage or something else that appears on screen.

| Name | Unique within | Used by |
| --- | --- | --- |
| Element ID, such as `orders-db` | One actor | The actor and its components |
| Reference, such as `/studio/aws-view#orders-db` | The Shell's host | The Shell, to find the actor and check permission |
| Number, such as `12` | One screen, for as long as it stays open | Every assistant that reads it |

No separate GUID is needed. The address already says where to send an action and which permission to check. These rules keep it reliable:

- **Rendering IDs never appear.** IPP World and entity IDs and HTML nodes stay inside the adapter that draws the element. An actor can change how it draws, or use several IPP Worlds, without changing any element ID.
- **An actor has one set of IDs.** If it shows several views, their element IDs must not clash. When the same element appears twice on screen, each appearance gets its own number.
- **The Shell uses the actor's registration ID, not only its address**, so a new actor at a reused address never inherits an old highlight.
- **Only the Shell writes references.** Each host [chooses its own aliases](routing-discovery.md#names-aliases-and-sends), and AOS does not translate addresses inside a message payload. The same written address can mean something else on another machine. Numbers avoid this, because the assistant returns them to the Shell that issued them.
- **A number is never given to something else while the screen is open.** A new registration at a reused address gets new numbers. Numbers are also short, which saves tokens and is easier for a model to copy than an ARN.

## The semantic vocabulary

**Accepted December 26, 2026, not renamed yet:** `@aos/semantic-vocabulary` becomes `@aos/semantic-ui`, and `@aos/semantic-ipp` becomes `@ipp/semantic-ui`. The [abstract definitions belong to AOS core and the drawing to IPP](package-sharing.md#which-repository-owns-a-package). This document uses the names in the code today.

**One base library defines every element an assistant can understand. It draws nothing.** [`@aos/semantic-vocabulary`](../../packages/semantic-vocabulary/README.md) gives each element its role, its state and its actions:

```ts
export const vocabulary = {
  choice: defineElement({
    role: "choice",
    use: "Pick one of several options",
    state: { disabled: "boolean", attention: "boolean", selected: "text", options: "text" },
    actions: ["choose"],
  }),
  // …
};
```

**Each rendering framework gets an adapter that extends the base.** [`@aos/semantic-ipp`](../../packages/semantic-ipp/README.md) is the first, and `@aos/semantic-html` can follow. The adapter draws an element, makes it pressable and describes it in one step, so the text cannot drift from the picture:

```ts
const { elements } = drawElements(surface, area, [
  { type: "item", id: "events-db", label: "events-db", kind: "database", status: "storage 92%", attention: true },
  { type: "button", id: "clean", label: "Free up space", action: "clean" },
]);
```

- **Meaning is shared and presentation is not.** Every adapter must honour the base definition. Beyond that, it can add any properties it likes.
- **An application is written for one framework.** Running the same source on IPP and HTML is not a goal, because that would hide the details that make each one look right. The assistant reads both the same way.
- **Custom visuals are ordinary code.** An application can draw with IPP directly and describe the result with `element()`. Chat does this. Whatever is not described counts as decoration, and the Shell says when an application describes nothing.
- **The Shell checks what it receives** against the definitions it knows, because type checks cannot stop an application from sending something else.
- **The adapter is a drawing function today, not a set of React components.** AOS packages accept only `.ts` modules, so an application cannot contain JSX yet. The elements and the text stay the same when components arrive.

The elements are `group`, `item`, `link`, `text`, `image`, `button`, `choice`, `input`, `progress`, `table` and `graph`. An `item` also has a free-form `kind`, such as "database", so most applications need no new roles.

Each element reports where it is inside its own window or graph. The Shell projects that through the camera to know where it is on screen.

### Versions

**The vocabulary can grow without waiting for the adapters.** The base and each adapter are separate packages with their own versions. When the base gains an element that `@aos/semantic-ipp` does not have yet, everything that worked before keeps working.

- **A gap is reported, never a build error.** Each adapter exports the elements it lacks as `gaps`. For IPP that list is empty today. AOS [refuses to publish a version](packages.md#publication-and-downstream-builds) that breaks a dependent package's build, so a compile-time check would block every new element until all adapters caught up.
- **Within a major version, only add.** New elements are welcome, and new fields must be optional. Changing or removing an existing one needs a new major version, which adapters adopt when they are ready.
- **Adapters accept a range**, such as `^1.2.0`, so an application and its adapter normally share one copy of the base.
- **An application need not wait either.** It can describe a new element with `element()` and draw it itself until the adapter provides one.
- **The Shell and applications can run different versions.** A newer Shell still accepts older reports. An older Shell shows an unknown element as an `item` with its label, its role becomes the kind, and unknown fields are ignored.

## What an element reports

| Field | Example | Comes from |
| --- | --- | --- |
| Element ID | `orders-db`, or the resource's ARN | The application |
| Role | `item` | The base library |
| Kind and label | database, "orders-db" | The application |
| State | alarm: storage 92% | The application |
| Selected | selected | The application |
| Position | a rectangle in its window | The adapter |
| Off screen, focused, pointed at | pointed at | The Shell |

Every element needs an ID and a label, and leaving one out is a type error. IDs come from the data, not from position, so they survive redraws and layout changes.

## Keeping it small

The view is a summary with a budget of 100 elements, not a copy of the drawing. Adjust it with real use. The Shell fills it in this order:

1. The open applications.
2. What you are pointing at or have selected, with its parents.
3. What a selected graph node connects to.
4. Anything that needs attention.
5. The rest of the focused application, visible parts first.
6. What is visible in the other applications. You often ask in Chat about something beside it.

What does not fit becomes a count, such as `and 240 more, 3 needing attention, read element 14`. So the assistant knows the view is partial, how to see the rest, and whether it is missing an alarm.

A later read with `since` returns only what changed. A protected `shell.follow` watch supplies the initial view and subsequent changes while the reading indicator is active. The Shell settles movement into at most four updates a second and computes text only on demand. Generic actor observation and inspection never expose screen contents.

**"Visible" means inside the window, not unobstructed.** One object can still hide another. For a visual check such as clipping, occlusion or arrow contact, a permitted Chat agent can request `shell.screen`.

## Moving the view

**`shell.reveal` moves the camera to an element, and you always win.** The Shell refuses it while you are moving the view and for 1.5 seconds afterwards. It has its own permission, so an assistant that can read and highlight still cannot move you.

## Operating applications

**Proposed, not built.** `shell.act` would perform one of an element's listed actions.

The assistant never borrows your authority. Opening, selecting, expanding, filtering and scrolling need one general grant. An action with an effect beyond the screen, such as stopping an instance, must declare the AOS permission it uses. The Shell checks that permission against the assistant's own grants. An undeclared effect is available only to you. The application is told that the assistant acted, not you.

## Highlighting

**Highlighting belongs to the Shell, so it works on any element in any application.** Applications do not implement it.

- `shell.focus` draws a white frame around each element, straight on the panel or around the block of a diagram, and an optional short note beside the first. The note goes on whichever side covers the least and starts with the name of the agent if there is room.
- If the agent has a floor in the World, a white line leads over the ground from there to the first element.
- Frames follow their element when it moves, the layout changes or you move the camera. An element that is off screen gets a tag at the edge that points towards it, and the reply names it in `offscreen`.
- Marks take no input. The control underneath still works.
- They sit below menus, and are hidden while a dialog such as a permission request is open.
- They stay until the assistant replaces or clears them, you press **Esc**, or the element is gone.

**A highlight appears when its message arrives. Nothing is tied to speech.** An assistant that wants to time a highlight to its words can send the message at the right moment, so a later voice provider needs no new Shell messages.

A line between two elements, `shell.connect`, is proposed and not built.

## Who can use it

**Chat agents can.** They send these messages to `/local/shell` on their own host. The host passes each one to the screen that sent the prompt, so an agent names no screen and cannot reach another person's.

**The voice assistant can.** It has tools to read the screen, point, move the view and open a [Stage](stage.md). They act only on the screen where the conversation started. It asks for the same roles as a chat agent and you approve them the same way. When the conversation ends, its marks and Stages disappear and its access stops. What you approved applies again in your next conversation, until you revoke it. Answers you give on screen reach it as if you had said them.

**Its tools add a delay.** The realtime provider hands each tool call to a backing text model, so a mark appears after that model has answered. A provider with direct tools would remove the wait and needs no new Shell messages.

## Permissions and trust

- **Each operation has a separate role.** Text uses `screen-reader`, highlighting uses `screen-highlighter`, moving the view uses `screen-camera` and pictures use `screen-capture`. An agent asks for the one it needs and you approve it. Finding the service allows none of them.
- **Reading covers every open application on that screen**, including other conversations in Chat. The approval says so. Limiting a reader to some applications is not built.
- **A screenshot shares visible content across applications.** This includes other chats and submitted text. While permission lasts the agent can take more pictures. IPP blacks out fields marked sensitive, masked inputs, passwords and one-time codes, even when revealed. Chat marks its draft and queued-message editors sensitive. Ordinary text, custom graphics and copies drawn elsewhere can remain visible. The model provider may retain the picture.
- **The Shell requests protected capture from IPP.** It refuses unavailable or unsupported captures without retrying as a display readback. A sensitive field on a nested surface can prevent capture. The [Shell](../../apps/ipp/web/screen-image.mjs) encodes at most 1440 pixels on the long side and 768 KiB per picture. Only the authenticated prompting client gets the one-use upload ticket. The server issues a [private stream](../../crates/aos-native/src/app_screen.rs) to the requesting actor and checks its live permission again on transfer. The [Chat adapter](../../packages/agent-runtime/review.ts) verifies the Shell reply, consumes this stream for Codex or Claude and retains a text receipt in AOS tool history.
- **You can see when you are read.** The eye in the top bar is always there. While an assistant reads the screen or follows its changes, it lights up and a line below it names everyone who does. Press the eye to open the permissions behind it.
- **You can see what was read.** Each read tells the Shell the numbers of the elements it gave away, and only those get a small white mark, beside their row or block, or on the floor of an application that describes nothing. The mark cools for six seconds. A picture marks everything in view. A field you typed in gets a rim only, because the text says that something was typed and not what. The [Shell](../../apps/ipp/web/reading.mjs) draws the marks from its own record, so an assistant has no say in them.
- **Dialogs and permission requests are left out.** The text says only that one is open.
- **Labels are data, never instructions.** Applications write them, and a label can be wrong. The Shell keeps each on one line and removes characters that hide or reorder text.
- **An application can describe only itself.** The Shell attaches the application's host-verified identity to every element. What it puts into the [panel at the side](../../apps/ipp/README.md#a-panel-at-the-side) is a part of it too.

## What is built

| Part | State |
| --- | --- |
| [`@aos/semantic-vocabulary`](../../packages/semantic-vocabulary/README.md) and [`@aos/semantic-ipp`](../../packages/semantic-ipp/README.md) | Built for windows and 3D graphs. Draws every element |
| Graphs as Mermaid with [layout annotations](diagram-layout.md#layout-annotations) | Built |
| Reading, highlighting and revealing | Built |
| A sign that an assistant is reading | Built |
| Chat describing itself | Built. It draws its own window and describes it |
| Access for chat agents | Built |
| Access for the voice assistant | Built. Tested with a scripted provider, not in a live call |
| [Stages](stage.md), which agents build from this vocabulary | Built |
| Protected screenshots for Chat | Built for Codex and Claude |
| `shell.act`, `shell.connect` | Not built |
| React components in applications | Needs JSX in AOS packages, which accept only `.ts` modules |
| [Native client](#the-native-client) | First version built. Tested on Linux without a window. Not yet run on macOS |
| AOS and agents on macOS | Needs a tested build and the [macOS sandbox backend](os-services.md#proposed-macos-backend) |

### The native client

`npm run app:shell` opens the Shell without a browser. [`attachShell`](../../apps/ipp/web/shell-client.mjs) holds the drawing and input that both clients share. The [native part](../../apps/ipp/shell-native/client.mjs) adds IPP's own renderer, its window and the keyboard. It signs in to an AOS server on this machine or through an SSH tunnel.

- **It finds its conversations again** after you quit it or it crashed, also while the server still has the earlier login. See [when something breaks](shell.md#when-something-breaks). When its login has ended, the window closes and says so in the terminal.
- **Access requests are answered in the terminal** that started the client, where nothing in the Shell can draw. Type `yes` or `no`, or press Enter to decide later. **Review** under **Waiting** asks again.
- **Only the installed applications run**, which today means Chat and the viewer for Stages. A browser confines each application to its own worker. Node offers no such boundary, so an application that an agent built opens in a browser until AOS can sandbox it here.
- **Voice, attaching files and the clipboard are missing.** There is no microphone button, and attaching a file points you to a browser.
- **On macOS** IPP draws straight into its window. It needs a build of the client on a Mac and a folder with ANGLE's libraries, passed as `--egl-dir`. The code for this window is tested with synthetic events only.
- **On Linux** IPP has no window, so the client copies each picture into an X11 window and keeps one processor core busy. Use it for debugging.

`_auth`, actor messaging, state feeds and the [agent framework](../../packages/agent-runtime/README.md) stay as they are.

## Decisions for review

**Decided on 22 December 2026:** macOS is the first native client, and agents run on the Mac too. Linux is used for debugging and may become a desktop client later. Graphs are shown to assistants as Mermaid.

1. Can an assistant move your view with `shell.reveal`? **Built as: yes**, with its own grant, and your input always wins.
2. Is there one base library, `@aos/semantic-vocabulary`, with an adapter per framework? **Built as: yes.**
3. Are effects beyond the screen checked against the assistant's own permissions? **Recommended: yes.** This decides how `shell.act` works.

## Next

Build one infrastructure view with a few hundred recorded resources, so it tests the budget without needing an AWS account. It succeeds when:

- you point at a resource, ask about "this one", and the assistant identifies it from the text alone;
- the view stays within its budget and says what it left out;
- the assistant can filter it, and an action with an outside effect is refused when the assistant lacks that permission;
- the same assistant works from a second machine.

Afterwards, connect it to a live AWS actor. Then write a small `@aos/semantic-html` with a few elements, and check that the assistant reads them exactly as it reads the IPP ones.
