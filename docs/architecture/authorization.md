# Authorization

Async role lookup accepted October 23, 2026; actor/host action declarations and authorization-owned role policy accepted November 3, 2026. Implementation authorized November 3, 2026. The [native authorization guide](../../crates/aos-native/AUTHORIZATION.md) documents the implemented APIs, enforcement and limits.

The [AOS authorization review](../authorization.md) traces login, actor identity, policy, approvals and enforcement to their implementations and verification scenarios. The [scoped authorizer design](#scoped-authorizers) extends the current operator workflow. Separate approval and grant revocation is implemented for Web operators. Child authorizers remain proposed.

## Actions and policy ownership

Actors declare actions and the resource types those actions apply to. The host declares its system actions through the same model. A resource type describes an operation's target; a resource instance identifies the particular target being protected. Action identifiers belong to an authenticated owning namespace so unrelated providers can use the same short action name without sharing authority. Declaring an action grants no permission to invoke it or administer another provider's actions.

The authorization system owns role definitions, role-to-action mappings and scoped assignments. In the [gateway design](#cross-host-delegation), an assignment associates a local actor with a role within a local resource scope. The same rules apply to a gateway and to any other actor. Roles can combine actions from several providers or resource types. A project reviewer can receive filesystem reads, language queries and observation access through one role. Actors check actions on resources without hardcoding the role names that grant them.

Actors and packages may supply suggested roles through the administration interface. Publishing a package or declaring an action does not assign a role or activate a policy change. The general administration API requires administrator authority to publish, activate, assign or revoke roles. In the current [web deployment](ipp-worlds.md), the server authorization actor also accepts scoped operations from the signed-in browser authorization actor. The server chooses eligible subjects, exact targets and requestable actions, checks the authenticated principal on every review and owns the resulting policy. An actor can request a role only for itself. A pending request conveys no additional authority.

## Durable grants

**Accepted direction, pending implementation.** Every policy grant names the recipient’s local `ActorId` and a role within a scope rooted at a local `ResourceId`. These [identities](routing-discovery.md#actor-and-resource-identities) survive authorized restarts of the actor, resource provider and host. The host supplies the authenticated caller’s identity and current `ActorRef`. Addresses, registration IDs in actor payloads and saved checkpoints cannot establish either identity.

| Grant to a reviewer | Which executions can use it? | Can it be a delegation parent? |
| --- | --- | --- |
| `ActorId` only | Any authorized execution of that actor while the grant is valid | Only if explicitly delegable and otherwise eligible |
| `ActorId` with `constraints.execution: ActorRef` | Only the specified execution of that same actor | Never |

When issuing a constrained grant, verify that the exact reference belongs to the intended recipient and is current. Reject a stale or mismatched reference and reject `delegable: true` with an execution constraint. Without the constraint, a resumed actor can use the grant while it remains valid. Never drop a supplied constraint to make a request succeed.

At each new authorization check, match the subject and, if present, the recipient’s execution against trusted local context. Apply the same rule to cached authority, approvals and provider checks. A replacement execution cannot use the old constraint, even after an authorized update of the same identity. An independent grant may still permit the action. Ending an execution does not undo [accepted work](#accepted-deliveries-and-cancellation).

### Delegation and retirement

A delegable parent can issue either form of child grant within its scope and action limits. A constrained child can use its grant but cannot pass it on. Exclude constrained grants from delegable grant discovery and reject direct attempts to use one as a parent, even by ID. Only the **recipient’s** execution matters. A child grant never depends on the delegator’s continued execution.

| Event | Consequence for new use |
| --- | --- |
| The assistant stops, restarts or updates | Its reviewer keeps either form of grant. |
| The reviewer resumes after a crash or authorized update | Its unconstrained grant still applies. A grant limited to the previous `ActorRef` does not. |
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

Grant B’s gateway for A only the effects B is prepared to expose if A is compromised. A controls the actor identities it reports. B can verify its gateway registration and record the authenticated peer and reported origin separately. A remote `ActorRef` remains useful for routing and attribution. It cannot prove which code ran on A.

### Local authorization on gateway links

**Accepted direction, pending implementation.** Gateway links carry no routing JWTs. A checks its local caller before forwarding. B authorizes its own gateway at acceptance and retains that local authorization context for the delivery. Local token caches, revocation and cancellation remain local implementation concerns. A never acquires or refreshes a B-issued routing token. Neither host needs the other’s token revocation snapshots.

The [gateway connection](routing-discovery.md#local-gateway-actors) authenticates the peer and protects message integrity throughout the session. A handshake alone cannot establish the integrity of later messages. Reply correlation, explicit cancellation and the separate single-use tickets for binary transfer retain their own checks. A timeout still leaves acceptance uncertain.

### Sharing beyond the caller’s host

Within a host, delegation retains one explicit parent and can only narrow its scope and actions. The delegator queries local `_auth` even for a mounted resource. Discovery reserves nothing. At delegation, the host rechecks that the selected parent alone covers the full grant. The [optional execution constraint](#durable-grants) can restrict the child to its recipient’s current local execution.

For a worker on C to call B directly, B grants its own gateway for C access. B’s operator can do so directly. Alternatively, B can explicitly permit its gateway for A to delegate a subset of its grant to B’s gateway for C. The gateway layer resolves the intended recipient to the enrolled gateway’s local `ActorId` on B. B’s `_auth` checks an ordinary delegation between two local actors and retains the selected parent dependency. Permission to use the project alone cannot authorize this delegation.

C scopes its own worker on the project resource exposed by C’s gateway for B. C can call B directly while A is offline. Neither B nor C needs A’s local actor assignments. This restricts independent access to B. It cannot prevent a compromised A from sharing data it has already read.

### Revocation and observation

Revoking the reviewer’s local grant on A prevents new use through that branch on A. Revoking the grant to the gateway for A on B stops new acceptance under that grant on B, including derived gateway grants. A direct, independent grant to the gateway for C survives. Neither host waits for a remote acknowledgment. Local withdrawal cannot recall messages already sent. [Accepted delivery and cancellation rules](#accepted-deliveries-and-cancellation) apply to the bindings known locally. B cannot cancel by an internal A grant it never observes.

[Lifetime subscriptions](routing-discovery.md#actor-lifetime-subscriptions) are optional cleanup. No notification is needed to enforce a recipient’s execution constraint. Local retirement does not revoke a gateway grant on another host. A link loss alone never revokes a delegation tree.

**Implementation boundary.** The current [delegation API](../../crates/aos-native/AUTHORIZATION.md#delegation) can record remote actors as grant subjects. The [transition plan](../plans/delegation.md#gateway-implementation) replaces this with local checks and keeps peer authentication, link protection and address translation outside `_auth`. No existing remote actor grant automatically becomes a gateway grant.

## Scoped authorizers

**Accepted direction for child authorizers, pending implementation.** Access Control is the application an actor asks for access. It owns pending requests, routes them to eligible child actors, arbitrates competing decisions and publishes the outcome. A [Shell authorizer](ipp-worlds.md#trusted-approval-surfaces) and a [voice authorizer](media-voice.md#trusted-voice-confirmation) can use different interfaces for the same request. Each host’s `_auth` owns grants, delegation, eligibility and enforcement within its boundary. The application and its children own the approval workflow, prompts and evidence.

### Delegating approval authority

On A, an operator gives Access Control permission to approve a bounded set of assignments for other local actors. A **use grant** lets its holder perform an action. An **approval grant** lets its holder authorize someone else to receive a use grant. Neither implies the other. General policy administration and the existing Web operator’s `auth.access.change` permission are separate.

Access Control can delegate a subset of a delegable approval grant to an authorizer’s `ActorId`. It may [constrain the grant](#durable-grants) to that child’s current `ActorRef`, which prevents further delegation. The child inherits one fixed parent and can only narrow the permitted login, recipient identities, resources, actions and effects. Permission to delegate approval authority and permission to issue a delegable or persistent use grant are distinct. A child actor gains nothing by its position in the hierarchy. No actor may approve its own request.

A’s `_auth` applies the same policy when identifying eligible authorizers and when checking a decision. One live approval grant must cover the whole request. Access Control tracks its interfaces and their availability. It keeps no second list of which actions each interface may approve. An application preference can influence presentation among eligible interfaces.

### Routing and enforcement

Access Control identifies the local requester from the authenticated delivery, resolves the actual effects through local `_auth` and binds the recipient `ActorId`, optional execution constraint, `ResourceId`, actions and other effects to a request revision. Each offer and pending prompt belongs to the exact participating executions. A restarted actor cannot replay a stale decision. Access Control can notify multiple eligible authorizers and coordinate which one actively prompts. Each child validates its own inputs and returns a decision to Access Control. Raw events, audio, transcripts and confirmation proofs stay inside that integration.

Access Control serializes decisions for the pending revision. A’s `_auth` verifies the actual local child and selected grant. Access Control’s broader parent cannot substitute for the child. For approval, check the grant chain, requester, login, target and actual effects together with local assignment creation. Discovery grants no rights. Changed effects require fresh review. A later role revision cannot expand an approved assignment.

If B already permits its gateway for A to read a project, Access Control can authorize the reviewer on A’s local representation of that project. B sees an ordinary request from its gateway when the reviewer reads. No approval request reaches B.

Changing an assignment on B requires a separate approval grant to B’s gateway for A. A checks its child locally. B checks its gateway’s authority and the exact local recipient, resource and effects when creating the assignment. Both checks use local `_auth`. The gateway resolves the route and translates resource references. B needs no copy of Access Control, Voice or A’s UI evidence. Approval authority alone gives the gateway no right to use the resource.

The first valid decision settles the request. A denial is terminal. Unavailability confers no access. Access Control withdraws other offers and publishes the result to the requester through the same subscription used on reconnect. An approved assignment can permit repeated operations. Each operation still undergoes ordinary authorization and provider checks.

**Trust boundary.** A child can approve any eligible request in its delegated scope without prompting. The audit can attribute that decision to the child. It cannot certify a human interaction. Access Control itself is trusted within its parent authority. B records its own gateway as the approving actor. Any child attribution comes from A. If A is compromised, the attacker can exercise the full authority B delegated to it.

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

## Token-store lifecycle

The store is internal to the host. Cache entries are indexed by issuer and token ID, and cache hits compare the exact signed bytes. Tokens have immutable decoded claims plus an atomic optional reference to a revocation record containing ID, reason, timestamp and cancellation mode. Accepted deliveries hold strong references until completion, including retained background work. Actor messages and inspection responses never expose a reusable signed credential or signing key.

The initial implementation uses Ed25519 signatures with a fixed JWT algorithm/type, five-minute access tokens and at most 1,024 cached entries. Expired or unreferenced revoked entries are collected; an unreferenced active cache entry can be evicted under pressure. Revocation tombstones are retained independently until the maximum affected token expiry, so eviction and first-seen revoked tokens cannot restore access. The journal is bounded, and mutations that cannot fit the synchronization frame fail before changing policy or live references. Role changes conservatively invalidate tokens from earlier policy revisions for new acceptance; future refinements may narrow this to changed dependencies.

**Current wire protocol.** Peers exchange signed, monotonically sequenced revocation snapshots on connection, acquisition and a two-second heartbeat. A fifteen-second freshness window bounds a sender's reuse of cached remote credentials. Disconnect makes the remote view unusable immediately; reconnect must obtain a fresh snapshot before reuse. The destination always checks its own latest revocation state at acceptance, so propagation delay cannot authorize a new message there. A policy change racing an already-sent token can reject it before acceptance. The transport acknowledges acceptance separately from completion and may refresh and retry a credential once only after an explicit rejection proving no work was queued. Transport timeouts or disconnects never trigger an automatic retry. JWT wrapper frames allow 128 KiB while actor envelopes keep their existing 64 KiB limit. Excessively large fanout credential batches return a bounded error requesting a narrower pattern rather than terminating the connection.

Stores, signing identities, policy and deliveries currently live for one host incarnation. Restart creates a new signing key and new actor identities, and old tokens are rejected. The [durable server restart contract](routing-discovery.md#host-identity-and-durability) requires reauthentication and a fresh evaluation of current policy for each returning principal. A pre-restart token or actor checkpoint cannot restore a revoked grant. The core has a serialization format for store metadata, but the native/browser adapters do not yet implement the durable rebuild.

The JWT validation rules follow the fixed-algorithm, issuer, audience and explicit-type guidance in [RFC 8725](https://www.rfc-editor.org/rfc/rfc8725). The AOS action/dependency claims and peer acquisition protocol are an AOS profile, not a claim to implement a complete OAuth authorization server.

## Contract versions and live policy

Resource-type versions describe operation contracts. Role revisions describe current access policy. They evolve separately: changing a role's permissions does not require a new major resource-type version or migration of every instance.

Published type versions and role revisions are immutable. An authorized administrator explicitly activates a numbered role revision for existing assignments. Publication alone never changes access. Resource instances can explicitly adopt another published version of the same type. Updates use expected-version checks to reject conflicting edits. Semantic compatibility remains the provider's responsibility; the runtime cannot determine whether an action's meaning has changed.

Policy changes affect new acceptance independently of pinned actor code or restarts. Already accepted messages keep their authorization context. Revocation can explicitly extend to queued messages or running work, as described below. Observation forwarding is a new delivery and checks subscription authority. Binary transfers retain their separate live access checks. Revocation does not undo completed effects or recall bytes already delivered. An authorized restart uses [current grants](#durable-grants). It cannot recreate revoked bootstrap privileges or satisfy a previous execution constraint.

## Accepted deliveries and cancellation

Authorization at acceptance, delivery tracking through completion, and explicit revocation cancellation were approved November 3, 2026. Each recipient has its own host-owned delivery record containing the message, resolved authority and processing status. The record remains outstanding while queued, processing, or retained for background work. Completion releases the outstanding record; failures and cancellation have distinct terminal outcomes. A reply is not itself completion. The accepted [cancellation signal direction](cancellation.md) adds explicit propagation to downstream messages; the current implementation still gives them independent cancellation lifetimes.

Revocation has three modes: `future` blocks new acceptance while existing work continues; `queued` also removes affected work that has not begun; `running` additionally signals cancellation to affected handlers. The host tracks the assignments contributing to each accepted context. Explicit cancellation targets contexts containing the revoked assignment, even if another assignment would also permit the operation. Acceptance, queued cancellation and handler start must be ordered so cancelled queued work cannot begin. Cancelling running work is a request until execution actually ends.

Native handlers can observe cancellation or race cancellable asynchronous work against it. The current JavaScript bridge exposes asynchronous cancellation primitives and rejects subsequent host operations through a cancelled delivery. The planned [standard signal interface](cancellation.md) replaces that blanket gate with explicit signal/null selection, permits independently authorized cleanup sends and derives cancellation from shared revocation records. Passing null never restores cancelled caller authority. Retained background work keeps the delivery outstanding. Arbitrary synchronous native code, completed OS effects and explicitly detached downstream requests cannot be undone by this mechanism. Whole-actor termination is a separate escalation, not implied by cancelling one caller's request against a shared service.

Tracking is initially in memory. It is a foundation for future retry and recovery contracts, not durable mailbox storage or automatic retries. Recovery after a host crash requires persisted messages, authority and progress; retrying after an external effect but before completion can duplicate that effect. No exactly-once guarantee is implied.

## Enforcement boundaries

Actor message descriptions supply the initial action catalog. Custom resource actions can be checked inside a handler or attached as an additional host-enforced message guard. Discovery, state queries and observation subscriptions are protected operations. A new scoped actor has no external permissions. The host provides its own outbox connection and private managed-state storage without granting arbitrary filesystem access.

Native bootstrap explicitly assigns administrator authority to trusted services and the existing demonstrations. `packages.spawn` supports `authority: "scoped"` to create an actor without those grants. The policy service remains the source of permission decisions; role administration and privileged child launch do not become available merely because an actor declares them.

In [AOS Web](ipp-worlds.md), `packages.launch` and `packages.publish` are independent message permissions on the server package registry. Neither authorizes administrative `packages.spawn`. Only the identified server registry can request installation in its authenticated browser peer. The receiving host assigns the new actor its own scoped self-service grant and checks local policy for additional rights.

**Current restoration paths.** A fresh registration gets no grants from its address alone. A chosen restart can transfer eligible live subject assignments. In AOS Web, the server’s `_auth` uses private Turso storage for operator-managed role definitions and approved grants. Browser application identities include the address and pinned build. AOS Chat sessions and copies use a server-selected workspace, conversation ID and provider build. Explicitly continued original conversations use a server-verified provider, build and source ID. Rebinding requires the same operator profile, target and permission effects. Credentials, delegated operator grants, pending requests and live binding IDs are excluded. General [durable identities](#durable-grants) are pending implementation. Namespaces, supervision and lifetime remain separate concerns.

Routing authorization and OS isolation are different boundaries. Native services run trusted Rust code. The [process service](os-services.md) can enforce host-owned sandbox profiles; explicitly unrestricted process profiles still access resources available to their OS user. A sandboxed caller's AOS permissions may authorize a more privileged service, so both boundaries must be configured intentionally. Native and browser hosts use the same Rust policy evaluator, JWT validation and revocation store. Browser workers receive the same `ctx.auth`, retained delivery and cooperative cancellation interfaces. The browser embedding page is trusted; its JavaScript owns the WASM host and signing state. Durable audit retention, external identity-provider enrollment and general Internet federation remain separate work.

## Prior art

Use established RBAC/IAM patterns. [Azure RBAC](https://learn.microsoft.com/en-us/azure/role-based-access-control/overview) separates identities, roles and assignment scopes. [Kubernetes RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/#privilege-escalation-prevention-and-bootstrapping) distinguishes role management and binding, including escalation controls. [AWS IAM policy versions](https://docs.aws.amazon.com/cli/latest/reference/iam/set-default-policy-version.html) illustrate explicit activation for existing attachments. [Cedar schemas](https://docs.cedarpolicy.com/schema.html) distinguish resource/action definitions from policy. These are design references; the implementation uses a small portable RBAC evaluator, with no external IAM dependency.
