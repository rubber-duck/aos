// Only the browser's authenticated _auth endpoint can use the policy store.
// Runtime IDs in approval records are historical. Rebind only by verified
// build identity and exact effects. Never restore delegation rights.
export async function accessStore(host, peer) {
  const request = (op, args = {}) =>
    host.rpc(host.auth, peer + "/_auth", "auth.access." + op, {
      browserPolicy: true,
      ...args,
    });
  let version, data;
  async function load() {
    ({ version, data } = await request("read"));
    data ??= { roles: [], grants: [] };
    if (!Object.hasOwn(data, "approvalRoot"))
      data.approvalRoot = crypto.randomUUID();
  }
  await load();
  const identity = ({ address }) => {
    const entry = host.entries.get(address);
    if (!entry) return;
    if (["/world", "/world/shell", "/apps/notifications"].includes(address))
      return address;
    if (entry.build?.id) return address + "@" + entry.build.id;
  };
  function rule(state, role) {
    const target = state.targets.find((t) => t.id === role.target);
    return {
      name: role.name,
      note: role.note || "",
      target: identity(target),
      permissions: role.actions.map((key) =>
        target.actions.find((a) => a.action === key),
      ),
    };
  }
  function same(a, b) {
    return (
      a.name === b.name &&
      a.note === b.note &&
      a.target === b.target &&
      a.permissions.length === b.permissions.length &&
      a.permissions.every(({ action, effect, title }, i) => {
        const p = b.permissions[i];
        return p.action === action && p.effect === effect && p.title === title;
      })
    );
  }
  return {
    /** Read it again. A change can have been under way when the link was lost. */
    load,
    get approvalRoot() {
      return data.approvalRoot;
    },
    hasRole(name) {
      return data.roles.some((role) => role.name === name);
    },
    issued() {
      return data.grants.flatMap((g) =>
        g.approval ? [{ ...g.approval, saved: true }] : [],
      );
    },
    restore(snapshot, create, assign) {
      let state = snapshot();
      for (const saved of data.roles) {
        const target = state.targets.find((t) => identity(t) === saved.target);
        if (
          !target ||
          state.unavailableRoles.includes(saved.name) ||
          state.roles.some((r) => r.name === saved.name)
        )
          continue;
        const role = {
          name: saved.name,
          note: saved.note,
          target: target.id,
          actions: saved.permissions.map((p) => p.action),
        };
        if (
          role.actions.every((key) =>
            target.actions.some((a) => a.action === key),
          ) &&
          same(rule(state, role), saved)
        ) {
          create({ ...role, op: "create", policyVersion: state.policyVersion });
          state = snapshot();
        }
      }
      for (const grant of data.grants) {
        const actor = state.actors.find((a) => identity(a) === grant.subject);
        const role = state.roles.find((r) => same(rule(state, r), grant.role));
        if (
          actor &&
          role &&
          !state.assignments.some(
            (b) =>
              !b.delegation &&
              !b.retired &&
              b.subject === actor.id &&
              b.role === role.id,
          )
        ) {
          assign(state, actor.id, role.id, grant.approval);
          state = snapshot();
        }
      }
    },
    async save(command, state, change) {
      const next = structuredClone(data);
      if (Object.hasOwn(change, "approvalRoot")) {
        next.approvalRoot = change.approvalRoot;
      } else if (change.issued) {
        next.grants = next.grants.filter(
          (g) => g.approval?.id !== change.issued,
        );
        if (next.grants.length === data.grants.length) return;
      } else if (command.op === "create") {
        const saved = rule(state, change);
        if (!saved.target) return;
        next.roles.push(saved);
      } else {
        const remove = command.op === "revoke";
        const binding = change;
        const subject = identity(
          state.actors.find((a) => a.id === binding.subject),
        );
        const role = rule(
          state,
          binding.pinned ?? state.roles.find((r) => r.id === binding.role),
        );
        if (!subject || !role.target) return;
        next.grants = next.grants.filter(
          (g) => g.subject !== subject || !same(g.role, role),
        );
        if (!remove)
          next.grants.push({ subject, role, approval: change.approval });
      }
      ({ version } = await request("change", { version, data: next }));
      data = next;
    },
  };
}
