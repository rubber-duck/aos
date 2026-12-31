# Base Shell

**Step 1 of the [order of work](#order-of-work) was approved on 24 December 2026 and is built:** the list of agents with their windows, and Waiting. The rest is a proposal. The [semantic view](semantic-view.md) and [Stages](stage.md) are described separately. This describes the parts of the Shell that are always there.

Before step 1 the Shell was a launcher. Its menu listed window titles, so two windows called "SysDiagram" looked the same, and nothing said who opened them or what they were for. In AOS you mostly deal with agents. **The base Shell should answer three questions at any moment: who is working on what, what needs me, and how do I tell them something.**

![The World with the list of agents open on the left, what is waiting on the right and the message line below](shell-overview.jpg)

A sketch of the whole design, drawn over a photo of the running World. The names, the second machine, the signs on the floors and the line that is always there are examples.

## What you do most

The order is an estimate. Nothing has been measured yet.

| You want to | In the Shell | By voice | Before step 1 |
| --- | --- | --- | --- |
| **Ask** an agent about what you see | Type in the line. It names who gets the message and what you point at | Hold the microphone and talk | Only while Chat is in front |
| **Answer** a question or a permission request | Open **Waiting** | Say the answer. Permissions always need your own press | Spread over cards, the shield, Chat's dot and notices |
| **Check** how the work is going | Zoom out, or open the list of agents | "What is everyone doing?" | The color of a floor |
| **Go** to an agent, a window or a thing in it | Press its sign or row, or find it by name | "Show me events-db" | A menu of titles, three at a time |
| **Steer** an agent that is working | Type while it works, or press Stop | "Stop Codex" | Not possible |
| **Start** new work | New agent. Pick who and on which machine | "Have Claude on studio do this" | Inside Chat, on this server only |
| **Catch up** after a break | Finished work stays in the list until you have looked | "What did I miss?" | Chat's unread dot |
| **Tidy up** | Close a window, or all of an agent's windows, from its row | "Close that" | Not in the Shell |

## Three parts

**Agents, top left.** One row per agent: its task, what it is doing right now and since when, with its windows below. The mark in front is the front row of the agent's floor: white cells while it works, an amber flag when it needs you, a red cell that is crossed out when it failed, and a green edge when it has finished. The rows are grouped by machine as soon as there is more than one.

**The World shows the same list in space.** Zoom out and every floor carries a sign with its agent and current step. Press a sign or a row and the camera flies there. This is the normal way to switch, and the list is for when you want text.

**Waiting, top right.** Everything that needs a decision is in one place, the longest wait first. You answer a question right there. A permission request opens the trusted prompt, because [only that one can approve](../../apps/ipp/ACCESS.md#authorization-routing). With nothing waiting, the button is gone.

**The line, bottom.** It is always there, whatever is in front. It names the agent that gets the message, which is the one whose floor you are on until you pick another. The thing you point at goes along as a reference that you can remove. Enter always sends.

**A panel of the application in front, at the left edge.** It is there only if that application has something to lead through, such as the [files and functions of a project](code-surface.md#the-navigator). Its button stands beside **Agents** and opens and closes it. The application says which lines are in it and the Shell draws them, so it cannot look like a part of the Shell that asks or approves. On a wide screen the World is framed beside it. The user asked for this on 30 December 2026. Whether every application may have one is [open](code-surface.md#decisions-for-review).

![The same line in Find mode with matches for the word events](shell-find.jpg)

**⌘K turns the line into Find.** It searches agents, windows and the [elements inside them](semantic-view.md#naming-elements), and offers what you can do with them. Esc goes back to the message you were writing. Chat uses ⌘K for its own search today, which Find replaces.

## What goes away

- **The application menu and "More apps".** The list of agents replaces them. Windows you opened yourself get a group of their own.
- **The Views menu.** Until Find exists, the viewpoints of the application in front are in the list of agents. Then they are found by name.
- **Online, the clock and the "…" menu.** The Shell speaks up only when the connection is lost. Access control is at the end of the list of agents.
- **The shield and Chat's unread dot.** Waiting and the list show the same without a permission of their own.
- **Notices about things that need you.** They go to Waiting. A notice remains for news that needs no answer.

The eye that shows an assistant is reading your screen stays visible at all times, with the names of who reads.

When the connection is lost, one line above the message line says so and since when. The World stays open, and whatever needs the server is dim and does nothing until the connection is back.

## What it needs

| Piece | Change |
| --- | --- |
| A feed of agents | **Built.** The [server](../../crates/aos-native/src/app_chat/agents.rs) sends each screen every agent once and then the ones that change, with title, state, current step and times. It sends no prompts or arguments |
| Who opened a window | **Built.** The host records it when it launches a window, from the verified sender. An application cannot set it |
| Messages to a working agent | **Built.** They wait in a [queue on the server](../../apps/ipp/README.md#stop-wait-and-send-now) that every screen of the login sees, and go out one after the other when the turn ends. Each can be edited, removed or sent now |
| Stop | **Built.** It [ends only the current turn](../../packages/agent-runtime/README.md#stop-a-turn), for each provider. What waits then stays until you let it go. Work that the agent gave to another actor goes on |
| Signs on floors | Drawn by the Shell from the feed. Applications supply nothing |
| Other machines | Waits for [pairing](routing-discovery.md#peer-enrollment-and-removal), which is designed and not built. Until then there is one machine and no group headings |

**An assistant can do the same, with its own permissions.** Each operation is a Shell message, so voice needs no second design. Listing agents gets a role of its own, because it reveals what all of them work on. An assistant that tells another agent something sends it under its own name and never under yours. What you say yourself to the [agent in the message line](media-voice.md#the-agent-that-hears-you) is your message, and is marked as spoken.

## When something breaks

This is built. It holds in the browser and in the native client, which run the same code.

**An error stays where it happens.** If one application or one Stage cannot open, draw, resize or take an input, the others and the Shell go on. The [part that calls applications](../../apps/ipp/web/apps.mjs) contains the error.

- **An application** gets a notice with its name that says what did not work. One that has crashed gets no notice. Its floor lies [broken and dark](visual-language.md#one-look-for-each-thing) and the list of agents says so, until you close it there.
- **A Stage** gets a card in the Shell's own frame that says "This could not be drawn." and why. The card has the title, the agent and the close button of every other card, and nothing that the agent wrote in its content. The floor of the Stage is empty, and a tile of its front row breaks like that of any other failure. Its next change is drawn again. If the viewer itself crashes, all Stages on the grid get such a card and their floors fold away. The next change of a Stage starts a new viewer for it. The viewer draws one Stage per message, so a large one does not take the others with it. The camera and the rest of the Shell never wait for a Stage that takes long to lay out.

**A lost link does not end the Shell.** Its windows stay where they are, and you can still look around. The [link](../../apps/ipp/web/server-link.mjs) counts as lost when it closes, or when the server was silent for 15 seconds although it signs a snapshot every two. The same controller then connects again:

- It waits half a second before the first try and twice as long before each later one, up to 30 seconds. It tries at once when the page becomes visible or the network returns.
- Afterwards every service runs the same routine as at the start. The feeds of agents and Stages send everything again, followed conversations go on from their last cursor, and a layout that changed meanwhile is saved. An agent that is still working on your message can use this screen again.
- Nothing you do meanwhile counts as sent. A message stays in the line, with a notice if you try to send it, and what you typed on a Stage stays in its field. When the link is lost while something is on its way, the Shell says that it may not have arrived.
- A login that has ended needs a new one, and an updated server needs a reload. The Shell says which and does not try again.

[`connection`](../../apps/ipp/web/connection.mjs) holds the state for everything that shows it.

**A client that comes back finds its conversations.** The server gives each client a selector for its workspace. A client that signs in with it while its earlier login has no link left takes that login over. It does not matter whether it quit or crashed. Its agents never stopped, and the session token from before ends. A client that starts while another one runs gets a workspace of its own. The browser keeps the selector in a cookie, and the native client keeps the ones it has used in a file. A selector grants nothing without the access code, and the native client never writes its session token to disk.

## Order of work

1. **Agents and Waiting**, with the feed and who opened each window. This replaces both menus. Built.
2. **The line** that is always there, then Find. Queued messages and Stop are built, in the conversation in front.
3. **Signs in the World**, and the same operations by voice.
4. **More machines**, once pairing exists.

Each step is usable by itself. It works when you can leave three agents running, come back later, and tell in a few seconds which one needs you and why.

## Decisions

The first was approved with step 1. The second belongs to step 2 and is open. The user asked for the third.

1. **Do agents come first, with windows below them?** Yes. A window without its agent says little, as the two "SysDiagram" entries show.
2. **Does Enter always send, with Find on ⌘K?** Recommended: yes. One line that guesses between the two would sooner or later send a search to an agent.
3. **Does a message to a working agent wait?** Yes, until its turn ends, with Stop as a separate button. Interrupting on every message would throw away work. **Send now** interrupts for one message. A message does not reach the agent between two steps of a turn, because Antigravity cannot take one there.
