# Cross-host delegation and scoped approval

**Accepted direction, pending implementation.** [Hosts are the cross-host trust boundary](../architecture/authorization.md#cross-host-delegation). Each host represents its peers with [local gateway actors](../architecture/routing-discovery.md#local-gateway-actors). [Durable grants](../architecture/authorization.md#durable-grants) use local `ActorId` and `ResourceId` values. An optional `ActorRef` constrains a grant to one execution and makes it non-delegable. Throughout this plan A runs the assistant, B owns the project and C optionally runs an independent worker.

**Current baseline.** The [router](../../crates/aos-core/src/routing.rs) records peer mounts separately from local actors. Native and browser hosts authenticate connections and use destination-issued credentials. The [implemented delegation API](../../crates/aos-native/AUTHORIZATION.md#delegation) can record remote subjects and verify a peer’s registration via `registry.describe`. The [SDK](../../packages/aos/index.ts) currently takes an `ActorRef` as the recipient. The [core evaluator](../../crates/aos-core/src/authorization/delegation.rs) can delegate onward from eligible registration grants. The identity and constraint rules below require a new contract.

## First scenario

A mounts B as `/server`. B mounts A as `/browser`. Each mount has its own gateway. The labels below describe whom a gateway represents.

```text
Host A                                   Host B
reviewer
   │ read-lines on /server/projects/aos
   ▼
gateway for B ─── authenticated link ──► gateway for A
                                            │ read-lines on /local/projects/aos
                                            ▼
                                         project
```

On B the operator gives the gateway for A a read role on the project. On A the operator allows the assistant to use and locally delegate a subset on the project resource exposed by the gateway for B. The assistant grants `read-lines` to the reviewer’s `ActorId`. It can optionally limit that grant to the reviewer’s current execution. A different actor on A has no such grant.

| Operation | A checks locally before forwarding | B checks locally at acceptance |
| --- | --- | --- |
| Reviewer reads the project | Reviewer may read the project exposed by the gateway for B | Gateway for A may read the actual project |
| Another actor on A attempts the same read | Reject even if the connection has a cached credential | No request reaches B from an honest A |
| A requests a write outside its authority | Reject the attempted use | Reject even if a compromised A sent it with a plausible actor ID |
| A is compromised and sends an allowed read | A’s internal checks cannot be relied on | The read is within the gateway’s grant |

The last row determines the risk the operator must accept. A file name in a prompt cannot narrow a mount grant. Expose a smaller resource at B when less data should be available to A.

## Identity and grant lifecycle

Implement the [identity contract](../architecture/routing-discovery.md#actor-and-resource-identities) before relying on restart continuity. Use the same subject and resource model for local projects, mounted resources and approval grants.

1. **Create and resolve.** Allocate a fresh `ActorId` for each new logical actor. Record who may resume it and the approved build, configuration and isolation settings. A supervisor can request a restart. Changing what runs requires update authority. Return the `ActorId` and exact `ActorRef` separately on launch. Authenticate both from host state on use. A one-shot worker can use a fresh identity that the OS permanently retires on exit.
2. **Register the resource.** Resolve the provider’s stable resource key to a local `ResourceId`. Store scope and ancestry against resource IDs. Bind the current provider registration separately. Verify continuity and the action contract before making the route usable after a restart. A new project in the old directory needs a new identity.
3. **Issue and check.** Store the subject `ActorId`, role, resource scope, explicit delegation rights and optional `constraints.execution`. A derived grant also keeps its own ID, issuer identity, selected parent ID and action ceiling. Default to no onward delegation. Verify a supplied `ActorRef` belongs to the intended subject and is current when committing the grant. Reject an execution constraint combined with `delegable: true` at every issuance path. Recheck the constraint against the authenticated execution at each new use, including cache hits.
4. **Resume.** Exclude the old execution from new calls before binding a fresh reference. Rebuild effective permissions from current assignments, revocations and parent dependencies. Never reissue initial grants from a checkpoint. Preserve durable grant IDs so revocation after a restart still finds the original branch. Resolve the current local `_auth` endpoint when using a saved grant ID. Invalidate stale tokens, handles and pending prompts. A grant constrained to a previous execution stays unusable. Never strip its constraint or replace the reference during restoration.
5. **Retire or revoke.** Permanently retiring an identity ends its own access. Retain the parent records needed to enforce and revoke surviving grants it issued. Explicit revocation of a grant disables its entire delegated branch. A stop, crash or task result alone does neither for a resumable actor.

**Migration.** Keep legacy exact-registration grants under their original semantics until they expire, are revoked or are explicitly replaced. Never turn them into durable grants by dropping the registration ID. The current [browser store](../../apps/ipp/web/access-store.mjs) and [server restoration path](../../crates/aos-native/src/authorization/access/persistence.rs) match selected approved identities and effects. Verify ownership and scope before importing any saved assignment. An address or a matching package alone cannot establish continuity. Reject an unsupported grant format instead of silently omitting a constraint. The durable storage format, recovery ordering and update authorization policy remain implementation questions.

## Gateway implementation

1. **Bind the connection.** Trusted host setup authenticates the peer and resolves the enrolled peer and login or workspace to the gateway’s local `ActorId`. Bind the session to its current `ActorRef` and apply ordinary local grants. Reject packets that try to select a different gateway. Keep the connection, alias and peer identity mapping in transport and routing.
2. **Expose resources.** B’s registry checks the local gateway’s discovery rights before returning any descriptions. On A, the gateway for B uses the descriptions it may see to declare local resources and actions under its own namespace. Map each local `ResourceId` to the specific mount, enrolled peer context and exported resource identity. Resolve the live target registration separately. A’s registry filters the resulting view for each local caller. A description never creates an assignment.
3. **Resolve before authorization.** A’s router resolves `/server/projects/aos` to the gateway’s local project resource and the action declared for it. Pass only local identifiers to the [policy evaluator](../../crates/aos-core/src/authorization.rs). Keep the authorized target and action fixed through forwarding. Translate only protocol-owned routing fields. On B the gateway for A sends the operation to the project under its own local registration. Only the authenticated link can originate this inbound delivery. A local message to the gateway cannot impersonate the peer.
4. **Return results.** Keep the requesting actor and exact reply destination in trusted routing context. Correlate requests, subscriptions, cancellations and errors across the connection. Distinct callers sharing a gateway must never receive each other’s private replies. For a private stream returned by B, bind its local handle on A to the opener’s exact `ActorRef` and connection. Enforce that binding at resolution and transfer, including direct SDK calls. Keep upstream tickets inside trusted adapters. A restarted reviewer with the same grant may open a fresh stream. A correlated reply authorizes only the expected response. Label any reported remote origin separately from the local caller in audit records.
5. **Observe and disconnect.** For visible resources, provide an authorized registry subscription with an initial snapshot and a resumable cursor. Withdraw unavailable routes on disconnect. Refresh on reconnect and invalidate stale mappings before exposing a changed export. Reuse the local identities only after verifying the same peer, login or workspace and resource. Alias reuse proves nothing. Choose the registration lifetime, export refresh mechanism and wire version during implementation.

## Delegation protocol

The same local operation covers a local project and a mounted one. Resolve the name to a local resource first. Query the actor’s own delegable grants on that resource. Omit every execution-constrained grant. Recheck that the selected parent alone covers the full grant and is still delegable and unconstrained at commitment. Reject a constrained parent even if the caller submits its ID directly or requests a constrained child. A stale selection fails even if another grant would suffice. Grant discovery reserves nothing. Neither discovery nor local delegation needs to contact another host’s `_auth`.

A local grant on A never changes the gateway’s assignment on B. Each host publishes changes to its own authorized observers. Use snapshots and resumable subscriptions for those views. Enforce current policy locally without waiting for a notification from the other host. A stale view on A may result in a denial on B. Refresh that view without repeating an uncertain operation.

## How an assistant delegates project access to a subagent

The [executable assistant](../../crates/aos-native/tests/fixtures/delegating-assistant.ts) and [session test](../../scripts/js/agent.test.mjs) already exercise grant discovery, explicit parent choice and an exact reviewer on one host. The proposed SDK below changes the recipient to an `ActorId` and accepts an optional execution constraint. Today the [SDK](../../packages/aos/index.ts) selects an authorization endpoint using the address prefix. In this plan routing resolves the mount to a local gateway resource. The SDK asks A’s local `_auth` and receives a local parent grant. The gateway handles discovery of the backing export.

A mounts B as `/server` and runs the [session factory](../../packages/agent-runtime/factory.ts) locally. The assistant has both project and workspace access. It selects the project alone and stops on ambiguity. In this sketch the trusted factory returns the reviewer’s durable `actorId` and its current `ref`. The reviewer’s tools point to the same project mount.

```ts
const project = "/server/projects/aos";
const actions = ["stat", "glob", "grep", "read-lines"];
const grants = await ctx.auth.self.delegableGrants(project, { actions });

const [projectAccess, another] = grants.filter(
  ({ scope, resource }) =>
    scope.kind === "resource" && scope.id === resource.id && !scope.descendants,
);
if (!projectAccess) throw new Error("No delegable project grant");
if (another) throw new Error("Choose which project grant to delegate");

const reviewer = await ctx.call("/local/codex", "session.open");
if (!reviewer.actorId || !reviewer.ref?.id || !reviewer.ref.address)
  throw new Error("Missing reviewer identity or execution reference");
const reviewAccess = await ctx.auth
  .delegate({
    from: projectAccess,
    to: reviewer.actorId,
    actions,
    delegable: false,
  })
  .catch(async (error) => {
    await ctx.call(reviewer.ref, "session.close").catch(() => {});
    throw error;
  });

await ctx.call(reviewer.ref, "review", {
  prompt: "Review the project’s authorization code for missing access checks.",
});
```

This grant follows the reviewer across an authorized restart. The assistant must use a fresh reference for subsequent calls. For access limited to the current run, use this alternative when delegating. Choose one form. An additional constrained grant cannot narrow an independent durable grant. The SDK must reject a missing or malformed execution reference when the caller requests this restriction.

```ts
const reviewAccess = await ctx.auth.delegate({
  from: projectAccess,
  to: reviewer.actorId,
  actions,
  constraints: { execution: reviewer.ref },
  delegable: false,
});
```

If the reviewer restarts before commitment, the constrained request fails. If it restarts afterwards, the new execution cannot use that grant. The assistant can exit in either example without withdrawing the reviewer’s access. Explicitly revoking `projectAccess` on A disables `reviewAccess` even if the assistant retains an independent workspace grant. B still checks its local gateway’s rights. The [review reply](../../packages/agent-runtime/README.md#direct-agent-launch) acknowledges acceptance.

## Cross-host identity and eligibility

### A worker on C that outlives A

A local permission on A cannot let a worker on C call B directly. On B the gateway for A and the gateway for C are two ordinary local actors. B’s operator can grant the latter direct access or allow the former to delegate a subset.

1. B grants its gateway for A explicit permission to share specified project reads with its gateway for C. Permission to read alone is insufficient.
2. A checks its assistant’s local right to request the change. On B the router identifies the submitting gateway from the connection and resolves the intended recipient to B’s enrolled gateway for C. Reject unknown or ambiguous recipients. Never interpret a gateway address supplied in the request as proof of identity.
3. B calls the ordinary local delegation operation with the gateway for A as caller, one selected parent grant on the project and the local `ActorId` of the gateway for C as recipient. Recheck the parent, allowed recipient, action subset and scope. No remote actor or host identifier enters the policy call.
4. C grants the worker local access to the project exposed by its own gateway for B. If this step fails, the worker has no access. Revoke any unused grant on B explicitly. The worker now calls B directly using C’s link. B checks its gateway for C and the corresponding grant chain without contacting A.

| Event | Consequence |
| --- | --- |
| A disconnects or its assistant exits | The worker can continue through C’s gateway for B. B retains any parent dependencies needed for C. |
| A withdraws the assistant’s local rights | A stops new local uses through that grant. B’s local assignments are unaffected. |
| C resumes the same worker identity | An unconstrained grant on C continues. A grant limited to the old registration cannot be used. |
| C creates a different worker at the same address | The new `ActorId` has no access through the former worker’s grants. B’s gateway grant is unchanged. |
| B revokes the selected parent on its gateway for A | B denies new operations through the derived grant to its gateway for C. Independent grants still apply. |
| B revokes only the derived grant to its gateway for C | That path closes for C. A’s independent rights remain. |

## Enforcement on both hosts

**Outbound checks on A or C.** Check the local actor, gateway resource, action and applicable constraints even on a cache hit. Neither `peer.send` nor a generic message to the gateway may bypass resource checks. Cover direct SDK calls, discovery, wildcard sends, callbacks, streams, media, delegated approval and background sends. Filter each subscription update for the local subscriber. Restrict a wildcard to authorized exact targets or reject it.

**Inbound checks on B.** Bind each message to the authenticated, integrity-protected connection. Resolve the local gateway and exact target, then authorize the gateway at acceptance under B’s live policy. B retains its own delivery context. The provider continues to enforce its own resource constraints.

**Remove routing JWTs from gateway links.** Drop cross-host token acquisition, signed routing token envelopes, remote token caches, token refresh retries and peer token revocation snapshots from the gateway path. Keep [local authorization](../architecture/authorization.md#local-authorization-on-gateway-links), acceptance acknowledgments, scoped replies, cancellation and binary ticket checks. Return a policy denial to the caller without attempting remote token renewal.

**Revocation and cancellation.** Check local revocation before new sends and owner revocation before new acceptance. Local withdrawal cannot recall a message already sent. Preserve [accepted delivery and cancellation rules](../architecture/authorization.md#accepted-deliveries-and-cancellation) for work associated with grants known to that host. B cannot target queued or running work by a private grant on A. Use an explicitly authorized cancellation when needed.

**Transition.** Keep the existing remote-actor credential path distinct during migration. Require explicit grants for gateway actors. Never turn a collection of remote actor permissions into shared gateway access by default. Reject ambiguous credentials and unsupported peer semantics. The wire encoding, mixed-version negotiation and durable re-enrollment remain open.

## Optional cleanup

Applications can use [one child per job](../architecture.md#jobs-as-child-actors). A parent can observe a worker through the proposed [registry subscription](actor-lifetime.md). An end event concerns only that execution. A constrained grant is already unusable by its successor. A durable grant can still be intentional. Reclaim stale records by grant ID and exact reference. Never infer identity retirement or automatically revoke a durable grant from a delayed event. A parent can explicitly revoke a grant it controls. Authorization works with subscriptions disabled.

Retain the parent IDs and limits of surviving descendants. Reclaim unused records without changing policy dependencies. A lost connection leaves uncertain liveness. Neither silence nor task completion revokes a branch. Storage bounds and retention of unreachable records need explicit limits.

## Scoped approval protocol

**Design direction, pending implementation.** [Access Control](../architecture/authorization.md#scoped-authorizers) owns the request interface. Each authorization interface is a separate child actor. Access Control on A uses A’s `_auth` to evaluate its children’s approval grants for both routing and enforcement. The grants to B’s local gateway for A set the outer limit for effects on B.

**What changes from today.** The [browser operator panel](../../apps/ipp/ACCESS.md#authorization-routing) uses a private port to `/local/access`, which holds `auth.access.change`. Server actors use their host’s existing request API. The [delegation evaluator](../../crates/aos-core/src/authorization/delegation.rs) excludes `auth.*` actions. Generalize the current fixed operator approval hierarchy to support narrower grants through the ordinary delegation mechanism. Keep general policy administration and the existing operator channel private. Simply delegating `auth.access.change` would give an interface operations beyond the requested assignment.

1. **Delegate.** An operator on A grants Access Control authority to approve specified assignments within A’s authority. Access Control selects one delegable approval grant and derives a narrower grant for each child’s `ActorId`. It can constrain each approval grant to the child’s current `ActorRef` to prevent reuse or onward delegation. The parent bounds login, eligible recipients, resource, actions and resulting assignment options. Neither a use grant nor an approval grant can be delegated into the other kind.
2. **Request and observe.** Access Control identifies the requester from its authenticated delivery. It resolves the exact resource, actions, scope and consequences through local `_auth`. For a mounted resource, the local definitions come from the gateway’s view of the export. It records those facts under a request ID and revision, returns immediately and offers the requester a subscription. Bound pending work per actor and login. A pending request gives no access.
3. **Route.** Ask `_auth` which registered child and grant pairs can decide the whole request. One approval grant must independently cover every effect. Limit the lookup to the caller’s own delegated grants. Only eligible interfaces may receive the request. Access Control can publish pending offers to several interfaces while inviting just one to prompt. Preferences affect presentation within that set. A lookup reserves no authority. Recheck eligibility before disclosing details on a later read or reconnect.
4. **Decide.** Each child evaluates its own inputs and returns a decision for its offer. Keep the UI, prompt state and evidence inside the integration. A refusal is a denial. Unavailability closes that offer without settling the request. If no eligible interface is available, report unavailability and leave access unchanged.
5. **Arbitrate.** Access Control serializes replies for each pending revision. Match the authenticated sender to an outstanding offer and its selected grant. Require a live check on A for both approval and denial. For local approval, check the exact deciding execution, its grant and ancestors, the intended recipient `ActorId`, any required recipient `ActorRef`, the `ResourceId` and unchanged effects atomically with issuing the assignment and recording its [approval provenance](#finding-and-revoking-issued-grants). For a change on B, keep the request unsettled until B confirms the outcome. A stale or unauthorized reply cannot win. The first valid decision closes all offers. A denial ends the request. Invalidate old offers before changing the reviewed facts.
6. **Publish.** Notify the requester and remove the request from all pending views. Resume from a cursor or use a fresh snapshot after a gap. A lost reply calls for reading the result. Never replay a protected operation to discover what happened. Audit the requester, Access Control, deciding child, grant, revision, effects, outcome and any issued binding. A records the deciding child. B records its local gateway and distinguishes the authenticated connection from the child identity reported by A. Neither audit certifies human consent.

### Where approval takes effect

Keep Access Control, its request handler, GUI and Voice on A. The local handler can use the host’s authenticated delivery context to check the deciding child. A child ID in a payload or Access Control’s broader parent grant cannot substitute for the actual sender. This check stays on A.

| Requested result | What A does | What B does |
| --- | --- | --- |
| Allow A’s assistant to read a mounted project | Check the local authorizer and issue a use grant for the resource exposed by A’s gateway for B | Check B’s gateway for A when it reads the project. No approval request reaches B. |
| Approve a new assignment on B | Check the child and permission to submit this change through the gateway | Verify the distinct approval grant held by B’s gateway for A, the local recipient, target, effects and context when committing the assignment. |
| Give the worker host C direct access | Require explicit authority to request this delegation | Delegate between two local gateway actors under the [third-host protocol](#a-worker-on-c-that-outlives-a). C scopes the worker. |

The gateway translates resource and grant references into local identifiers before policy evaluation. B needs no Voice registration, approval transcript or Access Control deployment for these flows. A local denial must never trigger a request under a broader grant. If a submission to B has an uncertain outcome, reconcile it against B’s assignment state before reporting success, retrying or accepting a competing decision.

### Finding and revoking issued grants

[Separate revocation](../architecture/authorization.md#approval-provenance-and-revocation) is implemented for the [Web operator workflow](../../apps/ipp/ACCESS.md#stop-approvals-or-withdraw-access). The [browser](../../apps/ipp/web/access-policy.mjs) and [server](../../crates/aos-native/src/authorization/access/approvals.rs) enforce a fixed root and one approval grant per operator connection. Access Control filters the authorized snapshot locally and sends one reviewed issuance ID per withdrawal. Requests are immutable and pin a role revision. The saved policy scopes records to the operator profile. Apply these rules when extending the workflow to scoped children and gateways.

1. **Record the decision.** Commit the new use grant and its approval record together. Link the issued grant ID to the exact approval grant and its ancestor IDs, the deciding `ActorId` and `ActorRef`, request ID and revision, login or workspace, issuance time, recipient, `ResourceId`, approved actions and constraints. Derive these from the authenticated decision and validated effects. Keep approval IDs out of the use grant’s delegation parents and token revocation dependencies.
2. **Stop further approvals.** Revoke the chosen approval grant through normal grant revocation. Its delegated approval branch becomes ineligible immediately. Invalidate outstanding offers under that branch. Other eligible interfaces may still decide an unsettled request. Never revoke issued use grants as a side effect.
3. **Inspect issued grants.** Offer an authorized view filtered by the exact approval grant or its branch, with optional authorizer and issuance interval filters. Show the issued IDs, recipients, resources, effects, current status, delegated descendants and overlapping access. Keep the lookup independent of live authorizer registrations and bounded request history. Preserve it when restoring policy and when pruning retired approval records. An operator can inspect or withdraw grants without first disabling the authorizer.
4. **Withdraw selected access.** Review the matching grants and submit explicit IDs to the issuing host. Recheck revocation authority for each ID. Report which were revoked, already inactive or could not be revoked. Apply the action only to the reviewed IDs, even if a later approval matches the same filter. Publish current state through the existing observation path and retain the original issuance record separately from the withdrawal outcome.

For an assignment made on B, use the gateway’s local approval grant on B for this lookup. Correlate A’s decision with B’s result using the request and revision in the authenticated peer context. Only an authorized operation on B can withdraw that assignment. For local approval of access to a mounted resource, the issuing host is A.

## How an assistant requests access by voice

In this example A is the browser host. The assistant, Shell, Access Control and both authorizers run on A. The assistant owns a shelf and needs the attention dot when a review finishes. The [Shell](../../apps/ipp/web/shell.mjs) already checks shelf ownership. [Chat’s unread indicator](../../apps/ipp/chat/index.ts) uses the current manual approval route. The following TypeScript sketches show a proposed alternative. The approval grant kind, eligibility lookup, request fields, offer messages and subscription are illustrative extensions.

### Access Control delegates approval authority

The operator gives Access Control one delegable approval grant covering `shell.attention` and `shell.contribute` on this Shell for this assistant identity and login. Access Control’s approval grant has no execution constraint. It permits only use grants restricted to the assistant’s requesting execution. Trusted startup supplies `actorId` and `ref` for each child and the configured parent ID for this Shell owner. The new `kind` filter keeps approval parents distinct from ordinary use grants.

```ts
// Access Control, when starting its authorizers.
const parents = await ctx.auth.self.delegableGrants(shell, {
  kind: "approval",
  actions: ["shell.attention", "shell.contribute"],
});
const parent = parents.find((grant) => grant.id === shellApprovalId);
if (!parent) throw new Error("Missing Shell approval authority");

const voiceGrant = await ctx.auth.delegate({
  from: parent,
  to: voice.actorId,
  constraints: { execution: voice.ref },
  actions: ["shell.attention"],
  delegable: false,
});
const guiGrant = await ctx.auth.delegate({
  from: parent,
  to: gui.actorId,
  constraints: { execution: gui.ref },
  actions: ["shell.attention", "shell.contribute"],
  delegable: false,
});
```

Both children inherit the parent’s recipient and resource limits. Each approval grant is limited to one execution of its child and cannot be delegated. Approving a separate use grant is an exercise of approval authority. Voice cannot set the dot itself. Restarting Voice requires a fresh approval grant and a new offer.

### The assistant asks Access Control

```ts
// Assistant. The launcher supplies the Access Control endpoint.
const accessControl = ctx.options.access;
const { id } = await ctx.call(accessControl, "access.request", {
  resource: ctx.options.shellResource,
  actions: ["shell.attention"],
  purpose: "Let me show a dot when the review is ready.",
  presentation: { preferred: "voice" },
});
await ctx.call(accessControl, "access.subscribe", { id });
```

The assistant asks for itself. Its explanation and preference are untrusted hints. It cannot supply an approver, wording, identity or answer. Access Control obtains the recipient `ActorId` and exact `ActorRef` from the authenticated request. A subscription starts with a snapshot, so a fast decision is visible even if it preceded subscription.

### Access Control routes the request

Here `request.effects` contains the complete owner-resolved assignment, including the recipient `ActorId`, required execution constraint, login, Shell `ResourceId`, actions and assignment options. Access Control supplies its candidate registrations and grant references. A’s `_auth` returns only matching pairs. Access Control has no second list of allowed actions.

```ts
// Access Control, after recording the pending revision.
async function route(request) {
  const eligible = await ctx.auth.eligibleApprovers(request.effects, [
    { actor: voice.ref, grant: voiceGrant },
    { actor: gui.ref, grant: guiGrant },
  ]);
  const active = chooseAvailable(eligible, request.presentation);
  if (!active) return reportUnavailable(request);

  for (const candidate of eligible) {
    publishOffer(candidate.actor, {
      requestId: request.id,
      revision: request.revision,
      grant: candidate.grant,
      effects: request.effects,
      prompt: candidate === active,
    });
  }
}
```

`chooseAvailable` selects an available member of the returned list using presentation preferences. `publishOffer` records the offer and pushes it to that child’s authorized subscription. For this request both qualify. Voice prompts while GUI lists the pending request.

| Requested effects | Eligible interfaces with these two grants |
| --- | --- |
| `shell.attention` | Voice and GUI |
| `shell.attention` plus `shell.contribute` | GUI only, even if the app asks for voice |
| Read a private project | Neither. No project details reach either interface. |

Adding a child with a project approval grant would make it eligible through the same lookup. The routing logic stays the same.

### The voice authorizer evaluates confirmation

The child authenticates the configured `accessControl` endpoint and uses its own private connection to the trusted voice UI. The UI isolates capture and playback from conversation, drains pending audio, prevents microphone samples reaching the provider and signals a distinct confirmation mode. It speaks only the reviewed facts and opens a fresh response window after the prompt finishes.

> **Trusted UI** — Allow Assistant to show or clear a dot on its own shelves while this copy is running? It can do this repeatedly. Say “allow dot” or “deny”.
>
> **User** — Allow dot.

```ts
// Voice authorizer, on an authenticated offer from Access Control.
async function onOffer(offer) {
  if (!offer.prompt) return;
  const decision = await trustedVoice.confirm(offer.effects);
  await ctx.call(accessControl, "access.decide", {
    requestId: offer.requestId,
    revision: offer.revision,
    grant: offer.grant,
    decision, // "approve", "deny" or "unavailable"
  });
}
```

`trustedVoice.confirm` runs inside the voice integration. It verifies the UI, binds the response to this prompt, discards buffered input and releases confirmation mode on every exit. It keeps the conversation suspended until private capture has stopped. Silence, ambiguity, lost isolation or device failure yield `unavailable`. A conversational transcript, earlier “yes” or tool call cannot qualify. If another interface settles the request, Access Control withdraws the offer and Voice stops prompting. A late reply cannot change the outcome.

### The assistant observes the result

Access Control checks the reply against the outstanding offer. A’s `_auth` rechecks the voice grant and its parent when issuing the use grant to the assistant’s `ActorId` with its own `ActorRef` constraint. That grant cannot be delegated or used by a resumed assistant. Access Control publishes `approved` and closes the GUI entry. The assistant tracks the outcome separately from review completion and uses the ordinary [Shell helper](../../packages/ipp/shell.ts) when needed.

```ts
// Called when the review or its tracked permission state changes.
if (review.unread && access.status === "approved") {
  const shown = await setAttention(ctx, area.address, true);
  if (!shown) showUnreadInsideApp();
}
```

Shell still checks live access and shelf ownership. If approval is denied or unavailable, keep the indicator inside the app. A successful grant permits repeated dot changes. It never performs the operation itself.

### Withdrawing Voice approval authority or the dot grant

Suppose Access Control delegates approval grant `V7` to Voice. Voice approves request `R42`, revision `2`. A’s `_auth` issues use grant `U19` to the assistant for the dot and records `V7` as the approving grant. The assistant’s own execution constraint limits `U19`. Voice’s execution constraint applies only to `V7`.

If the operator revokes `V7`, Voice can no longer approve through it. The running assistant can still set the dot. To withdraw that permission too, the operator [looks up grants approved through `V7`](#finding-and-revoking-issued-grants), selects `U19` and revokes it. The next Shell call fails unless an independent grant permits it. Revoking `U19` alone would have left `V7` available for other requests.

### Questions for review

- **Trust and deployment.** A compromised child can approve any request within its grant without prompting. Which effects can an operator entrust to it given the device, recognizer, possible nearby speakers and risk of disclosing the prompt? A remote owner must be willing to entrust the peer with the full effects of its gateway’s approval grant and protect the path between hosts.
- **Recovery.** How should Access Control reconcile an interrupted response between owner-side issuance and recording the outcome? A missing reply alone cannot justify issuing another assignment.

### Verification before enabling scoped approval

Exercise the real assistant, Access Control, GUI and voice children, trusted UI, resource owner and Shell. Observe requester updates and an actual permitted or denied `shell.attention` operation. Check passive GUI display alongside the voice prompt, a winning denial, concurrent replies, changed effects, role expansion, stale offers after reconnect and the wrong login or host. Confirm at most one assignment, no persistence or onward delegation, no authority on another actor’s shelf and no project details reaching Voice.

Revoke the child or its parent after lookup and during a prompt. Try a replacement at the same address, a forged child ID, a child approving itself, two partial grants and a decision forwarded under the parent. Verify that none can authorize the request. Restart the assistant during review and reject issuance against its stale reference. After approval, restart it again and verify the dot requires fresh permission. Separately have the selected child approve an eligible request without prompting. The policy layer should accept that decision. Verify independently that the real voice integration withholds approval without fresh valid input.

Issue two use grants through the same authorizer. Revoke its approval parent while a third decision is pending. Require both issued grants to keep working and the pending decision to fail at commitment. Restart the authorizer, clear the pending view and look up both issued IDs through the revoked branch. Revoke one use grant and verify that the other survives. In a separate case, issue a delegable use grant, withdraw it while the authorizer is still eligible and verify that its delegated descendants lose access. Independent grants and the ability to approve new requests must survive.

Repeat with a durable use grant across host restart and a lost issuance reply. Verify the restored grant is discoverable without restoring the authorizer’s execution. Deny unauthorized lookup and withdrawal. Confirm that a grant issued after selection remains untouched. For an assignment on B, verify the operator can locate it through B’s gateway approval record and only an authorized revocation on B can withdraw it.

Exercise held keys, focus changes, stale audio, provider playback, silence, ambiguous speech, timeout and device loss. Verify that the provider receives no confirmation audio and that the decision contains no UI evidence. Measure playback and capture isolation on actual devices. A transcript fixture cannot establish acoustic safety. For a remote resource, distinguish a local approval within A’s existing rights from an explicit change on B. Test both with no Access Control on B. Verify that B rejects a change beyond its gateway’s delegated approval authority even when A reports a successful prompt.

## Additional constraints for review

An execution constraint needs no timer. Deadlines, use limits and operation-specific approval remain separate proposals. If the parent grant has a deadline, all descendants inherit that limit. For use limits, share the parent budget across descendants and consume it atomically at destination acceptance. Checks, token issuance and failed enqueue attempts cost nothing. For **Approve once**, have the resource owner prepare an immutable operation. For example, the package registry must bind approval to the actual source, including streamed content. A stream name alone cannot identify the reviewed bytes. Keep publication, launch and persistent grants separate.

## Validation strategy

**Baseline.** The [three-host scenario](../../crates/aos-native/src/authorization_scenario/delegation.rs) exercises the current actor-bound model. A worker can list, cannot open, reconnects without its delegator and loses access on parent revocation. The [browser scenario](../../scripts/js/token-auth.test.mjs) exercises a browser owner and native recipient. [Core tests](../../crates/aos-core/src/authorization/delegation.rs) cover fixed parents, independent grants, continuation and replacement. These tests do not establish durable identity, optional execution constraints or gateway authorization.

**Identity and grant scenarios.** Use actual launch, policy, storage and resource services. Run the allowed operation and its closest denial for each case.

- Give two reviewers equivalent project access, one durable and one execution-constrained. Restart the assistant. Both reviewers retain access. Resume each reviewer after a crash, an authorized update and a host restart. Only the durable grant permits fresh reads. Verify stale credentials, exact references and old stream handles fail.
- Try to claim an existing identity by address, checkpoint, cloned package or concurrent start. Verify that only the authorized execution can initiate calls. A supervisor allowed only to resume cannot change the approved code or isolation profile. Retire the identity and verify that neither resumption nor creating a new actor at the same address recovers its grants.
- Reject an unknown, mismatched or retired reference and race replacement against grant issuance. Reject `delegable: true` with a constraint for direct, delegated and approved assignments. Check that constrained grants remain usable within scope but are absent from parent discovery. Submit one directly as a parent and require rejection even with an overlapping eligible grant.
- Retire a delegator while a child still has access. Restart the policy host and verify the surviving branch remains revocable by its original parent ID. Revoke while the recipient is offline, then resume it. A checkpoint cannot undo revocation. An independent grant still works.
- Restart the project provider and verify existing grants against its original `ResourceId`. Substitute a different project at the same path or change the authorized effects. Reject silent inheritance or expansion. Repeat through a reauthenticated gateway, verifying the same enrolled peer and context before restoring access.

**Gateway scenarios.** Use real native processes and browser peers in both directions. Capture each host’s authorization decision and the actual service result.

- Verify that native and browser gateway links carry no routing JWTs, token acquisition or token revocation snapshots. Test a failed peer binding, altered traffic, disconnect before acknowledgment and revocation on B while A still has local permission. Never treat a missing JWT as permission to downgrade an existing connection.
- Trace a read from A to B. A’s evaluator sees the reviewer and a resource on the gateway for B. B’s evaluator sees the gateway for A and the real project. Neither lookup consults a peer table, remote registry or another `_auth`. Compare the same role and action on an ordinary local actor.
- Grant only one of two actors on A a local read. Verify denial for the other before sending, including with cached credentials, direct SDK calls, wildcard sends, new subscriptions and streams. A generic message to the gateway must not expose arbitrary forwarding.
- Limit the gateway’s visible exports on B and further restrict one caller on A. Verify both discovery filters. Change a target after discovery and reject a stale grant. Exercise two concurrent callers through one gateway and verify that replies, errors, cancellations and subscription updates reach only their intended recipients. Give both actors read and resolve rights. Copy a private stream reference between them and require denial on A before forwarding or transferring bytes.
- Attempt to select another gateway using a message field or trigger inbound delivery from a local application. Check that B enforces its own gateway’s actual scope regardless of the reported origin. Remount a different peer at the same alias, change login and replace a gateway. Check that no previous route, grant, reply or subscription transfers.
- Revoke a local reviewer grant on A. Separately revoke B’s grant to its gateway for A with A offline. Verify local denial in the first case and owner denial on reconnect in the second. Include independent grants, queued work, credentials cached before revocation and an accepted transfer.
- Deny delegation to the gateway for C when the gateway for A only has use rights. With explicit sharing permission, verify a direct read from C while A is offline, local revocation on C and revocation of B’s selected parent. Exercise two partial grants, a stale parent and a replacement worker.
- Confirm that no upgrade turns a remote actor grant into a gateway grant. Exercise [IPP restoration](../../scripts/js/ipp-app.test.mjs) alongside legacy registration grants, durable and execution-constrained grants and fresh peer enrollment.

Repeat with optional cleanup enabled. Drop, delay and duplicate notifications. Check that the authorization results are identical without cleanup, that reclaiming a retired intermediary preserves dependent grants and that a separately authorized revocation still cascades. Verify bounded storage during repeated creation and retirement.
