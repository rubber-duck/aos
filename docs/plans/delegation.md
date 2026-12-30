# Cross-host delegation and scoped approval

**Accepted direction, pending implementation.** [Hosts are the cross-host trust boundary](../architecture/authorization.md#cross-host-delegation). Each host represents its peers with [local gateway actors](../architecture/routing-discovery.md#local-gateway-actors). [Durable grants](../architecture/authorization.md#durable-grants) use local `ActorId` and `ResourceId` values. An optional `ActorRef` constrains a grant to one execution and makes it non-delegable. An optional [deadline](#limiting-access-in-time) limits new use. [Named resource groups](#copying-two-files-across-hosts) let both hosts check every resource in a message. In the cross-host examples A runs the assistant, B owns the project and C optionally runs an independent worker.

**Current baseline.** The [router](../../crates/aos-core/src/routing.rs) records peer mounts separately from local actors. Native and browser hosts authenticate connections and use destination-issued credentials. The [implemented delegation API](../../crates/aos-native/AUTHORIZATION.md#delegation) can record remote subjects and verify a peer’s registration via `registry.describe`. The [SDK](../../packages/aos/index.ts) currently takes an `ActorRef` as the recipient. The [core evaluator](../../crates/aos-core/src/authorization/delegation.rs) can delegate onward from eligible registration grants and checks [pinned revisions](#pinned-role-revisions) through the entire branch. The identity and constraint rules below require a new contract.

## Implementation order

Start in the shared evaluator with pinned assignments, delegation ancestry and safe revision changes under today’s registration identities. Then establish durable identities, shared containment checks, trusted time and recovery. Implement [authenticated message references](../architecture.md#authenticated-message-references) before using forwarded instructions to check operator mandates or committing authorizer decisions. Exercise authenticated requests and decisions locally with a GUI or CLI authorizer before relying on new integrations. For federation, verify protected links and isolated tab gateways on one server and one browser before expanding to named groups across mounts, persistent enrollment and third-host delegation. Keep the existing transport until the replacement passes the same protected-operation checks.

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
3. **Issue and check.** Store the subject `ActorId`, role ID and exact revision, resource scope and explicit delegation rights. Store `constraints.execution` and `constraints.notAfter` when supplied. A derived grant also keeps its own ID, issuer identity, selected parent ID and action ceiling. Record limits on onward recipients and assignment options. Default to no onward delegation. Verify a supplied `ActorRef` belongs to the intended subject and is current when committing the grant. Reject an execution constraint combined with `delegable: true` at every issuance path. Recheck the constraint against the authenticated execution at each new use, including cache hits.
4. **Resume.** Exclude the old execution from new calls before binding a fresh reference. Rebuild effective permissions from stored pins, current revision validity, deadlines, revocations and parent dependencies. Never reissue initial grants from a checkpoint. Preserve durable grant IDs so revocation after a restart still finds the original branch. Resolve the current local `_auth` endpoint when using a saved grant ID. Invalidate stale tokens, handles and pending prompts. A grant constrained to a previous execution stays unusable. Never strip its constraint or replace the reference during restoration.
5. **Retire or revoke.** Permanently retiring an identity ends its own access. Retain the parent records needed to enforce and revoke surviving grants it issued. Explicit revocation of a grant disables its entire delegated branch. A stop, crash or task result alone does neither for a resumable actor.

**Migration.** Keep legacy exact-registration grants under their original semantics until they expire, are revoked or are explicitly replaced. Never turn them into durable grants by dropping the registration ID. The current [browser store](../../apps/ipp/web/access-store.mjs) and [server restoration path](../../crates/aos-native/src/authorization/access/persistence.rs) match selected approved identities and effects. Verify ownership, scope and the original revision before importing a saved assignment. If the reviewed effects cannot be established, require reacquisition. An address or a matching package alone cannot establish continuity. Reject an unsupported grant format instead of silently omitting a constraint. The durable storage format, recovery ordering and update authorization policy remain implementation questions.

### Host, user and session scenarios

Exercise the [session proposal](../architecture/host-sessions.md) through the host, authorization service, real app launches and two independently authenticated clients. Use controlled credentials and synthetic resources. Start with one local user, then add a second without changing how providers identify resources.

1. **Boot without a login.** Start two hosts on the same device with separate stores. Verify distinct identities. Reconnect a known peer under an effective connection grant. Deny project reads, policy edits and a new connection after Forget. A host without trusted identity or policy state must withhold prior authority.
2. **Open two sessions.** Sign Alice in on a laptop and phone. Attach two browser tabs to one login. Grant different apps different actions. Reject an app that names Alice in its payload, tries to reuse another tab's gateway or attempts onward delegation from an execution-constrained grant.
3. **Switch users.** Run an independent agent and a login-bound app. Lock and unlock the laptop, then end its login while a review is open. Deny a late approval, close the attached views and verify the phone and agent keep their own access. Sign Bob in on the laptop. Deny access to Alice's history, pending requests and agent until explicitly shared. Repeat after a session crash.
4. **Review remotely.** Show requests from two hosts in one inbox. Vary verification age independently of token renewal and grant expiry. Reject a decision sent to the wrong host, a changed request and a click when the issuer requires its own passkey. Disconnect before remote sign-out completes and distinguish local credential removal from confirmed remote invalidation.
5. **Restart and revoke.** Revoke access to one resource while its client is offline. Restart the host, reconnect and verify only eligible durable grants return. Reject old session credentials, references and prompts. Check that removing an independent task grant affects that task even if the initiating user remains signed in.

### Limiting access in time

Apply the [grant deadline](../architecture/authorization.md#grant-deadlines) as an absolute instant on the issuing host. When no deadline is needed, leave `notAfter` unset. An execution constraint needs no timer. Persist deadlines and check them at every new authorization, even on a cache hit. Do not issue a credential usable past the effective deadline of the authority it represents. Reevaluate independent grants separately.

For example, all times below are UTC on the same day. A release operator can approve requests until 16:00. Its approval grant permits use grants ending no later than 18:00.

| Event | Result |
| --- | --- |
| 15:50 · Approve an assistant’s release access until 17:00 with explicit delegation | The assistant receives a new use grant with `notAfter` set to 17:00. A request lasting until 19:00 would exceed the assignment limit. |
| 15:55 · Delegate a subset to a worker without specifying a deadline | The worker inherits 17:00. It can receive an earlier limit. An explicit 17:30 deadline fails. |
| 16:00 · Submit a pending approval from the same operator | The approval grant has expired. The assistant and worker retain their existing rights. |
| 17:00 · Reuse the worker’s cached credential | Deny new use through that branch, including after a host restart. Previously accepted work follows the normal cancellation contract. |

Check approval limits at review and commitment. Bind the exact use deadline to the reviewed revision. An extension requires a new grant. A deadline alone permits repeated operations until it expires. For a temporary administrative assignment, also bound the grants it can create if those must end with it. Record observed expirations durably. Move the test clock backward after expiry, restart, and try the same branch again. Deny it and verify an independent unrestricted grant still works. Repeat during loss of reliable issuer time.

### Administrative roles and actor updates

Today the [policy dispatcher](../../crates/aos-core/src/auth_api.rs) accepts one administrator decision for several operations. Replace the broad check on each [administrative operation](../architecture/authorization.md#administrative-permissions) with an action check on its target. Apply the same checks to native and browser APIs, including direct host operations. Publish a pinned `Administrator` role listing each administrative action explicitly. Replace the [current bootstrap wildcard](../../crates/aos-core/src/authorization.rs) with an enumerated revision for this model. Bootstrap and lost-access recovery use a [local OS-authenticated operation](../architecture/authorization.md#administration-and-recovery) available from a headless console. Verify it creates an audited grant. No role, gateway or approval message can invoke that recovery operation.

Configure a trusted operator channel on each host. On Production accept the OS console or an administrative passkey for policy changes. A password-only session can review project reads but cannot delegate pairing authority. Represent a scoped operator by a local actor authenticated by that channel. When the Administrator applies an edit, include `{ cause: operatorInstruction }`. Check the exact instruction, authenticated sender, receiving Administrator execution and both actors’ permissions in `_auth`. Test with the Administrator’s own scope check bypassed. A project operator’s attempt to authorize pairing must still fail. A shared frontend cannot assert another operator’s identity in JSON.

For example, grant a project operator permission to assign and revoke `project-reviewer@2` for Engineering on `P7`. The operator can add a reviewer but cannot edit the role, assign Administrator, promote a credential, change an authorizer or replace the reviewer’s code. Attempt to add `delegable: true`, remove an execution constraint, persist a login-only grant or extend its deadline. Deny each change outside the mandate. Allow sharing inside Engineering explicitly, then try to delegate to Marketing or an unrelated gateway. Require denial at the first out-of-scope step. Then exercise the same operations with Administrator in the intended scope. Verify a later addition to Administrator leaves earlier pins unchanged.

An administrator updating assistant `A17` reviews the target identity, old and new builds, dependencies, configuration, sandbox and retained access. Check update permission against the actual replacement at installation. Record who authorized the change and which build replaced which. A normal restart cannot install different code. The replacement keeps durable read grant `U31` and gets a new execution reference. A grant limited to the old execution cannot follow it. Repeat with an authorizer and verify that the replacement can use its durable approval grants. Removing the default High tag must have no effect on the installation check. Test an explicit approval grant allowing the installation permission to be issued for `A17`. Show the resulting repeatable right and the indirect route to `A17`’s existing grants. Reject approval of updates outside that scope.

### Who can authorize an effect

Add an authorized read-only view to Access Control. Start with one resolved assignment, including its recipient, workspace, role pin, resources, actions, delegation and deadlines. Show which paths work now and which administrative changes could enable a new path. Use current policy and the same containment checks as issuance. Keep this inspection permission separate from the Coordinator’s scoped eligibility query. Refresh through the authorized policy subscription. Show administrative approvals and who can delegate from account actors or assign proxy access. Bound traversal and flag restricted, truncated or unavailable paths as incomplete.

| Path | What to show for a new connection to Engineering |
| --- | --- |
| Approve | Eligible authorizers, their grants, approval parents and who may delegate them. WebAuthn can identify the relevant enrollment to an authorized operator. |
| Assign or delegate | Direct assigners, delegable grants and gateway grants covering these effects, including recipient limits. |
| Change policy or trusted code | Who can publish and apply role changes, authorize credentials, configure or replace a relevant authorizer or administrator. Show required combinations of rights separately. |
| Recover | Identify local OS recovery as an external route to restoring administrative authority. |

For a personal host, an operator might let the GUI administer the entire workspace. On Production the same GUI could inspect and revoke connection grants, including Forget, without rights to assign connections, change credentials, delegate approval or install code. The trusted Administrator still has the configured right to change policy. Show it as such. A passkey can be the only current pairing interface while administrators retain the ability to change that choice. Verify a GUI-only session cannot exercise those administrative rights through the Administrator.

## Pinned role revisions

**Implemented for runtime assignments.** The [core evaluator](../../crates/aos-core/src/authorization.rs) pins the active revision on assignment. The [delegation path](../../crates/aos-core/src/authorization/delegation.rs) copies the selected parent’s pin, even after the default changes. [Native and browser administration](../../crates/aos-native/AUTHORIZATION.md#administration) support narrowing a single binding, inspecting effective actions and previewing invalidation across dependent bindings. Confirmation checks the preview’s policy version. The remaining work extends this to durable grants, automatic migration policy, the host’s bootstrap administrator and general approval grants.

1. **Resolve once.** Select an eligible revision at issuance or when preparing a review. Carry the reviewed revision through every launch grant and approval. Recheck the selected default under the policy lock before assignment. On conflict, discard a partial launch before startup or expire the pending approval. Record the role ID and revision on the grant. Resolve a wildcard to an explicit action list at publication or reject it. A new action must never enter a pinned revision. A delegation starts from the selected parent’s pinned role and records the child’s permitted subset. A new default never changes the parent selected by the caller. A decision pins both the authorizer’s authority and the proposed assignment. A change to either reviewed set of effects requires a new review. A request revision and a role revision are separate identifiers.
2. **Inspect before changing policy.** Show the default for new grants, which older revisions remain valid, and which grants and descendants depend on them. Show effective actions after every ancestor limit. Page through the impact of invalidation at one policy version. Require that version on confirmation and reject stale previews. Publishing or selecting a default does not retarget any assignment. An operator can leave grants pinned, enable automatic upgrades for eligible grants or require reacquisition.
3. **Migrate with expected versions.** Authorize migration on the individual assignment and invalidation on the shared role. Recheck the grant, its current pin, the target revision and the full parent chain at commit. A child can narrow independently. Migrate each pin that should survive before disabling an old revision. For any in-place upgrade, prove the target effects are a subset of this grant’s current effective rights. Ignore overlapping authority from other grants. Include downstream recipients, time limits, assignment options and scope, and preserve explicit action limits on delegated children. If that proof fails, leave the grant unchanged pending fresh authorization. Never migrate a withdrawn grant back into use. Record the before and after revisions and the authority for the change alongside the original provenance.
4. **Enforce and restore.** Check each grant’s own revision and the limits of its selected ancestors. Invalidate affected caches on migration or invalidation. Reject an unknown or invalid revision even if a newer default exists. Keep invalidated revisions available for audit. Withdraw a Web-managed root through the store that can reissue it. Reject direct revocation, skip and report unavailable saved roles, and verify a different saved assignment can still restore. Restore pins and revocations before accepting new work, then publish the updated policy view through the authorized subscription.

### Automatic upgrade or reacquisition

Production grants the coding assistant `A17` durable, non-delegable access to project `P7` under grant `U31`. The operator enables automatic upgrades that cannot add authority. These role definitions are illustrative.

| Role revision | Actions | What happens to the assistant |
| --- | --- | --- |
| `project-reviewer@1` | Read, search | `U31` pins revision 1. The assistant can read and search. |
| `project-reviewer@2` | Read | Changing the default alone leaves `U31` on revision 1. The automatic migration moves it to revision 2 because it only removes search. The next search through this grant fails. |
| `project-reviewer@3` | Read, search, write | Both search and write would expand revision 2. `U31` stays on revision 2. The assistant must request revision 3 and obtain fresh approval for the expanded role. |

If Production retains revision 2, the assistant keeps reading while it requests revision 3. If Production invalidates revision 2, the next read through `U31` fails. One live approval grant must cover the complete project role. The pairing-only passkey cannot decide it. Approval creates a separate grant `U32` pinned to revision 3. Denial leaves `U31` subject to its own validity.

**Expansion always gets a new ID.** Suppose the Administrator delegates write approval to Voice from a parent `P1` that covers reads and writes. Narrow `P1` to reads. Voice immediately loses write approval through it. Later the operator needs read and write approval for WebAuthn. Issue a new parent `P2` and delegate directly from it to WebAuthn. Voice stays attached to `P1`, including after restart. Restoring write approval to Voice requires a fresh delegation. The same rule applies to batches. Reauthorize each expanded assignment separately and record each new ID. Retain or revoke the old grant explicitly.

## Gateway implementation

1. **Bind the connection.** Resolve a persistent enrollment by its verified peer and authorized context. For an [ephemeral browser tab](../architecture/routing-discovery.md#browser-gateways), authenticate the login and bind a separate gateway to that tab’s host instance and key. Two tabs with the same account can have equal grants and distinct gateway `ActorId` values. Bind the session to its current `ActorRef` and apply ordinary local grants. Reject packets that try to select a different gateway. Keep the connection, alias and peer identity mapping in transport and routing.
2. **Expose resources.** B’s registry checks the local gateway’s discovery rights before returning any descriptions. On A, the gateway for B uses the descriptions it may see to declare a [local proxy resource](../architecture/routing-discovery.md#proxy-resources) for each independently protected object and expose its allowed actions. Apply this to returned session actors, files, temporary workspaces and streams as well as discoverable projects. Map each local `ResourceId` to the specific mount, enrolled peer context and exported resource identity. Resolve the live target registration separately. A’s registry filters the resulting view for each local caller. A description never creates an assignment. Bound the number and lifetime of mappings. Release temporary records on object retirement or connection loss as appropriate.
3. **Resolve before authorization.** A’s router resolves `/server/projects/aos` to the gateway’s local project resource and the action declared for it. Pass only local identifiers to the [policy evaluator](../../crates/aos-core/src/authorization.rs). Keep the authorized target and action fixed through forwarding. Include every [named resource group](#copying-two-files-across-hosts) in these checks. Translate only protocol-owned fields. On B the gateway for A sends the operation to the project under its own local registration. Only the authenticated link can originate this inbound delivery. A local message to the gateway cannot impersonate the peer.
4. **Return results.** Keep the requesting actor and exact reply destination in trusted routing context. For each reply or subscription bind the connection, gateway registration, request or subscription ID, expected provider, permitted response or update types and exact local recipient. Reject mismatches, unsolicited callbacks and updates after unsubscribe. Match errors and cancellations to that same route. Distinct callers sharing a gateway must never receive each other’s private replies. For a private stream returned by B, bind its local handle on A to the opener’s exact `ActorRef` and connection. Enforce that binding at resolution and transfer, including direct SDK calls. Keep upstream tickets inside trusted adapters. A restarted reviewer with the same grant may open a fresh stream. A correlated reply authorizes only the expected response. Label any reported remote origin separately from the local caller in audit records.
5. **Observe and disconnect.** For visible resources, provide an authorized registry subscription with an initial snapshot and a resumable cursor. Withdraw unavailable routes on disconnect. Refresh on reconnect and invalidate stale mappings before exposing a changed export. Reuse the local identities only after verifying the same peer, login or workspace and resource. Alias reuse proves nothing. Choose the registration lifetime, export refresh mechanism and wire version during implementation.

**Two tabs.** On B, grant an account’s Engineering actor project read with delegation only to its authenticated tab gateways. Each login yields a distinct child constrained to that gateway execution. Reload one tab and issue a new child from the same parent after authentication. Verify that neither child can delegate, reuse a private stream or cross workspaces. Revoke the parent. Both tabs lose this access on their next call. A grant limited to one tab cannot be restored as account access. Test app-level policy on A separately.

**Returning a session.** The current [session factory](../../packages/agent-runtime/factory.ts) explicitly grants the opener access to the child and returns an `ActorRef`. The [wire adapter](../../crates/aos-core/src/wire.rs) translates `session.opened`. With gateways, B’s opener is its gateway for A. On A, use the authenticated original call to identify the local opener. Give A’s gateway an ordinary scoped assignment permission limited to this factory’s newly returned session proxies, the recorded opener and allowed session actions. Verify the correlated provider response and issue only within those limits. Without this permission the reference alone is unusable unless the actor has independent access. Reject unsolicited results, proxy reuse, another recipient and an action advertised only by B. Another caller with `session.open` cannot close this session merely by copying its reference. Test that denial before forwarding.

**Verify the complete read path.** Identify the permissions needed to obtain and consume a result before approval. For example, [native direct transfers today](../../crates/aos-native/AUTHORIZATION.md#launch-and-enforcement) check `stream.transfer` and the relevant stream and producer operations. Show any additional rights in the reviewed effects. Reuse an existing scoped grant when it covers a supporting operation. Exercise a real read through byte consumption, then remove a required permission and confirm denial. For a stream created by the read, scope access to that result instead of granting access to unrelated streams. A private stream proxy binds the returned object to its opener and connection. A second reader cannot consume it. Check the subscriber’s access on each update and authorize a new callback as its own operation. A correlated reply covers only the expected response.

### Copying two files across hosts

**Proposed protocol and SDK.** The [current envelope](../../crates/aos-core/src/protocol.rs) carries a destination and message. The [SDK](../../packages/aos/index.ts) already has `ResourceRef`, actor targets and resource checks. The [board fixture](../../crates/aos-native/tests/fixtures/authorization.ts) selects a resource inside a handler. A gateway cannot distinguish two boards from the actor and action alone. Add [named resource groups](../architecture.md#named-resource-groups) to the envelope so routing can check the same targets as the handler. The copy operation, declaration syntax and example limit of 32 sources are illustrative.

B’s filesystem actor declares the following groups for its incoming `copy` operation. Publish this contract in the actor’s versioned description. Each group declares the accepted resource type, required action and cardinality. A’s gateway maps the declaration to the corresponding local proxy types.

```ts
const copy = {
  resources: {
    sources: { resourceType: "file", action: "read", min: 1, max: 32 },
    destination: { resourceType: "directory", action: "write", min: 1, max: 1 },
  },
};
```

The assistant on A obtained references to two files and a directory on B through authorized discovery or a previous result. `filesystem` is the mounted actor’s `ActorRef`. `fileA`, `fileB` and `directory` are local proxy references on A. As in the [cancellation plan](cancellation.md#required-signals-and-authority), the caller selects a signal explicitly. The SDK places the named groups beside `message` in the envelope. The actor’s contract supplies the actions. The payload is empty.

```ts
await ctx.call(filesystem, "copy", {}, {
  resources: {
    sources: [fileA, fileB],
    destination: [directory],
  },
  signal: ctx.signal,
});
```

The host constructs these envelope fields on A. The SDK caller cannot choose the authenticated sender or override the registered group requirements.

```ts
// Selected fields of the proposed envelope before gateway translation.
const envelope = {
  to: filesystem.address,
  to_id: filesystem.id,
  message: { type: "copy", payload: {} },
  resources: { sources: [fileA, fileB], destination: [directory] },
};
```

The table abbreviates the resolved references by ID. Both files and the destination live on B. The file bytes stay on B. Suppose B first exposes `B71` in a listing. B supplies the verified ancestry from the export root through project `B70` to file `B71`. A creates the matching local chain with project `A10` and file `A11` whose parent is `A10`. A descendant read grant on `A10` covers the new file. Test a missing intermediate parent, an ancestor from another export and a forged parent on the caller’s reference. Reject each before forwarding.

| Target | A checks the assistant | B checks its gateway for A |
| --- | --- | --- |
| Actor | `copy` on the mounted filesystem | `copy` on the filesystem actor |
| `sources[0]` | `read` on proxy `A11` | `read` on file `B71` |
| `sources[1]` | `read` on proxy `A12` | `read` on file `B72` |
| `destination[0]` | `write` on proxy `A13` | `write` on directory `B80` |

1. **Validate and authorize on A.** The host resolves the target and looks up the trusted group contract. Check every row against the assistant’s current local authority. If `A12` is unreadable, reject the whole call before sending anything to B. Permission to invoke `copy` alone is insufficient.
2. **Translate.** A’s gateway replaces each proxy with its bound export reference for B, retaining the group names and array order. It sends the request on the authenticated mount. Reject mismatched peers, workspaces, owners or contracts. Never derive a binding from an ID or path supplied in the payload.
3. **Resolve and authorize on B.** B derives the caller from the connection, resolves each reference to its own current record and repeats every check against its own contract. If B revoked write on `B80`, reject before delivery even if A allowed the operation. Neither host calls the other’s `_auth`.
4. **Execute.** The actor receives resolved `request.resources.sources` and `request.resources.destination[0]` in its accepted envelope. It uses those exact objects, enforces provider rules and reports the result separately from acceptance. A payload cannot redirect the copy. A provider failure after acceptance may leave partial effects.
5. **Return results.** If the protocol declares a `copies` result group, B checks that the new file references may be disclosed to its gateway. A maps them to local proxies before the correlated reply reaches the assistant. The references alone grant no read or write permission. Keep binary transfers on the separate stream path.

**Implementation and verification.** Extend the shared envelope, descriptions, SDK send, call and reply paths, native and browser bridges, host acceptance context and [wire adapter](../../crates/aos-core/src/wire.rs) together. Reject incompatible peers before forwarding grouped operations. Keep the groups in the host snapshot for authenticated causes. A causal reference conveys no authority to use its resources. Enforce the control size bound before and after translation. Ordinary messages without a group declaration keep their current behavior.

Exercise the table on both native and browser hosts. Verify the copied bytes on success and the absence of delivery on either denial. Try omitted or empty `sources`, two destinations, unknown groups, wrong types, forged ownership, stale exports, a reference reused under another action and a conflicting payload path. Reject unauthorized calls through direct SDK or raw bridge entry points. Revoke one permission between discovery and use. Try a copied result reference under a second caller. Check that separate grants can cover the individual rows, while one approval grant must still cover an entire proposed assignment.

## Delegation protocol

The same local operation covers a local project and a mounted one. Resolve the name to a local resource first. Query the actor’s own delegable grants on that resource. Omit every execution-constrained grant. Recheck that the selected parent alone covers the full grant and is live and delegable with no execution constraint at commitment. Reject an execution-constrained parent even if the caller submits its ID directly or requests an execution-constrained child. A stale selection fails even if another grant would suffice. Grant discovery reserves nothing. Neither discovery nor local delegation needs to contact another host’s `_auth`.

Suppose an operator approves a project write grant for an assistant on Production. If that approval explicitly includes delegation, the assistant can give a worker a narrower write grant under that parent without another prompt. Revoking the parent ends that branch. If every writer needs separate approval, withhold delegation on the assistant’s grant. The worker must request its own access. Changing an authorizer’s approval rights leaves existing delegation rights intact.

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

**Inbound checks on B.** Bind each message to the authenticated, confidential and integrity-protected connection. Require effective connection authority throughout the session. Resolve the local gateway and exact target, then authorize the gateway at acceptance under B’s live policy. B retains its own delivery context. The provider continues to enforce its own resource constraints.

**Remove routing JWTs from gateway links.** First verify authenticated, confidential transport with integrity protection for control, approvals, streams and other binary traffic, including negative tests for downgrade and channel substitution. Use a standard secure transport such as TLS 1.3 for network links. Keep trusted local demonstrations explicitly isolated. Then drop cross-host token acquisition, signed routing token envelopes, remote token caches, token refresh retries and peer token revocation snapshots from the gateway path. Keep [local authorization](../architecture/authorization.md#local-authorization-on-gateway-links), acceptance acknowledgments, scoped replies, cancellation and binary ticket checks. Return a policy denial to the caller without attempting remote token renewal.

**Revocation and cancellation.** Check local revocation before new sends and owner revocation before new acceptance. Local withdrawal cannot recall a message already sent. Preserve [accepted delivery and cancellation rules](../architecture/authorization.md#accepted-deliveries-and-cancellation) for work associated with grants known to that host. B cannot target queued or running work by a private grant on A. Use an explicitly authorized cancellation when needed.

**Transition.** Keep the existing remote-actor credential path distinct during migration. Require explicit grants for gateway actors. Legacy trusted mode cannot implicitly bootstrap a gateway as administrator. Never turn a collection of remote actor permissions into shared gateway access by default. Reject ambiguous credentials and unsupported peer semantics. Wire encoding, mixed-version negotiation and storage of [enrollment records](../architecture/routing-discovery.md#peer-enrollment-and-removal) remain open.

## Optional cleanup

Applications can use [one child per job](../architecture.md#jobs-as-child-actors). A parent can observe a worker through the proposed [registry subscription](actor-lifetime.md). An end event concerns only that execution. An execution-constrained grant is already unusable by its successor. A durable grant can still be intentional. Reclaim stale records by grant ID and exact reference. Never infer identity retirement or automatically revoke a durable grant from a delayed event. A parent can explicitly revoke a grant it controls. Authorization works with subscriptions disabled.

Retain the parent IDs and limits of surviving descendants. Reclaim unused records without changing policy dependencies. A lost connection leaves uncertain liveness. Neither silence nor task completion revokes a branch. Storage bounds and retention of unreachable records need explicit limits.

## Scoped approval protocol

**Accepted direction, pending implementation.** Deploy the [Administrator and Coordinator](../architecture/authorization.md#administrator-and-coordinator) with distinct identities inside one Access Control application. Give ordinary callers the Coordinator as the application’s request endpoint. Keep a separate trusted operator channel to the Administrator. Each authorizer is a separate actor. A’s local `_auth` evaluates grants for both routing and enforcement. The grants to B’s local gateway for A set the outer limit for effects on B.

**What changes from today.** The [browser operator panel](../../apps/ipp/ACCESS.md#authorization-routing) uses a private port to `/local/access`, which holds `auth.access.change`. Server actors use their host’s existing request API. The [delegation evaluator](../../crates/aos-core/src/authorization/delegation.rs) excludes `auth.*` actions. Generalize the current fixed operator approval hierarchy to support narrower grants through the ordinary delegation mechanism. Do not give the Coordinator or any authorizer the legacy operator port, `auth.access.change`, or credentials for administering the application.

### Administrative setup

1. **Authorize the Administrator.** Through trusted host setup, give it the scoped permission to delegate approval and the required delegable approval parents. Verify the operator’s identity, authority over the target and exact proposed change through the protected interface. Reject a policy edit supplied solely by the Coordinator.
2. **Configure the authorizers.** The Administrator chooses one eligible parent for each delegation. Local `_auth` checks the Administrator’s permission and the parent’s limits on requester, login, recipients, resource, actions and assignment options. Include deadlines and onward recipients. Delegate a narrower grant directly to the authorizer’s `ActorId`, using a durable, non-delegable grant for normal restarts. Add an `ActorRef` constraint when each execution needs separate authorization. Record the operator, Administrator, parent and child grant IDs. Approval and use grants remain distinct.
3. **Configure routing.** Bind the Coordinator’s lookup scope to the application’s registered authorizers and workspace. Allow it to resolve requests, query eligibility, route offers, submit authenticated decisions and observe their results. The Coordinator cannot add an authorizer to that scope, delegate, assign access or reconfigure an authorizer. Keep grant policy in `_auth`. Normal requests can proceed with the Administrator stopped.

### Handling a request

1. **Request and observe.** [Reference the original request](#submitting-an-authenticated-decision) to local `_auth`. It authenticates the requester, resolves the exact effects from the original message and trusted login, and returns an immutable key and effects. For a mounted resource, the local definitions come from the gateway’s view of the export. The Coordinator records that revision, returns immediately and offers a subscription. Bound pending work per actor and login. A pending request gives no access.
2. **Route.** The Coordinator supplies the issuer’s request key and candidate authorizer registrations to a scoped, read-only eligibility query. `_auth` verifies the permitted registrations and returns only matching pairs of current authorizer and approval grant reference. The caller need not have issued those grants. One grant must independently cover every effect. Only eligible interfaces receive details. The Coordinator may offer to several interfaces and invite just one to prompt. Recheck eligibility before disclosure on a later read or reconnect. A lookup reserves no authority.
3. **Decide.** Each authorizer evaluates its inputs and returns `access.decide` to the Coordinator for its offer. Keep the UI, prompt state and evidence inside the integration. A refusal is a denial. Unavailability closes that offer without settling the request. If no eligible interface is available, report unavailability and leave access unchanged.
4. **Arbitrate.** The Coordinator serializes replies for the logical request across revisions. Match the authenticated sender to an outstanding offer and its selected grant. [Submit the original decision by reference](#submitting-an-authenticated-decision) for a live check on A for both approval and denial. For local approval, require the reviewed revision to match at issuance. Reject a changed default and require fresh review. Check the exact deciding execution, its grant and ancestors, the intended recipient `ActorId`, any required recipient `ActorRef`, the `ResourceId` and unchanged effects atomically with issuing the assignment and recording its [approval provenance](#finding-and-revoking-issued-grants). For a change on B, keep the request unsettled until B confirms the outcome. A stale or unauthorized reply cannot win. The first valid approval or denial settles the request durably. [Resolve an uncertain submission](#recovering-a-lost-approval-reply) and close old offers before changing the reviewed facts.
5. **Publish.** The Coordinator closes the offers and notifies the requester through the subscription. Resume from a cursor or use a fresh snapshot after a gap. A lost reply calls for reading the result. Never replay a protected operation to discover what happened. Audit the requester, Coordinator, deciding authorizer, grant, revision, effects, outcome and any issued binding. A records the deciding child. B records its local gateway and distinguishes the authenticated connection from the child identity reported by A. Neither audit certifies human consent.

### Automatic authorizers

**Accepted direction, pending implementation.** Apply the [same scope checks](../architecture/authorization.md#automatic-authorizers) when selecting eligible interfaces and when committing a decision. Check the authenticated requester and proposed recipient against the grant’s limits. Self-approval is possible when those limits cover the authorizer. A match with either identity does not override policy. Today the [Web decision path](../../crates/aos-native/src/authorization/access/approvals.rs) rejects the deciding registration as subject. Preserve existing restrictions when migrating those grants.

An automatic authorizer may receive the requester’s explanation as untrusted input. Keep it separate from owner-resolved facts. A malicious explanation can influence a model deciding an otherwise eligible request. The operator must be willing to let the authorizer approve everything in its grant. Test an explanation asking for broader effects and verify that it cannot change the reviewed assignment or widen the grant.

The first valid decision settles the revision even while a person is reading the prompt. Close outstanding prompts and show who decided. If an operator wants mandatory human review, withhold automatic approval authority for those effects. A visible prompt gives no veto over an eligible automatic decision.

**Verification.** Give an automatic authorizer permission to approve project reads for Engineering. Test one eligible reader it launched and one launched by another supervisor. Include the authorizer through ordinary Engineering membership without naming it separately and let it approve its own read. Verify a separate use grant is issued and that a write still fails. Exclude it and verify that neither a direct request nor a different requester naming it as recipient can obtain that approval. Repeat on B with a gateway as approver and recipient. Race automatic approval and denial against human decisions in both orders. The first valid decision wins, including an automatic denial.

### Configuring approval tiers

Use [Low, Medium and High as permission tags](../architecture/authorization.md#per-host-approval-tiers) in Access Control’s grant editor. Today the [core permission](../../crates/aos-core/src/authorization.rs) identifies a resource type and action. Keep the optional tag alongside that permission in Access Control’s local catalog. The tag belongs to the permission, so the operator can use it across several roles. No change to the core permission format is needed.

An operator might start with the following tags. The last column shows the operator’s chosen approval paths after editing and applying the suggestions.

| Permission | Dev tag | Production tag | Selected approval paths on Production |
| --- | --- | --- | --- |
| Show an attention dot | Low | Low | Voice, automatic agent, trusted GUI |
| Read project files | Medium | Medium | Trusted GUI, project YubiKey |
| Modify project files | Medium | High | Project YubiKey |
| Connect a new host | Medium | High | Pairing passkey |

1. **Suggest.** Let an operator filter by tag or start from a selection such as Low for Voice and Low plus Medium for the GUI. A host may suggest a default tag or use a provider’s suggestion for a new permission. Adding an action or changing that default cannot expand any grant.
2. **Customize.** Add or remove individual permissions for each interface or enrollment. For instance, Dev can allow a trusted GUI or a password authorizer to approve pairing. Production reserves pairing for a particular passkey. The two High permissions in the table have different approvers. An operator can also assign an untagged permission.
3. **Preview and apply.** Compare the selection with actual grants. Show the affected authorizers, credentials, resources, beneficiaries, delegation options and whether an authorizer could approve its own access. Link to [other ways to grant the same access](#who-can-authorize-an-effect). The Administrator verifies the operator’s selection and applies authorized changes through [pinned role revisions](#pinned-role-revisions) and scoped grants. Use an eligible parent for each delegation. Re-read the grants after an interrupted or rejected edit and show what actually changed.
4. **Route by grant.** Use the [ordinary request path](#scoped-approval-protocol) even if an operator overrode a suggestion. The Coordinator asks `_auth` which grants cover all effects. `_auth` rechecks the selected grant at commitment. Never filter offers or accept decisions by tag. If an eligible authorizer is unavailable, the tag cannot supply a substitute.

### Changing the tag on file reads

In this example, Voice and an automatic agent can approve `read-lines` on a sample project. The operator originally selected permissions tagged Low for both interfaces. Changing the tag on `read-lines` to Medium saves the new label in Access Control. The grant editor offers this preview.

> **Review changes to file read approvals**
>
> - Remove `read-lines` approval from Voice and the automatic agent.
> - Keep the trusted GUI and WebAuthn grants unchanged.
> - Leave 17 previously issued read grants in place.
>
> **Keep current grants** · **Apply changes** · **Review issued access**

Choosing **Keep current grants** leaves both authorizers eligible. Alternatively, the operator can edit the proposal to remove only Voice and choose **Apply changes**. The Administrator then migrates or replaces Voice’s approval grant. With no other covering grant, Voice stops receiving read offers and a pending Voice decision fails its live grant check. The automatic agent remains eligible.

To withdraw earlier access, filter [issued grants](#finding-and-revoking-issued-grants) by the Voice authorizer, resource and approved action, then explicitly revoke selected IDs. Changing the tag, applying the grant edit and withdrawing issued access are three separate operations.

### Submitting an authenticated decision

First the Coordinator references the assistant’s original delivery. Local `_auth` resolves what the assistant requested and returns a key and canonical effects. The issuer binds the key to the authenticated origin, workspace, request ID, revision and a capped acceptance deadline. Repeated resolution of the same original delivery returns that record. A decision alone cannot authenticate who asked.

```ts
// Coordinator handles access.request. The issuer reads the original payload.
async function resolveRequest(ctx, request) {
  return ctx.call(
    auth,
    "approval.resolve",
    {},
    { cause: request, signal: ctx.signal },
  );
}
```

In the [phone example](#approving-project-access-from-a-phone), the WebAuthn child sends `access.decide` to the Coordinator on Dev. It approves request `R42`, revision `1`, under grant `W7`. Its message identifies the offer and includes the exact effects it reviewed. The assertion stays with the child. The Coordinator has the pending request and resolved assignment. It needs to send a different command to `_auth` while preserving what the child actually said.

```ts
// Coordinator handles the original access.decide delivery.
async function submitDecision(ctx, message) {
  const answer = message.message.payload;
  return pending.withOffer(message.from, answer, async (request, offer) => {
    if (answer.decision === "unavailable") return closeOffer(answer.offerId);

    return ctx.call(
      auth,
      "approval.commit",
      {
        request: request.key,
        offerId: offer.offerId,
        assignment: request.effects,
      },
      { cause: message, signal: ctx.signal },
    );
  });
}
```

This sketch uses the proposed [cause option](../architecture.md#authenticated-message-references) and [explicit signal](cancellation.md#required-signals-and-authority). `auth` is the configured local `_auth` endpoint. `pending.withOffer` stands for the Coordinator’s arbitration. It serializes decisions for the revision, matches the sender’s exact registration, request key, offer ID, grant and reviewed effects to the open offer, and keeps competing answers out until the outcome is known.

Both the offer and the child’s answer carry the request key (authenticated origin, workspace, request ID, revision and issuer deadline), offer ID, selected grant and reviewed effects. The Coordinator builds the new payload from its own pending record. Only the original answer supplies the decision and the approval grant to `_auth`.

At commitment, compare the submission and its authenticated cause with the record created at resolution. Neither call can inspect a chain of earlier causes.

| Source | What `_auth` checks for this request |
| --- | --- |
| Issuer’s request record | Require an open revision for the original requester and login. Derive the recipient and effects from this record. An unknown, expired or changed key cannot create an assignment. |
| New message’s `from` and `ctx.auth.caller` | The Coordinator is allowed to submit `approval.commit`. Its assignment must match the effects resolved by the owner. |
| Host-provided `ctx.cause` | `ctx.cause.from` identifies the original sender’s exact `ActorRef`. Match the host-resolved original recipient to the exact Coordinator execution making this call and require `ctx.cause.message.type` to be `access.decide`. |
| `ctx.cause.message.payload` | Read the decision and selected grant here. Match the offer ID, origin, `R42`, revision `1`, workspace, requester, recipient `A17`, project `P7`, pinned role revision, actions and constraints against the submission. |
| Live policy at commitment | The deciding child still holds `W7` with valid ancestors covering every effect. Only an approval can issue the durable, non-delegable read grant `U19`. Record the child and `W7` as provenance. |

A denial cannot become an approval. Substituting the child’s broader `W8`, adding a write or changing the recipient fails. The Coordinator’s submission permission alone cannot authorize an assignment. A lost reply uses the [recorded outcome](#recovering-a-lost-approval-reply). Never reconstruct an authenticated cause from saved JSON.

**Host and SDK work.** Today the [native host](../../crates/aos-native/src/runtime.rs) and [browser host](../../runtime/browser/host.mjs) set causal IDs. The [SDK](../../packages/aos/index.ts) uses an internal cause ID for the handler’s own operations. Keep that context separate from the optional message reference. Bind the delivered SDK message to its host record. Verify that binding in the host even for raw bridge calls. Only an explicit, valid reference populates the new read-only `ctx.cause`. Default to no disclosure. Pin the addressed protocol’s disclosure rules at delivery. Permit `access.request` only to local `_auth` for `approval.resolve` and `access.decide` only there for `approval.commit`. Never expose arbitrary message lookup, caller tokens or UI evidence. The internal handle format and declaration syntax remain open.

### Where approval takes effect

Keep the Coordinator and the deciding authorizer on A for these flows. A review client can run on a different device. Local `_auth` authenticates the requester during resolution and the deciding authorizer at commitment using two separate local references. A child ID in a payload or the Administrator’s broader parent grant cannot substitute for the actual sender. This check stays on A.

| Requested result | What A does | What B does |
| --- | --- | --- |
| Allow A’s assistant to read a mounted project | Check the local authorizer and issue a use grant for the resource exposed by A’s gateway for B | Check B’s gateway for A when it reads the project. No approval request reaches B. |
| Approve a new assignment on B | Check the child and permission to submit this change through the gateway | Verify the distinct approval grant held by B’s gateway for A, the local recipient, target, effects and context when committing the assignment. |
| Give the worker host C direct access | Require explicit authority to request this delegation | Delegate between two local gateway actors under the [third-host protocol](#a-worker-on-c-that-outlives-a). C scopes the worker. |

The gateway translates resource and grant references into local identifiers before policy evaluation. When B will issue the grant, resolve the request on B before review. B authenticates its local gateway, fixes the local recipient, effects and deadline, and returns its request key. A binds that key and those effects to its own authenticated request and offer. B verifies the same record and gateway at commitment. Neither authenticated cause leaves A. B needs no Voice registration, approval transcript or Access Control deployment for these flows. A local denial must never trigger a request under a broader grant. If a submission to B has an uncertain outcome, consult B’s [recorded decision](#recovering-a-lost-approval-reply) before reporting success or accepting a competing decision.

### Recovering a lost approval reply

Use the [issuing host’s durable outcome](../architecture/authorization.md#recovering-an-approval-outcome) for both local and remote approvals. The Coordinator observes the same request after reconnect. The issuer uses the authenticated origin, workspace, request ID and request revision to find the original decision. Keep this identity stable across a gateway reconnect. Verify the observer’s current permission to read the result.

1. A submits a decision to B. B commits the reviewed effects, approval provenance, issued grant ID and outcome atomically. A loses the reply.
2. An authorized operator on B withdraws the grant. It disappears from the list of active assignments. The issuance record remains.
3. A reconnects. A lookup or duplicate submission returns the original grant ID with status **withdrawn**. A must never issue a replacement from the old decision. The actor needs a new request to regain access.

**Interrupted submission.** Serialize all revisions under the authenticated origin, workspace and request ID at the issuer. Keep the revision in the decision key. If revision 1 is in flight when the link drops, freeze the request. Do not accept revision 2 or another answer while the first might commit. Query the issuer. A committed approval or denial is terminal. Otherwise the issuer must durably close revision 1 against delayed delivery before allowing revision 2. A missing row alone is insufficient. While the issuer cannot establish the result, report uncertainty. Never replay a protected operation to discover its outcome.

**Lost decision.** If the Coordinator crashes after receiving `access.decide` but before commitment, first reconcile any submission. Once the issuer confirms that no earlier attempt can commit, open a fresh review with a new offer and decision. The old authenticated reference cannot survive a restart. A spent WebAuthn challenge requires a fresh prompt. For [pairing](#connecting-a-new-host-with-a-trusted-passkey), a withdrawn connection grant cannot activate a route even if the original approval succeeded.

**Retention.** Keep terminal denials as well as approvals. To bound retry records, have the issuer cap the deadline at resolution and bind it into the authenticated key. Reject any attempt to extend it, including after clock rollback or restart. Return `expired` on later submissions even after record cleanup. Never reuse a request ID. Retain enough history to answer authorized issuance and withdrawal inquiries. Choose retention periods and storage bounds with the durable store. A request deadline is separate from the lifetime of an issued grant.

### Finding and revoking issued grants

[Separate revocation](../architecture/authorization.md#approval-provenance-and-revocation) is implemented for the [Web operator workflow](../../apps/ipp/ACCESS.md#stop-approvals-or-withdraw-access). The [browser](../../apps/ipp/web/access-policy.mjs) and [server](../../crates/aos-native/src/authorization/access/approvals.rs) enforce a fixed root and one approval grant per operator connection. Access Control filters the authorized snapshot locally and sends one reviewed issuance ID per withdrawal. Requests are immutable and pin a role revision. The saved policy scopes records to the operator profile. Apply these rules when extending the workflow to scoped children and gateways.

1. **Record the decision.** Commit the new use grant, durable outcome and approval record together. Link the issued grant ID to the exact approval grant and its ancestor IDs, the deciding `ActorId` and `ActorRef`, request ID and revision, login or workspace, issuance time, recipient, `ResourceId`, pinned role revisions, approved actions and constraints. Derive these from the authenticated decision and validated effects. Keep approval IDs out of the use grant’s delegation parents and token revocation dependencies.
2. **Stop further approvals.** Revoke the chosen approval grant through normal grant revocation. Its delegated approval branch becomes ineligible immediately. Invalidate outstanding offers under that branch. Other eligible interfaces may still decide an unsettled request. Never revoke issued use grants as a side effect.
3. **Inspect issued grants.** Offer an authorized view filtered by the exact approval grant or its branch, with optional authorizer and issuance interval filters. Show the issued IDs, recipients, resources, effects, current status, delegated descendants and overlapping access. Keep the lookup independent of live authorizer registrations and bounded request history. Preserve it when restoring policy and when pruning retired approval records. An operator can inspect or withdraw grants without first disabling the authorizer.
4. **Withdraw selected access.** Review the matching grants and submit explicit IDs to the issuing host. Recheck revocation authority for each ID. Report which were revoked, already inactive or could not be revoked. Apply the action only to the reviewed IDs, even if a later approval matches the same filter. Publish current state through the existing observation path and retain the original issuance record separately from the withdrawal outcome.

For an assignment made on B, use the gateway’s local approval grant on B for this lookup. Correlate A’s decision with B’s result using the request and revision in the authenticated peer context. Only an authorized operation on B can withdraw that assignment. For local approval of access to a mounted resource, the issuing host is A.

## Headless pairing

**Accepted direction, pending implementation.** Use [one-time code pairing](../architecture/routing-discovery.md#peer-enrollment-and-removal) to connect two hosts using only their terminals. During setup the Administrator can delegate pairing approval to a trusted CLI authorizer. A host configured to require a passkey keeps that requirement. Installing the CLI gives no approval authority.

**Example.** A laptop joins the Engineering workspace on a headless server. The commands illustrate the planned CLI. The operator already has an authenticated administrative terminal on the server.

1. On the laptop run `aos pair server.example --workspace Engineering`. Authenticate the server using its trusted certificate or a server key obtained through the existing administrative channel. The laptop proves possession of its own persistent key.
2. After checking per-source and host-wide limits on outstanding candidates, the server’s pairing service reserves gateway `G4` and creates immutable candidate `E4` beneath Engineering’s enrollment resource. Its only request authority here is to ask for connection access for the matching candidate gateway. A scoped approval grant can cover new candidates under that workspace. Bind the actual request to the server, workspace, verified key, `G4` and `E4`. No project or mount is accessible yet. On expiry or denial close the candidate against later issuance, expire its code and offers and reclaim both reservations. Reconcile an uncertain issuance before cleanup.
3. The laptop displays the server-issued one-time code. On the server run `aos pair approve`, enter the code at the prompt and confirm the candidate shown. The code selects one pending request for the Coordinator to route. The CLI authorizer must authenticate the operator and hold a matching approval grant. Use a short expiry, limit attempts and consume the code once. Keep codes out of shell arguments, logs and audit records. See [RFC 8628 §5.1](https://www.rfc-editor.org/rfc/rfc8628.html#section-5.1) for short-code safeguards.
4. The Coordinator [submits the decision](#submitting-an-authenticated-decision) to local `_auth`. The pairing service observes the outcome and activates the route only for the approved key with a live connection grant. On interruption, recover the original outcome before retrying. Reject expired, replayed and substituted codes and verify that an operator without pairing authority cannot approve a candidate.

### Forgetting a peer

**Accepted direction, pending implementation.** Implement [Forget](../architecture/routing-discovery.md#peer-enrollment-and-removal) as the sole removal action. Before confirmation, list grants the gateway passed to other actors. Offer separate revocation of selected branches. Each enrollment designates exactly one current connection grant. When it is withdrawn, directly or through Forget, routing blocks new traffic and reconnects for that enrollment. The pairing service retires the local gateway identity and removes its key binding. Invalidate private routes, subscriptions and stream handles. Acknowledge removal only after those changes take effect. Close active links and expose any remaining transport cleanup in connection status. Apply ordinary cancellation rules to previously accepted work. Preserve audit history and any parent records still needed to revoke surviving delegations.

A network interruption leaves enrollment intact. Invalidation of the connection role, expiry or any other loss of effective connection authority stops routing, transfers and reconnects even on a live link. Invalidate connection-bound state. Preserve the enrollment until explicit withdrawal. Restoring access requires an effective grant and fresh authentication. After Forget, pairing again creates a fresh gateway even for the same key or friendly name. A replacement key also needs fresh enrollment. Test that neither can use the former gateway’s project grants. Defer identity-preserving key rotation.

For example, let `U20` expire. Issue `U21` for the same `G4` and `E4` after fresh authorization. Atomically replace the expected current grant `U20` with `U21` and reauthenticate. Withdrawing historical `U20` leaves the new route active. Reject a stale replacement and verify that Forget retires the enrollment even with an overlapping grant.

## Connecting a new host with a trusted passkey

**Proposed flow.** You want to connect your laptop to Production in the Engineering workspace. The operator used the [tagged permission list](#configuring-approval-tiers) to select pairing for a trusted passkey. The Administrator delegated a non-delegable approval grant `W9` to the [WebAuthn authorizer](../architecture/authorization.md#webauthn-authorizer) for that enrollment and scope. In this configuration WebAuthn is the only eligible pairing interface. The Coordinator cannot authorize another interface. The [authority view](#who-can-authorize-an-effect) shows the Administrator can still change that configuration. The laptop has its own persistent host key. It never needs your passkey or an operator session.

1. **Request pairing.** The laptop authenticates Production over a protected connection and proves possession of its host key. As in the [CLI flow](#headless-pairing), Production’s pairing service reserves local gateway `G4` and creates immutable candidate `E4` beneath Engineering’s enrollment resource. `W9` covers new gateway connections under that parent in this workspace. The service requests permission for `G4` to connect on `E4` and subscribes to the outcome. Apply the same reservation limits and expiry as for CLI pairing. Production sends a one-time code to display on the laptop. The pending connection exposes no mounted routes.
2. **Select the laptop.** Open Production’s trusted review client on your phone, authenticate and enter or scan the code from the laptop. Production consumes the code once and selects `E4`. Only then does the Coordinator offer that candidate to WebAuthn under `W9`. The GUI has no pairing grant. The laptop’s friendly name is untrusted. The full fingerprint is available for an additional check.

> **Allow “Dev Laptop” to connect to Production?**
>
> Workspace **Engineering** · Request **R43** · Revision **1**
>
> Request from **192.0.2.15** · Code issued **35 seconds ago**
>
> Laptop key fingerprint **7D4A … 9B21** (abbreviated here)
>
> This laptop can reconnect with this key while its connection grant remains effective. Project access and administration require separate grants.
>
> **Deny** · **Approve with trusted passkey**

3. **Approve this key.** The child binds a fresh [WebAuthn challenge](#confirm-and-issue) to this offer, including Production, the full peer key, workspace, `G4`, `E4`, connection rights, revision and decision. It checks the assertion, including user verification, against the stored session and enrollment, consumes the challenge once and submits `access.decide` under the recorded grant `W9`. A login assertion, changed key or client-supplied grant cannot authorize pairing.
4. **Enable the connection.** The Coordinator [submits the decision](#submitting-an-authenticated-decision) for the usual live grant check. Production’s `_auth` issues a durable, non-delegable connection grant `U20` to `G4` on `E4` with provenance `W9`. The pairing service activates the reviewed binding only after confirming issuance. Routing checks the authenticated peer and current connection grant before exposing the gateway. Publish connection status separately from approval. After a lost reply, check the [recorded outcome](#recovering-a-lost-approval-reply), binding and live grant before enabling the route.
5. **Reconnect or forget.** The same laptop proves possession of its enrolled key on reconnect. Production rechecks the workspace, binding and current grant without another passkey prompt. A replacement key needs fresh enrollment. Disabling the approving passkey stops new approvals through `W9`. [Forget](#forgetting-a-peer) withdraws `U20` and retires `G4`. Project grants issued to `G4` can no longer be used by that identity and never transfer to a replacement.

The connection action and resource above illustrate how to reuse ordinary grants. Routing owns the [peer binding](../architecture/routing-discovery.md#peer-enrollment-and-removal). `_auth` sees local IDs and effects. Today the [delegation evaluator](../../crates/aos-core/src/authorization/delegation.rs) excludes host-owned resources and the runtime uses instance keys. Provide a narrow pairing operation and persistent peer identity before enabling this flow. Keep the existing restrictions on general host administration.

### Verification before enabling permission tags and pairing

- Change or clear every tag without applying grant changes. Check that the same authorizers receive the same offers and can decide them, including a prompt already open. Compare requests to `_auth` before and after the edit. They must contain no tier data.
- Exercise the [file read example](#changing-the-tag-on-file-reads). Apply only the Voice removal during a prompt. Check the stale reply, the manual override for the automatic agent and the existing read grants after restart. Withdraw one selected read grant and check the others still work.
- Use only two terminals for [code pairing](#headless-pairing). Verify that the code selects exactly one pending candidate and grants no access by itself. Test code expiry, simultaneous reuse, attempt limits and an unauthorized CLI. Verify the code stays out of command arguments, logs and audit records.
- Start two candidates named “Dev Laptop”. Enter the second code on the phone and verify only its key is offered. Check per-source and total limits, cleanup on denial or expiry and a late assertion against a discarded candidate.
- Pair the same laptop with Dev using the trusted GUI and with Production using the pairing passkey. Try a login-only credential, the project YubiKey and a peer claiming High. None has a pairing grant on Production. Revoke `W9` during review and reject the late decision. Check that editing tags cannot change grants, enroll a credential or assign a connection.
- Substitute a different peer key, receiving host or workspace after review. Replay the old decision and try an alias collision. Verify that no route opens. Interrupt activation after issuance and reconcile by request ID. Reconnect with the enrolled key, check that a project read is still denied, revoke `W9` and then `U20`, and verify which operation each revocation stops.
- Drop a link during a transfer and reconnect under the same enrollment. Then exercise [Forget](#forgetting-a-peer) during a fresh transfer. Verify that private handles stop working, the old gateway cannot reconnect after restart and pairing again yields a new identity without the previous project grants. Repeat with direct withdrawal of the connection grant. Check the original issuance record and surviving delegations.
- Invalidate the connection role during an active transfer. Verify that subsequent bytes, new operations and reconnects are blocked while the enrollment remains. Repeat with an expired grant. Confirm that completed removal leaves no usable route even if socket cleanup is pending.

## Approving project access from a phone

**Proposed flow.** You start a code review on your laptop. The assistant continues on your AOS server after you close the lid. It needs to read the AOS project. You can review and approve that request from your phone without reopening the laptop. In this example the server runs the assistant, owns the project and hosts Access Control, its [WebAuthn child](../architecture/authorization.md#webauthn-authorizer) and `_auth`. The phone is a review client. It receives no project grant.

![During setup the Administrator delegates W7 to WebAuthn. For request R42 the Coordinator submits WebAuthn’s authenticated decision to _auth. The assistant receives U19 and reads P7.](../architecture/access-control-flow.svg)

The [Administrator and Coordinator](../architecture/authorization.md#administrator-and-coordinator) belong to the same application. The top section shows the operator configuring approval authority. The lower section shows one request with the Administrator idle. `W7` authorizes WebAuthn to approve a read. `U19` authorizes the assistant to perform it.

### Enroll the authorizer and credentials

Serve a standalone mobile Access Control view at a stable HTTPS origin with a configured WebAuthn relying party ID. Authenticate the reviewer separately and authorize access to the intended workspace’s pending offers. The phone needs no copy of the laptop’s session cookie. Today’s [loopback development server](../../crates/aos-native/src/app_server.rs), login-scoped queue and [Web role catalog](../authorization.md#operator-review-in-aos-web) need extensions for this deployment. The API below is illustrative.

Through a protected enrollment flow, register a YubiKey and a mobile passkey. The authorizer verifies each registration and stores the credential ID and public key against a distinct enrollment. On [Dev](#configuring-approval-tiers), the operator selects project reads for the passkey and both reads and writes for the YubiKey. The Administrator verifies the operator’s exact selection through the protected setup channel and delegates two non-delegable approval grants to WebAuthn under one eligible parent. In this example `W7` lets the mobile enrollment approve durable, read-only access for the coding assistant to project `P7`. The YubiKey’s `W8` can also approve writes when explicitly requested and reviewed. Only `_auth` evaluates grant scope. The child selects the enrollment bound to each eligible grant. Try to redirect `W7` by editing configuration. Reject the change. To replace the passkey, require credential authorization, revoke `W7`, invalidate its outstanding challenges and delegate a fresh grant. Preserve the old and new associations in the authorizer’s audit.

### Request and review

```ts
// Assistant on the server. ctx.options.access addresses the Coordinator.
const { id } = await ctx.call(ctx.options.access, "access.request", {
  resource: ctx.options.projectResource,
  actions: ["stat", "glob", "grep", "read-lines"],
  delegable: false,
  purpose: "Review the authorization changes across the project.",
});
await ctx.call(ctx.options.access, "access.subscribe", { id });
```

The Coordinator [references the assistant’s request](#submitting-an-authenticated-decision) in `approval.resolve`. Dev’s `_auth` authenticates the assistant and records request `R42`, revision `1`, with the exact read permissions and acceptance deadline. Both grants cover this read. The Coordinator routes the phone offer under `W7` and can offer the YubiKey route separately under `W8`. A notification can invite you to open Access Control. Keep project details and approval controls off the notification. Opening or reconnecting resumes the authorized subscription or fetches a fresh snapshot after a gap. The server rechecks eligibility before showing the current offer directly on the phone.

> **Allow Coding Assistant to read the AOS project?**
>
> Server **Dev** · Workspace **Engineering** · Assistant **A17** · Request **R42** · Revision **1**
>
> **Project** `/local/projects/aos` · **P7**
>
> The assistant can list files, inspect metadata, search text and read lines throughout this project. It can repeat these operations after an authorized restart until you revoke access. This grant allows no writes or onward delegation.
>
> **Assistant’s reason** “Review the authorization changes across the project.”
>
> **Deny** · **Approve with passkey**

The display uses server-resolved facts. The assistant supplies only the explanation and requested scope. The filesystem provider must expose just the intended project. An explanation naming a single file cannot narrow this grant.

### Confirm and issue

1. Choose **Approve with passkey**. The server verifies that the displayed revision is still current. The child creates a [random challenge](https://www.w3.org/TR/webauthn-3/#sctn-cryptographic-challenges) and stores its expiry, reviewing session, enrollment, `W7`, decision and exact offer. The offer pins the issuer, workspace, requesting and deciding executions, recipient, resource, role revision, actions and assignment options. Changed facts require a fresh review.
2. The phone requests a WebAuthn assertion with user verification required. You verify with the device, for example using Face ID. On a trusted laptop the equivalent YubiKey flow selects its own eligible grant and challenge. [Touch alone establishes presence](https://developers.yubico.com/WebAuthn/WebAuthn_Developer_Guide/User_Presence_vs_User_Verification.html). Require user verification there too, such as a security key PIN.
3. Use a maintained library for [assertion verification](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion). Check the expected ceremony, origin, relying party ID, active credential and principal, signature, challenge, user presence and user verification. Match the reviewing session and atomically consume the challenge before the child sends `access.decide` to the Coordinator for `R42`, revision `1`, grant `W7`. The reply binds the decision to the offer ID, request revision, selected grant and reviewed effects. No assertion goes to `_auth`.
4. The Coordinator applies the [first valid decision rule](#scoped-approval-protocol) and [submits the decision](#submitting-an-authenticated-decision). Under the live approval grant and its ancestors, `_auth` issues use grant `U19` to `A17` on `P7` and records `W7` as its provenance. No second confirmation is needed. The assistant observes approval and can now call `read-lines` under normal provider and stream checks. The phone and other reviewers see the request close.

An explicit denial must be bound to the same reviewed revision and authenticated as a denial. Cancelling the system prompt, an expired challenge or an unavailable device leaves access unchanged. A competing decision, revoked grant or replaced execution invalidates a late reply. If a response is lost, [resolve the outstanding decision](#recovering-a-lost-approval-reply) first. If a new prompt is required, use a fresh offer and challenge.

To disable the phone credential, invalidate its challenges and revoke `W7` and any other approval grants for that enrollment. Order this against issuance at the server. If `U19` already committed, the assistant keeps it. With separate inspection and revocation rights, an operator can use the mobile view and the retained enrollment history to [find and withdraw `U19`](#finding-and-revoking-issued-grants). The YubiKey’s `W8` remains usable.

### Verification before enabling WebAuthn

- Exercise a real YubiKey and a mobile passkey from enrollment through a successful project read and a denied write. Disconnect the laptop before review. Verify that a stale notification reveals no project details and that reconnecting displays the current result.
- Change the recipient, project, revision or delegation flag after review. Try an expired or reused challenge, a login assertion, the wrong origin, workspace, credential or grant, and missing user verification. Race phone approval against denial and credential withdrawal. Require at most one assignment and no change through a stale offer.
- Exercise the same trusted synced credential on another client. Verify that its approval scope stays the same. A phone assertion under `W7` cannot settle a write offer under `W8`. Check that the server selects the grant from the reviewed offer and never accepts a different grant chosen by the client.

## How an assistant requests access by voice

In this example A is the browser host. The assistant, Shell, Access Control and both authorizers run on A. The assistant owns an Area and needs the attention dot when a review finishes. The [Shell](../../apps/ipp/web/shell.mjs) already checks Area ownership. Any application can [request the role](../../apps/ipp/README.md#activation-and-shell) on the current manual approval route. The following TypeScript sketches show a proposed alternative. The approval grant kind, eligibility lookup, request fields, offer messages and subscription are illustrative extensions.

### The Administrator delegates approval authority

The operator uses the [Low tag](#configuring-approval-tiers) to find the attention permission and selects it for Voice and the GUI. The operator also selects `shell.contribute` for the GUI alone. The operator gives the Administrator permission to delegate and one delegable approval grant covering `shell.attention` and `shell.contribute` on this Shell for this assistant identity and login. The Administrator’s parent grant has no execution constraint. It permits only use grants restricted to the assistant’s requesting execution. Trusted startup supplies `actorId` and `ref` for each child and the configured parent ID for this Shell owner. The Administrator authenticates the operator’s intended assignments before making these calls. The new `kind` filter keeps approval parents distinct from ordinary use grants.

```ts
// Administrator, after verifying the operator’s setup request.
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

Both children inherit the parent’s recipient and resource limits. Each approval grant is limited to one execution of its child and cannot be delegated. Approving a separate use grant is an exercise of approval authority. Voice cannot set the dot itself. In this execution-constrained example, restarting Voice requires the Administrator to issue a fresh approval grant and the Coordinator to make a new offer. A durable, non-delegable approval grant could instead survive an authorized restart. Neither option gives the Coordinator delegation rights.

### The assistant asks Access Control

```ts
// Assistant. The Coordinator serves the application's request endpoint.
const coordinator = ctx.options.access;
const { id } = await ctx.call(coordinator, "access.request", {
  resource: ctx.options.shellResource,
  actions: ["shell.attention"],
  purpose: "Let me show a dot when the review is ready.",
  presentation: { preferred: "voice" },
});
await ctx.call(coordinator, "access.subscribe", { id });
```

The assistant asks for itself. Its explanation and preference are untrusted hints. It cannot supply an approver, wording, identity or answer. The Coordinator [references the original delivery](#submitting-an-authenticated-decision) when resolving the request. Local `_auth` verifies the recipient `ActorId` and exact `ActorRef`. A subscription starts with a snapshot, so a fast decision is visible even if it preceded subscription.

### The Coordinator routes the request

Here `request.key` identifies the authenticated origin, workspace, request ID, revision and issuer deadline. `request.effects` contains the owner-resolved requester, recipient `ActorId`, execution constraint, login, Shell `ResourceId`, pinned role revision, actions and assignment options. The Coordinator obtains `voice.ref` and `gui.ref` from the current host registrations for its configured interfaces. Its scoped lookup returns matching registrations and grant references. It needs no access to the Administrator’s parent grants or private channel.

```ts
// Coordinator, after recording the pending revision.
async function route(request) {
  const eligible = await ctx.auth.eligibleApprovers(request.key, [
    voice.ref,
    gui.ref,
  ]);
  const active = chooseAvailable(eligible, request.presentation);
  if (!active) return reportUnavailable(request);

  for (const candidate of eligible) {
    publishOffer(candidate.actor, {
      offerId: newOfferId(),
      request: request.key,
      grant: candidate.grant,
      effects: request.effects,
      prompt: candidate === active,
    });
  }
}
```

`chooseAvailable` selects an available member of the returned list using presentation preferences. `publishOffer` records the offer under its fresh ID and pushes it to that child’s authorized subscription. For this request both qualify. Voice prompts while GUI lists the pending request.

| Requested effects | Eligible interfaces with these two grants |
| --- | --- |
| `shell.attention` | Voice and GUI |
| `shell.attention` plus `shell.contribute` | GUI only, even if the app asks for voice |
| Read a private project | Neither. No project details reach either interface. |

Adding a child with a project approval grant would make it eligible through the same lookup. The routing logic stays the same.

### The voice authorizer evaluates confirmation

Voice authenticates the configured Coordinator endpoint and uses its own private connection to the trusted voice UI. The UI isolates capture and playback from conversation, drains pending audio, prevents microphone samples reaching the provider and signals a distinct confirmation mode. It speaks only the reviewed facts and opens a fresh response window after the prompt finishes.

> **Trusted UI** — Allow Assistant to show or clear a dot on its own Areas while this copy is running? It can do this repeatedly. Say “allow dot” or “deny”.
>
> **User** — Allow dot.

```ts
// Voice authorizer, on an authenticated offer from the Coordinator.
const coordinator = ctx.options.access;
async function onOffer(offer) {
  if (!offer.prompt) return;
  const decision = await trustedVoice.confirm(offer.effects);
  await ctx.call(
    coordinator,
    "access.decide",
    {
      offerId: offer.offerId,
      request: offer.request,
      grant: offer.grant,
      effects: offer.effects,
      decision, // "approve", "deny" or "unavailable"
    },
    { signal: ctx.signal },
  );
}
```

`trustedVoice.confirm` runs inside the voice integration. It verifies the UI, binds the response to this prompt, discards buffered input and releases confirmation mode on every exit. It keeps the conversation suspended until private capture has stopped. Silence, ambiguity, lost isolation or device failure yield `unavailable`. A conversational transcript, earlier “yes” or tool call cannot qualify. If another interface settles the request, the Coordinator withdraws the offer and Voice stops prompting. A late reply cannot change the outcome.

The Coordinator [submits Voice’s decision to `_auth`](#submitting-an-authenticated-decision) by referencing Voice’s `access.decide` message. The voice UI and recognition evidence stay inside the integration.

### The assistant observes the result

The Coordinator checks the reply against the outstanding offer. A’s `_auth` rechecks the voice grant and its parent when issuing the use grant to the assistant’s `ActorId` with its own `ActorRef` constraint. That grant cannot be delegated or used by a resumed assistant. The Coordinator publishes `approved` and closes the GUI entry. The assistant tracks the outcome separately from review completion and uses the ordinary [Shell helper](../../packages/ipp/shell.ts) when needed.

```ts
// Called when the review or its tracked permission state changes.
if (review.unread && access.status === "approved") {
  const shown = await setAttention(ctx, area.address, true);
  if (!shown) showUnreadInsideApp();
}
```

Shell still checks live access and Area ownership. If approval is denied or unavailable, keep the indicator inside the app. A successful grant permits repeated dot changes. It never performs the operation itself.

### Withdrawing Voice approval authority or the dot grant

Suppose the Administrator delegates approval grant `V7` to Voice. Voice approves request `R42`, revision `2`. A’s `_auth` issues use grant `U19` to the assistant for the dot and records `V7` as the approving grant. The assistant’s own execution constraint limits `U19`. Voice’s execution constraint applies only to `V7`.

If the operator revokes `V7`, Voice can no longer approve through it. The running assistant can still set the dot. To withdraw that permission too, the operator [looks up grants approved through `V7`](#finding-and-revoking-issued-grants), selects `U19` and revokes it. The next Shell call fails unless an independent grant permits it. Revoking `U19` alone would have left `V7` available for other requests.

### Questions for review

**Trust and deployment.** A compromised child can approve any request within its grant without prompting. Which effects can an operator entrust to it given the device, recognizer, possible nearby speakers and risk of disclosing the prompt? A remote owner must be willing to entrust the peer with the full effects of its gateway’s approval grant and protect the path between hosts.

### Verification before enabling scoped approval

Exercise the real assistant, Administrator, Coordinator, GUI authorizer, Voice authorizer, trusted UI, resource owner and Shell. Observe requester updates and an actual permitted or denied `shell.attention` operation. Check passive GUI display alongside the voice prompt, a winning denial, concurrent replies, changed effects, role expansion, stale offers after reconnect and the wrong login or host. Confirm at most one assignment, no persistence or onward delegation, no authority on another actor’s Area and no project details reaching Voice.

Stop the Administrator after setup and complete a normal request. Verify the Coordinator can discover the eligible grant without holding its parent. Try to enumerate another workspace’s grants, add an unregistered authorizer, delegate to the GUI, assign a use grant directly or commit without an authenticated decision using only the Coordinator’s permissions. Deny each. Restart the Administrator and verify a message from the Coordinator alone cannot change policy. Test a genuine operator change outside the Administrator’s scope and confirm `_auth` rejects it.

Restrict an automatic grant to requests from a supervisor for one worker. Submit a genuine request, then have the Coordinator invent a supervisor request and obtain a real authorizer answer. Only the first can commit. Substitute requester, login, recipient, effects and deadline individually. Reuse an old cause with a new request ID. Reject each attempt. Widen the Coordinator’s description after delivery and verify it cannot disclose earlier messages to a new destination.

Exercise [authenticated causes](#submitting-an-authenticated-decision) on native and browser hosts. With a test protocol authorizing two destinations, compose two distinct authorized calls from one incoming delivery. For `access.decide`, permit disclosure only to local `_auth` for `approval.commit`. Confirm the new caller on each and read the original decision after the intermediary returns. Mutate the local payload and verify the host still supplies the accepted contents. Try a copied envelope, bare ID, another actor’s delivery, a released reference and disclosure to the wrong destination or operation. Reject each before delivery. An ordinary call with only trace IDs exposes no original payload and cannot commit a child decision. Confirm a gateway cannot import a remote actor as an authenticated cause.

Revoke the child or its parent after lookup and during a prompt. Try a replacement at the same address, a forged child ID, a decision for a recipient outside the grant, two partial grants and substitution of the parent grant. Try to turn a denial into approval or reuse it for another offer on the same revision. Verify that none can authorize the request. Restart the assistant during review and reject issuance against its stale reference. After approval, restart it again and verify the dot requires fresh permission. Separately have the selected child approve an eligible request without prompting. The policy layer should accept that decision. Verify independently that the real voice integration withholds approval without fresh valid input.

Issue two use grants through the same authorizer. Revoke its approval parent while a third decision is pending. Require both issued grants to keep working and the pending decision to fail at commitment. Restart the authorizer, clear the pending view and look up both issued IDs through the revoked branch. Revoke one use grant and verify that the other survives. In a separate case, issue a delegable use grant, withdraw it while the authorizer is still eligible and verify that its delegated descendants lose access. Independent grants and the ability to approve new requests must survive.

Repeat with a durable use grant across host restart and a lost issuance reply. Verify the restored grant is discoverable without restoring the authorizer’s execution. Deny unauthorized lookup and withdrawal. Confirm that a grant issued after selection remains untouched. For an assignment on B, verify the operator can locate it through B’s gateway approval record and only an authorized revocation on B can withdraw it.

Exercise [lost replies](#recovering-a-lost-approval-reply) locally and across two hosts. Interrupt before and after commitment, withdraw the issued grant before reconnect and restart the issuer. Two concurrent submissions of the same decision must yield at most one grant. An authorized duplicate after withdrawal returns the same ID and withdrawn status. Try changed effects, a competing denial, a different origin and a stale role revision. None may change the result or recreate the grant. Delay revision 1 and attempt revision 2 during the outage. Test both a committed denial and a revision closed before commitment. Restore delayed delivery and require only one terminal outcome. Crash the Coordinator before submission and verify a fresh prompt is needed. Retry after the retention deadline and reject stale issuance.

Exercise held keys, focus changes, stale audio, provider playback, silence, ambiguous speech, timeout and device loss. Verify that the provider receives no confirmation audio and that the decision contains no UI evidence. Measure playback and capture isolation on actual devices. A transcript fixture cannot establish acoustic safety. For a remote resource, distinguish a local approval within A’s existing rights from an explicit change on B. Test both with no Access Control on B. Verify that B rejects a change beyond its gateway’s delegated approval authority even when A reports a successful prompt.

## Additional constraints for review

[Grant deadlines](#limiting-access-in-time) are part of the accepted design. Use limits and operation-specific approval remain separate proposals. For use limits, share the parent budget across descendants and consume it atomically at destination acceptance. Checks, token issuance and failed enqueue attempts cost nothing. For **Approve once**, have the resource owner prepare an immutable operation. For example, the package registry must bind approval to the actual source, including streamed content. A stream name alone cannot identify the reviewed bytes. Keep publication, launch and persistent grants separate.

## Validation strategy

**Baseline.** The [three-host scenario](../../crates/aos-native/src/authorization_scenario/delegation.rs) exercises the current actor-bound model. A worker can list, cannot open, reconnects without its delegator and loses access on parent revocation. The [browser scenario](../../scripts/js/token-auth.test.mjs) exercises a browser owner and native recipient. [Core tests](../../crates/aos-core/src/authorization/delegation.rs) cover fixed parents, independent grants, pinning, narrowing, invalidation, continuation and replacement. These tests do not establish durable identity, restoration of pins, recovery of approval outcomes or gateway authorization.

**Role revisions.** Exercise the [upgrade example](#automatic-upgrade-or-reacquisition) with an existing grant, cached credentials and a restart. Verify that changing the default alone preserves search, migration to revision 2 removes it and revision 3 adds nothing until separately authorized. Compare retention with invalidation. Invalidate a delegated parent’s revision and check its descendants and an independent grant. Invalidate an approval grant’s revision and verify that earlier use grants with valid pins survive. Race a batch replacement with revocation. Test a narrowed approval parent followed by replacement and restart. Check that the old child remains limited. Publish a new action and verify no pinned role picks it up.

**Deadlines.** Test the [release example](#limiting-access-in-time) just before and exactly at each deadline. Include a stricter child, an overlapping independent grant, a host restart, a cached credential and a live subscription. Verify approval authority and the resulting assignment expire independently.

**Approval versus delegation.** Give two assistants equivalent write access, with delegation enabled for only the first. Retag the permission and then remove the authorizer’s ability to approve new write grants. Check that the first still permits an in-scope delegation without another prompt, the second fails as a parent and neither allows greater authority than granted.

**Identity and grant scenarios.** Use actual launch, policy, storage and resource services. Run the allowed operation and its closest denial for each case.

- Give two reviewers equivalent project access, one durable and one execution-constrained. Restart the assistant. Both reviewers retain access. Resume each reviewer after a crash, an authorized update and a host restart. Only the durable grant permits fresh reads. Verify stale credentials, exact references and old stream handles fail.
- Try to claim an existing identity by address, checkpoint, cloned package or concurrent start. Verify that only the authorized execution can initiate calls. A supervisor allowed only to resume cannot change the approved code or isolation profile. Retire the identity and verify that neither resumption nor creating a new actor at the same address recovers its grants.
- Reject an unknown, mismatched or retired reference and race replacement against grant issuance. Reject `delegable: true` with an execution constraint for direct, delegated and approved assignments. Check that execution-constrained grants remain usable within scope but are absent from parent discovery. Submit one directly as a parent and require rejection even with an overlapping eligible grant.
- Retire a delegator while a child still has access. Restart the policy host and verify the surviving branch remains revocable by its original parent ID. Revoke while the recipient is offline, then resume it. A checkpoint cannot undo revocation. An independent grant still works.
- Restart the project provider and verify existing grants against its original `ResourceId`. Substitute a different project at the same path or change the authorized effects. Reject silent inheritance or expansion. Repeat through a reauthenticated gateway, verifying the same enrolled peer and context before restoring access.

**Gateway scenarios.** Use real native processes and browser peers in both directions. Capture each host’s authorization decision and the actual service result.

- Verify that native and browser gateway links carry no routing JWTs, token acquisition or token revocation snapshots. Test a failed peer binding, altered traffic, disconnect before acknowledgment and revocation on B while A still has local permission. Never treat a missing JWT as permission to downgrade an existing connection.
- Trace a read from A to B. A’s evaluator sees the reviewer and a resource on the gateway for B. B’s evaluator sees the gateway for A and the real project. Neither lookup consults a peer table, remote registry or another `_auth`. Compare the same role and action on an ordinary local actor.
- Grant only one of two actors on A a local read. Verify denial for the other before sending, including with cached credentials, direct SDK calls, wildcard sends, new subscriptions and streams. A generic message to the gateway must not expose arbitrary forwarding.
- Limit the gateway’s visible exports on B and further restrict one caller on A. Verify both discovery filters. Change a target after discovery and reject a stale grant. Exercise two concurrent callers through one gateway and verify that replies, errors, cancellations and subscription updates reach only their intended recipients. Give both actors read and resolve rights. Copy a private stream reference between them and require denial on A before forwarding or transferring bytes.
- Give X and Y identical session factory access. Let X open a session and receive authority over that child alone. Try to close it as Y using a copied reference, direct SDK call and reused address. Require denial on A before forwarding. Exercise the [copy example](#copying-two-files-across-hosts) through the same gateway with two source files and one destination.
- Attempt to select another gateway using a message field or trigger inbound delivery from a local application. Check that B enforces its own gateway’s actual scope regardless of the reported origin. Remount a different peer at the same alias, change login and replace a gateway. Check that no previous route, grant, reply or subscription transfers.
- Log two browser tabs into the same account. Verify separate gateways and concurrent access to shared projects. Try to use the other tab’s reply, subscription or private stream. Reload one tab and confirm that it receives a fresh identity while the other tab continues working.
- Revoke a local reviewer grant on A. Separately revoke B’s grant to its gateway for A with A offline. Verify local denial in the first case and owner denial on reconnect in the second. Include independent grants, queued work, credentials cached before revocation and an accepted transfer.
- Deny delegation to the gateway for C when the gateway for A only has use rights. With explicit sharing permission, verify a direct read from C while A is offline, local revocation on C and revocation of B’s selected parent. Exercise two partial grants, a stale parent and a replacement worker.
- Confirm that no upgrade turns a remote actor grant into a gateway grant. Exercise [IPP restoration](../../scripts/js/ipp-app.test.mjs) alongside legacy registration grants, durable and execution-constrained grants and fresh peer enrollment.

Repeat with optional cleanup enabled. Drop, delay and duplicate notifications. Check that the authorization results are identical without cleanup, that reclaiming a retired intermediary preserves dependent grants and that a separately authorized revocation still cascades. Verify bounded storage during repeated creation and retirement.
