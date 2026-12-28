# TypeScript project actors

`@typescript@1` is an optional native TypeScript/JavaScript integration implemented in TypeScript. Mount its factory at `/<host>/typescript`; `project.open {name, project}` returns `/<host>/typescript/<name>`. Bind `processService` and `filesystem` to the same source root. The profile defaults to `typescript-language-server`, wrapping tsserver. The [language actor design](../../docs/architecture/rust-lsp.md) follows Rust's lifecycle and message formats while retaining TypeScript-specific behavior.

The actor initializes the server, handles callbacks and synchronizes TS, TSX, JS and JSX documents. It preserves project `tsconfig.json`/`jsconfig.json` behavior. The pinned language server uses a project TypeScript installation when available, with the distribution's installed TypeScript as fallback. Automatic type acquisition is disabled. The opener owns the session; registry descriptions, health and observation remain independently accessible.

| Message | Behavior |
| --- | --- |
| `project-files`, `project-info` | Discover bounded source-module paths and contributor/package/compiler context without granting the caller filesystem tools |
| `outline`, `find-symbol` | Bounded symbols with precise name selections, reusable handles and optional source |
| `inspect-symbol` | Signature, types and documentation |
| `find-definition` | Definition, or `type: "type"` for type definition |
| `find-references`, `find-implementations` | Usages and interface/class implementations |
| `find-calls` | Incoming or outgoing call relationships |
| `diagnostics` | Fresh syntax and semantic diagnostics through tsserver; omitted `file` covers opened files only |
| `rename`, `code-actions` | Content-checked proposals; command-only actions are exposed without implicit execution |
| `select-node` | TypeScript expression/function ancestors with syntax kinds, ranges and reusable node handles |
| `replace-function`, `replace-expression` | Check and preview replacements without changing files |
| `create-module`, `insert-declaration` | Validate a new source module or top-level declarations/imports, returning a preview without writing |
| `restart-project` | Replace a failed server and clear document caches, handles and pending previews |
| `apply-edit` | Revalidate a preview and write through the filesystem with its SHA-256 precondition, or exclusive creation for a new module |
| `sync` | Synchronize explicitly changed `files` |
| `lsp.request`, `lsp.notify` | Advanced raw server operations within the managed session |
| `project.close` | Stop the server, syntax helper and child actor |

`protocol.ts` owns schemas. Targets accept `symbol` or `file,line,column`. Coordinates are one-based UTF-16 with exclusive ends; files are project-relative. Lists use `limit` (default 20, maximum 100), `includeSource` and single-use `cursor`. Handles and cursors reject stale source. Replies use `code.result` and the same statuses as Rust: `ok`, `empty`, `incomplete`, `unsupported`, `stale`, `rejected`, `error`. `analysis.scope: "request"` and `workspaceComplete: false` distinguish request completion from workspace-wide analysis.

Sessions hold at most 128 documents/16 MiB of source, with a 1 MiB per-document limit. Rename/code-action previews synchronize a bounded source snapshot and return named JSON streams in `aos.text-edits/1` format, with per-file `expectedSha256` preconditions. They do not write files. File resource operations and targets outside the synchronized project are rejected. Workspace symbol queries use the server’s bounded `navto` operation, exclude library symbols and cap results at 200 before paging; a capped result is explicitly incomplete. Other lists retain at most 2,000 items; page source has a shared 6,000-character budget.

For package drafts, the [TypeScript 7.1 module editor](../../runtime/typescript-editor/README.md) supports a browser-hosted semantic actor and the shared model-tool binding.

## TypeScript editing

The native syntax helper uses the distribution's official TypeScript 6 parser, including TSX/JSX parsing selected by filename. Handles expose kinds such as `FunctionDeclaration`, `MethodDeclaration`, `ArrowFunction`, `BinaryExpression` and `JsxElement`. A function item includes its JSDoc/decorators; `part: "body"` replaces a braced block. An expression-bodied arrow can be replaced as an expression or whole function at a position inside it.

```json
{"type":"replace-function","payload":{"file":"main.ts","line":1,"column":17,"part":"body","code":"{ return value + 2; }"}}
```

The actor checks exact syntax shape and fresh syntax/semantic diagnostics in a temporary unsaved overlay, then restores it. It uses the language server's [documented tsserver request command](https://github.com/typescript-language-server/typescript-language-server#send-tsserver-command) to obtain synchronous diagnostics instead of treating a delayed push as current. Newly introduced errors reject a preview. Existing errors elsewhere cannot mask a new error at another location.

New-module previews use an unsaved virtual document. They do not create directories or files until explicit application; a file that appears meanwhile is rejected instead of overwritten. Declaration insertion accepts top-level declarations and imports, not arbitrary statements.

Only a passing preview receives an `edit` handle. `apply-edit {edit}` revalidates and writes through the configured filesystem; read-only mounts reject writes. Validation covers the changed document, not a whole-project build, runtime behavior or every downstream caller. It does not run project scripts, format replacement code or provide atomicity against external filesystem writers.

## Raw access and tools

Managed `lsp.request {method,params?,files?}` preserves server results, using named streams for large payloads. Lifecycle/document notifications remain actor-owned. Open `mode: "raw"` for the complete `lsp.send`/`lsp.message` bridge with caller-owned initialization and server requests. The shared transparent bridge lives in `@aos/process/lsp`; language semantics stay in this package. All package exports are native-only; browser actors can message a native instance.

`@typescript/tools` exports `typescriptTools()` and `TypeScriptTools`, matching Rust's thin helper API. `TypeScriptTools.open(ctx, factory, name, project)` opens a session and `call(toolName,args)` invokes its messages. These tools are not automatically injected into Codex.

`_observe.state` publishes compact deltas and `_observe.activity` reports requested/completed operations and applied edits without source dumps. `scripts/js/language-projects.test.mjs` validates the real server through AOS transport, filesystem and process actors, including edits, freshness, raw sessions and read-only rejection.

Nonempty file-scoped `find-symbol` uses a bounded server query and filters names by case-insensitive substring. The syntax helper returns only requested name/range pairs, avoiding a full outline of large generated modules. An empty query uses the document outline. A workspace search requires a non-empty query. File scoping therefore avoids materializing unrelated workspace results before filtering. Workspace search opens a source module automatically when no document has initialized the project; results describe the loaded project rather than claiming a complete monorepo index. Transport failure marks analysis health failed, and later requests report the original failure instead of attempting to reuse closed process streams. `restart-project` replaces the server using the project lifetime context, so subsequent requests remain usable after the restart request completes. It invalidates all old handles and proposals.

The TypeScript workspace and recovery tests exercise source discovery before initialization, bounded search, semantic creation, declaration insertion, stale previews and oversized-response recovery through real hosts and subprocesses. Model-facing language bindings unwrap transport-only result streams automatically while preserving explicit edit-proposal streams.
