# AOS authentication and authorization review

Use the [independent review instructions](development/authorization-review.md) to check these claims, assess the proposed voice flow and report findings.

**What can an actor do, who allowed it, and what must we trust?** The host that owns a resource decides what a peer can access. The [accepted gateway design](#gateway-actors-and-local-scope) assigns each host responsibility for its own actors. The runtime still checks remote actor grants at the resource owner. A login establishes a session. An authenticated actor can ask for access, receive a scoped grant and, with explicit permission, share some of it with an exact actor registration. Delegating approval authority to Access Control’s voice child is a design for future approval. Speaking to an assistant today cannot approve an AOS request.

This review covers the AOS checkout with [actor delegation](../crates/aos-core/src/authorization/delegation.rs) present. A build without that module predates the delegation examples. The [architecture](architecture/authorization.md) owns the decisions. The [native API guide](../crates/aos-native/AUTHORIZATION.md) and [Web operator guide](../apps/ipp/ACCESS.md) describe the implemented interfaces. The [verification section](#how-to-verify-the-claims) gives reproducible checks and their limits.

## What works today

| Question | Current answer | Condition that matters |
| --- | --- | --- |
| Can a scoped assistant ask for access? | Yes, for itself, through an enabled request service. | The operator controls the catalog. A pending request gives no access. |
| Can it read a project? | Yes, with the appropriate actions on the filesystem mount and any required stream permissions. | The provider must expose only the intended data. A rationale naming one file cannot narrow a mount grant. |
| Can it share access with a worker on another host? | Yes, under one eligible delegable grant, to the worker’s exact `ActorRef`. | The resource owner authenticates both hosts, verifies the recipient and enforces the full hierarchy. |
| Can the worker continue after the assistant exits? | Yes, until access is withdrawn or the worker registration changes. | The worker needs its own route and credentials. Its replacement cannot inherit that delegation. |
| Can a signed-in operator grant and revoke roles? | Yes, within the Web catalog for the selected host and login. | The trusted browser and server mediate policy changes. Other live browser hosts have independent state. |
| Can an app approve from its own dialog, click or voice session? | No. Interactive Web approval today goes through Access Control. | The embedding page is trusted. The proposed voice child evaluates confirmation within its delegated approval authority. |

## Who is trusted

### Login and browser

The [development server](../crates/aos-native/src/app_server.rs) checks the loopback host and origin, accepts an access code at `POST /login` and issues an eight-hour `HttpOnly`, `SameSite=Strict` session cookie. The optional history login separately enables provider history. A workspace cookie supports returning to saved work. Possession of a code or a live session matters. This deployment does not establish a unique human identity for each operator. Keep the codes, browser profile and local endpoint private.

The server checks the session and origin on the WebSocket upgrade. The browser controller and browser `_auth` are distinct actors bound to the authenticated connection. The controller receives configured routes. The server enrolls browser `_auth` as a limited operator delegate for the login. A browser app cannot substitute a subject ID in its request to obtain that delegate’s rights. See [link setup](../crates/aos-native/src/transport.rs), [browser host](../runtime/browser/host.mjs) and [server review](../crates/aos-native/src/authorization/access.rs).

The browser page and its host code own the WASM runtime, signing state and operator interface. Isolated application workers, their descriptions, rendered worlds, transcripts and model output are outside that trust boundary. Compromising the embedding page or running an untrusted browser host with an operator login defeats the corresponding assumptions. An authenticated server connection cannot attest to what the operator saw.

### Hosts and actor identity

An address routes a message. An `ActorRef` includes the registration ID that distinguishes the actor from its replacement. A reference, a role name and a grant ID are identifiers. The receiving host bases authority on the authenticated sender and current policy. An actor cannot acquire a different sender by editing JSON.

On token-capable links, peers prove possession of their Ed25519 keys using fresh challenges and the connection greetings. The runtime pins an instance to its key. The deployment must still decide which hosts to enroll, trust each enrolled host to identify its own actors and protect traffic. The development links lack encryption and a persistent external identity directory. A malicious enrolled host is outside the assurance provided by peer proof.

Check the [launcher and enforcement mode](../crates/aos-native/AUTHORIZATION.md#launch-and-enforcement) before interpreting a test. `Host::new` requires explicit remote assignments and binary tickets. `Host::new_trusted` supports demos with remote bootstrap authority and legacy ticketless transfers. Native bootstrap services and default demonstration launches can have administrator grants. Use `packages.spawn` with `authority: "scoped"` for a worker and inspect its explicit startup grants. Starting an actor, naming it as a child and ending a task have no general permission inheritance or revocation semantics.

## How an operation gets authorized

1. **Declare the operation.** Actors own their action and resource types. The host declares system actions. Incoming messages become actions on the actor. A provider can add a fixed host guard or call `ctx.auth.caller.require(action, resource)` for a dynamically selected object. Verify the provider checks the actual object before acting. A JSON schema only describes the input.
2. **Grant a role.** The owner’s `_auth` maps a role to actions and assigns it to a subject within a resource scope. Resource ancestry is explicit. Publishing an immutable role revision has no effect until activation. Activation changes live policy for existing assignments. Type versions evolve separately. Look at every effective grant when explaining an allow.
3. **Accept a message.** Routers obtain and cache owner-issued JWTs. The destination checks issuer, audience, authenticated sender, recipient registration, scope, expiry and revocation. Each recipient is evaluated independently. A correlated reply has narrowly bound authority. The receiver cannot reuse the caller’s token.
4. **Run the handler.** The host retains the accepted context through completion. `ctx.auth.caller` describes that caller at acceptance. `ctx.auth.self` checks the executing actor’s own authority. A downstream call runs under the service’s identity. A powerful service that accepts a broad command can expose its own privileges, even to a caller with very little direct access.
5. **Check other paths.** Registry discovery and description, state inspection, subscriptions and byte transfers have their own permissions. Outbox forwarding rechecks the subscription. Strict binary transfer requires a short-lived single-use transport ticket, stream and producer permissions and live checks. A stream name alone is insufficient.

Trace these steps in the [policy evaluator](../crates/aos-core/src/authorization.rs), [router](../crates/aos-core/src/routing.rs), [native service](../crates/aos-native/src/authorization.rs), [browser adapter](../crates/aos-browser/src/lib.rs) and [actor SDK](../packages/aos/index.ts).

**Inspect the effect behind the action.** The [filesystem](../crates/aos-native/src/filesystem.rs) protects operations on a whole mount. A process profile may expose data outside it. A package launch grant can start different published applications. An application with permission to send data elsewhere can disclose data it already received. Review [OS profiles](../crates/aos-native/PROCESS.md), provider credentials, network access, configured roots, tool access and downstream services alongside the AOS policy. Routing enforcement alone cannot confine privileged native code or an unrestricted process.

## How access is granted today

### Administrators and trusted factories

A policy administrator can publish and activate roles, assign them to subjects and revoke assignments. Roles can span providers. A scope can cover a single resource, its registered descendants or all resources. Inspect the active revision, scope and any wildcard authority before testing a denial. An actor can declare its own resources without gaining permission to administer policy. Calling an administration endpoint still requires the privileged check. The [native API guide](../crates/aos-native/AUTHORIZATION.md#administration) shows the separate publish, activate and assign calls.

A trusted [factory](../packages/aos/index.ts) can give the authenticated opener a direct grant on the actor it creates. Revoking permission to open new instances leaves those existing instance grants in place. Likewise, withdrawing `world.allocate` can prevent opening a new shelf while an existing IPP connection remains usable. Check [the effects shown to operators](../apps/ipp/web/access-policy.mjs), including what stays open. These independent grants and connections have different lifetimes from a child grant issued by `auth.delegate`.

### Operator review in AOS Web

An ordinary [registry worker](../apps/ipp/web/registry.mjs) gets request and delegation API permissions. Built-in [applications](../apps/ipp/web/apps.mjs) may also receive configured startup grants. A browser app calls `access.roles`, `access.request` and `access.status` on `/local/access`. An enrolled server agent calls `auth.access.roles`, `auth.access.request` and `auth.access.status` on its own `/local/_auth`. Both can ask only for themselves. The purpose and reason are untrusted explanations. They do not constrain later calls.

The [Access Control panel](../apps/ipp/web/access-center.mjs) renders the requester, target, role revision and effects in a trusted page modal. It handles input on its own controls and communicates through a private port to [Access Control](../apps/ipp/web/access.mjs). Browser `_auth` handles the local policy or calls server `_auth` under its login-bound operator grant. The owner checks eligibility and current identities, effects and version before committing. A stale selection needs fresh review. The pending-count subscription prompts a protected refresh. An ordinary window message or app dialog cannot change policy.

| Selected host | Current reach of the operator | Useful negative check |
| --- | --- | --- |
| Browser `/local` | Live applications and permitted actions on exact app, Shell and world targets. | Approve Chat’s `shell-attention` role. The [Shell](../apps/ipp/web/shell.mjs) still rejects changes to a shelf owned by another app. |
| Server `/server` | Enrolled agents in this login and configured registry actions such as publishing, building and launching. | Approve `packages.publish`. Launch still needs its own grant. A different login cannot manage this conversation through that review. |

Approval permits repeated use. It neither performs the operation nor resumes the model automatically. A requester can read its own outcome, including a reference to an approved grant. Browser apps can react to `access.changed`. Always handle denial at the actual call. Bounded request history explains earlier decisions. Check current assignments to determine present authority.

The general policy service supports a wider range of grants than this panel exposes. For example, an administrator can give an assistant access to a project mount. The server Web catalog does not currently offer arbitrary project filesystems for self-service requests. A common request API would still need the owner to expose that resource and define which actions are eligible.

### Withdrawing approval authority and issued access

In [Access Control → Approvals](../apps/ipp/ACCESS.md#stop-approvals-or-withdraw-access), an operator can stop future decisions for one connection or the whole approval branch. The [browser](../apps/ipp/web/access-policy.mjs) checks the authenticated Access Control registration. The [server](../crates/aos-native/src/authorization/access/approvals.rs) checks the login’s authenticated browser delegate. Both require the current approval grant on approve and deny. Stale decisions fail even after approval authority is reissued. Operators retain independent policy administration rights.

For each approval, the issuer records a stable issuance ID, approval grant and branch, authenticated approver, immutable request ID, role revision, recipient, target resource, effects, delegation choice and time. Only the operator view exposes provenance. Restoring an eligible assignment preserves the record and creates a new runtime binding. The record never supplies live authority or a token dependency. Withdrawal by issuance ID removes the selected saved and local live grants plus their delegated descendants. An overlapping assignment can still authorize the same action. Pre-existing grants without provenance remain manageable by binding.

### Delegating an existing grant

An operator explicitly enables **Allow delegation** on an assignment. The assistant asks the owner for `ctx.auth.self.delegableGrants(project, { actions })`, chooses one qualifying grant and calls `ctx.auth.delegate({ from, to: reviewer, actions, scope })`. The [working fixture](../crates/aos-native/tests/fixtures/delegating-assistant.ts) obtains the exact registration from a trusted session factory on the same host. The assistant needs no saved approval response. Lookup reserves nothing. Specify the action subset again and narrow a broad parent explicitly. Omitting scope retains the parent’s scope.

The owner rechecks one parent, fixes the child’s action ceiling and defaults to no onward delegation. Overlapping grants cannot be combined or silently substituted. Generic delegation excludes wildcard roles, host authority, `auth.*`, `process.*`, privileged package spawn and installation. The Web catalog further restricts recipients to eligible live local applications or actors in the same server login. The current [cross-host protocol](../crates/aos-native/AUTHORIZATION.md#delegation) needs the relevant API and routing permissions, including `peer.send`, and a direct authenticated link from the resource owner to the remote worker’s host for `registry.describe` and `describe` at creation.

In the current three-host scenario the assistant on A delegates a project on B to a worker on C. B records the worker’s exact registration. The worker can call B after A disconnects. Revoking the selected parent on B disables that branch even if A is offline. An independent grant can still authorize a call. A replacement worker cannot inherit the original delegation under an honest C. General [lifetime subscriptions](plans/actor-lifetime.md) remain optional cleanup work.

## Revocation, restart and evidence

| Event | Enforcement today | Limit |
| --- | --- | --- |
| Router credential expires | Five-minute JWTs renew against current policy. Disconnection or a stale revocation view prevents reuse of remote credentials. The destination always checks its own state. | A token deadline imposes no deadline on the assignment. See [cache and freshness rules](architecture/authorization.md#token-store-lifecycle). |
| Owner revokes an assignment | `future` stops new acceptance under it. `queued` also removes affected queued work. `running` additionally signals affected handlers. | Accepted work keeps its context unless cancelled. Running cancellation is cooperative. Completed effects, delivered data and independent downstream work can survive. |
| Actor or host restarts | A chosen actor restart can move eligible direct grants. A new host gets fresh signing state. Instance-bound delegations cannot transfer to replacements. | A checkpoint cannot restore authority. Unused remote bindings may need explicit cleanup. |
| Web policy is restored | The [private store](../crates/aos-native/src/authorization/access/persistence.rs) saves operator roles, eligible assignments with their approval records and the approval root’s state. Rebinding checks the profile, matching target and effects, and verified subject identity. | Pending requests, credentials, live operator grants, delegation rights and derived grants are excluded. Revocation of saved policy does not reach into every other live browser host. |

For restoration, match browser address and pinned build. For a server conversation or copy, match workspace, conversation ID and provider build. For explicitly continuing an original, match the verified provider, source ID and build. A fresh copy cannot claim the original’s grants. Check [Web access and persistence](../apps/ipp/ACCESS.md) before treating a reload as a fresh start.

For an incident, compare the effective bindings and ancestry, active revision, policy events, accepted delivery and token metadata, cancellation mode and provider outcome. The [administration API](../crates/aos-native/AUTHORIZATION.md#administration) exposes bounded records. A host acceptance record proves receipt. An actor’s completion report is a separate claim. There is no complete durable audit trail, automatic rollback or guarantee that retrying an external effect is safe.

## Durable identities and execution constraints

**Accepted direction, pending implementation.** The [grant design](architecture/authorization.md#durable-grants) uses a durable `ActorId` for the recipient and a stable `ResourceId` for the project. The OS controls who can resume that identity and which code may run under it. A new execution gets a fresh `ActorRef`. Reusing an address, loading a checkpoint or copying a package cannot claim either durable identity.

For a resumable reviewer, grant access to its `ActorId`. It can reopen the same project after an authorized restart if the grant and its ancestors still permit it. To restrict access to this run, also require the reviewer’s exact `ActorRef`. Such a grant can never be delegated. Stopping the assistant leaves either grant intact. Explicitly revoking the parent withdraws both kinds of derived grant. Old stream handles never follow a restart. The [worked example](plans/delegation.md#how-an-assistant-delegates-project-access-to-a-subagent) shows the two alternatives.

## Gateway actors and local scope

**Accepted direction, pending implementation.** Each [gateway actor](architecture/routing-discovery.md#local-gateway-actors) represents one authenticated peer in local policy. `_auth` only sees local actors and resources. A compromise of A can expose the full scope B grants its gateway for A, regardless of which actor A reports. No upgrade should silently turn an existing remote actor grant into access for an entire peer.

| Host | What to check under the new design |
| --- | --- |
| A runs the assistant | A checks the reviewer’s permission on the project exposed by its gateway for B. Revoking it stops that reviewer locally. |
| B owns the project | B checks its local gateway for A on the real project. Revoking the gateway’s grant blocks new calls through that grant. B cannot independently revoke a private actor grant on A. |
| C runs an independent worker | B grants its gateway for C direct access. Delegating that grant from B’s gateway for A requires explicit sharing authority. C scopes its own worker, which can continue after A disconnects. |

The [validation scenarios](plans/delegation.md#validation-strategy) distinguish the local caller from the remote origin reported for audit. The [gateway design](architecture/authorization.md#local-authorization-on-gateway-links) removes cross-host routing JWTs and requires integrity protection for the full authenticated session. The current three-host tests exercise the earlier actor-bound protocol.

## Proposed approval by voice

**This flow is unimplemented.** The current [browser voice client](../apps/ipp/web/voice.mjs) connects conversational audio to a realtime provider. Neither that conversation nor a trusted click forwarded by an app constitutes approval. The [DOM definition of `isTrusted`](https://dom.spec.whatwg.org/#dom-event-istrusted) concerns event dispatch. The security question is which effects the trusted surface displayed and which fresh action the user took on that surface.

Consider the same attention dot as the manual example. All participants run on the browser host A. Under the [scoped authorizer design](architecture/authorization.md#scoped-authorizers), the operator gives Access Control a delegable **approval grant**. It covers specified Shell permissions for one assistant identity in the current login and requires grants limited to its requesting execution. This is separate from permission to perform those actions and from the existing Web operator API.

1. Access Control delegates a subset through A’s local `_auth` to its voice child’s `ActorId`, constrained to Voice’s current `ActorRef`. Voice can approve `shell.attention` for that assistant. It cannot set the dot, delegate its approval authority or issue persistent or delegable grants. A GUI child can hold a wider subset.
2. The assistant asks Access Control for permission to show an attention dot. Access Control resolves the actual effects and asks `_auth` which child grants cover the whole request. It can notify both eligible interfaces, list the request in GUI and ask Voice to prompt. A voice preference cannot make a project read eligible.
3. Voice uses its own trusted UI to isolate conversational input and playback and prompt the user. **Trusted UI** — “Allow Assistant to show or clear a dot on its own shelves while this copy is running? It can do this repeatedly. Say ‘allow dot’ or ‘deny’.” **User** — “Allow dot.”
4. Voice evaluates the response privately and sends its decision to Access Control for the offered revision and grant. Access Control arbitrates replies. A’s `_auth` checks the actual deciding registration, its live grant chain, requester, login, target and effects when issuing a separate use grant to the assistant’s `ActorId`, constrained to the assistant’s exact `ActorRef`. Access Control closes other offers and publishes the outcome.
5. The assistant observes the result through Access Control. The grant permits repeated use during this execution. A resumed assistant needs a new grant. Shell still enforces the grant and shelf ownership on each call. A denial ends the request. Unavailability gives no access and can leave another eligible interface available.

**Withdrawing access.** In the [proposed revocation flow](plans/delegation.md#withdrawing-voice-approval-authority-or-the-dot-grant), revoking Voice’s approval grant stops new decisions under it. The assistant keeps its existing dot permission until that permission ends on its own terms or is separately revoked. The issuing host keeps a link from each issued grant to the approval that produced it. An authorized operator can inspect grants issued through Voice and revoke selected ones even after Voice has stopped. The [Web operator workflow](#withdrawing-approval-authority-and-issued-access) already separates these actions for manual approvals.

**What this would establish.** A can verify the child’s authority to approve these effects. The child is trusted to evaluate the user interaction. A compromised child could approve an eligible request without prompting. Access Control is trusted within its parent grant. A’s audit records an actor’s decision and cannot establish who spoke or whether a prompt occurred.

For a [remote resource](plans/delegation.md#where-approval-takes-effect), A can approve local use of a resource exposed by its gateway for B. Changing an assignment at B requires separate approval authority on B’s gateway for A. B checks that local actor and the requested change. Any attribution to Voice is A’s report. B needs no copy of Access Control or the voice approval policy.

The child must withhold approval when it cannot verify a fresh answer for the same prompt. A nearby person, recording or recognition error could still produce those words. Voice supplies no speaker authentication here. [NIST SP 800-63B-4, section 3.2.3.2](https://pages.nist.gov/800-63-4/sp800-63b.html#presentation-attack-detection) excludes voice biometric comparison in its authentication model. [OWASP transaction authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html) informs presentation of the actual effects and checking for changes before granting access.

Choose a voice approval scope whose misuse and spoken disclosure the operator accepts. Private reads, package publication, process launch, credentials, administrative changes and onward delegation exceed this example’s scope. Review the [proposed API and tests](plans/delegation.md#how-an-assistant-requests-access-by-voice), especially delegation limits, competing replies, audio isolation and separate revocation of approval authority and issued grants.

## How to verify the claims

Use the [build guide](development/building.md) and record the revision, local changes, launch mode, grants, hosts and skipped cases. Run the following from the repository root in order. Use the default provider fixtures with live-provider overrides unset. The browser scenarios need Chromium and the WASM tools. The final group also needs the [IPP application prerequisites](../apps/ipp/README.md).

```sh
cargo test -p aos-core --locked
cargo test -p aos-native --bin aos-native --locked authorization
npm run test:authorization
node --test --test-name-pattern='Session children' scripts/js/agent.test.mjs
npm run build:browser
node --test scripts/js/token-auth.test.mjs
npm run build:app
node --test --test-name-pattern='server login|access center assigns|server access reviews|registry launches a bare|remote Shell and Access' scripts/js/ipp-app.test.mjs
```

| Evidence to inspect | What to look for |
| --- | --- |
| [Core delegation](../crates/aos-core/src/authorization/delegation.rs), [tokens](../crates/aos-core/src/tokens.rs) and [native access](../crates/aos-native/src/authorization/access.rs) | Check role and identity boundaries, fixed parent selection, revocation, replacement and token validation. Unit tests alone cannot establish transport behavior. |
| [Native authorization](../scripts/js/authorization.test.mjs) and [three-host scenario](../crates/aos-native/src/authorization_scenario/delegation.rs) | Inspect default denials, accepted context, cancellation, protected bytes and peer behavior. The worker can list, cannot open, survives delegator disconnect and loses access on parent revocation. The three hosts run in one process. A separate case exercises two processes. |
| [Assistant and worker](../scripts/js/agent.test.mjs) | A scoped assistant starts a session and shares `read-lines`. Verify an actual file result, denied `grep` permission and loss of read permission on parent revocation. A fixture drives the provider. |
| [Browser and native](../scripts/js/token-auth.test.mjs) | Verify both directions of cancellation and rejection of cached access by a browser owner after revocation. |
| [Web login, approval and restart](../scripts/js/ipp-app.test.mjs) | Inspect login, isolated operator interaction, server publish access, revocation and restoration. Manually compare [Chat’s dot](../apps/ipp/ACCESS.md#try-a-request-from-the-browser-chat-application) before approval, after approval and after revocation. |

For each claim try both an allowed operation and the nearest forbidden one. Capture the effective grant and the actual service result. A green build, a permission query or a [conversational voice test](../scripts/js/voice.test.mjs) cannot demonstrate the proposed approval channel. Its [separate validation](plans/delegation.md#verification-before-enabling-scoped-approval) must exercise real participants, competing and replayed decisions, device isolation and failures before it can support that claim.
