# Actor lifetime subscriptions through `_registry`

The [registration contract](../architecture/routing-discovery.md#actor-lifetime-subscriptions) keeps an actor reference pinned to one execution. The [protocol reference](../../crates/aos-core/README.md#registration-lifetime) describes the messages. The native and browser registries share the [same state and policy checks](../../crates/aos-core/src/lifetime.rs).

A sender that already has work for an actor can use the router's receipt. If delivery fails with `ActorGone`, discard that reference. An idle resource service can instead subscribe when it opens a resource. For example, an editor on a remote host can exit while that host remains connected. The Rust service then releases that editor's process without disturbing another editor on the same connection. No part of this flow infers a successful restart or restored application state.

## Registration and updates

The owning host orders registration lookup and watch installation with removal. Either the initial snapshot shows retirement or the watch is installed for that exact registration. The host checks both the registry action and visibility of the target. Remote queries cannot see browser-local roots. The wire adapter translates only protocol-owned address fields and preserves registration IDs.

A subscription has its own revision sequence. Each update carries a complete snapshot. A new subscription ID replaces the previous one for this observer and target, so delayed cleanup cannot remove a new watch. Revisions let recipients ignore duplicates and reversed delivery. The host can coalesce health updates, and there is no event history to replay. The most recent reported health is separate from the registration record. It can be unknown even for a live actor.

The registry rechecks observation permission before publishing. Delivery to the original subscriber goes through the normal router with separate callback permissions. A remote observer needs access to its peer link. Permission loss can end observation silently. A missing notification, a closed connection and a rejected observation do not establish retirement. A new actor at the same address has a different identity and needs explicit discovery and subscription.

## Cleanup

One active watch per subscriber and target bounds each subscriber by the live registrations on the owning host. The host uses its registration capacity as the fan-out budget per target. Subscriber removal, explicit cancellation, retirement, loss of observation authority and link teardown release watch records. A subscriber's host sends a best-effort release on its original identity when it exits. If the remote release cannot be delivered, the owning registry can retain an entry until another cleanup condition applies.

The [native ownership adapter](../../crates/aos-native/src/registry/owners.rs) shares one subscription per exact owner and original peer link across interested services. It matches the authenticated registry, target and ticket before accepting retirement. Unsupported or unauthorized peers still support connection-level cleanup. A particular service can end an ephemeral conversation on link loss without claiming the owner retired. Observation grants no right to revoke another actor's access or transfer state.

## Validation

[Native registry tests](../../crates/aos-native/src/registry/tests_lifetime.rs) exercise scoped permission, revocation, busy inboxes, independent subscribers, release, mounts and replacement. The [browser and native scenario](../../scripts/js/browser-host.test.mjs) opens two Rust sessions on one connection, observes health and retirement, reuses an address and checks exact dispatch. [Rust editor scenarios](../../scripts/js/rust-semantic.test.mjs) cover local opener exit and connection loss.
