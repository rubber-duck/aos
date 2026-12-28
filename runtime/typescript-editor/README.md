# TypeScript package draft editor

## Server revisions in Chat

Chat agents discover [the native editor](../../crates/aos-native/src/app_editor.rs) at `/local/typescript`. Use `aos_describe` for schemas and permissions and `aos_send` for commands. Select an exact version from `packages.list` on `/local/_packages`. The `typescript-editor` role permits reading and checking private copies of published packages except the host's `@aos`. Other packages that come with AOS, such as `@ipp`, open with a `readOnly` reason. They change only in the [repository that owns them](../../docs/architecture/package-sharing.md#which-repository-owns-a-package), so publish a copy under a name of your own to change one.

Send `typescript.draft` with these payloads. Substitute the returned draft ID and current revision.

```json
[
  { "op": "open", "name": "@demo/parser", "version": "1.0.0", "nextVersion": "1.0.1" },
  { "op": "read", "draft": "D", "module": "./index.ts" },
  { "op": "edit", "draft": "D", "revision": 0, "changes": [{ "module": "./index.ts", "find": "strict = false", "replace": "strict = true" }] },
  { "op": "check", "draft": "D", "revision": 1 }
]
```

- Opening the same version pair resumes the caller's draft and lists its modules. One actor can keep one draft of up to 2 MiB. Read replies hold up to 4096 UTF-8 bytes. Pass a non-null `nextOffset` as `offset` to continue.
- Each `find` must match exactly once in its module. Up to 32 changes apply in order as one revision. The name, exports, dependency ranges and module set stay fixed.
- An edit immediately starts a background check. An explicit `check` waits up to six seconds to fit the ten-second request deadline. Repeat it only while the result is `checking`. A `failed` result includes a diagnostic. A newer edit supersedes any earlier check.
- After `checked`, the owner needs both `typescript-editor` and `typescript-publisher` to send `typescript.publish` with `{"draft":"D","revision":1}`. An optional `note` goes into the commit if the package is [kept in git](../../docs/architecture/package-sharing.md#what-is-built). The [registry](../../docs/architecture/packages.md#publication-and-downstream-builds) installs exactly the checked source and builds. If another source version was published in the meantime, check again. If the destination was taken, open a fresh draft with a different version.
- Publication closes the draft. To discard one, send `typescript.draft` with `{"op":"close","draft":"D","revision":1}`. Drafts disappear when the owning actor exits.

## Browser module editor

The version 2 editor runs TypeScript 7.1 in the [AOS isolated browser worker](../browser/actor.mjs). Agents address modules, declarations, or expressions in a shared writable package draft. The browser host enforces actor permissions on each operation. Its trusted mount code provides the package build, root module sources and compiler assets.

Run `npm ci` at the repository root and `npm run build:tsgo-editor`. This prepares the worker bundle, TypeScript libraries and WASI binary in `work/browser/tsgo/`. Serve those assets alongside the browser runtime. The workspace pins the native API and WASI artifact to `7.1.0-dev.20261126.1`. The host supplies the bytes to the isolated worker at startup.

```js
import { mountTypeScriptEditor } from "./runtime/browser/typescript-editor.mjs";

const build = await host.getBuild("@demo/parser", "^1.0.0");
const editor = await mountTypeScriptEditor(host, {
  address: "/web/editor",
  build,
  modules: {
    "parser.ts": "export interface Options { strict?: boolean }",
    "main.ts": 'import type { Options } from "./parser"; export const options: Options = {};',
  },
});
await host.call(editor.actor.address, "project.open", { project: "@demo/parser" });
await host.call(editor.actor.address, "outline", { module: "parser.ts", as: "$parser" });
const preview = await host.call(editor.actor.address, "preview-edit", {
  edits: [
    { op: "edit-declaration", module: "$parser", symbol: "Options.strict", action: "replace", code: "strict: boolean" },
    { op: "edit-declaration", module: "main.ts", symbol: "options", action: "replace", code: "export const options: Options = { strict: true };" },
  ],
});
if (preview.edit) await host.call(editor.actor.address, "apply-edit", { edit: preview.edit });
```

Supply the complete editable root package as a map of AOS `.ts` member names to source strings. The build supplies dependency declarations and the selected exports for the browser target. New relative imports resolve inside their owning package. Bare imports use the pinned package graph. `create-module` accepts a new member name directly. Each mount serves one draft and each authenticated caller opens an independent session. Other writers' accepted changes become visible on their next call. Closing a session releases its aliases and handles. Stopping the mount releases the in-memory draft. Publishing edited source is a separate operation.

Use `list-modules`, `read-module`, and `outline` for discovery. When the owning module is unknown, `find-symbol` searches qualified declaration names across the draft and returns handles. An exports outline follows re-exports to their declarations. `inspect-symbol` accepts a qualified symbol or returned handle, plus an optional exact expression in `use`. Repeated expressions and overloaded declarations return candidates. Select a candidate by handle or an expression by one-based occurrence. Inspection reports the inferred type, contextual type and resolved overload when available. `find-definition`, `find-references` and `find-calls` return module-based locations.

Use `edit-declaration` to add, replace or remove declarations and members, `replace-function` or `replace-expression` for targeted replacements, and `ensure-import` for named value or type imports. A returned local binding reflects an existing import or a name chosen to avoid a collision. A declaration edit can include imports in the same preview. `preview-edit` also accepts a `replace-module` step for a complete module rewrite. It checks the ordered edits together against every root draft module and the pinned declarations. It returns bounded change excerpts and new diagnostics grouped by module with enclosing symbols. A passing preview is private to its caller. Applying a ticket checks its draft revision, and a conflicting apply returns `stale`. The current revision covers the whole draft. `diagnostics` and `emit-module` inspect the applied draft. List responses support `limit` and `offset`.

The Codex and Claude language binding accepts the editor address in its existing `languages` configuration, for example `{language:"typescript",factory:"/web/editor",project:"@demo/parser"}`. Use the browser mount alias visible to that caller. Grant the caller discovery, description and the individual editor messages it needs. Read-only bindings expose navigation and inspection. Large replies use the configured native stream service and require the editor's corresponding peer and upload permissions.

The [AOS TypeScript editing skill](../../.agents/skills/aos-typescript-editor/SKILL.md) covers module aliases, selecting declarations and expressions, and applying a checked group of edits. In AOS Codex sessions with isolated skill discovery, the caller can supply its text alongside the editing request.

The maintained scenario publishes a package and a conditional dependency in a real native registry, loads the pinned graph in the browser, and compares worker results to the native tsgo API. It also checks the fixture's JavaScript and declarations against the shipping TypeScript 6 registry output. Run `npm run test:browser` for the full browser gate. This prototype covers AOS package drafts. Native repository configuration and raw LSP sessions remain available through the [native language package](../../packages/typescript/README.md).
