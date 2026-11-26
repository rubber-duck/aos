# Common filesystem tools

`filesystemTools(actorAddress, {readOnly: true})` exports five review tools; omitting the option retains the writable profile. The Rust `FilesystemTools` helper binds a calling actor and filesystem address, maps each call to ordinary messages, and consumes/uploads named binary streams. It has no direct filesystem access. The Codex adapter and real-process file scenario both use this helper. A host can inject the same definitions and binding into another agent harness without model-driven discovery.

| Agent tool | Filesystem operation | Result |
| --- | --- | --- |
| `glob_file_search(pattern, path?, limit?)` | `glob` | Root-relative file paths |
| `grep_files(pattern, path?, include?, limit?, case_sensitive?, context_lines?, output?)` | `grep` | Matches with merged context, or matching paths with `output: "files"` |
| `read_file(file_path, offset?, limit?)` | `read-lines` | Numbered text, total lines, next offset, whole-file SHA-256 |
| `read_files(reads, max_bytes?)` | Merged `read-lines` requests | Per-range results/errors and pending ranges |
| `write_file(file_path, content, overwrite?, expected_sha256?)` | `write` after upload | Bytes written and resulting SHA-256 |
| `edit_file(file_path, start_line, delete_count, content, expected_sha256)` | `edit-lines` after upload | Resulting bytes and SHA-256 |
| `file_info(file_path)` | `stat` | Type and byte length |
| `make_directory(file_path, parents?)` | `mkdir` | Created directory |
| `copy_file(file_path, destination, overwrite?)` | `copy` | Copied regular file |
| `move_file(file_path, destination, overwrite?)` | `move` | Moved file/directory |
| `delete_file(file_path, recursive?)` | `delete` | Removed file/directory |

Paths are relative to the configured root. Line numbers are one-based. Read offset defaults to 1 and limit to 200 (maximum 500). `delete_count: 0` inserts before `start_line`; `totalLines + 1` appends. Insertion before remaining lines must end in a newline. Untouched bytes, including CRLF and the original final newline, are preserved. Edits require the current whole-file digest returned by `read_file`; stale content fails without modifying the target. These are familiar file-oriented tools, not a claim of exact Codex `apply_patch` syntax compatibility. The official [Codex prompting guide](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide) names file reading, glob/search and patch tools as useful interfaces.

Text reads/edits accept UTF-8 files up to 1 MiB; individual result streams are bounded to 32 KiB. An oversized single line produces an explicit error; binary `open` remains available through the generic interface. Glob/grep default to 200 results (maximum 500), skip `.git`, `.worktrees`, `target` and `node_modules`, and report truncation. Glob patterns match root-relative paths, including when `path` scopes the search. `*` stays within one segment; `**` traverses. Grep uses Rust regex, not shell/PCRE syntax. Search visits at most 10,000 entries and reads at most 32 MiB, skips unreadable/oversized/non-text files with a count, and returns bounded output. No shell commands execute.

`rangeComplete` describes completion of the requested range, including an early file end. `truncated` means the output budget cut that range; only then does `nextOffset` name a continuation. `hasMoreAfter` separately indicates later file lines. Batch reads accept 1–8 ranges (default 100 lines each, maximum 500), merge overlapping or adjacent intervals per file, and share a 12 KiB text budget (configurable 256–24576 bytes). The budget counts numbered UTF-8 text; bounded per-range metadata is additional. Output never splits a line. `pending` contains ranges to resume; increase the budget if a single line does not fit. A file error remains local to its result. Grep context is 0–10 lines and overlapping context appears once per file.

Writes from a model tool accept at most 48 KiB text per call. The underlying filesystem protocol supports binary writes and regular-file copies up to 4 MiB. `copy` is a single regular-file operation; recursive directory copying is not implemented. Parent directories must exist for writes/moves/copies. New files reject existing destinations; overwrite must be explicit. Directory removal requires `recursive: true` when nonempty. Root mutation and symlink following are forbidden. Directory creation with `parents` and recursive deletion can have partial effects on an I/O error; they are not transactions. Filesystem activity reports failures as well as successes.

The source launcher remains read-only unless `--writable` is supplied. This setting is enforced by the filesystem actor, independently of the model prompt. It is not a user/role authorization system. A complete upload is staged before a file replacement. Replacements use a temporary sibling and rename, while no-overwrite creation uses a hard link that fails if the destination exists. Actor operations are serialized; external processes can still change paths/content between checks. There is no multi-file transaction, external compare-and-swap, crash durability or exactly-once claim.

Examples:

```json
{"file_path":"src/main.rs","offset":20,"limit":40}
{"pattern":"**/*.rs"}
{"pattern":"unwrap\\(","include":"**/*.rs","limit":30}
{"file_path":"notes.txt","start_line":2,"delete_count":0,"content":"inserted line\n","expected_sha256":"<digest from read_file>"}
```

The native [filesystem/transport reference](../../crates/aos-native/README.md) owns upload framing. The [Codex adapter](../codex/README.md) owns provider configuration. The [benchmark runner](../benchmark-file-tools.mjs) measures historical and matched live reviews without credentials in evidence.

## Read-only Rust semantic tool

`lsp.mjs` adds `lsp_query` alongside the same filesystem tools. Its native helper opens a child of the existing Rust LSP factory, initializes rust-analyzer, and serializes queries. Supported methods are `workspace/symbol`, `textDocument/documentSymbol`, `textDocument/hover`, `textDocument/definition`, `textDocument/references`, `textDocument/implementation`, and `textDocument/typeDefinition`. The underlying LSP actor still supports the full protocol; this tool is a deliberately read-only review interface.

Use a root-relative `file_path` and one-based `line`/`column` for positioned queries; columns count UTF-16 code units. `workspace/symbol` takes `query` instead. Outlines and locations return compact `items` with a session-local `ref`, relative file and inclusive line range. Symbol items also have name/kind/container. Exact UTF-16 coordinates stay behind the reference; `symbol_ref` can replace positioned query arguments. `read_symbol` reads the referenced range. `include_source: true` attaches source to semantic results; both paths use normal filesystem actors and streams. External dependency URIs remain URIs and are not read outside the source mount.

Pages default to 30 items (maximum 100) with a 10 KiB serialized item budget. Supply `next_cursor` as `cursor` with the same method to continue the cached query, without rerunning it. Hover text is paginated as complete text chunks. The cache retains the last eight queries and at most 8192 references; expired handles fail explicitly. Queries with more than 4096 navigation results must be narrowed. Optional source text has a shared 6 KiB budget, up to 80 lines per item by default (maximum 200), with two context lines (0–10 configurable). `sourcePending` lists refs omitted by that budget; partial snippets expose `nextOffset` for a follow-up `read_file`. No partial serialized JSON is returned.

The helper reads opened document bytes through the filesystem actor and named streams, sends `didOpen`, and handles large LSP frames through stream uploads/downloads. It retains the opened version for the session, so this profile requires an unchanged source snapshot; live document editing/synchronization is not implemented. Cargo build scripts, procedural macros and check-on-save are disabled for this review profile. Initial indexing can still overlap review work and yield empty results. Read-only queries retry rust-analyzer's content-modified response at most three times, recording those extra RPC attempts. Each attempt has a 60-second bound. Source access and rust-analyzer remain native host capabilities, not OS isolation.

The helper handles workspace configuration requests and declines server-requested edits. It advertises hierarchical document symbols so navigation uses selection ranges rather than the start of a declaration such as `pub`. It is not a complete interactive editor client. Observation includes LSP child state/activity plus Codex tool outcomes; reports record initialization, RPC attempts, internal actor calls and bytes separately from model-facing calls.
