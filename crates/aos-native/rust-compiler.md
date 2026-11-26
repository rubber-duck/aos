# Cargo through the process service

The dedicated native Cargo compiler actors were removed on October 29, 2026. Use the host-configured `cargo` profile on `/<host>/os/process` and the `@aos/process` client. The [filesystem and process architecture](../../docs/architecture/os-services.md) owns this boundary, lifecycle behavior and limits.

Open a process with `{"profile":"cargo","args":["--version"]}`. The reply contains a child actor address and named stdin/stdout/stderr streams. Read outputs independently, close stdin when finished, wait for exit and close the process handle. Build or repository operations are ordinary command arguments; there is no replacement tool-specific native protocol.
