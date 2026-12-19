# Actor lifetime subscriptions through `_registry`

The [accepted direction](../architecture/routing-discovery.md#actor-lifetime-subscriptions) makes the owning host’s registry the observation point for one exact registration. The protocol below is proposed. Today the [native registry](../../crates/aos-native/src/registry.rs) and [browser registry](../../runtime/browser/host.mjs) expose list and describe. The [native ownership check](../../crates/aos-native/src/runtime.rs) sees a remote owner only at connection granularity.

Consider a service that holds a workspace open for a remote editor. The editor exits, its host stays connected and the service has nothing to send. A lifetime subscription lets the service release the workspace without probing the editor. A coordinator can also notice that a worker disappeared before reporting an outcome.

The subscription tracks a single `ActorRef`. A terminal event says that execution ended. Its [durable `ActorId`](../architecture/routing-discovery.md#actor-and-resource-identities) may still resume. An assistant can release private handles and [explicitly revoke a grant it controls](delegation.md#optional-cleanup) if its application policy calls for it. A delayed notice for an old registration must never automatically revoke a resumed worker’s durable access.

A grant constrained to the old `ActorRef` already fails for every other execution, even if the notification never arrives. With [gateway actors](../architecture/routing-discovery.md#local-gateway-actors), revoking a local worker’s access to a mounted resource leaves the destination gateway’s grant intact. Revoking the latter requires a separate authorized operation on the destination host.

## Proposed protocol

| Message | Behavior |
| --- | --- |
| `registry.lifetime.subscribe` | Send the target `ActorRef` and an optional cursor to the owning registry. Bind the subscription to the authenticated sender’s exact reference. Return a subscription ID, the current status and a cursor. |
| `registry.lifetime.changed` | Push the subscription ID, target, status and newer cursor from the owning registry to the exact subscriber. Retirement ends observation of that registration. |
| `registry.lifetime.unsubscribe` | Let the original subscriber release its subscription by ID. Repeated release is harmless. |

Use the same subscribe call on creation, later attachment and reconnection. Authorize the observation before disclosing existence. Check the registry action and the subscriber’s right to observe this target. Apply the same visibility rules across mount aliases as discovery, including browser-local roots. Translate the protocol’s target reference between the two hosts while preserving its ID.

Bind callbacks to the authenticated registry and subscriber on the current link. Authorize delivery of changes separately and recheck observation rights before sending updates. Never accept a caller-selected callback address or a target’s self-reported shutdown as evidence. Ordinary subscribers only need permission to observe the specific registration and receive updates.

Order subscription installation and the initial snapshot with [host registration and removal](../../crates/aos-core/src/routing.rs). A concurrent removal must appear in the snapshot or a subsequent update. An authorized lookup of an absent exact registration returns a terminal result without following any replacement. A denied observation reveals no registration status. The target’s inbox can be busy or already gone.

Scope cursors to the issuing registry instance and target registration. Buffer updates that race the initial reply and apply only newer revisions for that subscription. Ignore duplicates and stale replies. On a gap or expired cursor, resubscribe for a fresh snapshot. Only the current state of that registration is needed. A replacement at the same address cannot revive a retired reference.

## Interpreting observations

| State at the observer | Evidence | Example response |
| --- | --- | --- |
| Registered | The owning registry confirmed this registration at the reported revision. | Keep the workspace available. |
| Retired | The owning registry confirms removal or absence of that exact registration. | Release the workspace. A coordinator can record an unknown job outcome. |
| Unknown | The link closed, observation permission was lost or updates have a gap. | Defer retirement cleanup and resubscribe when possible. A disconnect alone proves no retirement. |

Use host lifecycle notifications locally and push retirement over authenticated links. A missed event can delay cleanup until a later snapshot. Neither silence nor a peer heartbeat establishes whether an individual actor is still registered. A different host instance behind the same alias cannot confirm the old registration.

Bound subscriptions per observer and host. Release them on unsubscribe, retirement, subscriber loss, loss of observation authority or link teardown. An `ActorGone` callback error identifies a vanished subscriber. A delivery timeout or full mailbox leaves the observer’s receipt uncertain. Allow resynchronization and reclaim abandoned subscriptions without polling actor inboxes.

## Validation strategy

Exercise an ordinary resource service and an editor on one host, across [two native processes](../../crates/aos-native/src/transport.rs) and across the [native and browser boundary](../../scripts/js/browser-host.test.mjs) in both directions. Keep a second client active while the first retires. Verify that only the first client’s resources are released while the shared link stays up. Repeat with a busy target and race initial subscription against retirement.

Drop a terminal notification while heartbeats continue. Verify a later subscription reconciles the original reference and that delayed or duplicate cleanup cannot affect a replacement. Reconnect with the same registration, a resumed `ActorId` with a fresh `ActorRef`, a different actor at the same address and a reused mount alias. The old subscription follows none of the new registrations. Compare durable and constrained grants with notifications enabled, disabled and missed. Test forged updates, stale cursors, denied access, permission withdrawal, duplicate unsubscribe and subscriber loss. Repeated attachment and teardown should return subscription storage to baseline.
