# An AOS agent working on AOS and IPP

[Read-only project inspection in hosted Chat](../../apps/ipp/README.md#inspect-aos-and-ipp-from-chat) implements the first phase through a private local reader. It shares Studio's inspection code. Editing, test jobs and release control remain proposals. The assessment below records the starting point.

**Proposal for review.** Give an agent a private workspace with one source revision per repository. Let it edit several files together, run a focused test on the result, inspect a candidate and ask Studio to activate that exact release. Keep the conversation and the recovery controls alive while the candidate starts. Start locally with Linux and the existing AOS and IPP checkouts.

Generalize the planned [repository actor](../architecture/package-sharing.md#the-repository-actor) around **Git trees and explicit ownership of each branch**. A Rust crate, an IPP test, a shader and a TypeScript module can all be files in a tree. Only the package registry can turn an AOS package into a published version. Only the launcher can select a running release.

The shortest route starts with the existing Studio editor and one Cargo test job on a private tree. GitHub synchronization, a new package format and a rewrite of the Rust tooling are unnecessary for that first experiment.

[Starting point](#starting-point) · [Git and workspaces](#proposed-ownership) · [Agent operations](#what-the-agent-calls) · [Checks](#run-the-smallest-check-that-answers-the-question) · [Restart](#choose-what-to-restart) · [Decisions](#decisions-for-review)

## Starting point

This assessment covers AOS `ccc53d0` **plus the local package, Git and Rust editor changes under review**, and IPP `ea9866ee`. A clean checkout of that AOS commit lacks the new local store and package discovery changes.

**Verified locally.** Studio previewed edits to AOS's `argument` and IPP's `line_pen_at` without changing either file. On disposable copies, the [Chromium scenario](../../scripts/js/self-browser.test.mjs) edited both Rust trees and the IPP client, rebuilt the release, checked the new SDKs and renderer, switched, restarted, rolled back and recovered after host exit. It passed in about 11 minutes including setup and recovery. That makes a useful end-to-end check. A much smaller job should answer whether one Rust test passes. The scenario drove the operator UI. A Chat agent still needs a way to request those operations.

On separate read-only copies of both committed trees, the updated Rust actor previewed a rename and a function replacement in each project. It found four edits for IPP's `line_pen_at` and 39 for AOS's `argument`, with one document open in each session. Both proposed replacements passed changed-document diagnostics. The [actor integration scenario](../../scripts/js/rust-semantic.test.mjs) also exercises an unopened caller in another crate, stale input and a source file containing 1,200 functions.

I then enabled writes only on the disposable trees. Through the project actor I changed one expected value in IPP's mesh attribute test and one in AOS's observer membership test. Each isolated Cargo run failed on that assertion. The actor restored the original source through a second checked replacement, and the same two tests passed. I compared the restored files byte for byte. The harness launched Cargo directly. The proposed Chat job service still needs its own end-to-end check.

| Entry point | What an agent or operator gets | Limit for this task |
| --- | --- | --- |
| [Native Codex review](../../crates/aos-native/src/codex.rs) and [native Rust LSP](../../crates/aos-native/RUST_LSP.md) | A review harness, read tools and a separate raw rust-analyzer bridge | Useful regression coverage. The shared provider runtime is where new agent tools belong. |
| [Direct agent sessions](../../packages/agent-runtime/review.ts) | Optional file tools. Codex and Claude also have process tools and optional [language bindings](../../packages/agent-tools/language.ts). | The JS development host's [Cargo and Git](../../crates/aos-native/src/process_actor.rs) and [rust-analyzer](../../crates/aos-native/src/js_scenario.rs) profiles are unrestricted. A read-only file tool does not restrict those processes. Two Rust bindings also generate identical tool names and dispatch picks the first match. |
| [Server Chat](../../crates/aos-native/src/app_chat.rs) | Four provider adapters, local discovery, pinned dispatch, an inbox, task watches and requestable access | No checkout binding. Its [tool menu](../../packages/agent-runtime/chat.ts) excludes direct OS and stream-service calls. A language package in the catalog does not mount a project for Chat. |
| [Rust project actor](../../packages/rust/README.md) | The optional native-only TypeScript package `@rust` opens a rust-analyzer child. It supports symbols, definitions, calls, references, implementations, macros, diagnostics, checked function and expression edits and explicit apply through the filesystem. | Rename and code actions return proposals. Single-file apply rechecks a hash and document diagnostics. Cargo, other files, tests and restart are separate. |
| [Studio workspace](../../scripts/self-dev/workspace.mjs) | Two configured projects, real Rust and TypeScript servers in read-only mirrors, browsing, navigation, preview and single-use apply | A private operator API. It writes one declaration in the checkout, has no general patch or test command and protects its own tools. Markdown is read-only. |
| [Development releases](../../scripts/self-dev/README.md) | An offline builder, separate candidates with exact SDK pins, native and browser supervisors, explicit activation, recovery and reproduction | The replaceable browser preview has disposable state and no provider credentials. A successful build establishes neither test success nor a presented frame. |

### Three different TypeScript workflows

1. **Installed applications.** `_registry` describes live actors. [`_packages`](../../crates/aos-native/src/packages.rs) picks the highest matching version on each dependency edge. For each retained root whose graph selects a new version, it checks available native and browser exports, reusing matching builds. Running actors keep their pinned graphs. Chat's [`/local/typescript`](../../crates/aos-native/src/app_editor.rs) opens one caller's exact published source, accepts unique replacements in existing modules, checks in the background with TypeScript 6 and publishes a checked revision under a higher version. A changed catalog invalidates the check. Inline `packages.publish` still exists. [Editor-only publishing](../architecture/packages.md#authoring-through-the-typescript-editor) remains a target.
2. **Structural editing.** The [TypeScript 7.1 browser module editor](../../runtime/typescript-editor/README.md#browser-module-editor) has aliases and compound edits in a draft. [`@typescript`](../../packages/typescript/README.md) is a separate repository language service. Use the draft editor's batching and short references as a model for Rust. Keep language-specific checks and the repository's real build.
3. **Bundled code.** Change the owning repository and rebuild. The local `scripts/packages.mjs` searches AOS `packages/`, `applications/`, `apps/ipp/` and IPP `integrations/aos/` by manifest name. In these checkouts it found 24 packages, all in AOS, including `@ipp` and `@ipp/graph`. The [planned moves](../architecture/package-sharing.md) have yet to happen. [`@ipp/sdk`](../../apps/ipp/compile.mjs) is generated separately for each renderer. Never edit generated output. The package check compares versions against main history, so a source-only export without Git history cannot run that check unmodified.

### How Git fits

The old dedicated [native Git and Cargo actors](../architecture/os-services.md#cargo-and-git) were removed. The local `crates/aos-native/src/packages/git.rs` invokes installed Git directly. With the server stopped, the operator uses `aos-native packages link` to assign one or more names and directories to a private bare repository. The newest source moves there. Older versions stay internal. A publish checks the graph, prepares a commit and annotated tags under pending refs, saves the catalog, then finishes the refs. Startup reconciles pending work against the catalog. A lost repository can prevent new checks while a pinned compiled build still runs.

That code selects a manifest and `.ts` files, decodes UTF-8, knows package identities and deliberately preserves unrelated files. Extending its extension list to `.rs` would miss Cargo workspaces, build inputs, tests and assets. The planned TypeScript repository actor for fetch, push, draft and accept has no running implementation here. The local store, the JS launcher's Git profile and the build scripts' Git history queries are three separate paths.

## Proposed ownership

```mermaid
flowchart TD
    C["Agent on a stable AOS host"] --> W["Workspace for this task"]
    W --> R["Repository actors"]
    R --> A["AOS tree"]
    R --> I["IPP tree"]
    W --> L["Rust and TypeScript sessions"]
    W --> J["Check, test and build jobs"]
    J --> S["Studio release store and supervisor"]
    W -->|request an authorized switch| S
    S --> P["Replaceable preview"]
    R -->|review or fetch| G["Optional GitHub remote"]
    E["Package editor"] --> K["Package registry"]
    K --> B["Linked package store"]
    R -->|share approved refs| B
```

### One repository service, two kinds of writer

Keep the proposed `/<host>/repositories` factory and one child per operator-linked repository. Bind its ID to a trusted local store, policy and optional fixed remote. Share Git object, diff, ref and transfer operations. Keep package parsing, version rules, tag messages and catalog recovery in the registry. Preserve the existing synchronous local publication path. The actor can request a registry operation without acquiring its write authority.

| Operation | Linked packages | Source project |
| --- | --- | --- |
| Read | Exact commit, directory and recorded source hash | Exact commit or private draft tree, relative paths, modes and blob IDs |
| Change | The registry writes linked members through publication | The workspace stages explicit file changes against a base tree |
| Advance | Catalog decides, then branch and package tags | Advance a private draft. Make a normal local commit on a task branch only when authorized. |
| Receive | Fetch separately, then editor draft or approved tagged import | Fetch separately, compare merge base, preview merged tree, resolve conflicts, rerun affected checks |
| Share | Review all unpushed versions and tags together as planned | Review exact outgoing commits and destination branch. No package tags by default. |

The repository protocol can stay small. Each operation below is proposed.

- `repository.open` selects an approved ID and returns its actor reference. Observe local tip, last fetched tip, divergence and any running job. No background fetch.
- `repository.history`, `repository.read` and `repository.diff` accept resolved revisions, bounded filters and cursors. Return paths and summaries first. The workspace can request large blobs and patches through named streams.
- Only an authorized workspace can call `repository.prepare` with a base tree and changed entries. Each entry supplies the expected old blob or absence, the new content stream or deletion, and an allowed mode. Return a pinned tree and diff. `repository.commit` takes the reviewed tree, expected parent and message, with a separate grant on a task branch.
- `repository.fetch`, `repository.preview-push` and `repository.push` are separate operations. Drafting and accepting package versions route through the editor and registry. Return a job for long operations.

Reserve registry branches, tags and pending refs. Never allow an alternative source link or a generic ref update to bypass ownership of the same store. Serialize writers per repository and require the expected old tip on updates. Fetch into separate remote refs on request. Show all outgoing changes, including intermediate commits, before an approved push. Recheck destination, old tip and exact new IDs. A changed plan expires. Follow [public push approval and credential rules](../architecture/package-sharing.md#who-may-do-what), refuse force pushes and reconcile an uncertain result by fetching. Local editing needs no remote or credential.

Use the existing process service for actor-run Git with a required, offline project profile. The actor chooses fixed argument forms. Keep configuration, hooks, external diff, filters, submodules, credential helpers and arbitrary revisions or paths out of the caller interface. Read objects as bounded bytes with literal paths and NUL-delimited records. Preserve untouched binary files, executable bits and links without following links. Allow ordinary UTF-8 source changes first. Handle unsupported paths explicitly. Import approved objects into a host-owned store so project-local Git configuration and the operator's index stay outside the job. A separate restricted profile handles network operations later.

### A workspace owns the edit

Apply the [project source text rule](../architecture/rust-lsp.md#project-source-text) to each incoming tree before accepting an import, including a tree assembled from local changes. Git normalizes text when staging or checking out files. A push transfers existing Git objects. AOS uses [repository attributes](../../.gitattributes) for LF checkouts. [Studio's Git check](../../scripts/self-dev/source-text.mjs) verifies the selected revision and editor reads check local source independently. Reject paths with carriage returns and leave binary files intact. The proposed repository actor must enforce this check on its own inputs.

Open from named, approved bases. Default to committed inputs. Report staged, unstaged and untracked differences separately and offer explicit inclusion of selected local changes, including deletions. This matters here because using AOS HEAD alone would drop the Git store being evaluated. Keep the captured starting tree separate from the agent's delta. Preserve both the base diff and the task diff for review. Never sweep in ignored data, credentials, build output or Beads state. Keep the primary checkouts untouched.

Use a private index per draft to make a candidate tree from changed blobs. Pin prepared trees in private refs. One serialized workspace record holds the current revision and the tree for each project. Validate all source preconditions and advance that record only after every tree is ready. A conflict leaves the previous pair selected. On interruption inspect the record and retained trees before cleanup. This gives readers a consistent choice of inputs. It does not make two Git repositories, working directories or pushes transactional. Materialize disposable mirrors from the selected trees for language servers and runners. Rebuild a stale mirror before use.

This costs more setup than a linked worktree. It avoids shared Git metadata in the build and makes testing a precisely identified draft straightforward. Export a reviewed patch or task branch for normal integration. Keep a linked worktree as an operator option for manual work. If two repositories need commits, report both outcomes and the tested pair. Preserve unmerged work on close.

**Local feasibility check.** Using the two committed bases, a temporary bare store and private index per project, I changed only the name of an existing Rust test in each tree. Git's `read-tree`, `hash-object`, `update-index` and `write-tree` produced a one-path diff in each. Both `update-ref` calls with stale expected IDs failed. I materialized each tree without Git metadata. The renamed `aos-core` library test and `ipp-core`'s `mesh_attributes` test each ran once and passed with frozen Cargo inputs. This used local Git plumbing with access to the trusted source objects. It tested neither actor authorization nor a joint transaction.

## What the agent calls

Run the development actor on a **stable, operator-enabled AOS host** beside the Studio launcher. Keep the provider conversation there too. Chat can already find and message local actors. A launcher-owned adapter maps a specifically enrolled local conversation execution to a restricted Studio subject over a private channel. The launcher checks its own grants. No bearer link, provider secret, preview login or frame ticket enters model context. This bridge is new. An arbitrary Chat installation or a replaceable preview cannot enroll itself.

At enrollment, bind the adapter to that execution and a fixed project set. Verify the execution on each delivery or give each execution its own restricted adapter. Never trust a forwarded caller ID. The host checks declared actions through `_auth` and the launcher independently checks the bound Studio subject. A Chat role alone cannot confer Studio authority.

These are proposed messages. Each returns a result or a specific refusal. Short model tools can call the same operations.

| Receiver | Message | Result |
| --- | --- | --- |
| Development service | `workspace.open` with approved projects, bases and optional selected changes | Workspace actor reference, task revision, source IDs, project aliases, relevant contributor instructions and available checks |
| Workspace | `workspace.find`, `workspace.read`, `workspace.inspect` | Scoped text search, batched ranges, symbols, callers or diagnostics with coverage, handles and cursors |
| Workspace | `workspace.preview` with expected revision and ordered edits | Changed paths, bounded hunks, validation scope and an expiring proposal bound to the issuer, inputs and exact changes |
| Workspace | `workspace.apply` with proposal and expected revision | New revision and changed paths, or conflict with no change to the selected trees |
| Workspace | `workspace.diff`, `workspace.export` | Differences since base, capture or last check. Export only the reviewed delta with explicit file list and modes. |
| Workspace | `workspace.run` with revision, named recipe, target and filter | Job actor reference and frozen input identity. Build completion can yield a candidate ID. |
| Job | `job.cancel`, `job.artifact` | Cancellation request or bounded log segment, test report, capture or other named stream |
| Development service | `release.activate`, `release.restart`, `release.rollback`, `release.reproduce` | Job governed by Studio, scoped to the exact candidate or current installation state |

For example, after a preview and apply, the agent can send this `workspace.run` payload to its pinned workspace actor.

```json
{
  "requestId": "check-mesh-1",
  "revision": 7,
  "project": "ipp",
  "recipe": "cargo.test",
  "package": "ipp-core",
  "target": { "kind": "test", "name": "mesh_attributes" },
  "filter": "each_supported_layout"
}
```

The job resolves revision 7 to the saved tree pair and runs the named target. If the agent applies another edit while the test runs, the result stays attached to revision 7. A request to activate the tested build presents the release ID, its source pair and the expected currently active release. Refuse a stale selection. An intentional switch to an older candidate requires selecting it explicitly.

Use the authenticated actor reference, never a project name supplied as proof of access. Bind each mutation to a request ID, actor execution and payload digest. Within retained history return the existing receipt for an identical request, reject changed reuse and reconcile unknown outcomes against the actual tree, ref, job or selected release. Do not retry a write on a replacement registration.

**Observe the same way after opening, creating or reconnecting.** Subscribe to the workspace or job's `_observe.state`, buffer deltas, read `get-state`, then reconcile revisions. Resnapshot on gaps. Reopen on replacement. Use `_observe.activity` for activity and task-scoped Chat watches. Retain the terminal result and a bounded log indexed by job, execution and byte offset. Report expiry or truncation and provide fresh authorized streams on demand. A typed agent binding should handle stream transfer and rendering because Chat exposes no general stream tools. Send the model phase changes, the first useful failure and completion. Keep full logs out of the conversation.

Dispatch, job acceptance, exit, successful assertions and a presented frame are different facts. A viewer disconnect leaves the job running. Revocation stops future access and requests cancellation of affected jobs. The owner terminates and reaps its processes, drains or reports interrupted streams, releases sessions and marks work interrupted when completion is unknown. A restarted conversation must regain authority and reopen saved work. A saved transcript cannot recreate a live grant or pipe.

### Make editing scale to both Rust trees

- Keep a warm language session per workspace, project and relevant toolchain, feature set and SDK. Require the project alias even when the path looks unique. Scope symbol handles to that session and source hash. Return bounded outlines with signatures, use a symbol directly for its callers or body, and batch reads of related ranges. Make the first response distinguish indexing, incomplete coverage and a completed empty result.
- The [Rust editor](../../packages/rust/documents.ts) now leaves the entire Cargo index visible and binds rename and code-action previews to the target and affected files. AOS tracks 96 Rust files and IPP tracks 1,180, including 671 in `ipp-core`. The mutable editor still refreshes open documents before most requests. With immutable input trees, validate the revision across the query and invalidate changed documents in a batch. Keep the same Cargo root for cross-crate navigation.
- Close language sessions explicitly when work ends. The [Rust project actor](../architecture/rust-lsp.md) stops on confirmed retirement of its exact opener through [registry lifetime subscriptions](actor-lifetime.md) or on loss of its original control link. A returning client must open a fresh project.
- Start with [Studio's mirror](../../scripts/self-dev/language/server.mjs), which already disables Rust build scripts and procedural macros. Report the resulting gaps, particularly for IPP's schema derives. Allow deeper analysis only inside an appropriate build sandbox. To run `@rust` there, fix the [client](../../packages/rust/client.ts) that always sends a directory, even `.`. [Required process profiles](../../crates/aos-native/src/process_actor.rs) reject it. Bind the sandbox root at launch, expose the matching in-sandbox LSP URI and route reads to the same revision. Keep raw LSP and process arguments private.
- Preview a function, expression or declaration together with caller edits, imports, tests and new modules. Support precise text hunks, creation, moves and deletion for approved ordinary files. Require distinct permission for manifests, lockfiles, build scripts and tool configuration. Validate old hashes, absence on create, path and mode restrictions, overlap and the combined overlay. On apply recheck the grant and inputs, consume the ticket and synchronize affected sessions. Keep unfinished type errors visible in private drafts. Require real checks before claiming a fix.
- Read each repository's `AGENTS.md` and applicable local guides. Link the workspace to the correct Beads task and owner through a separate scoped coordination operation, or let the operator attach a claim. A source change confers no tracker, merge or publication rights. A small reviewed [agent skill](../../scripts/agent-skills.mjs) can teach project selection, batching and interpreting checks.

## Run the smallest check that answers the question

Give each project an operator-selected set of recipes with typed parameters. Offer targets discovered through `cargo metadata --format-version 1 --no-deps --frozen` and IPP's public pipeline planner. Treat project-supplied plans as data. Never execute arbitrary arguments from them. Other repositories can use the same tree and job protocol with different recipes or just source review.

| Change | Fast feedback | Broaden when needed |
| --- | --- | --- |
| AOS Rust | Filtered `cargo test -p aos-core --lib --locked` or the appropriate native binary or integration target | Exercise the actual transport, for example `npm run test:integration`. Check WASM consumers with `npm run check:wasm` and browser scenarios when affected. Run [`npm run validate`](../development/workflow.md#validate) before integration. |
| AOS actor, provider or package | Build the host and run the relevant Node scenario with real actors and provider fixtures | Check affected versions, immutable pins, grants, the app or browser scenario and the AOS gate. Test a new provider adapter in a disposable host with fixtures. |
| IPP Rust or protocol | Select the actual crate, feature and target, for example `cargo test -p ipp-core --test mesh_attributes --locked` | Use `python3 tools/ipp.py test worlds --plan --json` to see prerequisites, then the selected public test command. Check affected target contracts and real clients. |
| IPP client or rendering | Discover compatible shared Hosts with `node tools/shared-host/shared-host.mjs host list`. Reuse an authorized Host with an owned session and World for trusted client iteration. Reload, exercise and capture. | Recreate sessions after setup changes. Only the owner restarts a shared Host. Use a separate Host for changed Rust or contracts and maintained scenarios. Exercise the browser for WebGL or worker changes. |
| AOS plus IPP | Freeze both trees, rebuild the affected renderer, generated client, SDK and AOS consumers | Verify native and browser identities separately, activate the exact candidate and assert the requested behavior on the new World. |

Use IPP's own `docs/development/workflow.md` for handoff. Include its formatting, repository, whitespace and affected caller checks. For an authorized merge or push use `python3 tools/ipp.py regression` with core and affected groups, including the runner's retry path. Keep these rules local to IPP.

**A test executes project code.** Reuse the [build host](../../crates/aos-native/src/dev_build.rs) pattern. Use separate required profiles, read-only inputs, private writable outputs, bounded time and resources and no ambient credentials. Keep caches separate by trust boundary, project, toolchain, target and features. Give networked or browser tests their own isolated fixtures and loopback connectivity. If the required backend, offline dependencies, font, V8 archive, browser, display or nested isolation is missing, report that prerequisite. Never fall back to unrestricted execution. Jobs can return proposed formatting or generated changes for review through the workspace.

The [development builder](../../apps/ipp/development/index.ts) has three native steps and two additional browser steps. It has no test step. [Its input list](../../crates/aos-native/src/dev_inputs.json) omits `packages/agent-runtime`, `scripts/js`, IPP's top-level `tests/` and future package roots. Studio's TypeScript path mapping currently scans only `packages/*/package.json`. Share package discovery across mirrors and builds. Give each recipe a checked input list, report changed files outside it and prove each product consumed the intended inputs. Supply the package history check with a trusted historical view. Keep the launcher and everything it imports pinned outside the draft, including bootstrap scripts. Test changes to those tools in a second installation before an operator updates the trusted one.

Record source trees, actual input digest, command and filter, target, toolchain, lockfiles, dependency and builder identities, environment, exits, test counts and evidence. A zero-match filter gives no test evidence. Drain stdout and stderr independently through EOF. Map compiler JSON spans to the tested file and revision. Surface failed test names, bounded diagnostics, log handles and screenshots. Reuse unchanged results only for matching inputs. Keep results for an older revision clearly labeled when editing continues.

### Choose what to restart

| Intended effect | Operation and success signal |
| --- | --- |
| Adopt a published actor build | The running actor chooses [`ctx.restart(buildId)`](../architecture/packages.md#running-actor-versions). Observe the replacement, verify its build, state migration and a real request. Startup failure can leave it unavailable. |
| Try an IPP client change | Reload the owned client or recreate its session, then check an action and frame on the expected Host. |
| Run changed host or renderer code | Build a new [Studio release](../architecture/ipp-worlds.md#native-development-releases). Verify its digest, target pins and requested input pair. Start alongside the current preview. Require the trusted frame receipt before switching. |
| Recover an existing preview | Restart the selected release or return to the saved predecessor. Reproduction builds from saved inputs in a fresh cache. Neither recovery action undoes source edits or external effects. |

The [browser controller](../../scripts/self-dev/controller.mjs) checks the installation's workspace paths. Keep the registered installation stable and pass it a verified draft snapshot, with source IDs attached, instead of selecting arbitrary checkout paths. Browser startup needs a presenting Studio tab or an independently controlled Chromium observer. Without one, leave the candidate built. An agent cannot attest its own frame. Keep the old preview through startup failure, verify a functional scenario after switching and report a failed post-switch check separately. Rollback needs recovery authority. Persistent installations, live conversations and general actor state migration are outside this first switch.

## What to prove first

Start with a local task that needs no GitHub credentials. A Chat agent finds the workspace, opens both projects, reads the applicable guidance, changes a Rust function and its test, and runs that test on the draft. Require a real failing assertion followed by a pass on the corrected revision. Interrupt observation, reconnect and recover the same job. Review the diff and export it. Assert that the primary indexes, checkouts, package catalog and active release stayed unchanged.

Then extend the [real browser scenario](../../scripts/js/self-browser.test.mjs) through the same agent interface. Edit the host's argument error, IPP's matrix code and the client that feeds the SDK. Build that pair, confirm both SDK pins and the renderer identity changed, refuse the wrong release, authorize the right one and verify a new frame and action. Exercise startup failure, restart, rollback and process exit while the original conversation remains reachable. Use deterministic provider fixtures for the protocol and separate live sessions for usability.

Test a stale second writer, changed branch, partial preparation, out-of-project path, read-only grant, revoked job, expired cursor, dropped output, missing toolchain, changed SDK and cancellation during a switch. Check every refusal through the real services. Run a cross-crate rename with more than 128 Rust files. Exercise package publication and interrupted-ref recovery alongside source drafts to detect interference.

For efficiency, compare the same tasks on fresh identical inputs with the [existing file and process harness](../development/building.md#ipp-harness-comparison) and with workspace tools. Hold executable authority, model, effort and task constant. Separate cold startup from warm edits. Record model calls and bytes, cached and uncached input, output tokens, filesystem reads, time to first useful reference, edit-to-test latency, rebuild time, retries and independently verified behavior. The [TypeScript editor experiment](../benchmarks/typescript-editor-skill-tuning-2026-11-26.md) supports trying compound edits. It gives no measured Rust speedup.

## Decisions for review

1. **Use one repository actor design with separate branch owners.** This keeps package checks and offline publication intact. It adds coordination between the registry and the actor for stores they share.
2. **Default to private draft trees and explicit export.** This protects local work and makes evidence traceable. It requires materialization, retention quotas and cleanup of unreferenced drafts, logs and build caches. Preserve active, previous, reviewed and unexported work.
3. **Keep the development host independent of the preview.** This adds a launcher integration and an extra host. It keeps recovery and authority available when the code being tested fails. Build and test can be delegated independently of native deployment.

Keep [Studio's existing separation](../architecture/authorization.md#self-development) of read, edit, build, deploy and recover. Add scoped test, export, branch write and remote actions. Grant full logs and artifacts only with read access to their inputs. Recheck permissions before effects, including launch and selection. Native activation runs code as the developer. Require an operator decision for the exact release by default. Keep provider, build and Git profiles isolated from model-controlled process calls, including after actor restart. The current [JS relaunch path](../../crates/aos-native/src/js_host.rs) supplies default initial authority and the [process service](../../crates/aos-native/src/process_actor.rs) relies on per-execution profile limits. Verify preservation or fail closed before combining privileged profiles.
