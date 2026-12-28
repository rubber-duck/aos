# Native authorization

[Architecture](../../docs/architecture/authorization.md) · [SDK](../../packages/aos/index.ts) · [Portable policy](../aos-core/src/authorization.rs) · [Integration scenario](src/authorization_scenario.rs)

Native and browser hosts share an in-memory scoped RBAC service and router-managed JWT token store, exposed as `/<host>/_auth` and through asynchronous `ctx.auth` primitives in `@aos`. Incoming actor message kinds become actions on that actor's resource. `discover` and `describe` control registry visibility. The host resource declares `actor.spawn`, `actor.restart`, `stream.transfer` and `peer.send`. Filesystem, process and package operations use their own incoming message actions.

## Actor code

An actor declares a type, registers instances, and checks the host-authenticated caller. Resource references are ordinary identifiers, not grants. The host qualifies declarations with the actor's identity; callers cannot supply another owner.

```ts
const boardType = await ctx.auth.resources.defineType({
  name: "board",
  version: "1.0.0",
  actions: ["read", "write"],
});
const board = await ctx.auth.resources.register({
  type: boardType,
  key: "project-board",
});

// Inside the message handler:
await ctx.auth.caller.require("write", board);
// Perform the operation only after the check succeeds.
```

`ctx.auth.self` exposes the same `check`, `can`, `require` and `roles` methods for the executing actor. Caller checks use the resolved context stored with the accepted delivery, not current role assignments or a mutable JavaScript message. The context covers resources owned by the receiving actor as they existed at acceptance; newly created resources require a new authorized operation. There is no incoming caller during startup. Querying another identity through `_auth` requires administration or ownership of the resource being queried.

For a fixed mapping, `await ctx.auth.guard("board.write", "write", board)` installs an additional host check on the actor's declared `board.write` message. Both the incoming message permission and the resource action must pass. Dynamic resource selection remains a handler check. Guards can only reference the declaring actor's resources and actions. Standard state and health messages remain protected too.

`defineType` publishes an immutable version. `resources.update({resource: board.id, version: "2.0.0", expectedVersion: "1.0.0"})` explicitly adopts another version of the same type. The caller must own the resource or administer policy. Resource parentage is fixed at registration; another actor cannot attach its own resource under a foreign scope to inherit access.

## Administration

An authorized administrator uses the same SDK to define and assign a role. Permissions use exact resource-type identifiers and action names. The role definition itself contains no actor list or assignment scope.

```ts
const reader = await ctx.auth.admin.publishRole({
  name: "project-reader",
  expectedRevision: 0,
  permissions: [{ resourceType: boardType.id, action: "read" }],
});
await ctx.auth.admin.activateRole({
  role: reader.id,
  revision: 1,
  expectedActiveRevision: null,
});
const binding = await ctx.auth.admin.assign({
  subject: readerActorId,
  expectedRevision: 1,
  role: reader.id,
  scope: { kind: "resource", id: board.id, descendants: false },
});
await ctx.auth.admin.revoke(binding.id);
```

A scope is one registered resource, optionally its registered descendants, or `{kind: "all"}`. Descendant scope follows resource parent links, not textual actor paths. One role can combine several providers' actions and be assigned at several scopes. There is no implicit grant from ownership, role name, package publication or possession of a resource reference.

Each binding carries a required `roleRevision`. Publishing revision 2 leaves the default unchanged. Activating it with `expectedActiveRevision: 1` selects it for new direct assignments. Existing grants stay pinned. Pass the reviewed `expectedRevision` to `assign`. A changed default fails the assignment. For a direct assignment deliberately taking the active revision without prior review, specify `useActiveRevision: true` instead. Supplying both options or neither fails. Publish explicit actions. The host’s built-in bootstrap administrator still uses a privileged wildcard.

- `ctx.auth.admin.migrate({ binding: id, expectedRevision: 1, revision: 2 })` changes the pin on that binding only. The new revision must fit its existing effective permissions, including its delegation ceiling and ancestors. A child can narrow independently of its siblings. A retired parent can narrow descendants without regaining direct access. Repeating the current pin fails without changing policy. An expansion requires a separate assignment. Check the returned binding and the migration event’s previous and new revisions.
- `ctx.auth.self.roles(board)` reports `effectiveActions` per assignment on that resource after applying its own pin, action ceiling and all ancestor limits. `ctx.auth.caller.roles(board)` reads the accepted delivery’s snapshot. An independent grant can still permit the same action.

Before disabling a revision, inspect its use across all scopes.

```ts
const impact = await ctx.auth.admin.previewInvalidation({
  role: reader.id,
  revision: 1,
});
// Present impact.affected and impact.clearsDefault to the administrator.
// On confirmation of this preview, submit only its role, revision and version.
await ctx.auth.admin.invalidateRevision(impact);
```

The preview includes direct assignments, retained ancestors and dependent children even when their own revision differs. Each row gives the binding ID, subject, scope, revision, parent ID, retirement status and whether a policy store manages it. The SDK reads all pages at one policy version. For `auth.roles.preview-invalidation`, start with `{role, revision}`, then send `offset: nextOffset` and `expectedPolicyVersion: policyVersion` until `nextOffset` is null. Send `{role, revision, expectedPolicyVersion}` to `auth.roles.invalidate`. A stale page or confirmation requires a fresh review, even if the count is unchanged.

Invalidation is permanent for this runtime. Inspect `invalidatedRevisions` in the role definition. Invalidating the default clears it. Select a valid default before issuing new assignments. An invalid pin anywhere in a delegation chain denies new use through that branch. The bootstrap role `$host::administrator` is exempt from invalidation. Other host roles follow the same checks as published roles.

These operations require administrator authority. They affect new authorization and preserve accepted deliveries. The policy tables and 256-event history live in memory. For [Web operator grants](../../apps/ipp/ACCESS.md), withdraw or replace access through Access Control. The runtime rejects direct revocation of a managed root, migration of a managed branch and invalidation of a revision with managed assignments. Revoking an ordinary delegated child remains possible. General policy persistence and automatic migration are pending. Upgrade communicating hosts together. A serialized binding without its required pin is rejected.

The equivalent messages on `_auth` are `auth.identity`, `auth.check`, `auth.roles`, `auth.types.define`, `auth.resources.register`, `auth.resources.update`, `auth.guard`, `auth.roles.publish`, `auth.roles.activate`, `auth.roles.migrate`, `auth.roles.preview-invalidation`, `auth.roles.invalidate`, `auth.roles.assign`, `auth.roles.revoke`, `auth.delegable-grants`, `auth.delegate`, `auth.revoke-delegation`, `auth.deliveries`, `auth.catalog` and `auth.tokens`. Replies use `auth.result`; failures use the standard error protocol. Administration messages emit policy activity through `_observe.activity` on `_auth`; the catalog includes all recorded mutations, including direct SDK changes. The catalog is administrator-only. Passing `{subject}` returns only that subject’s bindings, referenced roles and policy version, avoiding unrelated actor declarations and policy history in bounded control messages. The unfiltered catalog still has no pagination. `_auth` handlers use the administrative authority captured when their message was accepted; direct SDK administration is a new host operation authorized against current policy.

## Delegation

An administrator can pass `delegable: true` in `ctx.auth.admin.assign` or `auth.roles.assign`. This is opt-in per assignment. An actor asks for it with `delegable: true` and `sharing` in `auth.access.request`, and an operator’s approval cannot add it to a request without them. A caller also needs ordinary message permissions for `auth.delegable-grants`, `auth.delegate` and `auth.revoke-delegation` on the resource owner’s `_auth`. Granting those API actions alone gives no access to the project. Administration, host operations, process actions, package installation and privileged spawn are excluded from delegation.

See the [assistant and reviewer example](../../docs/plans/delegation.md#how-an-assistant-delegates-project-access-to-a-subagent). The SDK accepts an absolute actor address for its message resource or `{ issuer, resource }` for a specific registered resource. It pins the issuer to the authenticated reply’s `ActorRef`. Lookup returns the caller’s eligible bindings separately. An empty list means no match. A failed request raises an error. A filter selects parents covering every requested action. Specify `actions` again on `delegate` to restrict the child. Omitting `scope` keeps the parent’s scope for the chosen resource type. Supply `{ kind: "resource", id: from.resource.id, descendants: false }` to narrow a broader parent to this resource.

The owner checks the selected binding again at creation. Each child has a fixed action ceiling, one parent and an exact recipient. The child copies the selected parent’s `roleRevision`, also returned by discovery. Each use respects the child’s pin and every ancestor’s current pin. Derived grants default to no further delegation. Set `delegable: true` on the child explicitly to allow another hop. Every ancestor ID is a token revocation dependency. `await ctx.auth.revoke(child, "future")` withdraws a grant the caller issued. An administrator can call `ctx.auth.admin.revoke(parent.id)` on the owning host. Both operations support queued and running cancellation. Independent grants still apply. The administrator’s bounded catalog history includes the original binding in each `role.delegate` event’s `issued` field. Revocation events identify the withdrawn branch by ID.

Across hosts, the assistant and worker need their own routing permissions including `peer.send`. For a remote worker the resource owner needs a direct authenticated link to its host. The owner’s `_auth` must be allowed to send `registry.describe` to that registry and have `describe` on the worker. Verification happens once at creation. Subsequent use and credential renewal depend only on the worker and resource host. The owner keeps retired ancestors while live descendants need them. Remote disconnection leaves grants intact. An unused remote leaf occupies assignment capacity until explicit revocation or owner shutdown. General registry lifetime subscriptions remain a separate proposal.

## Delivery lifetime and cancellation

`await ctx.auth.admin.revoke(binding.id, mode)` accepts `"future"` (default), `"queued"` or `"running"`. The latter also drops queued work. The result reports `dropped` and `cancellationRequested` counts. The matching `auth.roles.revoke` payload is `{binding, mode, reason?}`. The reason and timestamp are stored in the shared token revocation record. Invalid modes fail before policy changes. Explicit cancellation targets accepted contexts containing that assignment, including contexts also backed by other assignments. Role revision changes affect new acceptance; they do not retroactively replace accepted contexts.

`await ctx.auth.deliveries()` returns this actor's outstanding deliveries and bounded recent terminal summaries; administrators can pass `true` for all actors. The corresponding message is `auth.deliveries` with `{all: true}` for administrators. Summaries include sender, recipient, message ID/type, acceptance policy version and status without message bodies. Queued deliveries are removed; running ones remain `cancellation-requested` until their handler references are released. Pending request helpers receive a host cancellation error; it does not imply that earlier effects were rolled back.

Native inboxes return a `Delivery` lease. Clones retain responsibility and the last drop records completion; handler errors record failure. Use `delivery.cancelled().await` or `delivery.run(future).await` to cooperate with running cancellation. Rust code must retain a lease when starting background work rather than retaining only an envelope. Direct OS effects already underway may still finish when an asynchronous future is cancelled.

JavaScript handlers can use `await ctx.cancellation.wait()` and `await ctx.cancellation.requested()`. Host operations through cancelled contexts fail; already accepted downstream messages have independent lifetimes. `ctx.retain()` and matching `ctx.release()` calls extend responsibility beyond the handler's return. Releasing without a matching retain fails; the bridge independently acknowledges handler completion. Pending SDK operations also retain delivery references until they settle. Cancellation does not kill a shared actor or guarantee interruption of arbitrary synchronous code.

Outstanding queued and processing work shares the inbox capacity, with a host-wide limit of 16,384 deliveries. Terminal history retains 256 summaries. Messages, authority and statuses are in memory: there is no automatic retry, durable mailbox or host-crash recovery guarantee.

## Launch and enforcement

The native launcher registers trusted infrastructure with revocable administrator bindings. Existing demos deliberately use this trusted configuration. An administrator can send `packages.spawn` with `authority: "scoped"` to start a JavaScript actor with no external grants; the reply includes its actor identity and authorization resource. Omitting `authority` preserves the existing trusted demonstration launch. SDK child spawning currently requires administrator authority; narrower delegation is not implemented.

An administrator may include `grants: [{role, expectedRevision, scope}]` in `packages.spawn`. Every initial grant requires a reviewed revision on both native and browser hosts, including through `ctx.spawnScoped`. A browser factory passes `profiles: []`. Browser hosts reject native process profiles and return the new child’s `ActorRef` on a successful scoped launch. The host assigns these existing roles to the new identity before executing startup code, so a scoped Codex actor can start its process without temporary administrator access. A missing or stale revision, unknown role or invalid scope fails launch. A failed launch removes its new registration and partial assignments. A restart continues current bindings instead of replaying initial grants.

The process service and Rust/Python/TypeScript project factories explicitly grant an authenticated opener access to the instance they create. These are ordinary role bindings scoped to that instance, including its declared incoming messages and discovery/description; they grant neither policy administration nor sibling access. The SDK's `grantActorAccess(ctx, address, subject)` helper implements this for trusted JavaScript factories through the administration API. Opening a project delegates its advertised operations; its configured filesystem mount remains the provider's access boundary. Revoking factory access alone does not revoke already-created instance bindings. Instance bindings remain independently revocable.

Routing checks each destination independently, including glob recipients. A denied recipient does not prevent delivery to allowed recipients; the send reports partial failure. The host stores resolved authorization with each accepted delivery. Handler entry checks delivery cancellation without resolving roles again, including callbacks queued inside JavaScript. Registry listing filters by `discover`; describing an actor additionally needs `describe`. Code expecting a denied call must handle rejection, not infer successful completion from send acceptance.

Grant each `_observe.*` action on the exact source. State also requires `get-state`. Both runtimes check live authority before publication. A callback is bound to the authenticated observer, source, opening request, signal and watch ID. Only a runtime can issue the reserved `_observation` message. Its nested content confers no command rights. A caller may always release its own watch with `_unobserve`. Ordinary peer checks apply to opening remote watches. The original link, observer, source and grants bound their lifetime.

Managed state uses an internal native dispatcher and an actor-derived storage key. A scoped actor can checkpoint itself without acquiring general access to the backing filesystem. Direct host stream methods require `stream.transfer` as well as the relevant stream/producer operations. Upload consumption checks its owner. `resolve` issues a random, expiring, single-use transport ticket bound to the requester, stream and producing operation. Strict transport requires this ticket and rechecks policy during transfers. Stream references remain `{name}`; tickets appear only in adapter resolution and transport handshakes.

`Host::new` requires explicit remote assignments and stream tickets. `Host::new_trusted` is an explicit compatibility configuration for the existing demonstrations: connected peer identities receive a bootstrap binding once, and old ticketless binary clients remain accepted. Revoking a remote bootstrap binding does not regrant it on the next message. Token-capable peers exchange key proofs bound to fresh connection challenges and pin runtime instances to their keys. Newly seen peers still need trusted enrollment, and each connected host is responsible for authenticating its own actors. These demo links are not encrypted. Do not expose demonstration endpoints as an untrusted network service.

A chosen actor restart moves only eligible direct assignments to its replacement. A derived grant stays bound to the original registration. It never restores revoked bindings. Resource declarations and external callers' grants to the old provider instance do not automatically follow: rediscover and configure the new instance. Restart-stable provider identity remains unresolved. Native Rust services, arbitrary process execution and browser embedding require their own isolation; an allowed shell/process profile is powerful OS access, not a filesystem sandbox.

Built-in filesystem grants currently protect a mount actor's operations, not individual file paths. A process factory's `process.open` grant covers its configured profiles. Custom per-file or per-profile resource policies need explicit provider declarations and checks; naming a resource does not install them automatically. Codex and language actors execute downstream operations under their own configured service identities. Granting access to one of their commands delegates that command's effects; automatic propagation of a caller's narrower authority is not implemented.

## Validation

`npm run test:authorization` runs a real embedded V8 actor against `_auth`, filesystem, observation and stream services, then starts a second native host process. It exercises action/resource ownership, default denial, scoped access, forged caller data, blocked self-administration, independent observer permissions, pinned revisions, narrowing and invalidation, revocation, preserved accepted contexts, queued cancellation, running cancellation, completion tracking, discovery filtering, private-state/process denial and protected byte transfers. Core tests add resource ancestry, immutable versions, conflicting updates and grant continuation. The regular validation gate includes this scenario and the existing native, Codex, language and browser regressions.

`node --test scripts/js/role-review.test.mjs` verifies scoped Codex sessions with the same tools and different role assignments, using a scripted app-server and real filesystem, process, registry and TypeScript actors. It asserts actual denied calls, filtered discovery, startup grants and project-child access. For a small subscription-backed experiment, run `cargo build -p aos-native --locked` then `node scripts/role-review.mjs work/role-review`. The two live sessions share a prompt, source fixture, tool definitions and general instructions; only their role assignments differ. Reports retain authorization evidence, tool traces, model usage and review output. This measures whether an agent chooses to use available services as well as whether policy permits them; availability alone does not prove use.

## JWT transport and browser validation

The router obtains recipient-issued access tokens without involving actor code. Local records share decoded claims; remote control frames carry signed tokens. `ctx.auth.admin.tokens({token?, offset?, limit?})` and `auth.tokens` are administrator-only and return paged token metadata and shared revocation records, never signed credentials. The default page has 32 entries, capped at 64, and includes `nextOffset`; `{token}` selects one token ID. Delivery summaries include their token ID. The [architecture](../../docs/architecture/authorization.md#token-store-lifecycle) specifies expiry, cache bounds, freshness, restart and trust behavior.

`node --test scripts/js/token-auth.test.mjs` runs the same permission and future/queued/running revocation scenarios in both directions between a real native host and Chromium WASM host. The receiving actor reads its accepted context after a future-only revocation; queued work is removed when requested; running cancellation reaches the SDK and blocks subsequent protected operations. `npm run test:browser` includes this scenario.
