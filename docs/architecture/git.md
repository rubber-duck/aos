# Git execution

The dedicated native Git repository actors were removed on October 29, 2026. Use the host-configured `git` profile on `/<host>/os/process` and the `@aos/process` client. The [filesystem and process architecture](os-services.md) owns this boundary, lifecycle behavior and limits.

Open a process with `{"profile":"git","args":["--version"]}`. The reply contains a child actor address and named stdin/stdout/stderr streams. Read outputs independently, close stdin when finished, wait for exit and close the process handle. Build or repository operations are ordinary command arguments; there is no replacement tool-specific native protocol.

Accepted December 26, 2026: the package registry can [keep source in git repositories](package-sharing.md). It runs the installed git program itself for local reads and writes, without your git configuration, hooks or network access. An actor that pushes and fetches them through this service is not built yet.
