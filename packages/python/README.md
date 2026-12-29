# Python project actors

`@python@1` is an optional native Python integration implemented in TypeScript. Mount its factory at `/<host>/python`; `project.open {name, project}` returns `/<host>/python/<name>`. Bind `processService` and `filesystem` to the same source root. The server profile defaults to `pyright`. Node runs the pinned Pyright server and a syntax helper through OS process actors; Python is not added to the AOS build toolchain. Project interpreter/environment discovery remains Pyright's responsibility.

The [language actor design](../../docs/architecture/rust-lsp.md) follows Rust's project lifecycle and message formats. The actor owns initialization, document synchronization and callbacks. The opener owns the session; registry descriptions, health, state deltas and activity feeds remain independently accessible.

| Message | Behavior |
| --- | --- |
| `outline`, `find-symbol` | Bounded symbols with reusable `symbol` handles, nesting and optional source |
| `inspect-symbol` | Signature, inferred types and documentation |
| `find-definition` | Definition, or `type: "type"` for type definition |
| `find-references`, `find-calls` | Usage locations and incoming/outgoing call relationships |
| `find-implementations` | Reports `unsupported` when Pyright does not advertise this capability |
| `diagnostics` | Fresh Pyright pull diagnostics for a file; omitted `file` covers opened files only |
| `rename`, `code-actions` | Content-checked edit proposals; commands are reported rather than run implicitly |
| `select-node` | Python expression/function ancestors with exact ranges and reusable `node` handles |
| `replace-function`, `replace-expression` | Validate and preview a replacement without changing files |
| `apply-edit` | Revalidate a preview and write through the filesystem with its original SHA-256 precondition |
| `sync` | Synchronize explicitly changed `files` |
| `lsp.request`, `lsp.notify` | Advanced raw Pyright operations within the managed session |
| `project.close` | Stop the server, syntax helper and child actor |

`protocol.ts` owns schemas. Targets accept `symbol` or `file,line,column`. Coordinates are one-based UTF-16, ranges end exclusively, and files are relative to the selected project. Lists use `limit` (default 20, maximum 100), `includeSource` and single-use `cursor`; stale source invalidates handles and pages. Replies use `code.result` with the Rust statuses `ok`, `empty`, `incomplete`, `unsupported`, `stale`, `rejected` or `error`. `analysis.scope: "request"` and `workspaceComplete: false` avoid implying that a successful request analyzed the entire workspace.

A session closes older documents when their cached source would exceed 16 MiB. Individual documents have a 1 MiB limit. An open file that can no longer be read is closed and does not block requests about other files. References, implementations and calls cover the files that the server has loaded, and open them as their pages are requested. A result in a file that cannot be read has an `error` in place of its `symbol`. File outlines and symbol searches accept up to 2,000 symbols, and page source has a shared 6,000-character budget.

`rename` and `code-actions` return named JSON streams in `aos.text-edits/1` format with `expectedSha256` per file. They do not write files. External edits and file creation/deletion/rename proposals require explicit filesystem handling. A project can have any number of files. Pyright answers before it has listed the project, does not watch the disk and skips files that its configuration excludes, but it always searches open files. For a rename the actor therefore finds every `.py` and `.pyi` file whose text contains the name, opens those files until the reply is complete and keeps only their hashes. The search skips `.git`, `.worktrees`, `target` and `node_modules`. A change to any of these files in the meantime makes the whole proposal `stale`.

A file that uses the name or that the edit changes, but that cannot be read, is left out of a rename and listed in `skipped` with its `file`, `error` and the number of `edits` it would need. So is a file that the search itself could not read. The status is then `incomplete`, because those files may still use the old name. A code action lists only the files it would change. The stream repeats the list.

## Python editing

The parser helper uses the pinned [Lezer Python grammar](https://github.com/lezer-parser/python); Pyright checks temporary unsaved overlays before they are restored. Replacing a function item includes decorators. `part: "body"` replaces the colon and indented suite, so pass code such as `":\n    return value + 2"`. Multiline code must preserve the surrounding indentation. Expression handles expose Python syntax kinds such as `BinaryExpression` and `CallExpression`.

```json
{"type":"replace-function","payload":{"file":"main.py","line":1,"column":5,"part":"body","code":":\n    return value + 2"}}
```

A passing preview has an `edit` handle and `applied: false`; explicitly send `apply-edit {edit}` to write it. Invalid syntax, wrong replacement shape or newly introduced errors reject the preview. Application repeats diagnostics and content checks. Read-only filesystem mounts still allow previews and reject writes. Validation covers the changed document under Pyright's configuration, not execution, project-wide correctness, formatter results or atomicity against external writers. The syntax helper rejects unsupported grammar rather than promising every Python release's syntax.

## Raw access and tools

`project.open {name,project,mode:"raw"}` opens the same full `lsp.send`/`lsp.message` bridge as Rust, including caller-owned initialization, versions and server requests. Managed `lsp.request` keeps unmodified results; large payloads use named streams. Managed lifecycle and document notifications are rejected to preserve synchronization. All exports (`.`, `./project`, `./raw`, `./tools`) are native-only; browser actors can message a native instance.

`@python/tools` exports `pythonTools()` and `PythonTools`, thin bindings matching Rust's helper. `PythonTools.open(ctx, factory, name, project)` and `call(toolName,args)` invoke the same actor messages. These tools are not injected into Codex automatically.

`_observe.state` reports compact operation/session deltas; `_observe.activity` reports `code.requested`, `code.completed` and `code.edit-applied` without copying source. `scripts/js/language-projects.test.mjs` exercises real Pyright, filesystem/process actors, remote aliases, semantic edits, raw access and read-only rejection. Server behavior follows [Pyright's language server](https://github.com/microsoft/pyright/blob/main/packages/pyright-internal/src/languageServerBase.ts).

File-scoped `find-symbol` uses document symbols directly and matches names by case-insensitive substring; an empty query lists that file’s symbols. A workspace search requires a non-empty query. File scoping therefore avoids materializing unrelated workspace results before filtering. Transport failure marks analysis health failed, and later requests report the original failure instead of attempting to reuse closed process streams.
