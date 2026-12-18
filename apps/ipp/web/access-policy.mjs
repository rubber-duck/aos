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
// permissions, factory operations and private shelf management stay internal.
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
      "Show or clear an attention indicator on one of the actor’s own shelves.",
    );
    add(
      "shell.persist",
      "Display persistent controls",
      "Display persistent controls over other applications, even while inactive.",
    );
    add(
      "shell.contribute",
      "Show Shell controls",
      "Show controls and camera shortcuts on the actor’s own active shelf.",
    );
    add(
      "dialog.set",
      "Open a modal dialog",
      "Display a modal that captures input on the actor’s active shelf. Requires a Shell contribution.",
    );
  } else if (actor.address === "/world") {
    add(
      "world.allocate",
      "Create a shelf",
      "Open a connection to the shared IPP renderer and create shelves. Only approve trusted code. Drawing can extend beyond the shelf. Revocation leaves existing connections and shelves open.",
    );
  } else if (actor.address === "/apps/notifications") {
    add(
      "notifications.post",
      "Post notifications",
      "Post messages visible across the room, including over other applications.",
    );
  } else if (actor.address !== "/apps/status") {
    for (const [action, message] of Object.entries(description.messages)) {
      if (
        message.directions.includes("incoming") &&
        !effects.has(action) &&
        !/^(app|screen)\./.test(action) &&
        !["subscribe", "unsubscribe"].includes(action)
      )
        add(
          action,
          `Send ${action}`,
          "Send this command with any valid payload. Provider description — " +
            message.description,
        );
    }
  }
  return [...effects.values()];
}

// Installed on the browser's _auth actor by the trusted launcher. The policy
// catalog stays in this worker. Only the operator's filtered view is paged
// through the actor mailbox. Mutations and revalidation share one worker turn.
export function localAccessPolicy(host, requests, invalidate, onCount, store) {
  const history = [];
  const pending = new Map();
  const managed = new Map();
  const notes = new Map();
  let version = 0;

  function changed() {
    version++;
    onCount(pending.size, version);
  }

  function auth(operation, args = {}) {
    return host.core({
      op: "auth",
      caller: host.driver.actor,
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
      else if (!["/world", "/world/shell"].includes(actor.address)) continue;
      const resource = resources.find(
        (r) =>
          r.owner === actor.id &&
          r.key === "actor" &&
          r.resourceType === `${actor.id}::type::messages`,
      );
      if (resource)
        targets.push({ ...actor, resource, actions: actionsFor(record) });
    }
    const available = [];
    for (const { owner, id, name, revisions, activeRevision } of roles) {
      if (owner !== host.driver.actor.id || !activeRevision) continue;
      const permissions = revisions[activeRevision];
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
        continue;
      available.push({
        id,
        name,
        revision: activeRevision,
        note: notes.get(`${id}/${activeRevision}`),
        target: target.id,
        actions: permissions.map((p) => p.action),
      });
    }
    const assignments = bindings
      .filter(
        (b) =>
          actors.some((a) => a.id === b.subject) &&
          available.some(
            (r) =>
              r.id === b.role &&
              targets.some(
                (t) =>
                  t.id === r.target &&
                  t.resource.id === b.scope.id &&
                  !b.scope.descendants,
              ),
          ),
      )
      .map(({ id, role, subject }) => ({
        id,
        role,
        subject,
        managed: managed.has(id),
      }));
    // A grant can be revoked directly through _auth, outside this panel.
    // Revalidate the affected application even when it is idle.
    for (const [id, grant] of managed) {
      const current = assignments.find((b) => b.id === id);
      const revision =
        current && available.find((r) => r.id === current.role)?.revision;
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
    return { ...state, pending: [...pending.values()], history };
  }

  function validRequest(state, request) {
    return (
      state.actors.some((a) => a.id === request.subject.id) &&
      state.roles.some(
        (r) => r.id === request.role.id && r.revision === request.role.revision,
      ) &&
      !assigned(state, request.subject.id, request.role.id) &&
      auth("check", {
        subject: request.subject.id,
        resource: requests.scope.id,
        action: "access.request",
      }).status === "allowed"
    );
  }

  function assigned(state, subject, role) {
    return state.assignments.some(
      (b) => b.subject === subject && b.role === role,
    );
  }

  function finish(request, status, binding) {
    if (status !== "approved") invalidate(request.subject);
    pending.delete(request.id);
    history.unshift({ ...request, status, binding, decided: Date.now() });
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
      };
    }
    if (
      type !== "access.request" ||
      Object.keys(payload).some(
        (k) => !["role", "purpose", "reason"].includes(k),
      )
    )
      throw Error("Expected role, purpose and reason");
    const role = state.roles.find((r) => r.name === payload.role);
    if (!role) throw Error("Unknown or unavailable role");
    const own = state.pending.filter((r) => r.subject.id === from.id);
    if (own.some((r) => r.role.id === role.id))
      throw Error("Request already pending");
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
      requested: Date.now(),
      status: "pending",
    };
    if (!validRequest(state, item))
      throw Error("Role already assigned or request unavailable");
    pending.set(item.id, item);
    changed();
    return { id: item.id, status: item.status };
  }

  function assign(state, subject, id, notify = true, preview = false) {
    const r = state.roles.find((role) => role.id === id);
    if (!r || !state.actors.some((a) => a.id === subject))
      throw Error("Actor or role unavailable");
    if (assigned(state, subject, id)) throw Error("Role already assigned");
    if (preview) return { subject, role: id };
    const target = state.targets.find((t) => t.id === r.target);
    const binding = auth("roles.assign", {
      role: r.id,
      subject,
      scope: { kind: "resource", id: target.resource.id, descendants: false },
    });
    const actor = state.actors.find((a) => a.id === subject);
    managed.set(binding.id, { actor, revision: r.revision });
    if (notify) invalidate(actor);
    return binding.id;
  }

  function update(data, preview = false) {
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
          state.roles.some((r) => r.name === name) ||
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
        return assign(state, data.subject, data.role, true, preview);
      case "revoke": {
        const assignment = state.assignments.find(
          (b) => b.id === data.binding && b.managed,
        );
        if (!assignment) throw Error("Unknown assignment");
        if (preview) return assignment;
        auth("roles.revoke", { binding: data.binding, mode: "future" });
        managed.delete(data.binding);
        invalidate(state.actors.find((a) => a.id === assignment.subject));
        return;
      }
      case "approve":
      case "deny": {
        const item = pending.get(data.id);
        if (!item) throw Error("Request already decided or expired.");
        if (preview)
          return data.op === "deny"
            ? null
            : assign(state, item.subject.id, item.role.id, true, true);
        if (data.op === "deny") {
          finish(item, "denied");
        } else
          finish(
            item,
            "approved",
            assign(state, item.subject.id, item.role.id),
          );
        return;
      }
      default:
        throw Error("Unknown access command");
    }
  }
  let writing = false;
  async function persist(args) {
    if (writing) throw Error("Another policy change is in progress");
    writing = true;
    try {
      // Validate before crossing the bridge. Only expose the new grant after
      // the server has accepted this revision. Recheck live IDs on return.
      const change = update(args, true);
      if (change) await store.save(args, snapshot(), change);
      update(args);
      return { changed: true };
    } finally {
      writing = false;
      changed();
    }
  }
  return {
    receive,
    restore() {
      store?.restore(snapshot, update, (state, subject, role) => {
        const binding = assign(state, subject, role, false);
        for (const request of pending.values())
          if (request.subject.id === subject && request.role.id === role)
            finish(request, "approved", binding);
      });
    },
    prune() {
      if (pending.size || managed.size) snapshot();
    },
    operator(operation, args) {
      if (operation === "count") return { count: pending.size, version };
      if (operation === "change") {
        if (store) return persist(args);
        update(args);
        changed();
        return { changed: true };
      }
      if (operation !== "read") throw Error("Unknown access operation");
      const { policyVersion, ...rows } = snapshot();
      const page = { policyVersion, version };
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
