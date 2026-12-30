# Actor packages and TypeScript compilation

Accepted and implemented initial direction: October 29, 2026. Native hosts embed V8, type-check and emit packages using official TypeScript 6, and run each JavaScript actor in its own isolate. The initial manifest/resolver below is selected for this implementation. The shared SDK/compiler also execute in isolated browser workers; the [IPP integration](ipp-worlds.md) adds a Rust WASM browser host and native peer adapter. Its package service retrieves immutable browser-target builds from a configured native registry. Offline browser publication remains separate work. [Package usage](../../packages/README.md) and [runtime boundaries](../../runtime/README.md) document the maintained implementation.

## Package ownership

A system actor at `/<host>/_packages` owns the AOS package registry, dependency resolution and package builds. Actors refer to packages by name and export. Publication is moving to the [TypeScript editor](#authoring-through-the-typescript-editor). Package imports and generated child actor code use this service rather than exposing host filesystem paths as the portable loading interface. The host remains responsible for actor execution and lifecycle; the [actor registry](routing-discovery.md) continues to describe running actor instances.

The registry can expose a scoped `packages.launch` operation independently of publication and administrative spawning. In [AOS Web](ipp-worlds.md) the caller supplies an exact package name and version. The registry selects the checked browser root export for the current graph and delivers it to the requesting browser’s registry. The receiving host chooses the address, starts the actor and grants self-service role requests. Presentation and application permissions belong to the new actor and require their own grants. A launch receipt identifies the running actor and pinned build. It makes no claim about application readiness beyond worker startup.

An AOS package has a versioned manifest with a structure similar to `package.json`: a package name, version, exported modules and dependency declarations. Dependencies resolve within the AOS package manager, which maintains the dependency graph. Familiar manifest structure does not imply npm registry access, Node.js runtime APIs or npm installation scripts. The initial manifest and supported version ranges are specified below.

Names may be root names such as `@rust` or scoped names such as `@demo/reviewer`; only the exact `@aos` framework package is host-provided. Bundling a package with the distribution does not make it part of the core. The language integrations are optional native-only `@rust`, `@python` and `@typescript` packages; their exports explicitly select `native` with no browser fallback. Browser actors may communicate with project actors on a native host through ordinary messages; they cannot instantiate these packages locally.

Package resolution abstracts storage and platform-specific implementations. A host-provided `@aos` package supplies the standard actor interface and its type declarations. Native and browser implementations expose the same asynchronous actor operations through their respective host adapters. Importing a package loads code into an actor; spawning an actor remains a separate host operation using a package export. The asynchronous `@aos` SDK exposes messaging, description updates, managed state, events, named text streams, publication, spawning and chosen lifecycle restart. The native bridge has no implicit Node APIs or package installation scripts.

## Package federation boundary

Accepted November 15, 2026: publication remains local to the publishing host's repository. Hosts may explicitly reference and pull packages or artifacts from another host's repository. Push, synchronization, replication and automatic propagation of publications or deletions are outside this contract. Pulling code does not assign authority or change the receiving host's permissions.

Each host chooses its own persistence and retention lifetimes. A remote reference does not implicitly pin data at its source or promise availability after the source retires data, disconnects or restarts. Once a host has obtained the complete code needed by a pinned build, its local retention decisions do not require distributed reference counting. Unavailable pinned inputs fail explicitly; the existing prohibition on silently substituting newer code remains. The current browser adapter's explicit fetch from a configured native registry is an initial example, not a complete general federation implementation.

The reference format, repository identity and collision/provenance rules remain open. Routing aliases are local names, and current runtime IDs/signing identities are regenerated when a host starts. They do not yet provide repository identity that survives restart. [Durable hosts](routing-discovery.md#host-identity-and-durability) are a required option; temporary hosts remain possible. Any persistent identity design must distinguish a repository's identity, the host's current runtime instance and the local routing alias; persistence is a host choice rather than a requirement imposed on every browser or temporary host. This boundary does not select identity persistence, key rotation or external peer enrollment mechanisms.

**Accepted December 26, 2026:** the registry can keep a package's source in a local git repository. A separate actor that pushes it to GitHub is not built yet. Each package name has one store for new versions, and the registry's checks still decide what is a version. Hosts still do not push packages to each other. See [Git as a package store](package-sharing.md).

## Framework state and observation

The optional [agent work helper](agent-work.md) in `@aos` keeps current work and bounded per-task summaries alongside managed state in the same versioned record. Its public projection uses the ordinary state and event interfaces; querying history does not invoke a model or depend on provider trace retention. Actors opt in with `work: {}`; the [SDK guide](../../packages/aos/README.md) defines the concrete API and retention limits.

Managed state uses the persistent filesystem facilities described in [OS services](os-services.md). Temporary scratch space does not replace persistent state.

The top-level `@aos` package includes the actor framework and its state helpers. It provides defaults for durable state management so actors can persist managed state and restore it across lifecycle restarts. Actors using those helpers should not have to implement their own persistence and observation plumbing. The host still owns lifecycle execution; `_packages` owns package resolution and builds, not live actor state.

Changes to the public view automatically produce revisioned `state-changed` deltas. Open `_observe.state` on an exact registration before reading the initial `get-state` snapshot. Apply consecutive changes and resynchronize on a gap or `state.resync`. Activity, metrics, logs and traces use separate observation actions on the same actor. The [runtime observation contract](../plans/runtime-observation.md) and [SDK guide](../../packages/aos/README.md#observe-a-registration) describe delivery and recovery. The Rust helper keeps its public view in memory.

Persisted state and the exposed inspection view remain distinct. The framework can derive the view from managed state, while actors retain control over what they expose and can keep arbitrary private runtime resources such as sockets. Changes to the exposed view produce deltas; persistence must work even when no observer subscribes. Observation messages are not the persistence store, and emitting a delta does not by itself confirm a durable save.

The native backend uses normal filesystem operations on `/<host>/filesystem/_state`. Files retain their address/package-slot keys and versioned JSON format from the earlier storage backend. `ctx.update` serializes changes, checks the record version and content digest, saves, then updates the exposed view and publishes its delta. A failed save rejects without changing the managed view. Both hosts check cancellation before a checkpoint starts. Once admitted, the save returns its outcome so a concurrent cancellation cannot discard the committed version and desynchronize the next update. Persistence works without subscribers. Reusing the same address for the same package intentionally reuses its record; this is a storage identity choice, not authorization.

Managed records carry a state schema version. A mismatch requires an explicit actor migration function; otherwise startup fails. A migration is saved with the next successful update. Restart creates a new actor instance and observation revision sequence, so observers must acquire the replacement reference, open a fresh watch and query its current view. The browser worker test uses a host-owned IndexedDB dispatcher for these operations. Default persistence does not save arbitrary futures, sockets, mailbox contents or external process sessions and does not make messages and external effects transactional.

## Initial compiler and transition

Use the official JavaScript TypeScript 6 compiler for both type checking and JavaScript emission, initially pinned to `typescript@6.0.3`. Microsoft also publishes `@typescript/typescript6` as a compatibility package. This is a runtime compiler library dependency to bundle for the compiler service, not a requirement to run Node.js inside actors. A separate Oxc transpilation pipeline is not needed initially.

The compiler service uses a custom in-memory compiler host. `_packages` resolves and loads the package graph, matching standard library declarations and `@aos` declarations before checking. TypeScript's synchronous compiler callbacks read that prepared graph; the AOS-facing operation remains asynchronous. Private virtual filenames adapt package modules to the compiler API without becoming public filesystem descriptors. Type checking and execution must agree on resolved dependencies and platform exports.

Run compilation in a dedicated compiler actor or worker so compilation does not occupy the package registry's message handler. The browser backend uses a worker; the native backend uses the embedded JavaScript environment. Microsoft’s `@typescript/vfs` is a possible helper for the in-memory compiler host. The native implementation uses the pinned `v8` Rust crate (rusty_v8). The browser adapter places a worker inside an opaque-origin sandboxed iframe with a restrictive CSP. The same compiler-host script runs in V8 and a real Chromium worker. These are execution boundaries; the resource-isolation limits are recorded in the runtime guide.

Transition to the official TypeScript 7.x compiler when its WebAssembly support is ready for the AOS use case. Keep the AOS package/build interface independent of TypeScript's internal API so this replaces the compiler adapter rather than actor-facing package contracts. Readiness requires a supported WASM integration and validation of package imports, diagnostics, JavaScript/declaration emission and matching native/browser behavior. A TypeScript 7 release number alone does not establish browser readiness. TypeScript 7's compiler API differs from TypeScript 6's; this is an explicit migration, not a drop-in compiler-library update.

The [module editor prototype](../../runtime/typescript-editor/README.md) exercises the experimental 7.1 WASI distribution in the isolated browser worker. It checks package drafts against declarations and per-package exports from an immutable registry build. The native registry continues to publish with TypeScript 6. The browser scenario compares identical inputs against the native 7.1 compiler and compares fixture output with the native registry artifact.

## Authoring through the TypeScript editor

**Accepted December 23, 2026, partially implemented.** The target is that all package authoring goes through the [TypeScript editor actor](rust-lsp.md#typescript-module-editing), and only that actor may publish. An agent works on a draft in the editor and never sends source to `_packages`.

- **The registry accepts `packages.publish` from the host's editor actor only.** It checks the authenticated sender itself. A role is not enough, because administrators pass every permission check. `packages.publish` is not requestable, and `ctx.publish` and inline source from other actors are refused.
- **The editor publishes a draft revision.** The source that was checked is the source that is published.
- **A typecheck follows each structural edit.** The edit is accepted at once and the check runs in the background. A newer edit replaces a check that is still running. Every result names its draft revision.
- **A draft can be test compiled without publishing.** This saves no version.

Packages bundled with the host are outside this rule. The host loads them at startup without sending a message, and the editor itself starts that way.

The registry refuses new versions of bundled packages, which change only in the [repository that owns them](package-sharing.md#which-repository-owns-a-package). The editor opens them for reading. One accepted addition is not built yet: a tagged version you accept from a [git repository](package-sharing.md#installing-someone-elses-application) enters without the editor, because the registry reads that source itself.

**Chat can revise a published package today.** The [server editor](../../runtime/typescript-editor/README.md#server-revisions-in-chat) opens a private copy of one exact source version and accepts edits to its existing modules. Only the authenticated owner can use that draft. Each edit starts a TypeScript 6 check against the registry's source snapshot, including affected downstream packages. Publication installs the checked source and builds under a fresh, higher version. A concurrent change to the set of published sources requires a new check. The original source and running actors keep their existing versions.

The server checks separate editing and publication permissions on the editor. Both grants cover all editable package names. Only the host supplies `@aos`. The current editor supports exact text replacements. The [browser prototype](../../runtime/typescript-editor/README.md#browser-module-editor) separately provides structural edits using TypeScript 7.1.

The exclusive publication rule above is still pending. Actors with `packages.publish`, including Chat agents with `registry-publisher`, retain the inline publication path. New packages, starter drafts and changes to exports and dependencies still need an editor workflow.

Open points for review:

1. **What does the operator approve?** A permission on the editor limited to a package name could replace `registry-publisher` and narrow revision grants.
2. **Which compiler decides?** The server editor already uses the registry's own checks. How should the TypeScript 7.1 structural editor present differences from the registry's TypeScript 6 compiler?
3. **Are drafts kept?** Server drafts are in memory today and end when their owning actor exits.

## Publication and downstream builds

Publishing a new version starts a candidate build. `_packages` resolves its dependencies and builds the submitted TypeScript package, then determines which dependent packages would select that version under their dependency declarations and the resolver's rules. Rebuild the affected downstream graph, including transitive dependents whose build inputs change. The scope is the dependency graph managed by this AOS package manager.

A dependency pinned to an older version of the package being published does not adopt the candidate through that dependency. The same applies to a declaration that excludes the new version. A consumer may still be affected through another direct or transitive dependency. A downstream failure is relevant when that package would actually consume the candidate, directly or through another rebuilt package; the gate must validate that candidate graph rather than accidentally checking only the old dependencies.

**A minor version bump must not publish if it breaks an affected downstream package's build.** The candidate's own build and all required affected downstream builds must pass before that version becomes available through normal resolution. Failed or incomplete validation is not a successful publication. Report the affected packages and diagnostics; preserve the previously published versions and their usable resolution state. A publisher can revise the candidate or choose a different versioning approach, subject to the policies still to be defined below.

This rule is for publications on a host. [Packages that come with the host](#packages-that-come-with-the-host) follow another one.

This gate checks build compatibility within the managed graph. It does not prove behavioral compatibility, successful external effects or compatibility with consumers outside that graph. Successful publication makes a new build available without upgrading running actors.

### Packages that come with the host

At startup the host adds the package versions that its bundle brings and the registry does not have. **No package outside the bundle can refuse them.** The bundled packages must resolve and compile on their own. If they do not, the release is broken: the host adds none of them, says so on stderr and starts with the versions it has.

The registry then checks every retained version whose newest graph contains a new one. A version that no longer resolves or compiles stays in the registry and is held on the graph it had before the upgrade. This covers a range that now selects an incompatible version, and an exact pin beside a dependency that moved on.

- **A named request for a held version returns the build it had.** That includes a range that selects this version. The registry does not go down to an older version, or use a newer dependency that fails the check. The reply names the graph as always. This build needs neither the compiler nor the source.
- **Its existing build IDs work as before.** Whether an old build still runs on a newer host is decided by the [bridge version](#compatibility-between-aos-and-the-host).
- **The startup report and `packages list` name it with the reason,** until a newer version of the package works. `packages.list` has the reason in `source.held`.
- **It refuses nothing.** A publication on this host still must not break a version that works. One that is held is checked again when a publication or a bundle would change its graph, and is released if it passes.

A new package needs a graph that passes, so it cannot depend on a held version. The owner publishes a fixed version first.

A bundled version is held in the same way if it passes on its own but not with what this registry has, such as other source saved under the same version. It then uses the build from the bundle.

## Running actor versions

An actor stays pinned to the code and dependency versions it started with until it chooses to restart through a lifecycle event. Pinning covers the complete transitive dependency graph and its selected platform implementations, including modules first imported after a newer version is published. Publication and downstream rebuilds never replace modules inside a running actor.

**Current implementation.** The host carries out the restart. `_packages` supplies resolved code, and the `@aos` framework supplies managed-state persistence and restoration. An actor chooses `ctx.restart(buildId?)`, using an existing immutable build ID or its current build. The replacement artifact is selected before stopping the old instance; the host then invokes its stop hook, releases owned native processes, retires its registration and watches and starts the replacement at the same address. Messages received after stopping begins are rejected; pending external effects may remain uncertain. Startup failure leaves the actor unavailable, without automatic rollback or retry. Managed state restoration follows the schema-version rule above. General suspension, crash recovery and supervision remain separate contracts.

Under the [durable identity contract](routing-discovery.md#actor-and-resource-identities), the host separately verifies whether the requested build and execution settings are authorized for the existing `ActorId`. A permitted restart or update gets a new `ActorRef`. Only grants without an execution constraint can follow the identity. Loading managed state by package and address cannot restore permissions.

## Compatibility between `@aos` and the host

This section covers a package running on its local host. [Host protocol compatibility](routing-discovery.md#host-protocol-compatibility) separately covers the contracts that two hosts must share, including the behavior of foundational system actors across a connection.

**Prototype exception approved December 28, 2026.** The [runtime observation cutover](../plans/runtime-observation.md) advances the wire to `aos/0.4`, bridge to 2 and `@aos` to 2.0.0 together. Rebuild consumers from source. Reject incompatible saved builds before starting the actor. Preserve immutable artifacts and managed data. There is no compatibility layer across this break.

The earlier decision of December 26 to retain compatibility for saved builds applies to future updates outside this prototype exception. A saved build contains the exact framework source it was compiled with. The [bridge](../../runtime/js/actor.js) checks that source's bridge version before evaluating the actor entry. The previous native host ran the package scenarios for `@aos` 1.5.0, 1.8.0 and 1.9.0. That historical result does not imply support for them on bridge 2.

The following versioning policy remains a proposal for future releases.

| What changes | Its version | Who keeps older code working |
| --- | --- | --- |
| The API that actor authors use | `@aos`, by SemVer | `@aos`, within one major version. A saved build also keeps the `@aos` it was built with |
| The host interface beneath `@aos` | A version of its own | The host |
| Messages of system actors, which packages such as `@aos/process` send | The message name | The system actor |
| The IPP protocol beneath `@ipp/sdk` | An exact match with the IPP host | The client. It [runs every build](../../apps/ipp/web/renderer-sdk.mjs) with the SDK of its own renderer |

Proposed rules:

1. **The host interface gets its own version, and each `@aos` version states the one it needs.** Most `@aos` releases change only its own code and need no newer host.
2. **Adding an operation or an optional field raises the minor version.** Removing one or changing its meaning raises the major version.
3. **A host lists the major versions it serves.** The compatibility layer is an adapter in the bridge that turns an older major version into the current one. Dropping a major version is a decision of its own, and the host first names the saved builds that would stop working.
4. **The check comes before the actor runs.** The bridge refuses a build whose interface the host does not serve and names both versions. The registry makes the same check when it accepts a version. Native and browser hosts state their versions separately.
5. **System actors follow rule 2 for their messages.** A breaking change gets a new message name, and the old one stays while retained builds use it.

Other `@aos/…` packages have no access to the bridge. They send ordinary messages, so only rule 5 concerns them.

Applications should ask for a compatible range such as `^2.0.0`. A fresh host only has the framework it ships with. The lower bound should match the oldest version on which the package compiles and runs.

## Initial manifest

The following shape is supported. `manifestVersion` versions the manifest format; `version` versions the package source. A minimal package has a name, version, description and at least one export. Dependency declarations default to an empty map. Package source is supplied separately as module content; names such as `./reviewer.ts` identify members of that package, not files on the host.

```json
{
  "manifestVersion": 1,
  "name": "@demo/reviewer",
  "version": "1.2.0",
  "description": "Reviews projects through AOS actors.",
  "exports": {
    ".": "./reviewer.ts",
    "./transport": {
      "native": "./transport.native.ts",
      "browser": "./transport.browser.ts"
    }
  },
  "dependencies": {
    "@aos": "^2.0.0",
    "@demo/text": "^2.1.0"
  }
}
```

An export is either a module used on both platforms or a map selecting `native`, `browser` and optionally `default`. Select the exact platform first, then `default`; an unavailable export is an error. The same selection supplies types and runtime code. `@aos` is host-provided: the dependency constraint must match a system interface offered by the host, with matching declarations and bindings. It is not resolved from an external registry. The registry does not check the system interface yet, see [compatibility](#compatibility-between-aos-and-the-host).

This JSON Schema describes the manifest structure. `_packages` must additionally validate package names, parse versions and supported ranges, check that module members exist and normalize member identifiers within the package. String schemas alone do not perform these checks. The artifact format for compiled JavaScript and generated declarations is separate from the source manifest.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "AOS package manifest",
  "type": "object",
  "additionalProperties": false,
  "required": ["manifestVersion", "name", "version", "description", "exports"],
  "properties": {
    "manifestVersion": { "const": 1 },
    "name": { "$ref": "#/$defs/nonEmptyString" },
    "version": {
      "type": "string",
      "minLength": 1,
      "description": "An exact SemVer version, validated by the package service."
    },
    "description": { "$ref": "#/$defs/nonEmptyString" },
    "exports": {
      "type": "object",
      "minProperties": 1,
      "propertyNames": { "pattern": "^(\\.|\\./.+)$" },
      "additionalProperties": { "$ref": "#/$defs/export" }
    },
    "dependencies": {
      "type": "object",
      "default": {},
      "propertyNames": { "minLength": 1 },
      "additionalProperties": {
        "type": "string",
        "minLength": 1,
        "description": "An exact version, caret range or tilde range; validated by the resolver."
      }
    }
  },
  "$defs": {
    "nonEmptyString": { "type": "string", "minLength": 1 },
    "module": { "type": "string", "pattern": "^\\./.+$" },
    "export": {
      "oneOf": [
        { "$ref": "#/$defs/module" },
        {
          "type": "object",
          "minProperties": 1,
          "additionalProperties": false,
          "properties": {
            "native": { "$ref": "#/$defs/module" },
            "browser": { "$ref": "#/$defs/module" },
            "default": { "$ref": "#/$defs/module" }
          }
        }
      ]
    }
  }
}
```

## Resolution and immutable builds

Use SemVer versions with an initial range subset of exact versions, caret ranges and tilde ranges written with all three numeric components. Adopt the standard npm range meanings, including the narrower caret rules for `0.x`; no npm runtime or registry dependency follows from reusing that syntax. Prereleases require explicit opt-in under those range rules. For ordinary stable releases:

| Declaration | Allowed versions         |
| ----------- | ------------------------ |
| `2.1.0`     | Only `2.1.0`             |
| `~2.1.0`    | `>=2.1.0`, below `2.2.0` |
| `^2.1.0`    | `>=2.1.0`, below `3.0.0` |
| `^0.2.1`    | `>=0.2.1`, below `0.3.0` |

For a fresh resolution, select the highest published version satisfying each dependency declaration and resolve its dependencies recursively against one registry revision. Imports resolve relative to the importing package's dependency map, so separate dependencies can use different versions of the same library; no registry-wide single-version rule is imposed. Unsupported platform exports or unsatisfied dependencies produce a diagnostic with the dependency chain. `@aos` is constrained to the host-provided interface as described above.

Keep published source versions immutable. Store the exact resolved dependency graph, selected exports, source identity, compiler version/options and target platform in an immutable build record with its own build identifier. This preserves each dependency edge, rather than flattening several versions of a package into one name-to-version map. Execution takes a successful build record; it does not re-resolve ranges on every import. Missing pinned artifacts must fail explicitly rather than silently substituting newer code. An explicit build identifier reuses that graph; a fresh package/range request can select a newer successful graph.

The native registry keeps a private input index alongside its immutable builds. Each version request resolves the graph again and checks the availability of every source in the registry snapshot. Only a [held version](#packages-that-come-with-the-host) keeps the graph recorded for it. The lookup covers every dependency edge, the manifest and module hashes, the selected entry and platform, the native resolver revision and the compiler inputs. On a hit the registry returns the existing artifact without starting V8 or saving the catalog. A catalog without this index can still serve pins. Its first named request checks the program and indexes all exports with the same platform selections.

The registry snapshots TypeScript, its library declarations and the compiler bridge (including options) on first compiler use. Restart the host after changing those files. A new snapshot with different contents forces a fresh check on the next named request. Reading a pinned artifact requires neither the compiler nor the source repository.

For example, `@demo/reviewer@1.2.0` with `@demo/text: ^2.1.0` can have build A using text `2.1.0`. Publishing text `2.2.0` would produce candidate build B of the same reviewer source using text `2.2.0`. Build B has a distinct identifier. The minor-release gate must pass for reviewer and the other affected packages before the publication and their newly selected builds become available. A running reviewer on build A keeps build A; a later actor can select build B. The registry must keep artifacts needed by running builds, with broader retention policy still open.

Validate publication against a candidate registry revision. Rebuild packages whose selected graph changes, including transitive consumers; existing actor pins do not exempt their packages from checks for future consumers. Previously validated build graphs may be reused when all inputs are unchanged. Keep the previous published revision available until the required candidate builds pass. If concurrent publication changes the inputs, revalidate before promotion. This describes coherent local publication and does not introduce distributed consensus.

For an actor choosing to restart into updated code, the recommended flow is to resolve a specific replacement build before stopping the current instance, then start the next instance pinned to that build. A restart into the same build should also be possible. Automatic crash recovery should retain the original build unless an explicit upgrade was selected. The initial host implements this chosen restart. Only managed state is restored; pending work is not transferred.

## Initial publication policy and remaining work

The first service rejects dependency cycles and serializes candidate publication within one host. It checks every retained downstream source version whose newly resolved graph contains the candidate, on each available native/browser export, and promotes the candidate catalog only after all checks pass. A [bundle at startup](#packages-that-come-with-the-host) is promoted once its own packages pass. The same conservative gate applies to patch, minor and major publications. A major version outside a consumer's declared range does not affect that consumer. Failure preserves the previously published catalog. Published source versions and SHA-256 build artifacts are immutable; the catalog retains all versions/builds for now.

Stock package installation and offline application packaging check the full set of sources in one publication. Compilation runs off the async executor. A single worker owns one lazy V8 isolate for each batch, checks each distinct program once and discards the isolate when the batch completes or fails. Exports with identical program inputs share the check and retain their individual build identities. A change replaces the catalog as a whole when it completes. Reading uses the last complete catalog and never waits for a compilation: this covers the list, a pinned build, a browser launch, a layout restore and a named build that exists already. A publication or a build that has to be compiled waits for its turn, away from the async executor. The builds that a publication returns can be read as soon as it answers. Static imports are discovered with TypeScript's parser. Runtime imports use the pinned per-module import table, including declared package exports selected at build time. Unlisted modules fail rather than using network or filesystem fallback.

The remaining work includes catalog garbage collection and quotas, package removal, cross-host package transfer, a browser-host package service/storage adapter, richer range syntax, cycle policy beyond rejection, bounded build scheduling, and broader restart/work handoff. No registry replication, distributed consensus or automatic upgrades are implied. Build compatibility does not establish behavior or state migration compatibility.

## References

- [Microsoft's TypeScript 6 compatibility package](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6-0)
- [TypeScript compiler host API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API)
- [Microsoft's TypeScript VFS](https://www.typescriptlang.org/dev/typescript-vfs/)
- [Official TypeScript WASM implementation work](https://github.com/microsoft/TypeScript/pull/64174)
- [Semantic Versioning](https://semver.org/)
- [npm version range semantics](https://github.com/npm/node-semver#ranges)
