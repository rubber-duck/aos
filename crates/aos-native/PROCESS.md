# Native process profiles

The host owns each executable profile in `process_actor::Profile`. Actors call `process.open {profile,args?,directory?,timeoutMs?}`; they cannot specify mounts, environment overrides or a weaker sandbox. The returned child and its stdin/stdout/stderr streams retain the [process protocol](../../docs/architecture/os-services.md).

`process.capabilities {}` on the factory reports platform support and each profile's requirements. `get-state` on a child reports `isolation.enforced`, the selected backend and policy summary. Capability discovery reports backend availability; actual namespace, syscall and resource enforcement is checked during each launch. Unavailable required isolation is an error, with no unrestricted fallback.

## Host configuration

`Sandbox::Unrestricted` explicitly retains ordinary OS-user access. `Sandbox::Required(Policy)` specifies additional read-only/writable mounts, either denied networking or an exact HTTPS hostname allowlist, and optional memory/process limits. `private_cwd` is independent of isolation and means only a fresh working directory for an unrestricted profile. Required profiles always use `/work` inside their sandbox and reject caller-selected working directories.

The current JavaScript host requires isolation for its Codex and Claude profiles. Native provider executable paths can be selected by the host's `AOS_CODEX_BINARY` and `AOS_CLAUDE_BINARY`; this does not bypass the adapter's protocol/version checks. Fixture providers use the same filesystem/network/syscall boundary with no provider credentials or network destinations. Other existing executable profiles, including Cargo, Git, language servers and explicitly added `--process-profile` commands, remain **unrestricted**. Granting access to those profiles can grant OS-user access through AOS even when the calling provider is sandboxed. AOS permissions and subprocess containment are separate boundaries.

## Linux backend

The initial implementation requires Bubblewrap with `--disable-userns`, `--unshare-cgroup` and size-limited tmpfs support, tested with 0.12.0. It creates separate user, mount, PID, IPC, UTS, cgroup and network namespaces, drops capabilities and prevents privilege elevation. The trusted launcher installs an inherited syscall filter before running the target. This filter denies namespace changes, tracing, cross-process memory/descriptor access, kernel administration and io_uring operations; it is not a complete syscall allowlist. Nested user namespaces are disabled. The current filter supports x86-64 and AArch64.

The sandbox mounts the conventional system runtime under `/usr` and available `/lib` paths read-only, selected certificate stores, the provider installation, and necessary AOS helper files. It does not mount the target checkout or the user's home. Writable home, work and temp storage are private tmpfs mounts, bounded to 256, 64 and 128 MiB respectively. Environment inheritance and extra file descriptors are removed. The provider receives only the configured environment and sandbox-local home, working and proxy settings.

Live provider profiles require a systemd user manager with cgroup v2. A transient scope limits the whole tree to 4 GiB of memory, no swap, and 512 tasks (including threads). Before authorizing the target to execute, the host verifies membership and the actual kernel limits. Missing controllers or failed setup refuse the launch. Fixture profiles do not require resource limits; resource-specific tests report unavailable infrastructure explicitly.

The network namespace has no direct host or internet route. A local bridge connects to a host-owned Unix socket proxy. The proxy accepts only HTTPS CONNECT to port 443 for exact approved hostnames, resolves DNS on the host and rejects private, loopback, link-local and reserved destinations. Requests, connection setup and concurrent connections are bounded. Provider profiles currently list OpenAI's `chatgpt.com`, `api.openai.com`, `auth.openai.com`, or Anthropic's `api.anthropic.com`, `claude.ai`, `console.anthropic.com`, `platform.claude.com`. A newly required endpoint fails until the host changes that profile. Proxy variables are client configuration; the network namespace enforces the restriction even if a process ignores those variables. TLS payloads are not inspected; the allowlist does not restrict what an allowed provider can receive.

Subscription credential files are explicit read-only mounts under the private home. Other provider settings, projects, histories and host environment credentials are not inherited. The native CLI can read its mounted credential; this is not a credential broker. Refreshes that require replacing or persisting that file are not supported inside the sandbox. Refresh/login remains a host operation, and renewed file contents are picked up by a subsequent launch. Session/cache writes stay private and disappear on exit.

The PID namespace reaps descendants, including children that detach into another process group. Resource-limited profiles additionally own a systemd scope. Termination, timeout, failed startup and normal exit stop the tree and release proxy connections. The existing process stream policy still distinguishes output EOF from process exit.

## Platform and trust boundaries

The policy and actor protocol are portable. macOS and Windows sandbox backends are not implemented; required profiles fail on those platforms. Browser actors can use a remote native service but cannot start local OS processes through this backend. Native host code, configured runtime mounts, the proxy, systemd and the host kernel remain trusted. Shared-kernel containment is not a VM or proof against kernel vulnerabilities.

`scripts/js/os.test.mjs` exercises actual hosts, actor messages, independent byte streams, denied host files/network/environment access, unavailable-backend rejection, detached descendants and cgroup limits/cleanup. Provider fixtures run through the same sandbox. Live provider tests must separately establish subscription access and permitted remote connectivity; fixtures do not establish those facts.
