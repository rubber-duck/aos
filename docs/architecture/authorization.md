# Authorization direction

Accepted October 23, 2026. This records the future design; authorization is outside the MVP.

## Role lookup

The host provides a service that resolves an actor's roles from its identity. The lookup interface is async. It can answer immediately from locally held state or wait for information when needed, without requiring a network request for every check. Callers use the same interface for local and remote actors.

How the service obtains, caches, or synchronizes role information between hosts is an implementation choice behind that interface. No synchronization protocol, storage system, or shared role authority is selected here. Detailed freshness and failure behavior remain to be specified when the service is implemented.

Authorization uses the role information supplied by this service. Self-contained signed grants attached to each message are not the default internal permission model. OAuth or tokens may later help authenticate connections or exchange trusted information between systems; neither is selected as a required mechanism.

## Constraints on future work

Keep actor identity separate from its hierarchical address and its roles. Sender identity and role assignments must have trusted provenance; values an actor places in its JSON payload do not establish either. Future cross-host routing must preserve that distinction.

Keep role lookup separate from how an operation uses those roles to allow or deny an action. Routing, actor operations, inspection, and access to binary resources must remain able to apply the future authorization model. Message encoding, transport, and actor execution choices must not require synchronous role lookup or make caller-supplied role claims authoritative.

Role names, permission policy, authentication mechanisms, delegation, and the trust rules for remote assignments remain open. This decision does not specify those details or require resolving them before the MVP.

## MVP boundary

The MVP contains no authorization implementation: no role service, permission checks, stubbed role queries, or allow-all policy standing in for future enforcement. Preserve compatibility through design review and documentation. Do not add placeholder APIs or message fields solely to simulate authorization, and do not describe the MVP as enforcing permissions.
