# Access control

In a signed-in [browser room](README.md), choose **Access control** at the end of the list of agents or press **A** with focus in the room. Press **Esc** to close. Choose the host at the top right: **This tab** or **Server**. An amber number counts what waits there.

Every section has a list on the left, the selected entry on the right and a bar at the bottom with what you can do. The bar stays in view while the entry scrolls. Exact IDs, builds and revisions are under **Details**.

- **This tab** (`/local`) manages live browser applications. The browser's `_auth` saves operator-created roles and approved assignments to the server through its authenticated delegate. On startup it checks the exact application build and address, current target, role and permission effects before assigning a new scoped grant. A different build requires fresh approval.
- **Server** (`/server`) manages server agents belonging to this login. The server saves custom roles. An explicitly reopened original provider conversation can regain grants for the same provider build, source ID and operator profile. A new chat or copy gets its own identity tied to the workspace, conversation ID and provider build. It starts without operator grants and can regain its own approved grants on restart. Reopening the browser with the same cookie can still reach live conversations for that login.

The server's `_auth` owns a private Turso database independent of the public SQL actor. The [operator profile](README.md#persistent-state) selects its policy. Each access-code exchange still starts a fresh eight-hour login. Pending requests, recent decision history, live bindings, administrative capabilities and authentication tokens stay with their original host or login. Saved grants carry their original approval records. Revocation removes the saved assignment and stops future calls through the current binding. Other running browser hosts have independent live bindings. A stale policy revision cannot overwrite a newer decision. Reload before retrying a conflicting edit.

## Try a request from a server agent

Open a chat and ask the agent to “Request registry-publisher so you can publish my package. Wait for approval.” The agent can use `aos_list_roles`, `aos_request_role` and `aos_role_status`. Review the request under **Server**. Confirm that the requester is the expected `/server/<provider>/<id>` and the target is `/server/_packages`. Approval grants repeated `packages.publish` calls to that conversation. The server sends `auth.access.decision` to the requesting conversation on approval, denial, expiration or withdrawal of an issued grant. An idle agent can resume without another user message. A busy agent receives the decision through its queue. A stopped queue or an original conversation requiring confirmation still waits for you. This can start a provider turn and consume quota. The agent should check its request ID and live permission before continuing.

Published versions are shared across server logins and remain after revocation. A server role can grant publication, builds or browser launch independently. Native launch, host administration, other conversations, OS access and changes to the agent sandbox are outside this catalog. Create a chat first to have a live actor available for assignment.

## Run a published browser actor

Ask the agent to “Use the application skill to publish the Tally window and launch it here. Request the roles you need.” Under **Server**, review `registry-publisher` for publication and `registry-launcher` for `packages.launch`. The second grant covers repeated launches of any published browser package from this conversation. It is broader than permission for a single named build. After approving, tell the agent to continue in the desired tab.

Under **This tab**, review the new actor’s own request. Check the package, version and action against what you expected. The build is under **Details**. Tally requests `allocate-world` to open an IPP connection and create its Area. Approve only trusted rendering code. Beacon separately requests `shell-application` for contextual controls. A headless actor can run without either. Denying a request leaves the actor running without that grant. Revoking launch access leaves previously started actors running. Revoking allocation access blocks new Areas and leaves existing connections and Areas intact. Reloading retires the old host. The Shell starts fresh actors for saved applications, including previously launched registry packages.

## Grant a role

1. Open **Roles**, select **New role**, enter a unique name and optionally describe when to use it. Pick a live target and select the actions. For example, choose `/apps/notifications` and `notifications.post` to let an actor publish notices across the room.
2. Select **Create role**. This publishes and activates the role in the [authorization service](../../docs/architecture/authorization.md). No actor has been granted it yet. **Assign to actor** continues with this role.
3. In **Assignments**, select the receiving actor and choose the role under **Give it another role**. Inspect the target, exact actions and any overlapping permissions before selecting **Assign role**.
4. To withdraw a grant, open it under **Roles it has** and select **Revoke role**. This stops future calls through the grant. Other grants can still permit the same action and accepted work may continue. Launch grants appear for context and stay under launcher control.

An assignment keeps the role revision you reviewed. Activating a different default affects new assignments and expires pending requests against the old default. Expand an assignment to compare its pinned revision with its effective actions on the selected target. A narrower ancestor can leave a delegated grant with fewer actions or none. Check other assignments for overlapping access.

Withdraw or replace a managed assignment in Access Control so the saved policy agrees with the change. The runtime rejects direct revocation of a managed root, migration of a managed branch and invalidation of a revision with managed assignments. An ordinary child can still be revoked separately.

In the browser, a published role name stays reserved when its default is invalidated. **Roles** reports unavailable definitions. Restoration in the same runtime skips them and continues checking independent saved grants against their expected identities and effects. Runtime invalidation alone does not edit the saved profile or persist across fresh hosts.

The panel assigns concrete message permissions on a single live target without descendants. For **This tab**, subjects are live application actors at `/apps/<name>`. Targets include these actors, the World Manager and the Shell. The controller excludes user-input commands, internal Area controls, host services, wildcard grants and administration.

Delegation lets an actor share all or a subset of a grant’s actions with other actors. An actor that needs it [asks for it in its request](#request-a-role-from-a-browser-application), and only then does the review mention it. **Allow delegation** under **Give it another role** is for access you hand out unasked. It is off by default. Browser-managed grants can go to other live applications in this browser. Server-managed grants can go to other actors enrolled in this login. The approved request’s `status` response includes `grant: { issuer, id }` and says whether it is `delegable`. Applications can also [discover eligible parents](../../crates/aos-native/AUTHORIZATION.md#delegation) on demand.

Under **Assignments**, expand a delegated role to see its issuer, parent ID and permitted actions. A child grant belongs to one registration. It can survive the exit of the actor that issued it. Select **Revoke role** on the child to withdraw only that branch, or revoke its parent to withdraw every descendant. Parents retained after retirement stay in the list as **Retired actor with active descendants**. Saved policy restores only the ordinary assignment. Delegation rights require fresh approval and derived grants never transfer on restart.

## Review a request

**Waiting** at the top right of the Shell counts pending requests of both hosts, together with [questions from agents](README.md#agents-and-waiting). It has a card for each, with who asks and what for. A card cannot approve anything. The button goes away when nothing is left.

Select **Review** on a card to open its request, or press **A** to open **Requests**. If a request has been decided meanwhile, nothing is selected in its place. With **A**, the panel opens on a host that has pending requests if the selected one has none. Use **Pending** for requests awaiting review and **History** for earlier decisions, newest first. The number on each tab shows its request count. Each row names the requester first, then lists the permissions the role grants. Choose a row or use **↑** and **↓** to move through the list. Use **←** and **→** to switch tabs without losing the selection in either list. The heading asks the question with the host-authenticated actor address. Below it are the actor’s own explanation, marked as a quote, then the target, every action and its effect, how long the access lasts and the package. **Details** adds the instance and target IDs, the build, the role definition with its active revision and the time of the request. Check them before approving. A stated purpose does not limit subsequent use. An approved role permits repeated calls. A target may still enforce its own checks, such as ownership of the active Area.

With a pending request selected, press **A** to approve or **D** to deny. Both act immediately, just like the buttons at the bottom. Release the key used to open Access before pressing it again. **Approve** assigns the displayed role to the requesting identity. **Deny** leaves policy unchanged. If the actor also asked to share the access, the question says so, its explanation names who it would share with, and **W** approves the role without sharing. For a role the actor already holds, only the sharing is left to decide. Both hosts refuse to make a grant delegable when the request did not ask for that. Approval rechecks the policy version, actor identity, role revision, exact target and right to request. A replaced actor cannot collect its predecessor’s approval.

After a decision, the request moves to **History** as a read-only record. Select the next pending request before using the shortcuts again. An incoming request never displaces your selection. **History** keeps up to 64 records per host for the lifetime of the tab or server login, including expired requests, revoked approvals and approvals replaced by a later one that added sharing. Each shows the original role revision, target and permission descriptions. Check **Assignments** for current grants.

The [operator panel](web/access-center.mjs) is a native modal in the trusted page with its own styles and keyboard focus. A private MessagePort connects it to the [Access Control actor](web/access.mjs). Application workers run in the existing opaque-origin sandbox. Their statements render as text. Actor dialogs, ordinary IPP controls, ordinary AOS messages and window messages have no approval channel. As elsewhere in this development deployment, the embedding page and the logged-in operator are trusted.

### The panel in IPP

The same panel exists as an [IPP panel](grid/access-panel.jsx), with native controls and the same look on a desktop and a phone. Open AOS with [`?approvals=ipp`](http://127.0.0.1:8787/?approvals=ipp) to use it over the live scene in the browser. The page above stays the default, and takes over when IPP cannot protect a World or the panel fails.

Any application with an IPP connection could cover an ordinary panel or press its buttons. The [World of this panel](web/access-world.mjs) is out of their reach:

- It lives on a connection that only the page which started IPP can open. No other connection can list, open or change it.
- In every picture, IPP asks the graphics card whether any pixel of the panel is covered. If one is, or if the panel is partly off the screen, it loses the focus and takes no input. It takes input again half a second after it is back.
- It takes only events that the browser marks as the user's own. Events and commands from code do nothing.
- A decision only counts for a request and permissions that the user could read. Drawing takes time, so a quick press could otherwise approve something that is not on the screen yet. IPP tells the panel once the question and its buttons have been readable for 0.6 seconds. A press before that decides nothing and asks to read the request first.
- **Escape** always closes the panel, even while it takes no other input.

An application can still draw something that looks like it. Nothing pressed there approves anything. If pictures are more than a second apart, the panel locks.

- The [desk](web/access-desk.mjs) holds the selection and forms. It describes the page as blocks and knows nothing about drawing. A [link](web/access-link.mjs) shares the private port between the page and the panel.
- The [rules](web/access-rules.mjs) hold the wording and what follows from the policy. Both versions use them.
- The [parts](grid/panel-parts.jsx) and [controls](grid/panel-controls.jsx) can build other panels of the Shell. Give the canvas adapter `wheelStep: 100`, because these panels count in pixels.

The [test in the running app](../../scripts/js/ipp-access-world.mjs) covers forged events, the Shell below, opening the request of a Waiting card, a key pressed too early and the user's own key and click. It is skipped with an IPP that lacks this protection.

## Stop approvals or withdraw access

Choose **Approvals** on the host that issued the grant. These actions work independently.

- **Stop approvals here** disables approvals and denials through the current connection. A new connection can receive a new approval grant while the branch remains active.
- **Revoke approval branch**, under **Details**, disables decisions through the whole branch, including pending replies. On the server this covers the current login’s operator connections. On the browser this covers the current tab. The saved policy keeps the branch disabled on subsequent loads. Other already running policy copies retain their own live state.
- **Enable approvals** issues fresh authority. A pending request can be reviewed again. An old reply cannot use the replacement grant.
- **Withdraw grant** removes the selected issuance, including its saved assignment, live bindings here and their delegation branches. Review the recipient, effects, delegated access and overlapping grants before withdrawing it. Accepted work may continue. Other approvals, direct assignments and the authority to make decisions are unchanged.

For example, after stopping approvals, open **Filter** above **Issued access** and choose the former approval grant or its parent branch. Narrow by approver or local issuance time if needed. Select the publisher grant for one conversation and choose **Withdraw grant**. The conversation loses future publication through that grant. A second conversation approved by the same operator keeps its own grant.

The list includes saved grants even while their recipients are offline. Each issued ID survives restoration for the same verified identity and effects. The original actor and resource IDs describe the approval at that time. The affected assignments show current binding IDs. Recent decisions remain in **History** after withdrawal. The issued list is independent of that 64-entry history. Older assignments saved before this feature have no recorded approver and can still be managed under **Assignments**.

Stopping approvals leaves the trusted operator’s separate administrative rights intact, including direct assignment and granting new approval authority. To remove an operator’s administrative access, end the login or connection.

## Authorization routing

The trusted `/local/access` actor uses `auth.hosts`, `auth.access.subscribe`, `auth.access.read` and `auth.access.change` on `/local/_auth`. The [browser authorization actor](../../runtime/browser/host.mjs) handles the [local policy](web/access-policy.mjs) or calls the mounted host’s `_auth` under its own authenticated identity. Only the server can enroll the operator delegate and associate chat actors with its login. The [server authorization actor](../../crates/aos-native/src/authorization/access.rs) verifies the live requester or operator and applies changes through the server policy service. Server agents use `auth.access.roles`, `auth.access.request` and `auth.access.status` on their own `/local/_auth`. They cannot supply a different requester identity or approve their own requests.

The private `auth.access.read` snapshot includes `approvalRoot`, the current connection’s `approvalGrant` and paged `issued` records. An assignment’s `issued` value links it to a record. The original decision is separate from the assignment’s delegation parent. The operator sends `auth.access.change` with the reviewed `policyVersion` and one command.

| Command | Required selection |
| --- | --- |
| `approve` or `deny` | `id` names the pending request. `authority` must match this operator’s active `approvalGrant`. `approve` takes `delegable: true` only if the request has `sharing`. |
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

Leave sharing out unless the task needs it. If the actor will pass the access on, add both fields. `sharing` says with whom and why, under the same rules as the other statements. It informs the operator and does not limit who can receive the access.

```ts
await ctx.call(access, "access.request", {
  role: "progress-reporter",
  purpose: "Post a notice when the report finishes.",
  reason: "You can leave the report window while I process the files.",
  delegable: true,
  sharing: "The export worker, so it can report its own files.",
});
```

An actor can also ask later. A request with `delegable: true` is accepted for a role it already holds without sharing, for example after a restart, which restores access and never sharing. Approval issues a new delegable grant and withdraws the old one in the same step, so use the grant ID from the new `status`. A pending request cannot be changed. Wait for its decision before asking to share the role.

On a later turn, call `ctx.call(access, "access.status", { id })` with the returned ID. The status can be `pending`, `approved`, `denied`, `expired`, `revoked` or `replaced`. An approved one has `delegable`, which is false when the operator approved the role without sharing. Handle a denied operation even after approval, since current policy applies at acceptance. The [browser scenario](../../scripts/js/ipp-access.mjs) exercises these operations from an isolated [test actor](../../scripts/js/ipp-access-fixture/index.ts).
