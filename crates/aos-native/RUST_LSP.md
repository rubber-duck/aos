# Rust language-server actors

The [architecture](../../docs/architecture/rust-lsp.md) owns the boundaries. `rust_lsp.rs` implements a factory and one rust-analyzer process per child. `lsp_scenario.rs` is a remote client exercising the same actors and named streams as other AOS services.

## Run

The pinned toolchain includes rust-analyzer. A host chooses the executable and a project root; callers cannot supply arbitrary process commands.

```sh
cargo build -p aos-native --locked
cargo run -p aos-native --locked -- lsp-source --root /path/to/projects --server "$(rustup which rust-analyzer)"
```

The launcher prints its WebSocket endpoint and mounts the factory at `/lsp/rust/lsp`. A connected host may mount `/lsp` under any local alias. The source also mounts the existing read-only filesystem actor and named stream service. `--server` defaults to `rust-analyzer` from PATH; rustup shims choose their toolchain in the project directory, so an explicit `rustup which` result selects the launcher's pinned version consistently.

## Open and discover

Send `lsp.open` to the factory:

```json
{"project":"aos","name":"aos"}
```

The factory resolves `project` under its configured root and rejects absolute paths, parent traversal, paths outside that root and non-directories. `name` must be one nonreserved actor path segment. Duplicate names and more than eight children are rejected. The reply is `lsp.opened`:

```json
{
  "address":"/remote/rust/lsp/aos",
  "rootUri":"file:///native/projects/aos/",
  "pid":12345
}
```

Only the actor address is translated through host aliases. `rootUri` is a native LSP identifier, preserved unchanged when forming document URIs. It is not a host-independent resource reference or an instruction to open the caller's filesystem. The child, its description, `_state-changes` and `_events` are discoverable through the existing host registry. Description lookup and standard health/state queries do not wait for rust-analyzer to finish a request.

## Forward LSP

The opening actor sends `lsp.send` with one JSON-RPC object. The JSON-RPC ID belongs to the LSP session; the AOS envelope has its separate identity and causal relationship.

```json
{
  "message":{
    "jsonrpc":"2.0",
    "id":"init-1",
    "method":"initialize",
    "params":{
      "processId":null,
      "rootUri":"file:///native/projects/aos/",
      "capabilities":{}
    }
  }
}
```

`lsp.accepted` with `{"queued":true}` acknowledges entry into a bounded writer queue. It does not mean the language operation finished. Server results arrive later as ordinary `lsp.message` messages to the opening actor, with the original object in `message`. This supports long-running requests without waiting in AOS's ten-second request helper. Use the returned capabilities to choose supported language features. Send the standard `initialized` notification after a successful initialize response.

The same interface carries document synchronization, hover, definitions, completion, symbols, diagnostics, workspace features, progress, semantic tokens, cancellation and unknown extension methods. No feature allowlist intercepts method names. Arrays of batched JSON-RPC messages are not LSP frames and are rejected. Numeric and string IDs remain distinct. Duplicate pending IDs are rejected independently in each direction. Null response IDs are preserved for protocol errors without pretending to resolve an outstanding request.

Server notifications and server-initiated requests also arrive as `lsp.message`. Reply to a server request with another `lsp.send` containing its original ID and exactly one `result` or `error`. The child checks that non-null response IDs match a pending server request. Only the opening actor instance can write frames or close the conversation; this is session ownership, not a role lookup. Other actors can observe but cannot accidentally answer another client's server request.

For example, cancellation is an ordinary notification:

```json
{"message":{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":"hover-7"}}}
```

The bridge forwards cancellation. The language server decides whether work can be cancelled; the eventual response remains authoritative.

## Large messages and limits

JSON bodies larger than 24 KiB are sent by the child as `{"stream":{"name":"/remote/_streams/123"}}` instead of inline. Resolve that name through `/_streams`, consume the separate binary channel and parse its UTF-8 JSON. It contains the complete JSON-RPC object with no truncation. Use the existing native adapter's `Host::native_resource_name` when connecting a binary socket through a peer alias.

Clients can likewise reserve `create-upload`, resolve the name, upload UTF-8 JSON with explicit completion, then send `lsp.send` with `{"stream":{"name":"/remote/_streams/upload-123"}}`. The child consumes that completed upload once. A failed, unfinished or expired upload never becomes an LSP frame. This avoids carrying document contents in actor control envelopes. Small inline bodies are accepted subject to the existing 64 KiB envelope limit.

The bridge bounds each LSP body at 4 MiB, headers at 8 KiB, writer queue at 32 frames, server-reader queue at 64 frames and pending requests at 128 in each direction. Existing named streams have 128 tickets and a 30-second lifetime. Oversized server frames, malformed framing, duplicate server IDs or inability to forward a required server message fail the session; queue-full client sends are rejected before acceptance. Notifications are never silently truncated. These are implementation limits, not claims that every language-server response fits them; consumers must handle explicit failure.

## State, activity and lifecycle

Inspection state contains phase, PID, sent/received counts, pending counts and last error. Deltas contain only changed fields. Activity identifies lifecycle, direction, method, ID, size and error code, with causal request context where known. It excludes source text, complete diagnostics and repeated session copies. A notification without a provable originating request uses the session-open cause rather than inventing per-request attribution. Optional state and activity subscriptions remain independent. Standard outboxes are bounded best-effort delivery, not durable audit logs.

A normal LSP client sends `shutdown`, awaits its response and then sends `exit`. Alternatively, `lsp.close` performs shutdown/exit and replies with `lsp.closed` after reaping the process. A five-second close grace period is followed by forced termination when necessary. Manual `exit` also has a five-second exit deadline. The closing reply reports `forced` and `success`; forced termination is never presented as graceful shutdown. A final `lsp.terminated` message goes to the owner. Pending client requests receive JSON-RPC error `-32097` on session loss, subject to the same bounded routing/delivery behavior.

The child and its outboxes are removed when the process ends. The factory retires the child name, allowing a fresh session under that name with a new actor identity. Losing the owning local actor or remote host closes the session. An explicit native `Running::shutdown` stops and reaps all factory-owned children. An abruptly killed host does not run this cleanup and has no crash-recovery guarantee. rust-analyzer's own build/check subprocesses and OS process isolation remain separate concerns.

## Validation

```sh
cargo test -p aos-native --test rust_lsp --locked
npm run validate
```

The real-server test launches two actual AOS processes and the pinned rust-analyzer against a temporary Rust crate. It exercises initialization/capabilities, document open/change/close, hover, versioned diagnostics, an unknown extension error, host alias translation, registry discovery, independent observation feeds and graceful shutdown/removal.

A separate deterministic language-server fixture uses those same two AOS processes to cover server-initiated requests and responses, a 105,000-byte Unicode payload through both upload and download streams, cancellation, null-ID protocol errors, health while a request is pending, process loss failing pending work, forced termination of an unresponsive server and cleanup. Tests also reject project traversal, duplicate child names/request IDs and writes by another actor while allowing its health query. Focused tests cover framing bounds, failed startup preserving existing registrations, and factory shutdown reaping its children. The fixture is supplemental protocol evidence; it is not evidence of real rust-analyzer language behavior. Failed scenarios retain their temporary process logs and report directory.
