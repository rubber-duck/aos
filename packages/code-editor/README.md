# Code editor

`@aos/code-editor` is one code editor that a user and agents share. It holds the state and draws nothing. The [design](../../docs/architecture/code-editor.md) says why it is built this way, and [the window in the World](../../apps/ipp/README.md#code-editor) is one client.

- **`@aos/code-editor`** exports what a client needs: texts with positions, colors for many languages, blocks that can fold, differences between two texts, and the types of the state.
- **`@aos/code-editor/session`** is the native actor. It needs a process service with the profiles `git`, `typescript-language-server` and `typescript-syntax`, a writable filesystem on the project, and a second one for its state.

[protocol.ts](protocol.ts) has the schemas, and its descriptions are what an agent reads about the actor.

## Messages

Every answer is an `editor.result` with a `status`: `ok`, `stale`, `conflict`, `missing`, `refused` or `error`. `error` says why.

| Message | Operations |
| --- | --- |
| `editor.read` | `state`, `follow`, `refresh`, `tree`, `files`, `text`, `edits`, `diff`, `problems`, `outline`, `definition`, `type`, `references`, `implementations`, `inspect`, `symbols`, `search`, `history` |
| `editor.review` | `show`, `mark`, `unmark`, `comment`, `reply`, `resolve`, `propose`, `withdraw`, `compare`, `flow`, `unflow` |
| `editor.write` | `edit`, `create`, `save`, `undo`, `discard` |
| `editor.act` | What the user does on a screen. The host lets only a signed-in one send it |

Paths are relative to the project. Lines and columns count from one, and columns are UTF-16 units. A long answer has `next`, which goes back in as `cursor` or, for `text`, as `at`. A `version` is a name for one text of a file. Only the versions of one file can be compared.

## A review

An agent looks where the user is:

```json
{"type":"editor.read","payload":{"op":"state"}}
```

```json
{"status":"ok","cursor":"k3/41","entries":{"user":{"file":"src/queue.ts","anchor":{"line":17,"column":1},"head":{"line":18,"column":1},"from":1,"to":30,"folded":[{"from":9,"to":11}],"view":"code","typing":false},"file/src/queue.ts":{"version":313501447,"unsaved":true,"problems":{"state":"checked","version":313501447,"errors":1,"warnings":0}}}}
```

The user sees lines 1 to 30 here, but 9 to 11 are folded. The agent asks to hear about comments and decisions, marks what it talks about, and proposes a change:

```json
{"type":"editor.read","payload":{"op":"follow","topics":["comments","decisions"]}}
{"type":"editor.review","payload":{"op":"mark","areas":[{"file":"src/queue.ts","from":17,"to":18,"note":"run() gives a boolean"}]}}
{"type":"editor.review","payload":{"op":"propose","title":"Use the right type","files":[{"file":"src/queue.ts","changes":[{"old":"done: string","text":"done: boolean"}]}]}}
```

A change replaces `old`, which has to be in the text exactly once. It can also replace the lines `from` to `to`, together with the `version` that it was read in. `to = from - 1` inserts before `from`.

When the user decides, the agent gets a prompt such as "The user accepted your proposal". A comment arrives with its place and the code around it.

## A flow

An agent can lay out [sections of code](../../docs/architecture/code-surface.md) beside each other, in the order to read them. This is a prototype whose design waits for review.

```json
{"type":"editor.review","payload":{"op":"flow","title":"A message on its way","sections":[{"key":"route","file":"src/router.ts","symbol":"route","note":"All begins here"},{"key":"put","file":"src/store.ts","symbol":"Store.put"},{"key":"get","file":"src/store.ts","symbol":"Store.get"}],"links":[{"from":"put","to":"get","note":"through the list"}]}}
```

The answer has the ID of the flow, and of each section by its key. A section is named by a symbol, by `from` and `to`, or by `from` alone, which means what is around that line. The session gets the calls between them from the language service, as entries `calls/ID`. So `links` are only for what no call says. They stand in the state as `link/ID` with the agent as `by`, and a screen shows them as claims.

A screen lays out what changed, or a proposal, with `editor.act {op:"layout"}`. The answer comes at once, `laying/changes` or `laying/PROPOSAL` says that it goes on or why it failed, and the entry `show` leads to the flow when it is there.

## Modules

| File | Does |
| --- | --- |
| [session.ts](session.ts) | The actor: requests, files on the disk, checks and what is told to whom |
| [review.ts](review.ts) | Texts and everything anchored in them, versions, undo and the entries of the state |
| [surface.ts](surface.ts), [sections.ts](sections.ts) | Sections, links and flows: how they stay on their code and get their places, and what the language service says about them |
| [project.ts](project.ts), [language.ts](language.ts) | The folder with git, and the TypeScript actor |
| [text.ts](text.ts), [diff.ts](diff.ts), [syntax.ts](syntax.ts), [folds.ts](folds.ts) | Positions and edits, differences, colors, and what can fold. They run in any isolate |

`node --test scripts/js/code-editor.test.mjs` runs the session on a real host with git and the real language server. It also takes the state of a window through lost answers and new starts of the host. `scripts/js/ipp-editor.test.mjs` runs it with screens in browsers and an agent in a conversation. `code-surface.test.mjs` and `ipp-surface.test.mjs` do the same for sections and flows.
