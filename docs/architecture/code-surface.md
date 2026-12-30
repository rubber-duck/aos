# Code surface

**Proposal for review · 30 December 2026.** A prototype runs in the [code editor](code-editor.md), beside its window with three panels. Nothing here is accepted yet. The [open decisions](#decisions-for-review) are at the end.

**You review code by going from one piece to the next, not from one file to the next.** So the surface shows pieces: each function in question has a panel that is just as large as its code, arrows lead from a call to what it calls, and one panel on the left says what there is to read and what waits for you.

![An agent's flow through several files: the guide on the left, sections of code beside each other, and arrows from calls to what they call](code-surface.jpg)

## What one sees

| Part | What it is |
| --- | --- |
| **Guide** | The one panel that leads the review. It has the flows with their sections in reading order, proposals, comments and what is not saved, and the lists of files, problems, results and history |
| **Section** | Some whole lines of a file, usually one function, in a panel that fits them. It has one line with its file and lines. Buttons show only while you are in it or point at its name |
| **Arrow** | It leads from a line to the section that this line uses |
| **Door** | A small arrow at the right end of a line that calls something in the project. It opens that as the next section, or goes there if it is open |
| **Overview** | All sections as cards with their name, place and reason, when there are more than fit |

The section you are in is the editor: you type, select, complete, comment and fold there with the same keys as in a file. All others show their code, colors, changes and comments, and a press goes into them.

## How a review goes

1. **Someone lays out what belongs together.** You ask an agent how a message gets delivered, and it lays out six functions in the order to read them, each with a short reason. Or you press **Lay them out**, and every function that changed since the last commit becomes a section with its difference. The guide names the files that cannot have one, such as deleted ones. A proposal lays out the places that it would change.
2. **You go through it.** **Next** marks a section as read and goes on. The guide says "3 of 8". If the code of a section changes after that, it is unread again.
3. **You follow what you want to know.** A door, or the definition of a name, opens the next section on the right. **Callers** lists who uses this, and a press on one puts it on the left. While you go through such a list, the next one takes the place of the last, so ten callers do not leave ten panels. One that you write in, comment on or go on from stays.
4. **You say something or decide.** The line at the bottom comments on the line you are in. The changes of a proposal stand in the guide under the section that they belong to, each with **Accept** and **Reject**.
5. **You close it.** Closing a flow closes the sections that were only there for it. What you opened yourself stays.

## Sections

**A section is a range of whole lines in the session's text, together with its name.** The language service says where a function begins and ends. Without one, the blocks that can [fold](code-editor.md#folding) say it. A file that is short shows as a whole.

- **It stays on its code.** The session moves it along with every change, whoever makes it, as it does with comments and marks. What you write at its end belongs to it. After a restart it is found again by its first line. If its code is gone, it says so instead of showing other code.
- **It ends when somebody closes it**, or when its flow ends and nobody opened it by itself.
- **It belongs to the session, and so do arrows and flows.** Therefore an agent can lay out a flow before you look, you both speak about the same thing, and a phone shows what the desktop has. What belongs to one screen is how far it is moved or scrolled, the overview, and whether a section shows its text or its difference.

The state has four kinds of entries, `section/ID`, `calls/ID`, `link/ID` and `flow/ID`, which a reader follows with the [cursor](code-editor.md#state) as all others. To lay out all changes can take longer than a request may. So the answer only says that it has begun, `laying/ID` stands in the state until it is done or says why it failed, and `show` then leads every screen to the flow. An agent sends `editor.review {op:"flow"}`. This needs only `editor-reviewer`, because it changes no text. The [package](../../packages/code-editor/README.md#a-flow) has an example.

## Facts and claims

| Arrow | Who says so | Looks like |
| --- | --- | --- |
| Calls and uses | The language service | One solid line |
| "This event ends up here" | An agent | A dashed line, with its name and its words behind the line of code where it starts |

**An agent cannot draw a solid arrow.** It names sections, and the session asks the language service what they call. A link from an agent is always dashed and in its name. It is meant for what no call says, such as an event, a queue or a file. The arrows of the section that you are in are cyan and the others stay dim.

An arrow is not evidence that something ran. It says that the code can go there. Runs that were really observed could use the same arrows later, but need a source that has seen them.

## Places

**A section gets its place once and keeps it.** People find things again by where they were, so nothing is sorted anew.

- **To the right is where the code goes, to the left is where it comes from.** Each step is one column, and all columns are equally far apart. A wide section therefore moves none of the others.
- **A new section stands beside the line that leads to it.** If that place is taken, it takes the nearest free one, above or below.
- **When a section grows, only those below it in the same column move down**, and only as far as they have to. When one closes, its place stays empty until something else needs it.

**From the graph library we use how links are drawn, and not its layout.** Its [layout](diagram-layout.md#on-the-grid-of-the-world) is made for a drawing on the floor: nodes have equal size and lie on whole tiles, names are short, and it computes everything again to use the space well. Code is upright, every panel has another size, an arrow has to start at a certain line, and nothing may move that did not have to. So columns and rows come from the session, which needs them for every screen anyway, and [a small router](../../apps/ipp/editor/arrows.ts) leads the arrows through the gaps between columns. The thin line and its arrowhead are the same shader and mesh as in a graph.

## What moves

**The group of sections moves, and the camera stays.** When you go to a section that is out of view, the group slides just far enough to show it, together with the column that it leads to. If it is in view already, nothing moves. The guide never moves. You can also move the group with the wheel or by dragging the space between the panels.

The camera belongs to the [Shell](shell.md) and to you. If an application moved it, the guide would leave the screen, other windows would swim, and two applications could pull at one camera. The one exception is small: when the surface gets another size, the Shell frames it again, and only if you have not moved away from it.

**On a flat screen the overview does what turning your head would do.** It shows all sections at once, but as cards that can be read, instead of code that is too small for it. A press on a card goes there.

### What this prepares for a headset, and what it does not

**There is no VR in AOS or IPP today.** Neither has WebXR or OpenXR, the camera of the World has no perspective, and IPP itself says that readiness has to be measured on a device.

| Prepared, because it is useful on a screen too | Only imagined |
| --- | --- |
| The session knows columns and rows, and no coordinates of a screen | Columns on an arc around you, so that you turn your head instead of moving the group |
| The group moves apart from the camera | A camera with perspective that follows the head |
| Panels are upright, have the same letter size, and arrows run between them in the World | A hand or a gaze that chooses a section |
| Only the section in focus needs the keyboard | Comfort, letter sizes and frame rate on a real device |

IPP can already draw on a part of a cylinder, which is a likely way to an arc. With a headset, the columns could stay where they are, and going to a section would light it up and turn the group only if it is behind you.

## Where the three panels went

| Today | On the surface |
| --- | --- |
| Find a file, a symbol or text | The same line at the bottom, or **Files** in the guide. What you choose opens as a section |
| Open files | Sections under **Open**. A file with unsaved text also stands under **Not saved** |
| Changes since a revision | **Lay them out**, or **Changes** on one section. **Compare** names another revision |
| Conflict with the disk | On top of the guide in amber, with the same three answers |
| Proposals | A flow with the changes under their sections, and the same buttons |
| Comments | Behind their line, and in the guide |
| Problems, results, history | Lists in the guide. A press opens the place as a section that the next one replaces |
| The tree beside the text | Gone from view while you read, one press away |

## When there is much

- **Very many references** stay a list in the guide, which scrolls. You choose which of them become panels. Nothing opens by itself.
- **A long function** gets at most the height of the surface and scrolls inside. When you go from it to what line 200 calls, it scrolls there, so the arrow starts at a line that you see.
- **Very many sections** cost space and not order: the group moves, and the overview shows them with a wheel to go on. There is no limit.
- **Many changed files** take time, because the language service answers one question after the other. In one measurement, 13 files were laid out in 7 seconds and the 86 files of this branch in 30, which is when the session stops waiting for more calls. You can go on meanwhile. The arrows of the last sections came within another minute, and sections do not change their column for them.
- **Texts and differences** of sections load a few at a time, those in view first.
- **A larger screen** shows more columns and not larger letters: two beside the guide at 1240 pixels, three at 1920.
- **A narrow window** shows the guide or the sections, with a button between them. **A phone** shows one section at a time in large letters. The door goes on, and "back" returns.

## Rejected alternatives

| Alternative | Why not |
| --- | --- |
| One long page of pieces, like a pull request | It is easy to build and works on every screen. But two calls from one function cannot both be beside it, and you lose the place where you came from |
| The layout of the graph library as it is | It saves a router. But every new section would move the others, and blocks on the floor cannot hold code |
| Free places that you drag | It gives most control. But every arrangement is work, an agent cannot place well for a screen that it does not see, and it is lost on a phone. Moving one panel by hand can come later on top of columns |
| Sections and arrows that belong to one screen | The protocol stays smaller. But then an agent cannot lay out a flow, and it cannot refer to what you see |
| Arrows from an agent that look like calls | The picture is calmer. But you could not tell what is certain, which is what a review is for |
| The camera flies from section to section | It looks more like a World. But the guide goes out of view, and each jump makes you look for your place again |
| All code small, and larger where you are | It shows the real shape of everything. But small code cannot be read, and cards say more in the same space |

## Limits of the prototype

- Arrows for calls need the language service, so they exist for TypeScript and JavaScript. They begin at calls in functions, and at those outside of any function, as in a script or a test.
- A line has one door. It follows the arrow of its line, and without one it opens the first thing that the line calls. The others open with **F12** or **⌘/Ctrl** and a click on the name.
- With 117 sections, **Next** took about a second and a half and the overview about two. A pane is slow to make, so the overview draws all cards on one.
- You cannot draw an arrow yourself, move a single panel, or name and keep a flow of your own.
- A section that closes is gone at once, without a motion.
- The note beside an agent's white frame can cover code in the section on its left. The Shell places it.
- Two users in one session share the sections, but the guide does not say who opened which.

## Decisions for review

1. **Should the surface replace the window with three panels?** Recommended: yes, after some reviews with it. Until then both stay, one button switches, and a flow from an agent opens the surface. For long work in one file, one text with a tree can still be better.
2. **Do sections, arrows and flows belong to the session?** Recommended: yes. This is what lets an agent lay something out for you. The price is that all screens of a user share them.
3. **May an agent lay out a flow with `editor-reviewer`?** Recommended: yes, because it changes no text. It takes the view there at once, as `show` does today. Only if you typed in the last five seconds does it offer the flow instead. A stricter way is to always offer it.
4. **May a window ask the Shell to frame it again when its size changes?** The prototype adds [`follows`](../../apps/ipp/README.md#activation-and-shell) to the `surface` that an application gives. Recommended: yes, because it does nothing once you have moved the camera.
5. **What comes first after this?** Recommended: links from runs that were really observed, then flows that you can keep and name, and only then a trial with columns on an arc.
