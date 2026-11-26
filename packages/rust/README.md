# Rust project actors

`@rust@1` supplies a Rust factory, a rust-analyzer project actor, a transparent raw session and optional model-tool bindings. It is implemented in TypeScript, using filesystem actors for source access and `@aos/process` for the language-server process. The [architecture](../../docs/architecture/rust-lsp.md) owns the boundary.

This is an optional native integration, separate from the AOS core. All exports select `native` explicitly; a browser build fails with an unavailable-export error. The package requires a native filesystem and rust-analyzer process profile. Browser actors may use its actor messages through a connected native host.

Mount the factory at `/<host>/rust`, with `processService`, `filesystem` and optional `profile` options. The process profile and filesystem must cover the same source root; `profile` defaults to `rust-analyzer`. A caller sends `project.open {name,project}` and receives a project actor address. `project` is relative to both configured roots. The opening actor owns the conversation. Descriptions, health and observation remain accessible independently.

## Semantic messages

The actor initializes rust-analyzer, answers server callbacks and synchronizes files. Callers never need LSP initialization or document versions. `protocol.ts` owns the message schemas. Positions and ranges use one-based lines and UTF-16 columns, with an exclusive end; paths are project-relative.

| Message | Inputs and result |
| --- | --- |
| `outline` | `file`; symbols, nesting, selection ranges and reusable handles |
| `find-symbol` | `query`, optional `file`/numeric LSP `kind`; matching symbols |
| `inspect-symbol` | `symbol` or `file,line,column`; signature, type/documentation and optional source |
| `find-definition` | Target; optional `type: "type"` for type definitions |
| `find-references` | Target; optional `includeDeclaration`; usage locations |
| `find-implementations` | Target; Rust trait/type implementations |
| `find-calls` | Target; `direction: "incoming"` (default) or `"outgoing"` |
| `diagnostics` | Optional `file`; versioned diagnostics and explicit coverage |
| `expand-macro` | Target; rust-analyzer macro expansion |
| `rename` | Target and `newName`; version-checked edit proposal |
| `code-actions` | Target to list actions; `action` handle to resolve one into an edit proposal |
| `select-node` | Target, optional syntax `kind`; expression/function ancestors with exact ranges and node handles |
| `replace-function` | Target and `code`; preview replacement of the whole item, or `part: "body"` for a braced body |
| `replace-expression` | Selected `node` and `code`; preview replacement of that expression |
| `apply-edit` | Validated replacement `edit` handle; revalidate and write through the filesystem |
| `sync` | `files`; explicitly synchronize files after filesystem changes |

List operations accept `limit` (default 20, maximum 100), `includeSource` and a returned `cursor`. Continue using the same message type. Source snippets share a 6,000-character budget; individual snippets are capped at 2,000 characters and 40 lines. Hover and macro previews are capped at 8,000 characters. Larger expansions and raw results use named streams. List projection is capped at 2,000 items, with explicit failure requiring a narrower query rather than silent loss.

Responses are `code.result`, with `status`, `analysis` and operation-specific fields. Status distinguishes `ok`, `empty`, `incomplete`, `unsupported`, `stale`, `rejected` and `error`. rust-analyzer status indicates whether analysis is still changing or partially functional; an empty result is not proof that a symbol cannot exist. Project diagnostics report `opened-files-only`, never pretend to replace a compiler run, and identify missing/current-version coverage.

Symbol handles refer to exact document contents within one session. The actor refreshes opened documents before operations; changed files invalidate their handles and cursors. Handles, documents and server sessions are transient, even though compact inspection counters use normal framework persistence. Restarting requires fresh discovery. Documents are limited to 128 per session, 1 MiB text per document and 16 MiB cached text overall. Older handles and result pages are evicted at bounded limits.

## Edit proposals

Rename and code-action previews synchronize a bounded Rust workspace snapshot before requesting edits and check its content again before publishing the proposal. Proposals travel as named UTF-8 JSON streams with format `aos.text-edits/1`, `coordinates: "one-based-utf16"` and a `files` array. Each file has `file`, `expectedSha256` and `edits: [{range,text}]`. They are proposals, not filesystem mutations. The caller must apply edits against the named content hash through the filesystem service and synchronize afterward. Multi-file application is not atomic.

Operations spanning more than 128 Rust documents, targets outside the synchronized project, file creation/removal/rename edits and implicit server-command execution are explicitly unsupported by the convenience preview. Raw LSP remains available for specialized workflows. Missing files and concurrent changes fail visibly. A completed preview does not freeze the filesystem while a caller decides to apply it.

## Semantic replacements

Use a symbol from `outline` or `find-symbol` to replace a function without supplying its existing text or counting its lines:

```json
{
  "type": "replace-function",
  "payload": {
    "symbol": "sym:<session>:42",
    "part": "body",
    "code": "{ value.saturating_add(1) }"
  }
}
```

Omit `part` to replace the entire function item, including attached documentation and attributes. `part: "body"` preserves those and the signature. For a subexpression, first send `select-node` with a symbol or `file,line,column`; choose from its inner-to-outer expression/function ancestors, then send `replace-expression {node,code}`. No old-source text matching is required. Syntax node handles expire when their file changes. Node previews are capped at 1,500 characters and selections at 16 ancestors; replacement code is limited to 65,536 characters.

Preview runs the replacement as an unsaved LSP document overlay. It checks that the code occupies one appropriate syntax node and compares current pull diagnostics before/after, preserving unrelated existing errors at their mapped locations. It then restores the original source overlay, including on rejection. `validation` reports `shapeValid`, `introducedErrors`, error counts, `scope: "changed-document"` and `compilerChecked: false`. Diagnostic ranges use the same one-based UTF-16 coordinates as other semantic results. Rejection returns `status: "rejected"` and no edit handle. A successful preview returns a transient `edit` handle, bounded before/after text and the full `aos.text-edits/1` proposal stream. Neither preview writes a file.

Send `apply-edit {edit}` to commit that single-file replacement. It checks the original hash, repeats overlay validation, sends the new contents through the filesystem actor with `expectedSha256`, and synchronizes the result. Handles are single-use once a write is attempted; a failed or interrupted operation must be inspected rather than blindly retried. This operation only accepts handles from `replace-function`/`replace-expression`, not rename or code-action streams. A completed write followed by synchronization failure reports `applied: true` with the error. An error before a write acknowledgment does not establish rollback. The filesystem checks the hash before its rename; it cannot serialize unrelated external editors with that check.

The configured filesystem must be writable to apply. The native JavaScript launcher remains read-only by default; `js --root FOLDER --state STATE --mode serve --writable` enables source mutations. Read-only sessions can still select and preview. Syntax selection currently binds to rust-analyzer's version-specific [`viewSyntaxTree` extension](https://rust-analyzer.github.io/book/contributing/lsp-extensions.html); unsupported tree formats or absent pull diagnostics fail explicitly. The maintained scenario uses the pinned Rust 1.98.1 toolchain. These diagnostics do not replace `cargo check` or tests, and single-document validation can miss errors in other files or build configurations. No runtime or token-efficiency benchmark is implied by reducing edit payloads.

## Raw access

Every managed Rust project exposes `lsp.request {method,params?,files?}` and `lsp.notify {method,params?}`. Requests preserve the server result; optional `files` synchronizes source first. Request IDs and server callbacks are handled inside the actor. Unknown methods report unsupported; large results are returned unchanged through a named JSON stream. Lifecycle and document notifications remain actor-owned to keep semantic state coherent.

For full ownership, open with `mode: "raw"`. That child exposes the existing `lsp.send` / `lsp.message` interface, including complete JSON-RPC IDs, initialization, synchronization, server-initiated requests and extensions. `./raw` is the transparent bridge export; `./project` is the semantic actor. Both use `project.close` to release resources. Semantic mode is the default; raw clients select raw mode explicitly. The current package replaces the earlier `@aos/lsp` development interface.

## Agent tools and observation

`@rust/tools` exports `rustTools()` and `RustTools`. `RustTools.open(ctx, factory, name, project)` opens a session owned by the calling actor. Its `call(toolName, arguments)` only maps the model tool name to the actor message; it contains no semantic implementation. This is an optional binding for agent authors, not an automatically enabled Codex profile.

Inspectable state reports phase, rust-analyzer analysis status, open document count, completed operations and last error. `_state-changes` publishes ordinary deltas; `_events` reports requested/completed semantic operations without copying source files or server sessions. These feeds retain existing best-effort delivery semantics.

The maintained test `scripts/js/rust-semantic.test.mjs` uses a separate protocol client, real AOS host/filesystem/process/outbox actors and real rust-analyzer. It covers navigation, two-file rename previews, code actions, source freshness, semantic replacement rejection/application, Unicode syntax spans, read-only application rejection and observation. The retained raw bridge tests continue to exercise real rust-analyzer and deterministic server fixtures. The sibling [Python](../python/README.md) and [TypeScript](../typescript/README.md) integrations follow the same message formats where applicable.

File-scoped `find-symbol` uses document symbols directly and matches names by case-insensitive substring; an empty query lists that file’s symbols. A workspace search requires a non-empty query. File scoping therefore avoids materializing unrelated workspace results before filtering. Transport failure marks analysis health failed, and later requests report the original failure instead of attempting to reuse closed process streams.
