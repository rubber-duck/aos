# Rust compiler actor

The native `rust/compiler` actor runs Cargo in one host-configured project. The [architecture](../../docs/architecture/rust-compiler.md) owns its boundaries; [rust_compiler.rs](src/rust_compiler.rs) implements execution and [compiler_scenario.rs](src/compiler_scenario.rs) is the remote acceptance driver.

## Start and discover

```sh
cargo run -p aos-native --locked -- compiler-source --root /absolute/project
```

The project must contain `Cargo.toml`. The process prints a JSON `ready` event with a WebSocket endpoint and `/compiler/rust/compiler` address. Keep stdin open while serving; a byte or EOF requests graceful shutdown. The command also mounts the existing read-only filesystem actor and named-stream service. Connect another AOS host, choose a local alias such as `/remote`, then query `/remote/_registry` for the compiler's description. The host serves descriptions while Cargo is running.

The native host resolves `cargo` from its own `PATH` and inherits its environment and Cargo configuration. Cargo and project code can write build artifacts, run build scripts/tests, access other filesystem locations, or use the network. This service is not an OS sandbox.

## Requests

Send one of `build`, `check`, `test`, `clippy`, `fmt`, `metadata`, or `clean` directly to the compiler actor. Payloads have only structured options; arbitrary command strings, argument arrays, manifest paths, and project paths are rejected. No shell is started by the adapter.

| Option | Applies to | Meaning |
| --- | --- | --- |
| `timeoutMs` | All | Positive integer; default 60,000, maximum 300,000 |
| `outputLimitBytes` | All | Retained prefix per output stream; default and maximum 1,048,576 |
| `offline`, `locked` | All except `fmt` | Native Cargo flags, false by default |
| `release`, `package` | `build`, `check`, `test`, `clippy`, `clean` | Release profile or package selection within the configured project |
| `features`, `allFeatures`, `noDefaultFeatures` | `build`, `check`, `test`, `clippy` | Native Cargo feature selection |
| `check` | `fmt` | Defaults to true; explicitly false permits formatting writes |

`metadata` always uses `--format-version=1 --no-deps`. `features` is an array of bounded strings, passed as one feature-list argument. Invalid options return `error` with code `invalid-message`. Cargo option errors, unavailable components, and compilation/test failures return an ordinary unsuccessful completion when Cargo itself was launched. Launch or output-storage failures return `cargo-failed`.

For example, this is the message portion of an ordinary AOS envelope:

```json
{
  "type": "check",
  "payload": {
    "offline": true,
    "timeoutMs": 60000
  }
}
```

There is one active Cargo process and no internal work queue. Another operation receives `busy`; `health`, `get-state`, `subscribe`, and `unsubscribe` remain responsive. Use ordinary `send` and collect the correlated completion using the caller's chosen deadline. The runtime's general request helper currently has a 10-second deadline, so it is unsuitable for waiting on arbitrary Cargo commands; timing out that helper does not cancel compilation.

## Completion and output

The `cargo-complete` reply retains the original request correlation and `replyTo`. It is sent after Cargo terminates and output collection completes. Its payload is shaped as follows:

```json
{
  "operation": "check",
  "success": true,
  "exitCode": 0,
  "reason": "exited",
  "error": null,
  "elapsedMs": 145,
  "stdout": {
    "stream": { "name": "/remote/_streams/1" },
    "bytes": 0,
    "totalBytes": 0,
    "truncated": false,
    "readError": null
  },
  "stderr": {
    "stream": { "name": "/remote/_streams/2" },
    "bytes": 83,
    "totalBytes": 83,
    "truncated": false,
    "readError": null
  }
}
```

Resolve each name through `/<alias>/_streams`, then consume the existing separate binary channel to explicit EOF. Names are translated into the receiving host's alias. Empty output still has a valid empty stream. References are single-use and expire after 30 seconds under the existing stream contract. Stdout and stderr are separate; there is no promised combined ordering or UTF-8 encoding.

`bytes` counts the retained prefix, and `totalBytes` counts bytes actually read from the pipe. The adapter keeps draining after the retention limit, marks `truncated`, and never calls a dropped tail complete. A pipe error or incomplete drain appears in `readError`; total counts then describe only observed bytes. `reason` is `exited`, `timeout`, `shutdown`, or `process-error`. `exitCode` is null for signal termination or unavailable status. A timeout or shutdown can leave external build effects even though success is false.

## Observation and cleanup

`_state-changes` publishes compact deltas for phase, active operation/request/PID, completion/failure counts, errors, and stream-delivery counters. `_events` publishes causal `cargo.started`, `cargo.completed`, and named-stream activity. It never repeats captured output in state. Explicit state queries return the current view; subscriptions do not imply a snapshot.

Shutdown cancels active work, terminates its owned process group on Unix, reaps Cargo, bounds output-drain time, and removes the actor and its outboxes. Normal process completion also terminates remaining members of that group so background children cannot keep capture pipes open. This covers ordinary Cargo/compiler/build-script descendants, not descendants intentionally escaping the group or abrupt host death. On other platforms cleanup covers the direct Cargo child only.

## Maintained scenario

```sh
cargo test -p aos-native --test compiler_hosts --locked
```

The suite starts two real AOS processes, invokes real Cargo against temporary projects, and transfers captured bytes through actual named streams. It checks every operation, busy responses, inspection while a build script is held, host discovery, aliases, independent observation feeds, invalid inputs, metadata truncation, compiler errors, and cleanup. Linux tests additionally verify that timeouts and host shutdown leave no running Cargo or build-script process. Failure fixtures and process logs are retained and their directory is printed.

`compiler-checks --connect ENDPOINT --output DIRECTORY --mode success|failure|timeout|shutdown` is the scenario driver. Its success mode intentionally runs `fmt` with `check: false` and `clean`; use it only on disposable test projects. It is a maintained test scenario, not a generic code-review command.
