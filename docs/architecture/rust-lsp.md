# Rust project actors

Accepted October 29, 2026: the public Rust factory lives at `/<host>/rust`, and each opened project at `/<host>/rust/<project>`. Project lifecycle messages are `project.open` and `project.close`; the published implementation is the optional native-only `@rust` package, separate from the AOS core. Semantic actions describe Rust project work. LSP is an implementation detail with an advanced raw interface, not a namespace layer. The earlier native adapter described below remains a retained regression implementation at its historical address.

The native `@rust` factory explicitly ties each semantic or raw project to the caller of `project.open`. Normal clients send `project.close`. When the local or remote registry reports retirement of that registration or the original remote control link closes, the host requests shutdown of that project instance, including its process and watches. Reusing an address or mount does not transfer a session. Link loss ends the conversation without establishing whether the remote actor retired. The host shares an [exact registry watch](../plans/actor-lifetime.md) across resources held for a remote caller. When the peer cannot authorize or support that watch, automatic remote cleanup still runs on link loss.

Rust reads large LSP replies in chunks. A raw syntax request still returns one JSON value through one named stream. Semantic selection keeps only the ancestor path and relevant function body from the decoded tree. The [framed client](os-services.md#processes-and-their-streams) and native stream spool bound individual transfers independently of total reply size. Decoding still requires memory for the JSON value.

Accepted October 24, 2026. A native factory at `/<host>/rust/lsp` opens projects under a host-configured root and returns a child actor address. Each child owns one rust-analyzer process and one bidirectional Language Server Protocol session. Actor names organize discovery; the factory explicitly owns these child processes and their cleanup. This does not impose supervision or lifetime semantics on other actor namespaces.

The child transports complete JSON-RPC objects, including arbitrary extension methods, notifications, client requests, server requests and their responses. It does not reduce LSP to a fixed collection of language features. The client supplies initialization parameters and capabilities, sends `initialized`, maintains document versions, handles server-initiated requests and can send `$/cancelRequest`. An actor acknowledgment means the frame entered the bounded subprocess writer queue, not that rust-analyzer completed it. Results arrive later as ordinary messages with their original JSON-RPC IDs and AOS causal context.

The actor that opens the child owns this LSP conversation: all server messages return to that actor, and only that same actor instance writes client frames or closes the session. This defines response ownership for a stateful protocol, not a role system or OS isolation. Other actors can inspect state, health, descriptions and observation feeds. Separate children provide independent sessions.

Current state exposes compact process/session status, pending request counts and traffic counters. State deltas and descriptive activity use independent observation actions. Activity includes methods, IDs, sizes and outcomes, not document contents or complete diagnostics. Full LSP payloads belong to the owning conversation. Payloads too large for control envelopes travel as finite named JSON byte streams; upload and download completion remain explicit. Bounded queues, pending requests and frames fail visibly rather than silently truncating protocol data.

Projects are selected by root-relative directory names. The factory returns a native `file:` root URI for the selected directory; LSP document URIs and server-returned URIs are preserved unchanged, including unknown extension fields. Remote callers use this URI as the language server's document identifier, not as a local path to open. They must use a filesystem actor for actual file access. No implicit URI rewriting can corrupt extension payloads, and native URIs are never portable stream references. The host selects the server executable, not the caller. rust-analyzer, build scripts and procedural macros run with native host privileges; project scoping selects the workspace and does not sandbox the process.

A normal client can send LSP `shutdown`, await the result and then send `exit`. A convenience close request performs that sequence with a bounded grace period and reports forced termination when needed. Process loss fails pending client requests explicitly, emits a terminal session event and removes the child and its watches. Closing the factory stops all owned children. Cancellation requests are forwarded; they do not claim rollback or guaranteed cancellation of an operation already completed.

The [concrete protocol and scenarios](../../crates/aos-native/RUST_LSP.md) define message names, bounds, lifecycle behavior and validation. They follow the [LSP specification](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/) and rust-analyzer's advertised capabilities rather than inventing a replacement protocol.

Accepted October 28, 2026: agent helpers may project protocol results into compact, paginated outlines and locations, retain exact coordinates behind session-scoped references, and retrieve bounded source snippets through a filesystem actor. These helpers serve an unchanged source snapshot and do not alter the generic LSP actor protocol. References expire with their helper session; they are navigation handles, not authorization grants or portable resources.

## Project source text

AOS requires Unix line endings (LF) for source text in every project it works on. Verify the selected Git tree at import. Reject carriage returns, including CRLF and mixed files, and identify the offending path. Leave binary assets untouched. The project owner can normalize a nonconforming revision in a separate, reviewable change. Recheck source from local edits and proposed replacement text before semantic editing. Use the same bytes for source hashes, language-server input and writes. The raw protocol bridge continues to carry client-owned messages unchanged.

## Language-specific semantic actors

Accepted October 29, 2026: language actors should expose ergonomic semantic messages tailored to the particular language server they wrap. The Rust project actor binds directly to rust-analyzer. Share transport mechanics where useful, without requiring a universal cross-language semantic abstraction. Initialization, document synchronization, request correlation and server callbacks belong inside the actor. Agent tool bindings call these same messages rather than implementing separate semantic behavior.

The Rust interface provides outlines, symbol search and inspection, definitions, references, trait implementations, call relationships, diagnostics, rename/edit proposals, code actions and macro expansion. Responses use project-relative paths, bounded source context and reusable session-local symbol references. Changed documents invalidate affected references; incomplete analysis and unsupported operations are distinguishable from empty results. Edit proposals include source preconditions and do not write files automatically. Filesystem actors remain responsible for writes.

Semantic editing selects Rust syntax nodes through rust-analyzer and accepts replacement code for a function item, function body or expression. Selection handles bind to the observed file contents. The project actor checks a replacement in a temporary unsaved document overlay, restores the original overlay afterward and returns a preview. Applying a preview is a separate explicit message; it repeats validation and writes through the configured filesystem actor with the original content hash. Read-only mounts reject application. These checks establish syntax shape and changed-document diagnostics, not project-wide correctness, compiler success, behavior preservation or atomicity against external filesystem writers. Rename and server code-action proposals remain a separate, potentially multi-file workflow.

Raw LSP access remains available on language actors. Managed Rust sessions accept arbitrary raw requests and notifications alongside semantic operations; their lifecycle and document tracking remain actor-owned. A transparent raw mode preserves the existing full JSON-RPC bridge for clients that need to own initialization, synchronization and server requests themselves. Semantic state and activity remain independently observable. This supersedes the earlier restriction that semantic projections exist only in client helpers.

Accepted October 30, 2026: apply the same project-actor design to Python and TypeScript as optional native-only `@python` and `@typescript` packages, mounted at `/<host>/python/<project>` and `/<host>/typescript/<project>`. Keep lifecycle messages, coordinates, bounded result shapes, handles and explicit edit previews consistent with Rust where applicable. Each implementation remains specific to its server (Pyright or typescript-language-server), with raw access and honest capability/validation limits; Rust-only operations do not become artificial requirements for other languages. Parser and server processes are implementation details accessed through the existing OS process service.

## TypeScript module editing

Accepted November 26, 2026. The next version of the TypeScript semantic editor addresses modules and the symbols they contain. A name such as `foo/bar/baz.ts` identifies a member of the open project. Agents can create it directly and discover related code by module name, symbol or import. Discovery results, definitions, references, diagnostics and edit previews use module identities throughout. Native paths, directories and compiler virtual filenames belong to adapters.

A caller can bind a module to a short name such as `$baz` during an ordinary editor operation and use that alias in later requests and replies. The editor scopes bindings to the authenticated caller's open session and rejects conflicting bindings. Source imports continue to resolve through the project's ordinary resolver, so other callers and the package compiler see the same dependencies. Authorization checks use the resolved module and the requested operation.

Within a module, a qualified name such as `Parser.parse` selects a unique declaration directly. An ambiguous name returns bounded candidates with signatures and handles. Session-local symbol and syntax-node handles distinguish overloads, anonymous functions and individual expressions. An edit preview records the resolved target and source revision. Applying the preview is explicit and a conflicting source change makes it stale.

The [native repository editor](../../packages/typescript/README.md) serves its original file-oriented project contract. The [module editor prototype](../../runtime/typescript-editor/README.md) runs the pinned TypeScript 7.1 WASI build in an AOS browser worker and uses the same module adapter with the native tsgo process for comparison. Drafts contain caller-supplied root sources and use the declarations and dependency choices of a pinned [package build](packages.md). Explicit application updates the shared in-memory draft. Publication is a separate package operation today. The editor is accepted as the [only way to author and publish packages](packages.md#authoring-through-the-typescript-editor), which also changes how it reports type errors. Browser draft persistence and recovery remain open.

The editor supports declaration and member changes, combined previews with downstream diagnostics, named value and type imports, export outlines including re-exports, and inspection of an expression in its enclosing declaration. The editor grants a preview ticket only after checking the combined draft. The browser host routes each operation under the caller's AOS identity.

## Local development workspace

The [Studio operator](../../scripts/self-dev/README.md#develop-in-a-browser) selects one of two configured checkouts. Its private adapter uses the existing Rust and TypeScript language client and document implementations with local language servers in offline, read-only Bubblewrap mirrors. It exposes project-relative source and Markdown browsing, symbol outlines, inspection, definitions, references and diagnostics. The operator cannot send raw language protocol messages, select an executable or supply a filesystem write range.

Inspection yields a revision-bound selection for one editable declaration. Preview applies a temporary in-memory change, checks the declaration boundary and diagnostics and restores the original overlay. Apply consumes a server-held proposal, validates it again and checks the source revision before replacing the file. The launcher serializes edits and excludes application during a build. Independent tools should coordinate writes to the same checkout. A diagnostic check does not guarantee a successful build. The workspace belongs to the local operator and is separate from the capabilities of apps running in the preview. The TypeScript mirror maps AOS package exports to local source. Selecting a different IPP SDK renews that language session with the active catalog’s generated modules in a private, read-only directory.

## Project workspaces for agents

**Accepted direction, pending implementation.** Each workspace actor represents **one checkout of one repository**. Today [hosted Chat](authorization.md#read-only-development-from-chat) reads configured checkouts through a private [reader](../../scripts/self-dev/chat.mjs) that shares Studio's language clients but implements its own semantic operations. The [operator builder](os-services.md#native-development-builds) produces releases. Chat has no workspace manager, test runner, private program launch or interactive debugger.

### Workspace manager

The top-level workspace manager actor catalogs operator-approved repository sources. A self-development installation includes AOS and IPP when configured. Discovery returns visible source names and identifiers. The manager resolves them to trusted locations. Callers cannot supply arbitrary host paths. Cataloging a source creates no checkout or workspace actor and grants no source or execution access.

| Request | Authorization target | Effect |
| --- | --- | --- |
| Create | Approved repository source | Allocate a fresh workspace identity and a distinct checkout at the selected base. Start its child actor and return the workspace identity and exact actor reference. |
| Open | Existing workspace identity | Reuse the active child or start it on demand for the same verified checkout. Return its current reference. |

Two agents can create sibling workspaces from the same AOS commit, each with its own changes, sessions and [grants](authorization.md#project-workspace-grants). A Git worktree is one possible checkout implementation. Creation or opening alone conveys no read, edit or execution permissions. The manager owns the mapping between workspace identity, checkout and active child. Serialize concurrent opens of the same workspace to avoid competing actors.

The workspace identity names the protected checkout. An [actor reference](routing-discovery.md#actor-and-resource-identities) addresses one live registration. Reopening after the child stops requires a fresh reference and current authorization. A reused path or address cannot establish continuity. If a checkout has been replaced, give the replacement a new identity and refuse stale grants. How the manager persists and verifies identity across host restarts remains open. Withhold access under earlier grants if continuity cannot be established.

### One scope for source and semantic reads

The workspace checks the authenticated caller against its own checkout and resolves each request at a specific revision. One workspace reader grant covers directory listings, literal searches, source ranges, outlines, declaration inspection, definitions, references and diagnostics within that scope. The workspace serves plain file operations and opens the [semantic project actor](#language-specific-semantic-actors) for language operations. That actor owns document synchronization, language queries and target discovery. The workspace keeps the underlying session private. An agent needs no additional project approval to follow a symbol.

Check the current grant before work and before returning results, including cached pages, diagnostic text and source excerpts. Apply the same path and revision limits to language results as to file reads. If a definition crosses into a restricted project, omit the restricted location and mark coverage incomplete. Revoking the grant ends both read paths. A symbol handle identifies a selection in one session and revision. It conveys no authority.

Keep raw LSP available to separately authorized clients. Workspace readers cannot open raw sessions, send raw requests through a semantic actor, invoke process profiles or select a different root. Enforce that restriction at the receiving actors even if a caller sends messages without using [generated tools](agent-skills.md#tools-derived-from-actor-messages). Preserve Studio's read-only isolation and report gaps when build scripts or macros are disabled.

### Build, test and run

The project actor identifies available build targets, tests and executables for the selected revision. The workspace checks a separate [scoped action](authorization.md#actions-and-policy-ownership) for each kind of execution. A named recipe fixes the permitted steps and typed options. For example, a test may compile its harness as part of the approved recipe. The caller cannot substitute a command, working directory or executable.

An accepted request returns a [job actor](../architecture.md#jobs-as-child-actors) bound to the frozen inputs, target and recipe. The job owns the process and its streams under a required host sandbox with private outputs and bounded resources. The source remains fixed if the workspace advances. A build can execute project code, so it requires isolation too.

| Action | Evidence the job returns |
| --- | --- |
| Build | Compiler diagnostics, exit status, exact input identity and produced artifact identities. Activation remains a [Studio operation](ipp-worlds.md#native-development-releases). |
| Test | Selected target and filter, tests actually run, counts, failures and report. Zero matching tests supply no passing evidence. |
| Run | Selected executable and revision, bounded output, exit or termination reason and any declared readiness evidence. A launch receipt alone cannot establish that the program works. |

### Dependencies between repositories

Keep the inputs explicit when a build needs another project's output. For example, an AOS build could consume an independently pinned IPP renderer and matching generated client. Record the AOS workspace revision, the exact IPP products and their verified build inputs with the resulting build or release. Advancing either checkout cannot silently change those inputs.

Reading a product, requesting a missing build and reading the producer's checkout are distinct operations. A dependency declaration authorizes none of them. If a job needs both source trees, authorize and pin each workspace revision independently. The dependency format, product publisher and distribution mechanism remain open.

### Debug sessions

An agent can select a target at a source location or reuse the target and revision of a failed test. The workspace checks debug authority and the underlying launch permissions. It forwards the authorized start request to the project actor, which creates a child for that debugging session. Return the child's exact reference. Its controls are scoped to that session and the approved target. A job ID alone cannot authorize a rerun or attachment to an unrelated process.

The child owns the debug adapter and the lifetime of the isolated program under debug. It accepts breakpoint changes, pause, continue, step, stack and variable inspection, and stop. A stopped event identifies the pause and the verified source revision. Frame and variable handles expire on resume. Report unsupported controls explicitly. The Debug Adapter Protocol is a candidate for the private adapter interface. Adapter selection and language-specific launch recipes remain open.

### Observation and cleanup

Use the [same observation path](../architecture.md#observation-audit-and-resumable-state) on creation, opening and reconnect. Subscribe to state, read a snapshot and reconcile subsequent revisions. Resnapshot on gaps. State identifies the target, revision, phase and outcome or current pause. Publish activity separately. Transfer logs, large reports and artifacts through bounded, authorized named streams. Keep control messages separate from those bytes.

Disconnecting a viewer leaves the operation running. Explicit stop, scope revocation or loss of the owning workspace triggers cleanup of affected jobs and debug sessions. The owner requests cancellation, closes streams, reaps its processes and releases the session. Record interruption when completion is unknown. A reconnect cannot repeat a launch or restore a lost debugger. These lifetime rules belong to the workspace protocol, independent of address hierarchy.

The first execution scenario in the [implementation plan](../plans/agent-development.md#implementation-sequence) runs one selected test on a private revision and reruns it under a debugger. The design for combining languages in a project is deferred.
