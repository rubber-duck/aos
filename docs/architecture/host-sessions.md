# Hosts, users and login sessions

**Design sketch for review.** An AOS host can run as an application. Starting the host brings up its services and authorized peer links. Signing in gives a person an interactive session on that host. An agent with independent grants can keep working when the person signs out, provided its host keeps running.

Today the [Web server](../../crates/aos-native/src/app_server.rs) uses an access code and a session cookie. It can [restore selected grants](../authorization.md#revocation-restart-and-evidence). The proposed actor lifetimes below depend on [durable identities](routing-discovery.md#actor-and-resource-identities) and [scoped authorization](authorization.md#durable-grants). A saved browser profile alone cannot establish a person's identity.

## Three lifetimes

```text
One AOS host
  At startup     System actor ────── manages services and peer connections

  Per account    User actor ──────── represents a person in local policy
                   │
  Per login        ├─ Session A ─── opens apps on a laptop
                   └─ Session B ─── reviews requests on a phone

  Independent    Agent ──────────── continues a separately authorized task
```

The lines show which account signed in. Every actor has its own identity and grants. Starting an actor, supervising it or placing it under an address gives it no access to the caller's resources.

| Actor | Responsibility | Lifetime |
| --- | --- | --- |
| System | Start configured services, request peer connections and report their state. The runtime owns the host identity, transport and enforcement. | One execution per host start. A persistent host can retain its enrolled identity across starts. |
| User | Represent an authenticated local account and its scoped administrative or use grants. Resolve which rights may be delegated. | A durable local identity. The actor can be idle or stopped between requests. |
| Session | Bind a verified login to its account, open apps, attach to existing work and present authorized requests. | One interactive login. Ending it invalidates its authority across the attached views. |

Two installations on the same device have independent host identities and policy. A [browser tab](routing-discovery.md#browser-gateways) is an ephemeral host. Several tabs can share a server login while retaining separate gateway executions. For the existing browser design, the user actor is the durable server actor for an account and workspace. One person can have different identities and grants on different hosts.

The system actor owns service and connection requests. The session actor owns requests to open or attach a view, lock and sign out. The host authenticates the caller and binds a session to its account. Local `_auth` owns the assignments. Clients observe the relevant actor's [state and revisions](../architecture.md#observation-audit-and-resumable-state) on first connection and reconnection. A view can show which host, account and session it controls without exposing credentials. Reopening a view never replays a launch or approval.

## From startup to sign-out

1. **Start the host.** The runtime opens its identity and policy stores, starts local authorization and launches the system actor with explicit service permissions. The system actor can reconnect enrolled peers under their current connection grants before anyone signs in. It has no implicit permission to read projects, impersonate users or approve its own elevation. Use the [local administrative recovery path](authorization.md#administration-and-recovery) for first setup and lost access.
2. **Sign in.** The receiving host verifies the credential, resolves the local account and creates a fresh session actor. It binds that execution to the login, scope, authentication method and verification time. An app cannot select a user by sending an account ID. Start with one local account if desired. A second account uses the same protocol.
3. **Open an app.** The session requests a launch or attachment. Check launch, observation and control separately. A permitted issuer grants the exact recipient the actions it needs on specific resources. An [execution-constrained grant](authorization.md#delegation-and-retirement) cannot be delegated again. The user actor can issue a limited grant directly to an app or tab gateway from an eligible parent. The session never needs a copy of every account permission.
4. **Continue work independently.** An agent that should outlive the login needs its own authorized lifetime and grants. Specify its task, resources, limits and revocation path. The user can later attach from another session after fresh access checks. Closing a view releases its private streams. It does not decide the task's fate.
5. **End the login.** On logout or expiry, the issuing host marks the login inactive and blocks new use of its grants, including cached access. Invalidate this session's approval prompts. An independent agent's request can remain pending for another authorized reviewer. Withdraw the grants issued specifically for this login, including those held by its apps and gateways. Track them at issuance so cleanup can proceed even if the session actor dies. Stopping a delegator alone leaves its children valid. Preserve other logins and independent grants. Apply the [cancellation rules](authorization.md#accepted-deliveries-and-cancellation) to work already accepted.

**A shared device.** Alice starts a remote review, locks the screen and later signs out. Locking suspends interactive control until she unlocks. The remote review runs under its own grant. When Bob signs in, he gets a new session and his own views. He cannot read Alice's conversation, decide her pending approvals or control her review unless independently authorized. A shared application needs isolated per-user state or separate executions. Reusing the previous user's live control channel would break this boundary.

**A host stops.** Exiting the host application ends its local executions and connections. Work on another host can continue independently. On restart, revalidate durable identities and current policy before resuming eligible actors. Obtain new execution references, reauthenticate users and recreate subscriptions. Never restore an interactive approval from a checkpoint. Reporting interrupted work and recovering task state are separate from reestablishing authority.

## Who can grant access

A provider actor manages the resource and checks protected operations. A user's authority to grant access comes from [administrative permissions](authorization.md#administrative-permissions) or an explicit delegation right on that resource. For example, Alice may let Bob read a project without being allowed to change its provider or give Bob permission to share it. This supports several administrators without requiring a single human owner field on each resource.

The user actor must refuse a request to exercise its own wider authority on behalf of an app. For an administrative change, the trusted interface binds the exact instruction to the active session. The [Administrator](authorization.md#administrator-and-coordinator) and local policy check the operator's mandate and the Administrator's own authority. Record the authenticated session, acting identity, affected resource and decision separately from the requesting app's account of events.

The host remains the trust boundary. Its runtime and trusted administration code can affect everyone on it. Keeping the system actor narrowly scoped reduces the authority of routine service management. It cannot isolate users from a compromised host.

## Reviewing access on another host

Suppose a laptop connects directly to a workstation and a Mac mini. Each peer verifies its own [enrollment](routing-discovery.md#peer-enrollment-and-removal) and controls its own resources. Pairing authorizes a connection under its grant. It creates no interactive login. A user can enroll the same hardware authenticator separately on both hosts. This design needs no central identity service.

The laptop can combine authorized requests in one inbox. Keep each entry bound to its issuing host, workspace, request and revision. Open the issuer's trusted review surface for confirmation. The issuer authenticates the reviewer, resolves the exact effects and decides whether its own [authorizer](authorization.md#routing-and-enforcement) may approve. A local click or peer's report of a successful login cannot satisfy a remote host's requirement for its own passkey check.

**Example policy for discussion.** A host might accept a login verified within the last day for routine reviews, require verification within ten minutes for an elevated administrative action, and require a [fresh WebAuthn confirmation](authorization.md#webauthn-authorizer) for each sensitive request. Measure from the last qualifying verification. Refreshing a session token does not reset that time. A freshness check is an additional condition on an eligible approval path. It cannot replace a required single-use challenge or grant new authority. Restrict alternate assignment and approval paths to enforce the same policy.

The approval window, the resulting grant's [deadline](authorization.md#grant-deadlines) and the number of uses are independent. If the user approves one balance lookup, the provider needs [operation-specific authorization](../plans/delegation.md#additional-constraints-for-review) to enforce that limit. A short-lived read role can permit many lookups.

## Tradeoffs and open questions

Independent host accounts avoid a central sign-in dependency. Each host must handle enrollment, recovery and revocation. A local sign-out can discard credentials immediately. Report remote sign-out as pending until each issuer confirms invalidation or its session expires. Disconnection alone cannot establish that an issuer revoked anything.

The first prototype should test [two users and independent sessions](../plans/delegation.md#host-user-and-session-scenarios). Open choices include the trusted bootstrap interface, how to protect stored host and account identities, whether to offer manual public-key enrollment alongside one-time codes, how to detect lock and resume on each platform, and how to bind related grants to a login for reliable withdrawal.
