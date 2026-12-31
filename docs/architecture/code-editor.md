# Code editor

**Built as of 29 December 2026. The [decisions](#decisions-for-review) at the end wait for review.**

You review code together with an agent. It says "look at the retry in line 17", and you want to see that line, change it, or ask back, without copying anything between two windows.

**The user and their agents work in one editor.** The project, its unsaved text, the review and the place where the user is live in one actor on the server. A window in the World draws them, and an agent reads and changes the same things with messages.

```mermaid
flowchart LR
  U["You, on any screen"] -->|keys, presses| W["Editor window<br/>/apps/editor"]
  W -->|editor.act| S["Editor session<br/>/server/editor"]
  S -->|what changed| W
  A["Agent in Chat"] -->|editor.read, review, write| S
  S -->|comments, decisions| A
  A -->|shell.read, shell.focus| W
  S --> T["TypeScript actor"]
  S --> F["Files and git"]
```

## Who owns what

| Part | Owns |
| --- | --- |
| [Session](../../packages/code-editor/README.md), `@aos/code-editor` | The text of open files with its versions, who changed what, unsaved text, marks, comments, proposals, the place of the user and of each agent, and the history |
| [`@typescript`](../../packages/typescript/README.md) | The language service. It checks text that nobody has saved, because the session gives it [drafts](../../packages/typescript/README.md#drafts-of-an-editor) |
| [Window](../../apps/ipp/editor/index.ts), `/apps/editor` | What one screen shows: which sections and lists, how far it is scrolled, what is folded, and letters that are on their way to the session |
| [Host](../../crates/aos-native/src/app_code.rs) | The folder, the programs, who may send what, and the names of agents |
| [Shell](semantic-view.md) | Numbers for what is on the screen, the white frame around what an agent points at, and how the [navigator](code-surface.md#the-navigator) looks. The window says what is in it |

The session draws nothing and does not know IPP. Another client can use it with the same messages.

## State

`editor.read {op:"state"}` returns named entries such as `user`, `file/src/a.ts` or `proposal/3`, and a cursor. With the cursor as `after` it returns only what changed since. An entry that is gone is `null`. A reader that lost the link asks again with its last cursor. If the session was started again meanwhile, the answer says `reset` and has everything. An entry that is larger than one message comes in pieces, and the cursor says how far the reader is.

Every screen reads this way, when it opens and when it comes back. The host wakes it up when something changes, so nothing polls. If a screen does not take the news, the host sends it again after a second, until the link of that screen ends. An answer to a user's own step can be ahead of the news. It carries the cursor of its state, and a screen ignores older news about the text that it opened.

## Text that several change

A change names the version that it was made for. A version stands for one text only, also after the file was closed or the server started again. The session moves a change past everything that happened since. The user's letters show at once and are sent one round after the other.

- **Two changes at different places** both stay.
- **An agent that replaces text by its lines** needs the version it has read. If one of those lines has changed, the answer is `stale` and nothing happens.
- **An answer that got lost** does no harm. The screen sends the round again with its number, and the session makes it once, also if the server was started again.
- **Undo** takes back only your own changes. An agent cannot discard unsaved text that somebody else wrote.
- **Another program writes the file**: text without unsaved changes follows the disk. Otherwise the file has a conflict, also when it happened while the server was stopped. The user compares, keeps their text or takes the other. Their text wins only over what they could see: if the file changes once more, they are asked again.

Unsaved text, comments, proposals and the history are written to the state folder of the server about a second after they change, and survive a restart. What was typed in the last second before a crash can be missing. Undo and marks do not survive. After a restart, a comment and a proposal are found again by the code that they are about. A change that has no certain place any more becomes outdated instead of going somewhere else.

## Attention

**The agent sees where the user is.** The `user` entry has the file, the selection, the lines in view, which of them are folded, and whether they are typing.

**The user sees where the agent is.** **Review** lists each agent with the last thing it did and where. In the text, white belongs to agents as [everywhere](visual-language.md): a bar beside the lines that an agent has marked or commented on, and its words behind them.

There are three ways to point, for different lengths of time:

| Message | Lasts | For |
| --- | --- | --- |
| `editor.review {op:"show"}` | Until the user moves on | "Come and look at this." It takes the view there. With `alone` it folds the rest of the file. While the user is typing, it only offers to |
| `editor.review {op:"mark"}` | Until it is replaced or cleared | "These are the places." The areas move along with the text |
| [`shell.focus`](semantic-view.md) | Until Esc or the next one | One white frame in the World. Each visible line is an element, and lines below each other share a frame |

**Comments reach the agent.** An agent that follows the review gets comments and decisions about its proposals as prompts in its conversation, with the file, the line and the code. This wakes it up. It goes through the [inbox](../plans/scoped-agent-discovery.md) like any other message to an agent.

## What stands around the text

Everything around the code takes room from it, more so when several texts are in view. So the files, the review and the other lists are in the [navigator](code-surface.md#the-navigator), a panel of the flat Shell. One row above the text has the open files and the tools, and no row says what is visible anyway, such as the line of the caret. The user can hide all of it, together with the navigator. Then one line names the file and says what is wrong or changed in it. Something that waits for the user still shows: a proposal, a conflict, or an agent that wants to show a place.

One function draws every text. A [viewport](../../apps/ipp/editor/viewport.ts) says which lines show, whether they have numbers, and whether the caret is in it. So a panel with a piece of a text is the same editor as the window.

## Folding

Blocks of code, long texts, comments, runs of imports and the sections of a Markdown file can fold to their first line. Where a language has brackets, a block of code begins at a line that leaves one open and ends with the line that closes it, also when nothing in it is indented. In other languages, such as Python and YAML, the indentation says it. The [colors of the text](../../packages/code-editor/folds.ts) tell brackets from those in a string or a comment, so this needs no language service. While a bracket is missing, only pairs that the indentation confirms count.

An arrow stands beside every line that folds, in every panel with code. A press on it folds the block there and leaves the caret where it is, unless the caret is in the block.

What is folded belongs to one screen, stays with its code while the text changes, and is forgotten when the file is closed. Nothing in it gets lost from view:

- The line that stays says how many lines are hidden, and has their errors, changes, marks and comments.
- A block opens when the caret goes into it, such as for a search result, a definition or an error.
- A key that would delete hidden text opens the block first. Moving, copying and commenting on the line that stays means the whole block.

## Sections beside each other

A [proposal with a prototype](code-surface.md) shows pieces of code in panels that fit them, with arrows between them. The session has these sections, so an agent can lay out how something works. The proposal waits for review. The navigator switches between this and one file.

## Permission

| Role              | Allows                                           |
| ----------------- | ------------------------------------------------ |
| `editor-reader`   | Read the project, and what the user looks at     |
| `editor-reviewer` | Point, comment and propose. This changes no text |
| `editor-writer`   | Change and save files                            |

The operator approves each in [Access control](authorization.md). An approval counts for one folder: a server that is started with another one asks again. What the user does arrives as `editor.act`, and only a signed-in screen may send it.

A proposal is the way to change code with only `editor-reviewer`. The user sees it as a difference with the number of type errors that it would leave, and accepts all of it, one change or nothing.

**Git and the language server run with the rights of the server**, as in an editor that trusts its workspace. A project can choose its own TypeScript version, which is code from the project. Start the editor only with folders that you trust. The folder `.git` cannot be read or written here, because its settings name programs that git runs.

## Limits

- One project per server, which the operator names when starting it.
- The language service knows TypeScript and JavaScript. Other files have colors, search, differences and review, but no errors and no definitions.
- The list of problems covers the files that are open.
- Files over 2 MiB and files that are not UTF-8 text cannot be opened. That is as much as an actor reads from a stream unless it asks for more.
- There are no commits, branches or merges. The editor compares with any git revision.
- A new file is in the tree once it is saved.

## Decisions for review

1. **The session is an actor of its own, and not part of the Shell or of the TypeScript actor.** Agents work in it while no screen is open, and several screens show the same. The cost is one more owner of text: other tools that write the same files are seen only as changes on the disk.
2. **A project is chosen when the server starts.** A picker in the World would let a screen open any folder of the server. That needs a design for who may do so.
3. **An application can take the keyboard for a text that it draws itself.** Until now only the Shell had text fields. The [contract](../../apps/ipp/README.md#an-application-that-draws-its-text) is small: the Shell keeps Esc, and an application gets keys only while its text has the focus. It bypasses IPP's queue for plain keys, because IPP passes on one input per frame.
4. **The Shell joins rows that an agent points at.** Lines below each other get one frame, in every application.
