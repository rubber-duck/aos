# Instructions for an independent AOS authorization review

Review [AOS authentication and authorization](../authorization.md) and return two separate judgments. **Which claims can operators rely on today, under which assumptions?** **Is the proposed scoped approval design ready to implement, and what would need to be demonstrated before enabling voice?** Report findings and recommendations. Leave the implementation and design unchanged.

## Establish the baseline

Record the revision, local changes and untracked files. A clean checkout of the same commit can omit the delegation implementation and review documents.

```sh
git rev-parse HEAD
git status --short --untracked-files=all
git diff HEAD --stat
```

Read the [authorization contract](../architecture/authorization.md) and [delegation plan](../plans/delegation.md). Treat the review document as a set of claims to check. Use the source and observed behavior to establish what exists. If you have only the documents, review consistency and assumptions, and mark runtime claims unverified.

For each scenario, identify the authenticated actor, resource owner, protected operation, effective grants, enforcement point and observable result. State which components must be trusted. Check strict versus trusted host mode, startup privileges, peer enrollment, browser embedding, transport protection and OS access where relevant. Flag any assumption that an operator cannot verify or configure.

## Verify the current implementation

Use the [verification commands and prerequisites](../authorization.md#how-to-verify-the-claims) with local fixtures. Inspect the assertions behind each result. Pair an allowed operation with the closest denied one and explain which check changes the result. Distinguish a policy lookup, delivery acceptance, handler completion and a visible effect. Record missing coverage explicitly.

| Follow this path | Questions to answer |
| --- | --- |
| [Login and Web review](../../apps/ipp/ACCESS.md#authorization-routing) | Which rights belong to the controller, operator delegate and app? Who identifies the requester and target? Compare a pending request, approval, denial and revocation. Can an operator in another login manage the same request? |
| [Web approval revocation](../../apps/ipp/ACCESS.md#stop-approvals-or-withdraw-access) | Compare a disabled connection and a disabled branch. Replay a pending decision after reauthorization. Can the operator locate an issued grant after history eviction or restart, revoke its descendants and leave an independent grant intact? Which separate management rights remain? |
| [Chat’s attention dot](../../apps/ipp/ACCESS.md#try-a-request-from-the-browser-chat-application) | Compare the effect promised by the prompt with what [Shell](../../apps/ipp/web/shell.mjs) enforces. Which shelves can Chat affect and how often? Check the [operator input tests](../../scripts/js/ipp-access.mjs) for separation from app input. |
| [Assistant and subagent](../plans/delegation.md#how-an-assistant-delegates-project-access-to-a-subagent) | Trace discovery, explicit parent choice, exact worker registration and one actual file read. What scope is inherited? When the selected parent is revoked, which rights survive through independent grants? What happens on worker replacement? Distinguish a mount grant from a file restriction. |
| [Three hosts](../../crates/aos-native/src/authorization_scenario/delegation.rs) | In the current actor-bound protocol, A delegates to a worker on C for a project on B. Explain why the worker can list but cannot open. Compare A disconnecting, C reconnecting and B revoking the parent. Where does B enforce revocation without a lifetime subscription? |
| [Revocation and restart](../authorization.md#revocation-restart-and-evidence) | Separate grant withdrawal from token expiry and accepted work. Compare future, queued and running cancellation. Which grants can rebind after restart? Which existing connections, copies of data or independent grants can remain usable? |

For one protected operation, follow the call beyond the router. Check whose authority the downstream service uses and whether a stream, subscription or process adds another permission boundary. Compare the [native](../../crates/aos-native/AUTHORIZATION.md) and [browser](../../scripts/js/token-auth.test.mjs) evidence before claiming equivalent coverage.

## Evaluate durable identities as a design

Compare the [identity and grant lifecycle](../plans/delegation.md#identity-and-grant-lifecycle) with the current restart and restoration paths. Keep the two sets of claims separate.

1. Can the host distinguish permission to resume an `ActorId` from authority to change its build or sandbox? Trace an authorized restart, a concurrent start, a copied checkpoint, a new actor at the old address and a permanently retired identity.
2. Repeat a project read across worker, resource provider and host restarts. Verify continuity for the same `ResourceId` and denial for a different project at the same path. Compare a grant to the reviewer’s `ActorId` alone with one also constrained to its current `ActorRef`. Check old credentials, private handles and pending prompts.
3. Can a constrained grant appear in delegation discovery, be submitted directly as a parent or be combined with `delegable: true`? Try mismatched and stale references at issuance. Stop the assistant and then revoke its parent grant. Verify the difference with lifecycle observations disabled.

## Evaluate the host trust boundary

Compare the [gateway design](../architecture/routing-discovery.md#local-gateway-actors) with the current remote actor checks. Mark gateway actors as unimplemented. Use A for the assistant host, B for the owner and C for an independent worker host.

1. For a read, identify both local callers, actions and resources. Does `_auth` need any peer identity, network lookup or remote grant? Where does A stop an unauthorized caller before sending? Cover cached credentials, direct SDK and stream paths, wildcard sends and a replacement target.
2. How does routing select the gateway for the authenticated connection? With a compromised A, what can B still enforce? Which facts in the audit are peer assertions? Check alias and login reuse, discovery filtering and separate replies and subscriptions behind a shared gateway.
3. Revoke a local reviewer grant on A and then a gateway grant on B. Explain which calls each stops and which accepted effects remain. Can B delegate between two local gateways so C can continue after A disconnects? Who can revoke that access?

## Evaluate scoped approval as a design

Walk through the [voice example](../plans/delegation.md#how-an-assistant-requests-access-by-voice) using the same dot as the manual review. Trace the operator’s grant to Access Control, its delegation to the voice child, the assistant’s request, eligibility lookup, prompt, decision, grant issuance, subscription update and eventual Shell call. Identify the authenticated sender and what each component must trust.

1. **Authority.** Does `_auth` use the same policy for routing eligibility and enforcement? Can the child decide only within one selected approval grant without gaining resource use, policy administration, self-approval or further delegation? Could Access Control accidentally use its broader grant when handling the reply? Check a request requiring two partial grants and a later role expansion. Verify that the approval grant constrains the deciding child’s execution and the resulting use grant separately constrains the requester’s execution in the voice example.
2. **User intent.** Trace an in-scope approval by the selected child without a prompt. Explain why the policy layer would accept it. Separately check how the real child protects the prompt, authenticates the UI and evaluates fresh input. Does any evidence leave the integration? What can the owner’s audit establish?
3. **Failure behavior.** Race a GUI denial with a voice approval. Trace silence, lost devices, changed effects, replacement of an authorizer, revocation during a prompt and a lost reply after issuance. Can the requester recover through Access Control without repeating an operation? Can a stale decision settle another request?
4. **Deployment.** Compare local approval within A’s existing access with authority to change assignments on B. How does A check its child and how does B check its local gateway without requiring the child’s identity? What must the child trust about its UI, recognizer and audio isolation? Compare the dot with a private project read. Check whether an ineligible interface receives any request details. Name the [evidence required before enabling voice](../plans/delegation.md#verification-before-enabling-scoped-approval).
5. **Approval provenance and revocation.** Trace [both revocation actions](../plans/delegation.md#finding-and-revoking-issued-grants) independently. After issuing two grants, revoke approval authority. Can a pending decision still commit? Can the operator still find the issued IDs after restart and revoke one without affecting the other? Check ordinary delegation descendants, independent grants, accepted work and an assignment owned by B. Verify that approval authority alone cannot revoke issued grants and that the lookup discloses no UI evidence.

## Return the review

Lead with the most consequential findings, ordered by user impact. Identify whether each concerns current behavior, an inaccurate claim, missing evidence or a design decision. For each finding give the affected principal and operation, assumptions, expected and observed behavior, a file and line or scenario reference, and the smallest correction or clarifying test. For a design concern, supply a concrete sequence and its predicted consequence.

Include a short evidence table using this format. Distinguish tests you ran from assertions you read. Omit credentials, raw audio and private conversation.

| Claim | Conditions | Evidence and result | Verdict |
| --- | --- | --- | --- |
| One claim per row | Host mode, actors and relevant grants | Command and outcome, source location or reason skipped | Verified, conditional, contradicted or unverified |

Close with the two judgments from the opening paragraph, unresolved decisions and any checks you could not complete. If you found no issues, state the boundaries of that conclusion.
