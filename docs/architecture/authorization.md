# Authorization

Async role lookup accepted October 23, 2026; actor/host action declarations and authorization-owned role policy accepted November 3, 2026. Implementation authorized November 3, 2026. The [native authorization guide](../../crates/aos-native/AUTHORIZATION.md) documents the implemented APIs, enforcement and limits.

The [AOS authorization review](../authorization.md) traces login, actor identity, policy, approvals and enforcement to their implementations and verification scenarios. The [scoped authorizer design](#scoped-authorizers) extends the current operator workflow. Separate approval and grant revocation is implemented for Web operators. Child authorizers remain proposed.

## Actions and policy ownership

Actors declare actions and the resource types those actions apply to. The host declares its system actions through the same model. A resource type describes an operation's target; a resource instance identifies the particular target being protected. Action identifiers belong to an authenticated owning namespace so unrelated providers can use the same short action name without sharing authority. Declaring an action grants no permission to invoke it or administer another provider's actions.

The authorization system owns role definitions, role-to-action mappings and scoped assignments. In the [gateway design](#cross-host-delegation), an assignment associates a local actor with a role within a local resource scope. The same rules apply to a gateway and to any other actor. Roles can combine actions from several providers or resource types. A project reviewer can receive filesystem reads, language queries and observation access through one role. Actors check actions on resources without hardcoding the role names that grant them.

Actors and packages may supply suggested roles through the administration interface. Publishing a package or declaring an action does not assign a role or activate a policy change. Today the general administration API requires administrator authority to publish, activate, assign or revoke roles. In the current [web deployment](ipp-worlds.md), the server authorization actor also accepts scoped operations from the signed-in browser authorization actor. The server chooses eligible subjects, exact targets and requestable actions, checks the authenticated principal on every review and owns the resulting policy. An actor can request a role only for itself. A pending request conveys no additional authority.

Under the [named resource group design](../architecture.md#named-resource-groups), the host derives required checks from the target’s registered message contract. Check the message action on the actor and each declared action on every resolved resource in its group. Different grants can authorize different operations within a call. A missing permission rejects the whole delivery. Keep the resolved references and the authority used for all checks with the accepted delivery. Provider checks, including guards on specific resources, still apply. The [cross-host example](../plans/delegation.md#copying-two-files-across-hosts) follows these checks on both hosts.

### Administrative permissions

**Accepted direction, pending implementation.** Give operators an ordinary, revision-pinned **Administrator** role that combines the following independently grantable permissions. Each operation checks its permission on the actual target. An installation can grant a smaller set within a workspace or for a specific actor. The role name has no special meaning to the evaluator.

| Area | Independently grantable operations |
| --- | --- |
| Policy | Inspect authority paths, publish a role revision, activate it, invalidate a revision, migrate one assignment, assign a role, revoke an assignment |
| Approval | Delegate approval authority within an eligible parent grant |
| Credentials | Register a credential, authorize a registered credential for use |
| Interfaces | Configure an authorizer |
| Installation | Update an actor while retaining its durable identity |

A scoped administrator can assign only the effects its mandate allows. Use the same containment check for direct assignment, delegation and approval. Check the role and revision, actions, resource scope, eligible requesters and recipients, login, persistence, execution constraints and time limits. Check whether the recipient may delegate and to whom. A child can only narrow those limits. Default to no onward delegation. For example, an administrator allowed to assign project reads within Engineering needs explicit authority to let a recipient share those reads. Sharing remains limited to Engineering. A delegation or approval still needs one eligible grant covering all its effects.

Authorize migration on the individual assignment within the operator’s mandate. Authorize invalidation on the role definition because every scope using that revision can lose access. A project administrator with migration rights on one project cannot invalidate a shared role or migrate a grant on another project. Revocation, migration and invalidation are independent permissions. Apply the same limits to role edits and migrations. A project administrator cannot turn a project role into Administrator. Registration alone confers no approval authority. Preserve the existing right to revoke one’s own delegation separately from general revocation.

An approval grant may cover administrative permissions when its bounds explicitly allow those effects. For example, an authorized YubiKey can approve granting an installer permission to update one actor. The installer can repeat updates within the grant’s limits. A one-time review of a particular build would need [operation-specific approval](../plans/delegation.md#additional-constraints-for-review). Show who can approve an installation alongside who can perform one, including which grants the replacement could use.

**Identity-preserving updates are administrative installations.** By default only administrators may replace the code, dependencies, configuration or sandbox of an existing actor while retaining its `ActorId`. Access Control tags this permission High by default. The host checks update permission on the target even when the caller can already publish packages or resume the actor. Treat anyone with this permission as trusted with all the actor’s durable authority, including approval grants. See the [replacement rules](routing-discovery.md#actor-and-resource-identities) and [administration example](../plans/delegation.md#administrative-roles-and-actor-updates).

### Self-development

The [Studio launcher](ipp-worlds.md#supervised-browser-development) owns a local AOS authorization service outside the release being built or replaced. It maps private credentials to session subjects, checks revision-pinned actions through the shared Rust policy and issues a new local operator identity on startup. Only this operator can administer links. Neither a browser actor nor a replacement host supplies the subject, the scope of a release operation or the policy used to authorize it. The native console is a local operator interface. The developer account, launcher, installed policy helper and explicitly selected native builds are trusted.

Each link can observe limited progress. Grant read and edit per project, build and reproduce on the installation, deploy on one exact release, and recovery on the installation. Edit requires read. Deployment is high risk because the host starts a native executable with the developer’s OS privileges. Recovery can restart the active release or return to its saved predecessor. It cannot select an arbitrary candidate. A launcher-controlled fallback after a failed start or process exit uses its own recovery authority. Preview credentials and startup receipts stay separate from ordinary observation.

Revoking a link withdraws that subject’s grants, closes its observations and cancels pending operations. Recheck authority before committing edits or changing the active release. Revocation cannot undo a write or execution that has already occurred. Links and policy are local to the launcher lifetime. The replaceable preview’s Access Control service cannot grant or revoke them.

### Read-only development from Chat

An operator may enroll a trusted AOS checkout and an IPP checkout on a Linux Chat server. The server owns a [development actor](../../apps/ipp/README.md#inspect-aos-and-ipp-from-chat) with a separate read action for each project. Only a live Chat execution with the applicable grant can request source. The actor chooses the root from the authorized action, checks the sender and root identity before work and before releasing a reply, and binds saved permissions to the selected installation. Changing either checkout root requires a new approval. Access includes local changes and sends results to the conversation's provider.

The actor uses a private, read-only adapter to Studio's source filters and sandboxed language sessions. It exposes no editor, test, launcher or deployment authority. Current checkout revisions and packaging metadata are separate observations. A running build can predate local changes.

The server sends the requesting Chat execution an `auth.access.decision` inbox event on a request decision or withdrawal of its issued grant. The conversation can wake while idle or queue the event behind active work. A notification grants nothing. The actor checks its current permission on use. A replacement execution cannot inherit a pending notification.

### Project workspace grants

**Accepted direction, pending implementation.** The [workspace manager](rust-lsp.md#workspace-manager) checks catalog discovery, creation from an approved source and opening a particular workspace separately. None of these operations assigns rights over a checkout. The authorization service grants access to the exact workspace. Sharing a manager, repository, commit or filesystem path gives no access to a sibling or replacement. Never copy a blanket set of child permissions to the opener.

One reader grant covers files and semantic queries within that workspace. Policy grants build, test, run and debug actions independently. Reading an approved build product can be allowed independently of reading its source or requesting a new build. Declaring a dependency or suggesting a [tool or skill](agent-skills.md) cannot extend a grant.

### Administration and recovery

**Accepted direction, pending implementation.** A full administrator can change approval policy within the assigned scope. Grant a GUI or remote operator only the permissions intended for that interface. A GUI used to review a prompt gains no authority to edit policy by displaying the Administrator’s controls. The [Administrator actor](#administrator-and-coordinator) verifies the operator, their authority and the exact edit independently before using its own authority. Neither the GUI nor the Coordinator can act through a more privileged session by supplying an operator ID.

Each host chooses how to authenticate administrative changes. Production might require an OS-authenticated console or a designated administrative passkey even when a password suffices to review project reads. Protect changes to that configuration through the same administrative boundary. List every accepted route in the authority view. A full Administrator and the authentication components it relies on are trusted within their assigned scope.

Implement authenticated message references before relying on forwarded operator instructions. For scoped operators, bind the authenticated operator to a host-controlled local actor with its own mandate. That actor sends the exact instruction to the Administrator. The Administrator references that [authenticated delivery](../architecture.md#authenticated-message-references) when applying the edit. Local `_auth` checks the instruction, its intended recipient, the live operator mandate and the Administrator’s own rights on the same effects. Require both, even if the Administrator missed a limit. A shared frontend authenticates only itself. Without a trusted operator binding, it can exercise only its own explicitly assigned rights. Keep bootstrap and recovery separate.

First setup and recovery after losing administrative access are host-local operations authenticated by the operating system. They are outside the Administrator role and cannot be invoked by an actor, approval, gateway or Web login. An authorized host operator can bootstrap an ordinary scoped grant on a headless server. Record its origin and resulting grant ID in the host audit. An administrator with an existing assignment right can still restore someone else’s access within that right.

Access Control offers an authorized, read-only view of [who can authorize an effect](../plans/delegation.md#who-can-authorize-an-effect). Include approval grants and ancestors, direct assignment, onward delegation, gateway authority and the ability to change credentials, policy or trusted actors. Distinguish current paths from permissions that could create a path. Include indirect administrative approvals, browser login delegation and proxy assignment. Bound the depth and size of the query. Mark truncated, restricted or unresolved paths as incomplete. Identify host recovery as an external trust assumption. Never infer exclusivity from a tag, the Coordinator’s narrower eligibility lookup or an incomplete view.

### Representing a user

The [host and session proposal](host-sessions.md#who-can-grant-access) separates the actor that manages a resource from the local actor allowed to administer access on a person's behalf. A login establishes an authenticated session. Its age, the approval grant's lifetime and the resulting use grant's lifetime are separate checks. See [remote review](host-sessions.md#reviewing-access-on-another-host) for the distinction between signing in and confirming an exact decision.

## Durable grants

**Accepted direction, pending implementation.** Every policy grant names the recipient’s local `ActorId`, a [pinned role revision](#pinned-role-revisions) and a scope rooted at a local `ResourceId`. These [identities](routing-discovery.md#actor-and-resource-identities) survive authorized restarts of the actor, resource provider and host. The host supplies the authenticated caller’s identity and current `ActorRef`. Addresses, registration IDs in actor payloads and saved checkpoints cannot establish either identity.

| Grant to a reviewer | Which executions can use it? | Can it be a delegation parent? |
| --- | --- | --- |
| `ActorId` only | Any authorized execution of that actor while the grant is valid | Only if explicitly delegable and otherwise eligible |
| `ActorId` with `constraints.execution: ActorRef` | Only the specified execution of that same actor | Never |

When issuing an execution-constrained grant, verify that the exact reference belongs to the intended recipient and is current. Reject a stale or mismatched reference and reject `delegable: true` with an execution constraint. Without the constraint, a resumed actor can use the grant while it remains valid. Never drop a supplied constraint to make a request succeed.

At each new authorization check, match the subject and, if present, the recipient’s execution against trusted local context. Apply the same rule to cached authority, approvals and provider checks. A replacement execution cannot use the old constraint, even after an authorized update of the same identity. An independent grant may still permit the action. Ending an execution does not undo [accepted work](#accepted-deliveries-and-cancellation).

### Grant deadlines

**Accepted direction, pending implementation.** A use or approval grant can carry `constraints.notAfter`, an exclusive absolute deadline evaluated by its issuing host. The deadline alone does not prevent delegation. For delegation, the earliest deadline on the selected chain applies even when the child omits it. Reject an explicit extension. A child may specify an earlier deadline. Time limits combine with execution constraints and persist across restarts without resetting.

Check the effective deadline at issuance, delegation, approval commitment and every new use, including cached authorization, subscription updates and live transfer checks. A cached credential cannot extend authority. Expiry prevents new authorization and leaves already accepted work subject to the [usual cancellation rules](#accepted-deliveries-and-cancellation).

Deadline enforcement assumes reliable time on the issuer. Persist enough state to prevent any observed expiry from reversing on clock rollback or restart, including for descendants. If time cannot be established reliably, deny authority that depends on a deadline. An independent grant without a deadline can still authorize the operation. Apply the same rule to the acceptance window for a pending decision.

An approval grant’s own deadline limits when it can decide. Its assignment limits can independently require an expiry on the use grants it issues. Record the resulting deadline in the reviewed effects and the issued grant. The [approval provenance](#approval-provenance-and-revocation) creates no delegation dependency. An issued grant can outlive its approval authority if those limits allow it. See [the deadline example](../plans/delegation.md#limiting-access-in-time).

### Delegation and retirement

A delegable parent can issue either form of child grant within its scope and action limits. An execution-constrained child can use its grant but cannot pass it on. Exclude grants pinned to an execution from delegable grant discovery and reject direct attempts to use one as a parent, even by ID. Only the **recipient’s** execution matters. A child grant never depends on the delegator’s continued execution.

| Event | Consequence for new use |
| --- | --- |
| The assistant stops, restarts or updates | Its reviewer keeps either form of grant. |
| The reviewer resumes after a crash or authorized update | A durable grant still applies within its time limits. A grant limited to the previous `ActorRef` does not. |
| An identity is permanently retired | It loses its own access. Keep the parent records needed by surviving descendants so their limits and revocation path remain intact. |
| The owner revokes the selected parent | That branch loses authority, including execution-constrained children. Independent grants survive. |
| The host restarts | Restore current policy, including revocations and delegation ancestry. No old `ActorRef`, token or private handle becomes valid again. |

**Today.** The [router](../../crates/aos-core/src/routing.rs) issues registration IDs. The [current continuation logic](../../crates/aos-core/src/authorization/delegation.rs) can move direct grants on a chosen restart but retires grants delegated to the old registration. Current [Web restoration](#enforcement-boundaries) covers selected approvals. The [implementation plan](../plans/delegation.md#identity-and-grant-lifecycle) separates that baseline from durable policy.

## Async lookup and trusted context

**Current implementation.** Router-managed JWT authority accepted and implementation authorized November 13, 2026. This supersedes resolving role mappings separately for every message: the built-in authorization system issues scoped JWT access tokens from RBAC policy, and routers acquire, cache and attach them without actor participation. Local deliveries share a host-owned validated token entry; cross-host delivery carries the signed credential. Tokens identify their issuer, sending actor, destination authority/resource scope, policy dependencies and expiry. A receiving actor cannot reuse the caller's token for its own sends. User login and machine authentication can supply trusted identities through OAuth/OIDC, but deployment of a particular identity provider or login UI is separate from this routing change.

Each native/browser host owns a bounded token store. Verified claims are immutable. An atomic optional shared reference publishes an immutable revocation record containing its reason, time and cancellation mode. Issuers retain revocation history; receivers synchronize authenticated updates and reject new acceptance when their revocation view is stale. Cache eviction cannot resurrect a revoked token. Policy changes invalidate affected issuance snapshots; renewal evaluates current grants. Acceptance and revocation are ordered so queued cancellation cannot miss an in-flight insertion. Existing accepted work retains its context and follows the selected future/queued/running policy; ordinary expiry only prevents new acceptance. The implementation must document persistence, peer trust and freshness boundaries explicitly.

The host supplies an asynchronous interface for role and permission lookup. At each recipient's acceptance boundary, the host validates the applicable token and stores a shared reference with the accepted message. Dispatch and caller checks use its claims without resolving current roles again. Actor-provided JSON, including altered sender or grant fields, cannot establish authority. The top-level `@aos` package exposes these primitives. Independent self checks and new operations use current authority; forwarding a message creates a new authorization decision under the forwarding actor's own token.

Receiving hosts evaluate remote actor identities against their own configured assignments. The destination host issues the token for its own resources; a remote sender cannot grant itself access by signing its own claims. The sending router acquires that grant over the host link and caches it. Each acceptance validates the destination issuer/audience, sender identity, recipient instance, expiry and revocation state. Correlated replies receive a separate grant bound to the outstanding request and its expected participants; that grant permits no general actor operation.

Token-capable peers prove possession of their Ed25519 key over both connection greetings and fresh challenges. A host pins each seen runtime instance to that key for its lifetime. Initial peer enrollment is still a deployment trust decision: the runtime cannot independently verify that a newly connected host is honest about its own actors. These development transports do not provide encryption, OIDC login, or a persistent external trust directory. Use a trusted transport boundary; do not treat the loopback demo listener as a public authorization server. Strict hosts reject unsigned control delivery. The explicitly trusted native demonstration mode retains legacy controller compatibility.

Today routers use signed JWTs for message authorization. Binary adapters retain their short-lived, single-use transport tickets backed by host-held identity and live policy. Those tickets carry no role policy and do not replace subsequent permission checks.

## Cross-host delegation

**Hosts are the cross-host trust boundary.** Each host represents its peer with a [local gateway actor](routing-discovery.md#local-gateway-actors). This accepted direction awaits implementation. From `_auth`’s perspective every check is local. It takes a local actor, action and resource. It has no peer principal type, mount table, remote grant tree or remote policy lookup.

The gateway serves two purposes. It exposes a mounted subtree as resources that local actors can be granted permission to use. It also acts as the local caller for requests arriving from the peer. The transport and router bind that caller to the authenticated connection. An alias, a claimed sender or a role supplied by the peer cannot confer authority.

### Two checks for a remote operation

A runs the assistant and mounts B as `/server`. B owns the project and mounts A as `/browser`. A reviewer on A requests `read-lines` on `/server/projects/aos`.

| Local check | Subject | Resource | Action |
| --- | --- | --- | --- |
| A before forwarding | Reviewer’s `ActorId` on A, with its `ActorRef` if constrained | Local `ResourceId` for the project exposed by A’s gateway for B | `read-lines` |
| B before accepting | Local `ActorId` of B’s gateway for A, with its `ActorRef` if constrained | B’s `ResourceId` for the project | `read-lines` |

Each host checks its own grants. No actor on A automatically inherits the receiving gateway’s rights. Granting the reviewer access on A cannot make B accept the call. A cached credential cannot bypass either check. The project still enforces its own resource constraints.

For [named resource groups](routing-discovery.md#routing-named-resource-groups), A checks each local proxy and B checks each corresponding resource. For a returned session actor, access to the factory alone gives no authority to control that session. Each host scopes its own grants to the session. A returned reference confers no rights by itself.

Grant B’s gateway for A only the effects B is prepared to expose if A is compromised. A controls the actor identities it reports. B can verify its gateway registration and record the authenticated peer and reported origin separately. A remote `ActorRef` remains useful for routing and attribution. It cannot prove which code ran on A.

### Local authorization on gateway links

**Accepted direction, pending implementation.** Gateway links carry no routing JWTs. A checks its local caller before forwarding. B authorizes its own gateway at acceptance and retains that local authorization context for the delivery. Local token caches, revocation and cancellation remain local implementation concerns. A never acquires or refreshes a B-issued routing token. Neither host needs the other’s token revocation snapshots.

Before switching from the current routing JWTs to [gateway links](routing-discovery.md#local-gateway-actors), require peer authentication, integrity and confidentiality throughout the session, including control messages, approval details and separate binary channels. Gate traffic on live connection authority. Keep any trusted development transport explicit and separate. Reply correlation, explicit cancellation and single-use binary tickets retain their own checks. A timeout still leaves acceptance uncertain.

### Sharing beyond the caller’s host

Within a host, delegation retains one explicit parent and can only narrow its scope and actions. The delegator queries local `_auth` even for a mounted resource. Discovery reserves nothing. At delegation, the host rechecks that the selected parent alone covers the full grant. The [optional execution constraint](#durable-grants) can restrict the child to its recipient’s current local execution.

For a worker on C to call B directly, B grants its own gateway for C access. B’s operator can do so directly. Alternatively, B can explicitly permit its gateway for A to delegate a subset of its grant to B’s gateway for C. The gateway layer resolves the intended recipient to the enrolled gateway’s local `ActorId` on B. B’s `_auth` checks an ordinary delegation between two local actors and retains the selected parent dependency. Permission to use the project alone cannot authorize this delegation.

C scopes its own worker on the project resource exposed by C’s gateway for B. C can call B directly while A is offline. Neither B nor C needs A’s local actor assignments. This restricts independent access to B. It cannot prevent a compromised A from sharing data it has already read.

### Revocation and observation

Revoking the reviewer’s local grant on A prevents new use through that branch on A. Revoking the grant to the gateway for A on B stops new acceptance under that grant on B, including derived gateway grants. A direct, independent grant to the gateway for C survives. Neither host waits for a remote acknowledgment. Local withdrawal cannot recall messages already sent. [Accepted delivery and cancellation rules](#accepted-deliveries-and-cancellation) apply to the bindings known locally. B cannot cancel by an internal A grant it never observes.

[Lifetime subscriptions](routing-discovery.md#actor-lifetime-subscriptions) are optional cleanup. No notification is needed to enforce a recipient’s execution constraint. Local retirement does not revoke a gateway grant on another host. A link loss alone never revokes a delegation tree.

[Forgetting a peer](routing-discovery.md#peer-enrollment-and-removal) withdraws its connection grant and retires its local gateway identity. This ends the gateway’s own access. Revoking a project grant to stop its entire delegated branch is a separate action.

**Implementation boundary.** The current [delegation API](../../crates/aos-native/AUTHORIZATION.md#delegation) can record remote actors as grant subjects. The [transition plan](../plans/delegation.md#gateway-implementation) replaces this with local checks and keeps peer authentication, link protection and address translation outside `_auth`. No existing remote actor grant automatically becomes a gateway grant.

## Scoped authorizers

**Accepted direction, pending implementation.** Access Control remains one application with a single request interface. Its Administrator, Coordinator and authorizers are separate actors with distinct authenticated identities and grants. Local `_auth` stays outside the application. It owns grant policy, eligibility, enforcement and issuance. Today’s [Web operator workflow](#approval-provenance-and-revocation) still uses a private operator channel and a fixed grant hierarchy.

### Administrator and Coordinator

| Actor in Access Control | Responsibility | Authority |
| --- | --- | --- |
| Administrator | Verify an operator’s intended policy change and configure authorizers | Scoped administration permissions and the delegable approval parents needed for that change |
| Coordinator | Receive requests, resolve effects, find eligible authorizers, arbitrate replies, submit decisions and publish outcomes | Scoped lookup, routing, submission and observation. No approval parent, assignment, delegation or authorizer management rights |
| Each authorizer | Evaluate its own evidence and decide an offered request | Its own scoped approval grants. No authority follows from being in the application |

The Administrator authenticates the operator and verifies the exact change through a trusted administrative interface independent of the Coordinator. An ordinary request or a message from the Coordinator cannot authorize a grant edit. Local `_auth` checks the Administrator’s permission for the operation and target. The actor’s name and the [Administrator role](#administrative-permissions) are distinct. Grant the actor only the permissions its duties require.

The Coordinator owns pending requests, offers and subscriptions. It can handle a request while the Administrator is idle or stopped. The [Shell GUI](ipp-worlds.md#trusted-approval-surfaces), [Voice](media-voice.md#trusted-voice-confirmation), [WebAuthn](#webauthn-authorizer), [CLI](../plans/delegation.md#headless-pairing) and [automatic](#automatic-authorizers) authorizers each answer the Coordinator. Their integration evidence stays private.

### Project access by passkey

![The Administrator delegates approval grant W7 to WebAuthn through _auth. For request R42 the Coordinator routes a phone approval and submits the original decision. _auth issues read grant U19 to the assistant for project P7.](access-control-flow.svg)

In the [phone walkthrough](../plans/delegation.md#approving-project-access-from-a-phone), the operator configures `W7` once. The Coordinator can then submit WebAuthn’s decision on `R42` without invoking the Administrator. Only the assistant receives `U19`. The project still checks each read.

### Delegating approval authority

On A, an operator gives the Administrator actor a bounded, delegable approval grant and permission to delegate within it. A **use grant** lets its holder perform an action. An **approval grant** lets its holder authorize a use grant for an eligible recipient. Neither implies the other. General policy administration and the existing Web operator’s `auth.access.change` permission are separate.

After verifying the operator’s instruction, the Administrator selects one parent grant and asks `_auth` to delegate a subset directly to the authorizer’s `ActorId`. The Administrator may [constrain the grant](#durable-grants) to that child’s current `ActorRef`, which prevents further delegation. The child inherits one fixed parent and the [assignment limits](#administrative-permissions) on that parent. Permission to delegate approval authority and permission to issue a delegable or persistent use grant are distinct. A child actor gains nothing by its position in the hierarchy. Requester and recipient eligibility follow the selected grant, including when either is the authorizer itself.

The Coordinator can make a read-only eligibility query for the application’s registered authorizers in its assigned workspace. A’s `_auth` returns only eligible authorizer and grant pairs for the request’s resolved effects. It verifies the current registrations and applies the same policy at commitment. One live approval grant must cover the whole request. Looking up an eligible pair conveys no authority to use or change that grant. The Coordinator tracks availability and presentation preferences without duplicating permission policy.

### Per-host approval tiers

**Accepted direction, pending implementation.** Low, Medium and High are optional tags on permissions in each host’s Access Control application. Access Control associates a tag with a provider’s resource type and action in its local catalog. Operators use the tags to group permissions and prepare approval grants. Providers may suggest tags. The host operator can choose different tags and override any suggestion for an individual permission, authorizer or credential.

**Tags are administrative metadata.** `_auth` has no concept of tiers. Access Control keeps tags out of permission records sent to `_auth`, role revisions, grants, eligibility lookups, decisions and credentials. A tier has no inheritance or enforcement semantics. Two hosts can tag the same permission differently. The same grants yield the same authorization decisions with all tags removed.

**Applying a configuration.** Access Control can suggest a set of permissions for an interface, show how it differs from existing approval grants and let an authorized operator edit the selection. The Administrator independently verifies the operator’s selection before applying [ordinary role and grant changes](#delegating-approval-authority) through `_auth`. Respect the selected parent, recipient, workspace, resource, action and assignment limits. A saved tag edit alone leaves pinned revisions, pending offers and all grants unchanged.

For example, [retagging file reads](../plans/delegation.md#changing-the-tag-on-file-reads) can suggest removing read approval from Voice. Once the operator removes that permission from Voice’s approval grant, a pending reply under that grant fails the normal live check. Earlier read grants remain valid on their own terms. An operator can [find and withdraw selected grants](#approval-provenance-and-revocation) separately.

**Approval and delegation.** Review the complete assignment, including whether it permits delegation. A holder exercising that explicit right can [delegate within one live parent](#delegation-and-retirement) without another approval. To require a separate approval for every new project writer, issue non-delegable write grants and remove any existing authority to delegate writes.

**Protect administrative authority.** Grant management and credential enrollment require their own permissions. Establish the first trusted credential through [protected host setup](#administration-and-recovery). To reserve an approval path, restrict equivalent authority through other authorizers, direct assignment and gateways. Today’s [Web operator](../../apps/ipp/ACCESS.md#stop-approvals-or-withdraw-access) retains direct assignment rights within its catalog. A High tag cannot restrict those rights.

### Routing and enforcement

The Coordinator calls local `_auth` for `approval.resolve` with an [authenticated reference](../architecture.md#authenticated-message-references) to the original `access.request`. Verify its type and that this Coordinator execution received it. Derive the requester and login or workspace from trusted context. Check who can request access for the intended recipient. Resolve the original request’s resource, actions, pinned role, delegation, execution and time limits. Bind those facts to an immutable request revision at the issuer. The Coordinator can neither name a different origin nor change the effects. Reusing the same delivery cannot create a second logical request.

Each offer and pending prompt belongs to the exact participating executions. A restarted actor cannot replay a stale decision. The Coordinator can notify multiple eligible authorizers and coordinate which one actively prompts. Each child validates its own inputs and returns a decision to the Coordinator. Raw events, audio, transcripts and confirmation proofs stay inside that integration.

The Coordinator serializes decisions for the pending revision. It sends a new `approval.commit` request to local `_auth` with the resolved assignment and an [authenticated reference](../architecture.md#authenticated-message-references) to the authorizer’s original `access.decide` delivery. The host identifies the exact authorizer, the Coordinator execution that received the decision and the original contents. A caller-supplied approver, decision or cause ID cannot establish these facts.

The Coordinator checks that the offer is open. For either approval or denial, `_auth` verifies that the Coordinator may submit, that the original recipient matches that caller and that the child’s answer covers the submitted offer and the exact effects stored for the authenticated request revision under one live approval grant. Reject an unknown, superseded or expired record even with a genuine answer. Check the deciding execution, grant ancestry, requester, login, target, pinned role revision and assignment constraints at commitment. Neither the Coordinator’s submission permission nor the Administrator’s parent grant can substitute for the authorizer’s decision and grant. For local approval, issue the assignment and record its provenance atomically. A valid denial issues nothing. Discovery grants no rights. Changed effects require fresh review. See the [submission example](../plans/delegation.md#submitting-an-authenticated-decision).

If B already permits its gateway for A to read a project, an eligible authorizer on A can approve the reviewer’s access on A’s local representation of that project. B sees an ordinary request from its gateway when the reviewer reads. No approval request reaches B.

Changing an assignment on B requires a separate approval grant to B’s gateway for A. A checks its child locally. The authenticated reference ends on A. B binds its own request record to the authenticated local gateway as origin and checks that gateway’s authority and the exact local recipient, resource and effects when creating the assignment. Both checks use local `_auth`. The gateway resolves the route and translates resource references. B needs no copy of Access Control, Voice or A’s UI evidence. The gateway needs a separate use grant to use the resource. It can approve such a grant for itself when both requester and recipient limits permit it.

The first valid decision settles the request. A denial is terminal. Unavailability confers no access. The Coordinator withdraws other offers and publishes the result to the requester through the same subscription used on reconnect. An approved assignment can permit repeated operations. Each operation still undergoes ordinary authorization and provider checks.

**Trust boundary.** A compromised Coordinator can suppress requests, delay outcomes or choose among eligible interfaces. It cannot issue a grant on its own, create a new approver or fabricate an authenticated request or decision. This depends on isolating the Administrator’s credentials and trusted input from the Coordinator. The Administrator is trusted within its granted scope. An authorizer can approve any eligible request in its scope without prompting. Audit identifies the actors involved and cannot certify a human interaction. B records its own gateway as the approving actor. Any child attribution comes from A. If A is compromised, the attacker can exercise the full authority B delegated to it.

If B requires its own WebAuthn verification, give the appropriate authorizer on B the approval grant and withhold equivalent approval authority from peer gateways. A’s report of a successful prompt conveys no authority on B.

### Automatic authorizers

**Accepted direction, pending implementation.** Every authorizer, including an automatic one, can decide for any requester and recipient covered by its approval grant. Check the authenticated requester and the actual recipient independently when they differ. Use the same checks when either identity matches the deciding actor. A limit can name individual actors, a class defined by the host or any actor. Class membership includes the holder on the same terms as every other member. An eligible authorizer can approve its own access if the recipient scope includes it. To require an independent approver, restrict the eligible identities accordingly. Apply the same rule to a gateway acting as a local approver. Ownership, spawning and supervision confer no approval rights and introduce no further restrictions.

The authorizer may consider a requester’s explanation as untrusted input. Keep it separate from the owner-resolved effects. It cannot change the assignment or widen approval authority. When setting scope, account for what the authorizer can obtain through actors it controls. For example, it could approve a reader it launched and ask that reader for the results.

The first valid approval or denial settles the revision even while a person is reading a prompt. The Coordinator closes outstanding prompts and identifies the deciding actor. To require a human decision, withhold automatic approval authority for those effects. See the [automatic authorizer scenarios](../plans/delegation.md#automatic-authorizers).

### WebAuthn authorizer

**Accepted direction, pending implementation.** A server-side Access Control child acts as the [WebAuthn relying party](https://www.w3.org/TR/webauthn-3/) for FIDO2 security keys such as YubiKeys and for mobile passkeys. It owns credential enrollment, challenges, verification and the private review interface. A verified approval is sufficient to submit the decision without a second operator click. The Coordinator and `_auth` apply the [same decision rules](#routing-and-enforcement) as for other children. Public keys, assertions, device checks and user interaction evidence stay inside the integration.

**Scope each credential separately.** An authorized operator enrolls a credential for a principal and workspace. Enrollment alone conveys no approval authority. The Administrator delegates a distinct approval grant to the WebAuthn child for each enrollment and scope. The child binds the verified credential to that exact grant. It cannot combine scopes or substitute another credential’s grant. The child is trusted across all grants it holds. The policy audit identifies the deciding actor and grant. Only the authorizer can attribute that grant to a particular enrollment.

Changing this binding requires credential authorization and a fresh approval grant. Revoke the old credential’s grant when replacing it, cancel outstanding challenges and retain the association for audit. Record the operator and both grant IDs with opaque enrollment references inside the integration. A configuration edit alone cannot move `W7` to another credential. Expose the association to authorized reviewers without putting credential verification or enrollment semantics in `_auth`.

**Bind one decision to one review.** The server creates a fresh, expiring, single-use challenge and associates it with the exact offer, request revision, resolved effects, intended decision, reviewing session, credential and approval grant. The authenticator signs a WebAuthn assertion for the challenge. The server retrieves the reviewed facts from its own record. A login assertion, an earlier approval or a response to a changed request cannot settle this offer. The challenge expiry limits the review, independently of the resulting use grant’s lifetime.

**Trust the credential and review surface explicitly.** A host can trust a [synced passkey](https://www.w3.org/TR/webauthn-3/#sctn-credential-backup) for scoped approvals if it accepts use across devices. The authenticator can verify the user locally with Face ID, a fingerprint or a PIN. The server checks the signed [user verification flag](https://www.w3.org/TR/webauthn-3/#sctn-authenticator-data). A phone can display the request directly, or a trusted laptop can display it and use a YubiKey or a [nearby phone](https://developers.google.com/identity/passkeys/use-cases#sign-in-with-a-phone). A valid assertion alone cannot establish [what the user saw](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html).

Disabling a credential invalidates outstanding challenges and withdraws its approval grants through `_auth`. Preserve the historical association between approval grant IDs and an opaque enrollment reference for [independent withdrawal of issued access](#approval-provenance-and-revocation). The [phone example](../plans/delegation.md#approving-project-access-from-a-phone) follows one request through issuance and revocation.

### Approval provenance and revocation

**Implemented for [Web operators](../../apps/ipp/ACCESS.md#stop-approvals-or-withdraw-access).** Each host’s operator policy has an approval root and issues a fresh approval grant to the authenticated Access Control registration or connected browser operator delegate. This fixed hierarchy applies to the host’s existing Web catalog. Its provenance survives supported restoration. Approval grants do not confer operator management rights. The current trusted operator separately holds those rights and can explicitly reauthorize decisions. General delegation of approval scope to other actors remains proposed.

**Revoking approval authority and revoking issued use grants are separate actions.** Delegation creates a parent dependency. Approval creates a new use grant with its own scope, constraints and revocation path. The link to the approval records how the use grant was issued. The use grant never depends on the approver’s execution or continued authority.

| Action at the issuing host | Effect |
| --- | --- |
| Revoke an approval grant | Stop new decisions through that grant and its delegated approval descendants, including replies to pending offers. Previously issued use grants remain subject to their own terms. |
| Revoke a selected use grant | Withdraw that grant and its delegated descendants. Other grants issued by the same authorizer and its authority to decide future requests are unaffected. |

The issuing host’s `_auth` records approval provenance together with the use grant. Preserve the issued grant ID, the approving grant ID and its delegation ancestry, the authenticated local approver, the request and revision, the recipient, resource, approved effects and issuance time. Keep these links available to authorized reviewers for as long as a grant or its delegated descendants can still be revoked, including across restart, authorizer retirement and removal of the approval grant. Keep UI evidence inside the authorizer.

An authorized operator can find grants issued through a particular approval grant or branch and explicitly revoke selected IDs. Inspecting provenance or holding approval authority alone gives no right to revoke them. Ordinary [revocation and cancellation](#accepted-deliveries-and-cancellation) rules govern each selected grant. A past approval remains a historical fact after withdrawal.

Each host orders revocation against local issuance. If approval authority is revoked first, a pending decision cannot issue the grant. If issuance commits first, the grant remains discoverable and independently revocable even if the reply is lost. For assignments issued on B, B records its local gateway as approver and owns withdrawal. A records its deciding child and correlates the result with B’s grant ID. Revoking on A cannot withdraw B’s grants. See the [operator workflow](../plans/delegation.md#finding-and-revoking-issued-grants).

### Recovering an approval outcome

**Accepted direction, pending implementation.** The issuing host’s `_auth` records the first valid approval or denial durably. Approval commits the grant and its provenance in the same local transaction. Denial issues nothing. Identify the decision by authenticated request origin and workspace, request ID and request revision. Bind that key to the exact reviewed effects, including the role revision, recipient and constraints, and to the deciding actor and approval grant. Only one issuance can win for that request revision.

Within the retry window an authorized duplicate returns the original outcome and, for an approval, the issued grant ID and current status. After the request deadline return `expired` for another submission. Authorized outcome lookup remains separate. Conflicting decisions or changed effects under that key cannot issue another grant. Keep the outcome recoverable after withdrawal, restart and removal from the UI history. An approval followed by withdrawal must remain distinguishable from a request that never committed. Reacquiring access through approval requires a new request.

The Coordinator [recovers a lost reply](../plans/delegation.md#recovering-a-lost-approval-reply) through the request observation path. Serialize decisions across revisions of the same logical request at the issuer. While a submission could still commit, freeze that request, including replacement revisions. Reopen review only if the issuer confirms that nothing committed and makes any delayed attempt ineligible. A terminal outcome closes the request. Absence from the active grant list proves nothing about issuance.

If the Coordinator loses the original authenticated decision before submission, obtain a fresh decision after establishing that no previous attempt can still commit. Never reconstruct the reference from a checkpoint. Include an issuer-set, capped acceptance deadline in the authenticated request key. Match it against the immutable record and never extend it on resubmission. After cleanup reject expired keys and unknown records. Never reuse request IDs or treat a submission as a new request. Retain the provenance needed for audit and independent withdrawal. This guarantee covers grant creation and cannot establish completion of a protected operation.

## Token-store lifecycle

The store is internal to the host. Cache entries are indexed by issuer and token ID, and cache hits compare the exact signed bytes. Tokens have immutable decoded claims plus an atomic optional reference to a revocation record containing ID, reason, timestamp and cancellation mode. Accepted deliveries hold strong references until completion, including retained background work. Their authority does not count toward the cache limit. When such a token leaves the cache, the store keeps a weak reference to it, so a later revocation still reaches the delivery. Actor messages and inspection responses never expose a reusable signed credential or signing key.

The initial implementation uses Ed25519 signatures with a fixed JWT algorithm/type, five-minute access tokens and at most 1,024 cached entries. Expired or revoked entries are collected. Under pressure the oldest entry leaves the cache, so unfinished work never prevents the host from issuing a token. The limits on accepted deliveries bound the authority held outside the cache. Revocation tombstones are retained independently until the maximum affected token expiry, so eviction and first-seen revoked tokens cannot restore access. The journal is bounded, and mutations that cannot fit the synchronization frame fail before changing policy or live references. Role changes conservatively invalidate tokens from earlier policy revisions for new acceptance; future refinements may narrow this to changed dependencies.

**Current wire protocol.** Peers exchange signed, monotonically sequenced revocation snapshots on connection, acquisition and a two-second heartbeat. A fifteen-second freshness window bounds a sender's reuse of cached remote credentials. Disconnect makes the remote view unusable immediately; reconnect must obtain a fresh snapshot before reuse. The destination always checks its own latest revocation state at acceptance, so propagation delay cannot authorize a new message there. A policy change racing an already-sent token can reject it before acceptance. The transport acknowledges acceptance separately from completion. It renews a credential and sends the message again only after an explicit rejection proving no work was queued, and [keeps the order of messages](routing-discovery.md#order-and-loss-on-a-link) while it does. Transport timeouts or disconnects never trigger an automatic retry. JWT wrapper frames allow 128 KiB while actor envelopes keep their existing 64 KiB limit. Excessively large fanout credential batches return a bounded error requesting a narrower pattern rather than terminating the connection.

Stores, signing identities, policy and deliveries currently live for one host incarnation. Restart creates a new signing key and new actor identities, and old tokens are rejected. The [durable server restart contract](routing-discovery.md#host-identity-and-durability) requires reauthentication and a fresh evaluation of current policy for each returning principal. A pre-restart token or actor checkpoint cannot restore a revoked grant. The core has a serialization format for store metadata, but the native/browser adapters do not yet implement the durable rebuild.

The JWT validation rules follow the fixed-algorithm, issuer, audience and explicit-type guidance in [RFC 8725](https://www.rfc-editor.org/rfc/rfc8725). The AOS action/dependency claims and peer acquisition protocol are an AOS profile, not a claim to implement a complete OAuth authorization server.

## Contract versions and live policy

Resource-type versions describe operation contracts. Role revisions describe permissions. Both are immutable after publication and evolve separately. Resource instances can explicitly adopt another published version of the same type. Updates use expected-version checks to reject conflicting edits. Providers remain responsible for semantic compatibility. Pinning a role cannot establish that an action’s meaning stayed the same.

**Current implementation.** The [core evaluator](../../crates/aos-core/src/authorization.rs) pins each runtime binding at issuance. Activation sets the default for new direct assignments. [Delegation](../../crates/aos-core/src/authorization/delegation.rs) copies the selected parent’s pin and checks each ancestor’s current pin and the delegated action ceilings on new use. [Explicit migration and invalidation](../../crates/aos-native/AUTHORIZATION.md#administration) operate in memory. Launch grants require a reviewed revision. Invalidation requires the policy version shown in the impact preview. Only the bootstrap administrator is exempt. Web operator assignments use a separate store and require withdrawal or replacement there. Ordinary role publication rejects wildcards. The host still bootstraps its own legacy wildcard administrator.

### Pinned role revisions

**Full design.** Every use grant and every approval grant pins an exact role ID and immutable revision, whether issued directly, by delegation or through approval. This includes grants to gateways and grants on their local proxy resources. Enumerate the exact actions in every revision, including Administrator. Reject an open-ended wildcard or expand it to a fixed action list before pinning. Resolve the revision when reviewing or issuing the grant. Carry the reviewed revision through launch and approval. Compare it with the selected default at issuance and reject a conflict before startup or commitment. A caller intentionally requesting the current default without a review must say so explicitly. Never substitute a newer revision during commitment, use, renewal or restoration. Publishing a revision changes no grants. Selecting a default only changes the revision proposed for new assignments.

The issuing host controls two separate decisions.

| Decision | Consequence |
| --- | --- |
| Retain or invalidate an old revision | Retention lets existing pins continue under their own terms. Invalidation stops new authorization through that revision, including through a delegation ancestor pinned to it. Keep the record for history. |
| Keep, migrate or require reacquisition | Leave a grant pinned, move it under an authorized migration policy, or require a new grant for the target revision. Reacquisition alone does not remove access under a still-valid old grant. |

**Inspect before invalidation.** Show the affected assignments and delegation paths, including descendants pinned to another revision. Confirm the role, revision and policy version of that preview together. If the policy changed, review a new preview even if the affected count is unchanged. Show each grant’s effective actions on the selected resource separately from its pinned definition. Overlapping grants may still authorize the same action.

**Saved operator policy.** Access Control owns withdrawal of managed roots, including their saved copies. Reject direct runtime revocation of such a root. Keep ordinary child revocation and host cleanup available. Reserve published names even when no revision is active. During restore, report unavailable definitions and continue restoring independent grants with matching identities and effects.

A migration under the same grant ID may only preserve or reduce authority. Compare the full [assignment limits](#administrative-permissions) against this grant’s current effective rights, including all ancestors. An expansion requires fresh authorization and a new grant ID, even in a batch. If containment cannot be proven, require reacquisition. Publishing a role gives no authority to issue it. See [automatic upgrade or reacquisition](../plans/delegation.md#automatic-upgrade-or-reacquisition).

A delegated grant can migrate independently. Narrowing that grant affects its descendants and leaves its parent and siblings unchanged. A retired parent retained for descendants may narrow their rights without restoring access for its former holder. Keep the original issuance and subsequent migrations auditable. Check a derived grant against its own pin, the original delegated subset and all current ancestor limits. Narrowing a parent limits its children immediately for new use. A replacement parent leaves descendants attached to the original parent. Restoring a removed action requires a fresh grant for each recipient that needs it. Never reactivate an invalidated pin to bypass this rule. Invalidating an approval grant’s role revision stops decisions through that grant. Grants previously issued through it retain their own pins and independent revocation paths.

Policy changes affect new acceptance independently of pinned actor code or restarts. Already accepted messages keep their authorization context. Revocation can explicitly extend to queued messages or running work, as described below. Observation forwarding is a new delivery and checks subscription authority. Binary transfers retain their separate live access checks. Revocation does not undo completed effects or recall bytes already delivered. An authorized restart uses [current grants](#durable-grants). It cannot recreate revoked bootstrap privileges or satisfy a previous execution constraint.

## Accepted deliveries and cancellation

Authorization at acceptance, delivery tracking through completion, and explicit revocation cancellation were approved November 3, 2026. Each recipient has its own host-owned delivery record containing the message, resolved authority and processing status. The record remains outstanding while queued, processing, or retained for background work. Completion releases the outstanding record; failures and cancellation have distinct terminal outcomes. A reply is not itself completion.

The sender of a `ctx.dispatch` gets one message for each accepted dispatch. It is the direct reply, or a notice from the host once the delivery has ended without one. The notice has the type `_ended`, comes from the host's registry, names the original message in `reply_to` and carries `{outcome, actor}`. The outcome is `completed`, `failed` or `actor-gone`, and `actor` is the recipient. The end is the release of the last lease, not the return of the handler. A service that answers from its own task, or an actor that retains the message, can therefore still reply. A revocation ends the wait at once with the host `error` `delivery-cancelled`. Hosts refuse message types with a leading underscore from actors and peers, so no actor can forge the notice. An ordinary request keeps its own deadline and gets no notice.

The accepted [cancellation signal direction](cancellation.md) adds explicit propagation to downstream messages; the current implementation still gives them independent cancellation lifetimes.

Revocation has three modes: `future` blocks new acceptance while existing work continues; `queued` also removes affected work that has not begun; `running` additionally signals cancellation to affected handlers. The host tracks the assignments contributing to each accepted context. Explicit cancellation targets contexts containing the revoked assignment, even if another assignment would also permit the operation. Acceptance, queued cancellation and handler start must be ordered so cancelled queued work cannot begin. Cancelling running work is a request until execution actually ends.

Native handlers can observe cancellation or race cancellable asynchronous work against it. The current JavaScript bridge exposes asynchronous cancellation primitives and rejects subsequent host operations through a cancelled delivery. The planned [standard signal interface](cancellation.md) replaces that blanket gate with explicit signal/null selection, permits independently authorized cleanup sends and derives cancellation from shared revocation records. Passing null never restores cancelled caller authority. Retained background work keeps the delivery outstanding. Arbitrary synchronous native code, completed OS effects and explicitly detached downstream requests cannot be undone by this mechanism. Whole-actor termination is a separate escalation, not implied by cancelling one caller's request against a shared service.

Tracking is initially in memory. It is a foundation for future retry and recovery contracts, not durable mailbox storage or automatic retries. Recovery after a host crash requires persisted messages, authority and progress; retrying after an external effect but before completion can duplicate that effect. No exactly-once guarantee is implied.

## Enforcement boundaries

Actor message descriptions supply the initial action catalog. Custom resource actions can be checked inside a handler or attached as an additional host-enforced message guard. Discovery, state queries and observation subscriptions are protected operations. A new scoped actor has no external permissions. The host provides observation delivery and private managed-state storage without granting arbitrary filesystem access.

Native bootstrap explicitly assigns administrator authority to trusted services and the existing demonstrations. `packages.spawn` supports `authority: "scoped"` to create an actor without those grants. The policy service remains the source of permission decisions; role administration and privileged child launch do not become available merely because an actor declares them.

In [AOS Web](ipp-worlds.md), `packages.launch` and `packages.publish` are independent message permissions on the server package registry. Neither authorizes administrative `packages.spawn`. Only the identified server registry can request installation in its authenticated browser peer. The receiving host assigns the new actor its own scoped self-service grant and checks local policy for additional rights.

**Current restoration paths.** A fresh registration gets no grants from its address alone. A chosen restart can transfer eligible live subject assignments. In AOS Web, the server’s `_auth` uses private Turso storage for operator-managed role definitions and approved grants. Browser application identities include the address and pinned build. AOS Chat sessions and copies use a server-selected workspace, conversation ID and provider build. Explicitly continued original conversations use a server-verified provider, build and source ID. Rebinding requires the same operator profile, target and permission effects. Credentials, delegated operator grants, pending requests and live binding IDs are excluded. General [durable identities](#durable-grants) are pending implementation. Namespaces, supervision and lifetime remain separate concerns.

Routing authorization and OS isolation are different boundaries. Native services run trusted Rust code. The [process service](os-services.md) can enforce host-owned sandbox profiles; explicitly unrestricted process profiles still access resources available to their OS user. A sandboxed caller's AOS permissions may authorize a more privileged service, so both boundaries must be configured intentionally. Native and browser hosts use the same Rust policy evaluator, JWT validation and revocation store. Browser workers receive the same `ctx.auth`, retained delivery and cooperative cancellation interfaces. The browser embedding page is trusted; its JavaScript owns the WASM host and signing state. Durable audit retention, external identity-provider enrollment and general Internet federation remain separate work.

## Prior art

Use established RBAC/IAM patterns. [Azure RBAC](https://learn.microsoft.com/en-us/azure/role-based-access-control/overview) separates identities, roles and assignment scopes. [Kubernetes RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/#privilege-escalation-prevention-and-bootstrapping) distinguishes role management and binding, including escalation controls. [AWS IAM policy versions](https://docs.aws.amazon.com/cli/latest/reference/iam/set-default-policy-version.html) illustrate explicit activation for existing attachments. [Cedar schemas](https://docs.cedarpolicy.com/schema.html) distinguish resource/action definitions from policy. These are design references; the implementation uses a small portable RBAC evaluator, with no external IAM dependency.
