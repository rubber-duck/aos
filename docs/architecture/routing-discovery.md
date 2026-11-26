# Host-scoped routing and discovery

Accepted October 23, 2026. These decisions supersede the filesystem MVP's initial exact-only routing and actor-inbox `describe` requirement. They preserve its ordinary observation outboxes, separate named binary streams and [authorization boundary](authorization.md).

## Host identity and durability

The current host identity lasts for one runtime instance. Native hosts generate a new random instance suffix and Ed25519 signing key at creation; browser hosts generate a new instance UUID and signing seed. The token issuer ID is derived from the public key. Peer challenge proofs bind a connected instance to that signing identity, while namespace prefixes and local mount aliases remain routing names. Neither native nor browser hosts currently restore their signing identity across starts. Saving package catalogs or actor managed state does not make the host identity durable.

For a durable server, the accepted restart contract uses a persistent server identity, a fresh runtime instance on each start, and independently chosen routing aliases. The restarted server proves its identity through its configured authentication method. Returning clients reauthenticate as persistent principals. The authorization service rebuilds effective permissions from the current roles, assignments and revocations for those principals. For example, a user whose edit grant was revoked before restart can sign in again and still has only the permissions that remain. Temporary hosts can continue to use identities scoped to one run.

Credential storage and rotation, the authentication provider, and how the authorization service obtains current policy remain implementation design questions. Rebuilding authenticated access tells a client what it may do now. Recovery of actor execution, mailboxes, live streams and unfinished external operations requires separate evidence.

## Names, aliases and sends

Every actor address begins with a literal host segment. A host mounts each connected peer under a locally chosen alias, rejecting collisions with its own prefix or existing mounts. An automatically chosen alias may add a suffix to avoid a collision. Aliases are routing names, separate from stable identity within the process lifetime. Two connected hosts may have the same native prefix without sharing identities or local namespaces.

A send accepts an exact address or a pattern scoped to one explicit host. `*` matches one entire path segment; `**` matches zero or more segments recursively. The host segment cannot contain a wildcard. Thus `/worker/jobs/*`, `/worker/jobs/**` and `/worker/**` are valid, while `/*`, `/**`, `/*/jobs/**` and missing host prefixes are rejected. Resolve the literal host alias first; for a remote destination forward the pattern to that host, which expands it against its current registered actors. Each send selects recipients anew. Wildcards never fan out across hosts, and matching includes ordinary system actors in that host's namespace.

Core sends remain asynchronous. They enqueue/forward without collecting replies, inferring membership from responses or waiting for recipients to complete. Replies are ordinary optional messages. A separate exact-target request helper may await one correlated response; wildcard sends do not use it. Selection and enqueueing do not promise atomic delivery across a set, retries or durable acceptance.

## Host-owned descriptions and registry

An actor must provide a valid description during registration. The host stores the latest accepted description and exposes an explicit actor-to-host update interface. Invalid registration/update descriptions are rejected; an invalid update preserves the previous record. Host registration and removal maintain those records automatically. The registry is an actor interface over host records, not another lifecycle authority, and actors do not announce their lifecycle separately.

A system actor at `/<host>/_registry` lists that host's registered actors and returns their current descriptions. Lookup does not contact the described actor or wait for its inbox, including when the actor is busy. Description lookup therefore leaves the common actor-inbox obligations: `get-state`, `health`, `subscribe` and `unsubscribe` remain. The generic description format still requires `actorType`, `description`, `protocolVersion` and one `messages` map with incoming/outgoing directions and JSON Schemas. No special outbox/event table is added.

Local discovery reads local host records through the local registry. Remote discovery crosses the connection to the destination host registry, which serves its own records. Returned addresses are expressed using the requesting host's aliases and are directly usable for later messages. Host removal affects subsequent discovery and send selection; this does not infer child lifetime or supervision from namespace structure.

## Alias translation boundary

Link adapters translate envelope sender/destination addresses and protocol-owned registry records and named stream descriptors. Actor identities, message IDs and causal references remain unchanged. Known filesystem activity requester references also retain useful requester-relative addresses. Arbitrary actor payloads and description schemas remain opaque; strings that happen to resemble addresses are not rewritten. Binary channel opening uses the connected host's native name after local alias resolution, preserving the separation between portable stream identity and native transport endpoint.

The first native implementation remains a trusted same-machine WebSocket topology with bounded in-memory mailboxes. The subsequent [authorization implementation](authorization.md) filters discovery and checks each selected destination using router-managed JWT authority. Native and browser peers prove signing-key possession over fresh challenges; initial peer enrollment remains a deployment trust decision. The browser adapter exercises these boundaries through the [IPP integration](ipp-worlds.md), and native hosts permit up to eight directly mounted peers. External identity-provider enrollment, transitive forwarding, durable inboxes, consensus and migration remain separate work. Concrete API names, framing and limits are maintained in the [core protocol reference](../../crates/aos-core/README.md) and [native guide](../../crates/aos-native/README.md).
