# Host-scoped routing and discovery

Accepted October 23, 2026. These decisions supersede the filesystem MVP's initial exact-only routing and actor-inbox `describe` requirement. They preserve its ordinary observation outboxes, separate named binary streams and [authorization boundary](authorization.md).

## Host identity and durability

The current host identity lasts for one runtime instance. Native hosts generate a new random instance suffix and Ed25519 signing key at creation; browser hosts generate a new instance UUID and signing seed. The token issuer ID is derived from the public key. Peer challenge proofs bind a connected instance to that signing identity, while namespace prefixes and local mount aliases remain routing names. Neither native nor browser hosts currently restore their signing identity across starts. Saving package catalogs or actor managed state does not make the host identity durable.

The [authorization design](authorization.md#cross-host-delegation) treats each host as the trust boundary for its own actors. The transport authenticates the peer under the deployment’s enrollment policy. This establishes which peer is connected. A peer can still misrepresent its own actors.

For a durable server, the accepted restart contract uses a persistent server identity, a fresh runtime instance on each start, and independently chosen routing aliases. The restarted server proves its identity through its configured authentication method. Returning clients reauthenticate as persistent principals. The authorization service rebuilds effective permissions from the current roles, assignments and revocations for those principals. For example, a user whose edit grant was revoked before restart can sign in again and still has only the permissions that remain. Temporary hosts can continue to use identities scoped to one run.

Credential storage and rotation, the authentication provider, and how the authorization service obtains current policy remain implementation design questions. Rebuilding authenticated access tells a client what it may do now. Recovery of actor execution, mailboxes, live streams and unfinished external operations requires separate evidence.

## Actor and resource identities

**Accepted direction, pending implementation.** A host owns the association between logical identities and live registrations. Its [authorization service](authorization.md#durable-grants) evaluates local grants using that trusted association.

| Identifier | What it identifies | What survives a restart |
| --- | --- | --- |
| `ActorId` | One logical actor in the owning host’s identity store | An authorized resumption or update of that actor keeps its ID. |
| `ResourceId` | One protected resource in the owner’s policy, such as a particular project | The same resource retains its ID when its provider restarts. |
| `ActorRef` | One exact execution registered on a host instance | Each execution gets a fresh reference, even at the same address. |
| Address or mount alias | A route to the current target | Reusing a path establishes no identity or permission. |

**Creation and resumption.** The host allocates identities. An authorized supervisor can resume an existing actor under its approved build, configuration and isolation settings. The host checks the right to resume, verifies that the identity has not been retired and binds at most one current registration to it. Before activating a replacement, prevent the prior execution and its credentials from initiating new operations. Copying an ID, package or checkpoint cannot claim the identity. Stopping an execution leaves a resumable identity intact. Permanently retiring the identity prevents all later starts under it. A new actor receives a fresh ID even with identical code and address.

**Updates.** Authority to resume an actor does not by itself authorize changing what runs with its permissions. The host verifies authority to change the build, configuration or sandbox and starts an authorized update with a fresh `ActorRef`. An approved update can retain the actor’s grants. Changing code confers no additional permissions. The precise update policy and how to store and recover identities remain open. See [running actor versions](packages.md#running-actor-versions) for the current package mechanism.

**Resources.** A trusted provider or host binds a `ResourceId` to the same protected object across registration and path changes. A different project mounted at the same address gets a new ID. Check the current provider, contract and route before use. If continuity cannot be established, withhold access through the old grant. A restored resource identity cannot revive an old stream, reply route or subscription.

## Local gateway actors

**Accepted direction, pending implementation.** Each host represents the other end of an authenticated connection with a local gateway actor. If A mounts B as `/server` and B mounts A as `/browser`, A has a gateway representing B and B has a different gateway representing A. Each enrolled gateway has a local `ActorId`, ordinary local grants and a live `ActorRef` while running. The alias names a route into the mounted subtree. It need not be the actor’s own registration address.

| Responsibility | Owner |
| --- | --- |
| Authenticate the peer, bind its session and protect every frame’s integrity | Transport and trusted host setup |
| Associate that connection with the correct local gateway registration, route messages and correlate replies | Router and gateway |
| Present visible targets and declared actions as local resources for the mount | Gateway and local `_registry` |
| Authorize a local subject, action and resource | Local `_auth` using ordinary roles and assignments |

**Outbound.** The gateway exposes resources for the mounted subtree. The local caller needs the requested action on the specific local representation of the destination. Permission to contact the gateway alone never opens its subtree. Resolve the route, action and resource together so a different target cannot be substituted after authorization. The router carries the exact destination reference when supplied.

**Inbound.** The router selects the gateway from the authenticated connection and trusted session binding. That gateway acts under its own registration when sending to a local target. The receiver obtains authority locally. [Routing JWTs stay off the link](authorization.md#local-authorization-on-gateway-links). A packet cannot nominate a different gateway. Retain the remote origin and return route separately for replies, callbacks, causal records and audit. Preserve the difference between callers behind one gateway when matching subscriptions and replies. The target’s authorization context always names the local gateway.

**Discovery.** B filters its exports for the gateway representing A. On A, the gateway representing B exposes the permitted descriptions and actions under A’s alias. A applies its own discovery and use permissions for each local actor. A description grants nothing. A binds each local `ResourceId` to the enrolled peer and its login or workspace, the mount and the specific exported resource. Verify the current action contract and destination registration when resolving the route. An authorized restart of the same provider can preserve the mapping. A different export or peer cannot inherit a grant through a reused path. A stale listing cannot authorize delivery.

**Connection lifetime.** Disconnect withdraws the route. Reauthenticate the peer and recheck its login or workspace before restoring a gateway’s mapping. The same enrolled peer in the same context can resume its local gateway identity and resource grants across connections and host restarts. A different peer or authorization context gets a separate identity. A fresh registration cannot use an earlier `ActorRef` constraint. Keep replies, private streams and pending offers bound to the exact local execution and connection that opened them. Rebuild routes and resubscribe explicitly. The wire encoding and registration lifetime remain [implementation questions](../plans/delegation.md#gateway-implementation).

## Names, aliases and sends

Wire addresses begin with a literal host segment. A host mounts each connected peer under a locally chosen alias, rejecting collisions with its own prefix or existing mounts. An automatically chosen alias may add a suffix to avoid a collision. Aliases are routing names, separate from stable identity within the process lifetime. Two connected hosts may have the same native prefix without sharing identities or local namespaces.

The bundled web deployment names the current host `/local` on both ends. The browser mounts the server as `/server`, and the server mounts tabs as `/browser`, `/browser-2` and so on. The host instance and actor identity distinguish equal local names. Discovery lists the caller's own namespace and live direct aliases. The [gateway design](#local-gateway-actors) applies discovery policy on both sides. This naming convention leaves explicitly named hosts in other deployments unchanged.

A browser host can also reserve local roots at initialization. The [bundled UI](ipp-worlds.md) reserves `/world` and `/apps` for direct local actor addresses. A root can itself name an actor. A reserved root cannot be a peer alias. These names are local to the tab and are never translated onto a peer link. Ordinary hosts retain the host-prefixed addressing rules.

A send accepts an exact address or a pattern scoped to one explicit host. `*` matches one entire path segment; `**` matches zero or more segments recursively. The host segment cannot contain a wildcard. Thus `/worker/jobs/*`, `/worker/jobs/**` and `/worker/**` are valid, while `/*`, `/**`, `/*/jobs/**` and missing host prefixes are rejected. Resolve the literal host alias first. The destination host expands a remote pattern against its current registered actors. With a gateway the sender must also enforce the local actor’s scope for every possible destination. If it cannot safely authorize the full pattern, restrict the send to authorized exact targets or reject it. Each send selects recipients anew. Wildcards never fan out across hosts, and matching includes ordinary system actors in that host's namespace.

An `ActorRef` addresses one registration by address and host-issued registration ID. The registration ID is distinct from the durable `ActorId` in the proposed model. Subscribers give the publisher a reference, normally the sender of the subscribe message. The envelope carries the exact address in `to` and the ID in `to_id`. Alias translation changes only addresses. The owning host checks the registration at delivery. The current credential protocol also checks it during grant acquisition. An absent or replaced registration returns `ActorGone`, including when the alias now identifies another host instance. Publishers can retire that subscription. A missing link, timeout, full inbox or denied action is a separate failure. A reference grants no authority. Acknowledgment covers mailbox acceptance only. A silent remote actor removal is observed on the next delivery unless the subscription has its own lifecycle signal or lease.

Core sends remain asynchronous. They enqueue/forward without collecting replies, inferring membership from responses or waiting for recipients to complete. Replies are ordinary optional messages. A separate exact-target request helper may await one correlated response; wildcard sends do not use it. Selection and enqueueing do not promise atomic delivery across a set, retries or durable acceptance.

## Host-owned descriptions and registry

An actor must provide a valid description during registration. The host stores the latest accepted description and exposes an explicit actor-to-host update interface. Invalid registration/update descriptions are rejected; an invalid update preserves the previous record. Host registration and removal maintain those records automatically. The registry is an actor interface over host records, not another lifecycle authority, and actors do not announce their lifecycle separately.

A system actor at `/<host>/_registry` lists that host's registered actors and returns their current descriptions. Lookup does not contact the described actor or wait for its inbox, including when the actor is busy. Description lookup therefore leaves the common actor-inbox obligations: `get-state`, `health`, `subscribe` and `unsubscribe` remain. The generic description format still requires `actorType`, `description`, `protocolVersion` and one `messages` map with incoming/outgoing directions and JSON Schemas. No special outbox/event table is added.

Local discovery reads local host records through the local registry. Remote discovery crosses the connection to the destination host registry, which serves its own records. Returned addresses are expressed using the requesting host's aliases and are directly usable for later messages. Host removal affects subsequent discovery and send selection; this does not infer child lifetime or supervision from namespace structure.

## Actor lifetime subscriptions

Accepted direction, pending implementation. Each host’s `_registry` exposes the lifetime of an exact actor registration to authorized local and remote subscribers. The host owns the registration record. The registry observes it without contacting the watched actor or depending on that actor to announce shutdown. A service can use it to release a client’s resources, a coordinator can observe a worker, and `_auth` can reclaim unused records. These observations are optional. [Delegation](authorization.md#cross-host-delegation) works independently of the subscription and its delivery.

The subscription follows one `ActorRef` on its owning host instance. It reports whether that registration exists and when it retires. The end of that registration does not establish that its `ActorId` was permanently retired. A resumed actor needs a new subscription even at the same address. An idle inbox, an actor-reported result and a disconnected observer say nothing conclusive about retirement. Consumers distinguish an unavailable observation from confirmed absence and reconcile the exact reference with the owning registry on reconnect.

Subscription permission conveys no authority to use or stop the watched actor or change its grants. Consumers decide how to respond to retirement or uncertainty. Watching an actor creates no supervision or cancellation relationship. The [lifetime subscription plan](../plans/actor-lifetime.md) proposes the messages, ordering and cleanup rules. Current exact sends alone detect silent remote removal only on a subsequent delivery.

## Alias translation boundary

Link adapters translate envelope sender/destination addresses and protocol-owned registry records and named stream descriptors. Actor identities, message IDs and causal references remain unchanged. Known filesystem activity requester references also retain useful requester-relative addresses. Arbitrary actor payloads and description schemas remain opaque; strings that happen to resemble addresses are not rewritten. Binary channel opening uses the connected host's native name after local alias resolution, preserving the separation between portable stream identity and native transport endpoint.

The [current router](../../crates/aos-core/src/routing.rs) stores peer mounts separately from local actor registrations. The first native implementation remains a trusted same-machine WebSocket topology with bounded in-memory mailboxes. The subsequent [authorization implementation](authorization.md) filters discovery and checks each selected destination using router-managed JWT authority. Native and browser peers prove signing-key possession over fresh challenges; initial peer enrollment remains a deployment trust decision. The browser adapter exercises these boundaries through the [IPP integration](ipp-worlds.md), and native hosts permit up to eight directly mounted peers. External identity-provider enrollment, transitive forwarding, durable inboxes, consensus and migration remain separate work. Concrete API names, framing and limits are maintained in the [core protocol reference](../../crates/aos-core/README.md) and [native guide](../../crates/aos-native/README.md).
