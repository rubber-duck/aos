# Access control

In a signed-in [browser room](README.md), choose the **Access control** shield beside the clock or press **A** with focus in the room. Press **Esc** to close. Choose the host at the top of the panel.

- **`/local`** manages live browser applications. The browser's `_auth` saves operator-created roles and approved assignments to the server through its authenticated delegate. On startup it checks the exact application build and address, current target, role and permission effects before assigning a new scoped grant. A different build requires fresh approval.
- **`/server`** manages server agents belonging to this login. The server saves custom roles. An explicitly reopened original provider conversation can regain grants for the same provider build, source ID and operator profile. A new chat or copy gets its own identity tied to the workspace, conversation ID and provider build. It starts without operator grants and can regain its own approved grants on restart. Reopening the browser with the same cookie can still reach live conversations for that login.

The server's `_auth` owns a private Turso database independent of the public SQL actor. The [operator profile](README.md#persistent-state) selects its policy. Each access-code exchange still starts a fresh eight-hour login. Pending requests, recent decision history, live bindings, administrative capabilities and authentication tokens stay with their original host or login. Saved grants carry their original approval records. Revocation removes the saved assignment and stops future calls through the current binding. Other running browser hosts have independent live bindings. A stale policy revision cannot overwrite a newer decision. Reload before retrying a conflicting edit.

## Try a request from a server agent

Open a chat and ask the agent to “Request registry-publisher so you can publish my package. Wait for approval.” The agent can use `aos_list_roles`, `aos_request_role` and `aos_role_status`. Review the request under **/server**. Confirm that the requester is the expected `/server/<provider>/<id>` and the target is `/server/_packages`. Approval grants repeated `packages.publish` calls to that conversation. On a subsequent turn, the agent can check the outcome and retry. A decision does not send a new prompt or start a publish operation.

Published versions are shared across server logins and remain after revocation. A server role can grant publication, builds or browser launch independently. Native launch, host administration, other conversations, OS access and changes to the agent sandbox are outside this catalog. Create a chat first to have a live actor available for assignment.

## Run a published browser actor

Ask the agent to “Use the application skill to publish the Tally window and launch it here. Request the roles you need.” Under **/server**, review `registry-publisher` for publication and `registry-launcher` for `packages.launch`. The second grant covers repeated launches of any published browser package from this conversation. It is broader than permission for a single named build. After approving, tell the agent to continue in the desired tab.

Under **/local**, review the new actor’s own request. Check the package, version, build and action against what you expected. Tally requests `allocate-world` to open an IPP connection and create its shelf. Approve only trusted rendering code. Beacon separately requests `shell-application` for contextual controls. A headless actor can run without either. Denying a request leaves the actor running without that grant. Revoking launch access leaves previously started actors running. Revoking allocation access blocks new shelves and leaves existing connections and shelves intact. Reloading retires the old host. The Shell starts fresh actors for saved applications, including previously launched registry packages.

## Try a request from the browser Chat application

Open a conversation, select the provider and model under its title and choose **Request unread dot in Shell**. Select the shield to inspect the request from `/apps/chat`. The built-in `shell-attention` role lets Chat set or clear a flag on its own instance. Approve to enable the dot in the application menu or deny to keep unread indicators inside Chat. To remove an approved grant later, open **Assignments** and select Chat.

## Grant a role

1. Open **Roles**, enter a unique name and optionally describe when to use it. Pick a live target and select the actions. For example, choose `/apps/notifications` and `notifications.post` to let an actor publish notices across the room.
2. Select **Create role**. This publishes and activates the role in the [authorization service](../../docs/architecture/authorization.md). No actor has been granted it yet.
3. In **Assignments**, choose the receiving actor and role. Inspect the target, exact actions and any overlapping permissions before selecting **Assign role**.
4. To withdraw a grant, expand it under **Current roles** and select **Revoke role**. This stops future calls through the grant. Other grants can still permit the same action and accepted work may continue. Launch grants appear for context and stay under launcher control.

An assignment keeps the role revision you reviewed. Activating a different default affects new assignments and expires pending requests against the old default. Expand an assignment to compare its pinned revision with its effective actions on the selected target. A narrower ancestor can leave a delegated grant with fewer actions or none. Check other assignments for overlapping access.

Withdraw or replace a managed assignment in Access Control so the saved policy agrees with the change. The runtime rejects direct revocation of a managed root, migration of a managed branch and invalidation of a revision with managed assignments. An ordinary child can still be revoked separately.

In the browser, a published role name stays reserved when its default is invalidated. **Roles** reports unavailable definitions. Restoration in the same runtime skips them and continues checking independent saved grants against their expected identities and effects. Runtime invalidation alone does not edit the saved profile or persist across fresh hosts.

The panel assigns concrete message permissions on a single live target without descendants. For **/local**, subjects are live application actors at `/apps/<name>`. Targets include these actors, the World Manager and the Shell. The controller excludes user-input commands, internal shelf controls, host services, wildcard grants and administration.

**Allow delegation** is off by default for both manual assignments and approvals. Enable it to let the actor share all or a subset of this grant’s actions. Browser-managed grants can go to other live applications in this browser. Server-managed grants can go to other actors enrolled in this login. The approved request’s `status` response includes `grant: { issuer, id }`. Applications can also [discover eligible parents](../../crates/aos-native/AUTHORIZATION.md#delegation) on demand.

Under **Assignments**, expand a delegated role to see its issuer, parent ID and permitted actions. A child grant belongs to one registration. It can survive the exit of the actor that issued it. Select **Revoke role** on the child to withdraw only that branch, or revoke its parent to withdraw every descendant. Parents retained after retirement appear under **Retired actors with active descendants**. Saved policy restores only the ordinary assignment. Delegation rights require fresh approval and derived grants never transfer on restart.

## Review a request

The shield totals pending requests across hosts, with **9+** for ten or more. Hover for the exact count. The badge clears when no requests remain. If the status bar is hidden, the shield appears while a request is pending.

Select the shield to open **Requests**. If the selected host has no pending requests, the panel opens on a host that does. Use **Pending** for requests awaiting review and **History** for earlier decisions, newest first. The number on each tab shows its request count. Each row names the requester first, then lists the permissions the role grants. Choose a row or use **↑** and **↓** to move through the list. Use **←** and **→** to switch tabs without losing the selection in either list. The operator panel shows the host-authenticated actor address and instance ID, the time of the request, and the actor’s own explanation. Check the separate role definition, exact target identity, active revision and every action before approving. A stated purpose does not limit subsequent use. An approved role permits repeated calls. A target may still enforce its own checks, such as ownership of the active shelf.

With a pending request selected, press **A** to approve or **D** to deny. Both act immediately, just like the underlined commands. Release the key used to open Access before pressing it again. **Approve** assigns the displayed role to the requesting identity. **Deny** leaves policy unchanged. Approval rechecks the policy version, actor identity, role revision, exact target and right to request. A replaced actor cannot collect its predecessor’s approval.

After a decision, the request moves to **History** as a read-only record. Select the next pending request before using the shortcuts again. An incoming request never displaces your selection. **History** keeps up to 64 records per host for the lifetime of the tab or server login, including expired requests and revoked approvals. Each shows the original role revision, target and permission descriptions. Check **Assignments** for current grants.

The [operator panel](web/access-center.mjs) is a native modal in the trusted page with its own styles and keyboard focus. A private MessagePort connects it to the [Access Control actor](web/access.mjs). Application workers run in the existing opaque-origin sandbox. Their statements render as text. Actor dialogs, IPP controls, ordinary AOS messages and window messages have no approval channel. As elsewhere in this development deployment, the embedding page and the logged-in operator are trusted.

## Stop approvals or withdraw access

Choose **Approvals** on the host that issued the grant. These actions work independently.

- **Stop approvals here** disables approvals and denials through the current connection. A new connection can receive a new approval grant while the branch remains active.
- **Revoke approval branch** disables decisions through the whole branch, including pending replies. On the server this covers the current login’s operator connections. On the browser this covers the current tab. The saved policy keeps the branch disabled on subsequent loads. Other already running policy copies retain their own live state.
- **Enable approvals** issues fresh authority. A pending request can be reviewed again. An old reply cannot use the replacement grant.
- **Withdraw grant** removes the selected issuance, including its saved assignment, live bindings here and their delegation branches. Review the recipient, effects, delegated access and overlapping grants before withdrawing it. Accepted work may continue. Other approvals, direct assignments and the authority to make decisions are unchanged.

For example, after stopping approvals, filter **Issued access** by the former approval grant or its parent branch. Narrow by approver or local issuance time if needed. Expand the publisher grant for one conversation and choose **Withdraw grant**. The conversation loses future publication through that grant. A second conversation approved by the same operator keeps its own grant.

The list includes saved grants even while their recipients are offline. Each issued ID survives restoration for the same verified identity and effects. The original actor and resource IDs describe the approval at that time. The affected assignments show current binding IDs. Recent decisions remain in **History** after withdrawal. The issued list is independent of that 64-entry history. Older assignments saved before this feature have no recorded approver and can still be managed under **Assignments**.

Stopping approvals leaves the trusted operator’s separate administrative rights intact, including direct assignment and granting new approval authority. To remove an operator’s administrative access, end the login or connection.

## Authorization routing

The trusted `/local/access` actor uses `auth.hosts`, `auth.access.subscribe`, `auth.access.read` and `auth.access.change` on `/local/_auth`. The [browser authorization actor](../../runtime/browser/host.mjs) handles the [local policy](web/access-policy.mjs) or calls the mounted host’s `_auth` under its own authenticated identity. Only the server can enroll the operator delegate and associate chat actors with its login. The [server authorization actor](../../crates/aos-native/src/authorization/access.rs) verifies the live requester or operator and applies changes through the server policy service. Server agents use `auth.access.roles`, `auth.access.request` and `auth.access.status` on their own `/local/_auth`. They cannot supply a different requester identity or approve their own requests.

The private `auth.access.read` snapshot includes `approvalRoot`, the current connection’s `approvalGrant` and paged `issued` records. An assignment’s `issued` value links it to a record. The original decision is separate from the assignment’s delegation parent. The operator sends `auth.access.change` with the reviewed `policyVersion` and one command.

| Command | Required selection |
| --- | --- |
| `approve` or `deny` | `id` names the pending request. `authority` must match this operator’s active `approvalGrant`. |
| `revoke-approval` | `authority` names the current connection’s grant or its root. |
| `enable-approval` | Reissue the disabled grant, creating a new root if necessary. |
| `revoke-issued` | `issued` names one exact issuance ID, including any saved copy and live delegation branches here. An inactive or unknown ID returns an error. |

When the browser attaches, its `_auth` subscribes to the server's `_auth` under the login's operator grant. The initial result includes the pending count and workspace version. Subsequent `auth.access.changed` notifications carry no private data because a peer alias may be reused. The browser verifies the sender, reads `auth.access.count` under the current grant and relays the new version and count only to its authorized local listener. The server coalesces changes while a notification is in flight. A newer version refreshes an open request list even if the count stayed the same. Disconnect retires the subscription. A fresh connection always receives a new snapshot.

Local role decisions notify affected applications through `access.changed` when they declare it. Applications check their current permissions on startup and on notification. Each protected action still enforces the live grant.

## Request a role from a browser application

The launcher supplies `ctx.options.access` and a scoped `request-access` grant for three messages. A separate `delegate-access` role permits calls to the three delegation APIs on `_auth`. An actor can list requestable roles, request a named role for itself and read the outcome of its own request.

```ts
const access = String(ctx.options.access);
const { roles, more } = await ctx.call(access, "access.roles", { offset: 0 });
const { id } = await ctx.call(access, "access.request", {
  role: "progress-reporter",
  purpose: "Post a notice when the report finishes.",
  reason: "You can leave the report window while I process the files.",
});
```

The example assumes the operator created `progress-reporter` for `notifications.post`. The catalog returns up to eight roles at once. If `more` is true, advance `offset` by the returned count. Provide both statements as single lines of 1–500 characters. A pending request conveys no access. Each actor may have four pending requests, one per role, with 32 across the room.

On a later turn, call `ctx.call(access, "access.status", { id })` with the returned ID. The status can be `pending`, `approved`, `denied`, `expired` or `revoked`. Handle a denied operation even after approval, since current policy applies at acceptance. The [browser scenario](../../scripts/js/ipp-access.mjs) exercises these operations from an isolated [test actor](../../scripts/js/ipp-access-fixture/index.ts).
