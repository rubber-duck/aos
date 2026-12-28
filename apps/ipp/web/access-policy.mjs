function application(address) {
  return /^\/apps\/[^/]+$/.test(address);
}

function statement(value, field) {
  if (
    typeof value !== "string" ||
    value.length > 500 ||
    !value.trim() ||
    /[\p{Cc}\p{Cf}]/u.test(value)
  )
    throw Error(`Provide a single line of 1–500 characters for ${field}`);
  return value.trim();
}

// Only expose single-provider message roles. Host administration, wildcard
// permissions, factory operations and private Area management stay internal.
function actionsFor({ actor, description }) {
  const effects = new Map();
  function add(action, title, effect) {
    if (description.messages[action]?.directions.includes("incoming"))
      effects.set(action, { action, title, effect });
  }
  add(
    "get-state",
    "Read actor state",
    "Read the actor’s inspection state, which may contain private data.",
  );
  add("health", "Check actor health", "Check whether the actor is healthy.");
  if (actor.address === "/world/shell") {
    add(
      "shell.attention",
      "Show an attention dot",
      "Show or clear an attention indicator on one of the actor’s own Areas.",
    );
    add(
      "shell.persist",
      "Display persistent controls",
      "Display persistent controls over other applications, even while inactive.",
    );
    add(
      "shell.contribute",
      "Show Shell controls",
      "Show controls and camera shortcuts on the actor’s own active Area.",
    );
    add(
      "dialog.set",
      "Open a modal dialog",
      "Display a modal that captures input on the actor’s active Area. Requires a Shell contribution.",
    );
  } else if (actor.address === "/local/shell") {
    add(
      "shell.read",
      "Read the screen",
      "Read, as text, what every open application describes and what you point at. Dialogs and permission requests are left out.",
    );
    add(
      "shell.focus",
      "Highlight on the screen",
      "Draw brackets and one short note over any application. Escape removes them.",
    );
    add(
      "shell.reveal",
      "Move the view",
      "Move the camera to one element. Your own movement comes first.",
    );
  } else if (actor.address === "/world") {
    add(
      "world.allocate",
      "Open an Area",
      "Open a connection to the shared IPP renderer and open Areas, each a floor of its own in the World. Only approve trusted code. Drawing can extend beyond the Area. Revocation leaves existing connections and Areas open.",
    );
  } else if (actor.address === "/apps/notifications") {
    add(
      "notifications.post",
      "Post notifications",
      "Post messages visible across the room, including over other applications.",
    );
  } else if (actor.address !== "/apps/voice") {
    for (const [action, message] of Object.entries(description.messages)) {
      if (
        message.directions.includes("incoming") &&
        !effects.has(action) &&
        !/^(app|screen)\./.test(action) &&
        !action.startsWith("_")
      )
        add(
          action,
          `Send ${action}`,
          "Send this command with any valid payload. Provider description — " +
            message.description,
        );
    }
  }
  for (const [action, message] of Object.entries(description.messages)) {
    if (
      action.startsWith("_observe.") &&
      message.directions.includes("incoming")
    )
      add(action, "Observe " + action.slice(9), message.description);
  }
  return [...effects.values()];
}

// Installed on the browser's _auth actor by the trusted launcher. The policy
// catalog stays in this worker. Only the operator's filtered view is paged
// through the actor mailbox. Mutations and revalidation share one worker turn.
export function localAccessPolicy(
  host,
  operator,
  requests,
  invalidate,
  onCount,
  store,
) {
  const history = [];
  const pending = new Map();
  const managed = new Map();
  const notes = new Map();
  // One profile root and a fresh approval grant for this trusted Access
  // Control registration. Management rights are checked independently.
  let approvalRoot = store ? store.approvalRoot : crypto.randomUUID();
  let approvalGrant = approvalRoot && crypto.randomUUID();
  let version = 0;
  let children = new Map();

  function changed() {
    version++;
    onCount(pending.size, version);
  }

  function auth(operation, args = {}) {
    return host.core({
      op: "auth",
      caller: host.driver.actor,
      externallyManaged:
        operation === "roles.assign" || operation === "roles.revoke",
      operation,
      args,
    });
  }

  function snapshot() {
    const { policyVersion, resources, roles, bindings } = auth("catalog");
    const actors = [],
      targets = [];
    for (const record of host.core({ op: "records" })) {
      const { actor } = record;
      if (application(actor.address)) actors.push(actor);
      else if (
        !["/world", "/world/shell", "/local/shell"].includes(actor.address)
      )
        continue;
      const resource = resources.find(
        (r) =>
          r.owner === actor.id &&
          r.key === "actor" &&
          r.resourceType === `${actor.id}::type::messages`,
      );
      if (resource)
        targets.push({ ...actor, resource, actions: actionsFor(record) });
    }
    function describeRole(role, revision) {
      if (!role || role.owner !== host.driver.actor.id || !revision) return;
      const { id, name, revisions, invalidatedRevisions } = role;
      if (invalidatedRevisions.includes(revision)) return;
      const permissions = revisions[revision];
      if (!permissions) return;
      const target = targets.find(
        (t) => t.resource.resourceType === permissions[0]?.resourceType,
      );
      if (
        !target ||
        permissions.length > 16 ||
        !permissions.every(
          (p) =>
            p.resourceType === target.resource.resourceType &&
            target.actions.some((a) => a.action === p.action),
        )
      )
        return;
      return {
        id,
        name,
        revision,
        note: notes.get(`${id}/${revision}`),
        target: target.id,
        actions: permissions.map((p) => p.action),
      };
    }
    const available = roles
      .map((r) => describeRole(r, r.activeRevision))
      .filter(Boolean);
    // A name stays reserved when its default is invalidated or its target
    // disappears. Only report saved roles and inactive definitions to the UI.
    const unavailableRoles = roles
      .filter(
        (r) =>
          r.owner === host.driver.actor.id &&
          (!r.activeRevision ||
            (store?.hasRole(r.name) && !available.some((a) => a.id === r.id))),
      )
      .map((r) => r.name);
    const definitions = new Map(roles.map((r) => [r.id, r]));
    const byId = new Map(bindings.map((b) => [b.id, b]));
    function managedRoot(id) {
      let grant = byId.get(id);
      while (grant?.delegation) grant = byId.get(grant.delegation.parent);
      return managed.has(grant?.id);
    }
    const assignments = [];
    for (const b of bindings) {
      if (!b.retired && !actors.some((a) => a.id === b.subject)) continue;
      const pinned = describeRole(definitions.get(b.role), b.roleRevision);
      if (
        !pinned ||
        b.scope.descendants ||
        !targets.some(
          (t) => t.id === pinned.target && t.resource.id === b.scope.id,
        )
      )
        continue;
      const effectiveActions = b.retired
        ? []
        : b.delegation
          ? (auth("roles", { subject: b.subject, resource: b.scope.id }).find(
              (row) => row.id === b.id,
            )?.effectiveActions ?? [])
          : pinned.actions;
      assignments.push({
        ...b,
        pinned,
        effectiveActions,
        managed: managedRoot(b.id),
        issued: managed.get(b.id)?.approval?.id,
      });
    }
    const next = new Map(
      assignments
        .filter((b) => b.managed && b.delegation && !b.retired)
        .map((b) => [b.id, actors.find((a) => a.id === b.subject)]),
    );
    for (const [id, actor] of next)
      if (!children.has(id)) {
        invalidate(actor);
        changed();
      }
    for (const [id, actor] of children)
      if (!next.has(id)) {
        invalidate(actor);
        changed();
      }
    children = next;
    // Host cleanup can remove a grant while the application is idle.
    for (const [id, grant] of managed) {
      const current = assignments.find((b) => b.id === id);
      const revision = current?.roleRevision;
      if (revision !== grant.revision) {
        if (revision === undefined) managed.delete(id);
        else grant.revision = revision;
        invalidate(grant.actor);
        changed();
      }
    }
    const state = {
      policyVersion,
      actors,
      targets,
      roles: available,
      unavailableRoles,
      assignments,
    };
    for (const request of pending.values()) {
      if (!validRequest(state, request)) finish(request, "expired");
    }
    for (const item of history) {
      if (
        item.status === "approved" &&
        !bindings.some((b) => b.id === item.binding)
      )
        item.status = "revoked";
    }
    // Keep saved approvals reviewable even when the recipient is offline.
    const issued = new Map();
    for (const { approval } of managed.values())
      if (approval) issued.set(approval.id, approval);
    for (const approval of store?.issued() ?? [])
      issued.set(approval.id, approval);
    return {
      ...state,
      issued: [...issued.values()],
      pending: [...pending.values()],
      history,
    };
  }

  function validRequest(state, request) {
    return (
      state.actors.some((a) => a.id === request.subject.id) &&
      state.roles.some(
        (r) => r.id === request.role.id && r.revision === request.role.revision,
      ) &&
      requestable(
        state,
        request.subject.id,
        request.role.id,
        request.sharing,
      ) &&
      auth("check", {
        subject: request.subject.id,
        resource: requests.scope.id,
        action: "access.request",
      }).status === "allowed"
    );
  }

  function held(state, subject, role) {
    return state.assignments.filter(
      (b) =>
        !b.delegation && !b.retired && b.subject === subject && b.role === role,
    );
  }

  /** An actor can ask to share a role it already holds. */
  function requestable(state, subject, role, sharing) {
    const grants = held(state, subject, role);
    return !grants.length || (!!sharing && !grants.some((b) => b.delegable));
  }

  function finish(request, status, binding) {
    if (status !== "approved") invalidate(request.subject);
    pending.delete(request.id);
    history.unshift({
      ...request,
      status,
      binding,
      approval: managed.get(binding)?.approval,
      decided: Date.now(),
    });
    if (history.length > 64) history.pop();
    changed();
  }

  function receive(from, type, payload) {
    if (
      !application(from.address) ||
      host.entries.get(from.address)?.actor.id !== from.id
    )
      throw Error("A live local application is required");
    const state = snapshot();
    if (type === "access.roles") {
      const offset = payload.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw Error("Invalid offset");
      const roles = state.roles.slice(offset, offset + 8).map((r) => ({
        name: r.name,
        revision: r.revision,
        target: state.targets.find((t) => t.id === r.target).address,
        actions: r.actions,
      }));
      return { roles, more: offset + roles.length < state.roles.length };
    }
    if (type === "access.status") {
      const request =
        pending.get(payload.id) ?? history.find((r) => r.id === payload.id);
      if (request?.subject.id !== from.id) throw Error("Unknown request");
      return {
        id: request.id,
        role: request.role.name,
        status: request.status,
        // The operator can approve the role and refuse the sharing.
        ...(request.status === "approved" && {
          grant: { issuer: host.auth.actor, id: request.binding },
          delegable: !!state.assignments.find((b) => b.id === request.binding)
            ?.delegable,
        }),
      };
    }
    if (
      type !== "access.request" ||
      Object.keys(payload).some(
        (k) =>
          !["role", "purpose", "reason", "delegable", "sharing"].includes(k),
      )
    )
      throw Error("Expected role, purpose and reason");
    const { delegable = false, sharing } = payload;
    if (typeof delegable !== "boolean" || delegable !== (sharing !== undefined))
      throw Error(
        "To share this access, set delegable and say in sharing who gets it and why",
      );
    const role = state.roles.find((r) => r.name === payload.role);
    if (!role) throw Error("Unknown or unavailable role");
    const own = state.pending.filter((r) => r.subject.id === from.id);
    // A request never changes while an operator reviews it.
    const open = own.find((r) => r.role.id === role.id);
    if (open)
      throw Error(
        sharing && !open.sharing
          ? "This role is already pending without sharing. Ask to share it after the decision"
          : "Request already pending",
      );
    if (own.length >= 4 || pending.size >= 32)
      throw Error("Too many pending requests");
    const target = state.targets.find((t) => t.id === role.target);
    const build = host.entries.get(from.address).build;
    const item = {
      id: crypto.randomUUID(),
      ...(build && {
        package: {
          name: build.package,
          version: build.version,
          build: build.id,
        },
      }),
      subject: from,
      role,
      target: target.address,
      // History must remain readable after a target disappears or the
      // operator activates a different revision. Never use this for authority.
      permissions: role.actions.map((key) =>
        target.actions.find((a) => a.action === key),
      ),
      purpose: statement(payload.purpose, "purpose"),
      reason: statement(payload.reason, "reason"),
      // Approval can never make a grant delegable without this.
      ...(delegable && { sharing: statement(sharing, "sharing") }),
      requested: Date.now(),
      status: "pending",
    };
    if (!validRequest(state, item))
      throw Error("Role already assigned or request unavailable");
    pending.set(item.id, item);
    changed();
    return { id: item.id, status: item.status };
  }

  function assign(
    state,
    subject,
    id,
    notify = true,
    preview = false,
    delegable = false,
    approval,
  ) {
    const r = state.roles.find((role) => role.id === id);
    if (!r || !state.actors.some((a) => a.id === subject))
      throw Error("Actor or role unavailable");
    if (typeof delegable !== "boolean")
      throw Error("delegable must be boolean");
    if (!requestable(state, subject, id, approval && delegable))
      throw Error("Role already assigned");
    if (preview) return { subject, role: id, approval };
    const target = state.targets.find((t) => t.id === r.target);
    const binding = auth("roles.assign", {
      role: r.id,
      expectedRevision: r.revision,
      subject,
      delegable,
      scope: { kind: "resource", id: target.resource.id, descendants: false },
    });
    const actor = state.actors.find((a) => a.id === subject);
    managed.set(binding.id, { actor, revision: r.revision, approval });
    // Grants are immutable. Approved sharing issues a new one and then
    // withdraws the one it replaces, so access never lapses in between.
    for (const old of held(state, subject, id).filter((b) => b.managed)) {
      revoke(old, state, false);
      for (const item of history)
        if (item.binding === old.id && item.status === "approved")
          item.status = "replaced";
    }
    if (notify) invalidate(actor);
    return binding.id;
  }

  function revoke(assignment, state, notify = true) {
    auth("roles.revoke", { binding: assignment.id, mode: "future" });
    managed.delete(assignment.id);
    const actor = state.actors.find((a) => a.id === assignment.subject);
    if (actor && notify) invalidate(actor);
  }

  function update(data, preview = false, from, prepared) {
    if (data.op === "read") return;
    const state = snapshot();
    if (data.policyVersion !== state.policyVersion)
      throw Error("Policy changed. Review the current details and try again.");
    switch (data.op) {
      case "create": {
        const { name, actions, note } = data;
        const target = state.targets.find((t) => t.id === data.target);
        if (
          !target ||
          auth("catalog").roles.some(
            (r) => r.owner === host.driver.actor.id && r.name === name,
          ) ||
          name.toLowerCase() === "administrator" ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(name) ||
          !actions.length ||
          actions.length > 16 ||
          new Set(actions).size !== actions.length ||
          !actions.every((key) => target.actions.some((a) => a.action === key))
        )
          throw Error("Choose a unique role name and 1–16 available actions.");
        const summary = note ? statement(note, "role description") : "";
        if (preview) return { name, note: summary, actions, target: target.id };
        const created = auth("roles.publish", {
          name,
          expectedRevision: 0,
          permissions: actions.map((action) => ({
            action,
            resourceType: target.resource.resourceType,
          })),
        });
        auth("roles.activate", { role: created.id, revision: 1 });
        if (summary) notes.set(`${created.id}/1`, summary);
        return;
      }
      case "assign":
        return assign(
          state,
          data.subject,
          data.role,
          true,
          preview,
          data.delegable,
        );
      case "revoke-approval":
      case "enable-approval": {
        const remove = data.op === "revoke-approval";
        if (
          remove &&
          (!data.authority ||
            ![approvalGrant, approvalRoot].includes(data.authority))
        )
          throw Error("Unknown approval grant");
        if (!remove && approvalGrant)
          throw Error("Approval authority is already active");
        const replaceRoot = remove
          ? data.authority === approvalRoot
          : !approvalRoot;
        if (preview)
          return replaceRoot
            ? { approvalRoot: remove ? null : crypto.randomUUID() }
            : null;
        if (replaceRoot)
          approvalRoot = remove
            ? null
            : (prepared?.approvalRoot ?? crypto.randomUUID());
        approvalGrant = remove ? null : crypto.randomUUID();
        return;
      }
      case "revoke":
      case "revoke-issued": {
        const assignment = state.assignments.find(
          (b) => b.id === data.binding && b.managed,
        );
        if (data.op === "revoke" && !assignment)
          throw Error("Unknown assignment");
        const issued = data.op === "revoke" ? assignment.issued : data.issued;
        if (data.op === "revoke-issued" && !issued)
          throw Error("Missing issued grant ID");
        if (issued) {
          if (preview && !state.issued.some((record) => record.id === issued))
            throw Error("Issued grant already inactive or unknown");
          if (preview) return { issued };
          if (!prepared && !state.issued.some((record) => record.id === issued))
            throw Error("Issued grant already inactive or unknown");
          for (const root of state.assignments.filter(
            (b) => b.issued === issued,
          ))
            revoke(root, state);
        } else {
          if (preview) return assignment;
          revoke(assignment, state);
        }
        return;
      }
      case "approve":
      case "deny": {
        const item = pending.get(data.id);
        if (!item) throw Error("Request already decided or expired.");
        if (
          !approvalGrant ||
          data.authority !== approvalGrant ||
          from?.id !== operator.id ||
          from.id === item.subject.id
        )
          throw Error("PermissionDenied: revoked or invalid approval grant");
        if (data.op === "deny") {
          if (!preview) finish(item, "denied");
          return;
        }
        if (data.delegable && !item.sharing)
          throw Error(
            "PermissionDenied: the actor did not ask to share this access",
          );
        const approval = prepared?.approval ?? {
          id: crypto.randomUUID(),
          authority: approvalGrant,
          ancestors: [approvalRoot],
          approver: from,
          request: item.id,
          revision: item.role.revision,
          subject: item.subject,
          resource: state.targets.find((t) => t.id === item.role.target)
            .resource.id,
          target: item.target,
          role: item.role.name,
          permissions: item.permissions,
          delegable: data.delegable ?? false,
          issuedAt: Date.now(),
        };
        const binding = assign(
          state,
          item.subject.id,
          item.role.id,
          true,
          preview,
          data.delegable,
          approval,
        );
        if (preview) return binding;
        finish(item, "approved", binding);
        return;
      }
      default:
        throw Error("Unknown access command");
    }
  }
  let writing = false;
  async function persist(args, from) {
    if (writing) throw Error("Another policy change is in progress");
    writing = true;
    try {
      // Validate before crossing the bridge. Only expose the new grant after
      // the server has accepted this revision. Recheck live IDs on return.
      const change = update(args, true, from);
      if (change && !change.delegation && !change.retired)
        await store.save(args, snapshot(), change);
      update(args, false, from, change);
      return { changed: true };
    } finally {
      writing = false;
      changed();
    }
  }
  return {
    receive,
    checkRecipient(binding, actor) {
      // Browser-managed application grants stay inside this login's app set.
      if (
        snapshot().assignments.some((b) => b.id === binding && b.managed) &&
        (!application(actor.address) ||
          host.entries.get(actor.address)?.actor.id !== actor.id)
      )
        throw Error("PermissionDenied: expected a live local application");
    },
    restore() {
      store?.restore(snapshot, update, (state, subject, role, approval) => {
        const binding = assign(
          state,
          subject,
          role,
          false,
          false,
          false,
          approval,
        );
        // Saved access never includes sharing, so that stays to be decided.
        for (const request of pending.values())
          if (
            request.subject.id === subject &&
            request.role.id === role &&
            !request.sharing
          )
            finish(request, "approved", binding);
      });
    },
    prune() {
      if (pending.size || managed.size || children.size) snapshot();
    },
    operator(operation, args, from) {
      if (operation === "count") return { count: pending.size, version };
      if (operation === "change") {
        if (store) return persist(args, from);
        update(args, false, from);
        changed();
        return { changed: true };
      }
      if (operation !== "read") throw Error("Unknown access operation");
      const { policyVersion, ...rows } = snapshot();
      const page = { policyVersion, version, approvalRoot, approvalGrant };
      let index = 0,
        size = 0;
      for (const key of Object.keys(rows)) page[key] = [];
      for (const [key, items] of Object.entries(rows)) {
        for (const item of items) {
          if (index++ < (args.offset ?? 0)) continue;
          size += JSON.stringify(item).length + 1;
          if (size > 44000) {
            page.next = index - 1;
            return page;
          }
          page[key].push(item);
        }
      }
      return page;
    },
  };
}
