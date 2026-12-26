// What Access control says about roles, grants and requests. The page and the
// IPP panel both use it, so that they cannot tell the user different things.

export const capital = (text) => text[0].toUpperCase() + text.slice(1);
export const plural = (n, word) => `${n || "No"} ${word}${n === 1 ? "" : "s"}`;

export const hosts = {
  "/local": {
    name: "This tab",
    about: "Applications in this tab · /local",
  },
  "/server": {
    name: "Server",
    about: "Server actors for this login · /server",
  },
};

export const outcomes = {
  approved: "Approved",
  denied: "Denied",
  expired: "Expired",
  revoked: "Revoked",
  replaced: "Replaced",
};

// Each decision has one key, underlined in its label.
export const decisions = { approve: "a", unshared: "w", deny: "d" };

/** What is shown once the host did what it was asked. */
/** The host to show first: this one, unless only another has requests. */
export const waitingScope = (counts, scope) =>
  counts[scope]
    ? scope
    : (Object.keys(counts).find((key) => counts[key]) ?? scope);

export const feedback = {
  create: "Role created. Assign it to grant access.",
  assign: "Role assigned.",
  revoke: "Assignment revoked.",
  "revoke-approval":
    "Approval authority revoked. Existing grants remain in place.",
  "enable-approval": "New approval authority granted.",
  "revoke-issued": "Issued grant withdrawn.",
  approve: "Request approved.",
  deny: "Request denied.",
};

export const targetOf = (state, role) =>
  state.targets.find((item) => item.id === role.target);

export function permissionsOf(state, role) {
  const { actions } = targetOf(state, role);
  return role.actions.map((action) => actions.find((a) => a.action === action));
}

export function grantedRole(state, binding) {
  const role =
    binding.pinned ??
    state.roles.find(
      (r) => r.id === binding.role && r.revision === binding.roleRevision,
    );
  return { ...role, actions: binding.effectiveActions ?? [] };
}

/** The actions that `subject` may do on the target of `role` already. */
export function permitted(state, role, subject) {
  return new Set(
    state.assignments
      .filter(
        (b) =>
          !b.retired &&
          b.subject === subject &&
          (b.role !== role.id || b.delegation),
      )
      .map((b) => grantedRole(state, b))
      .filter((r) => r.target === role.target)
      .flatMap((r) => r.actions),
  );
}

export function lifetime(state, subject) {
  if (!state.remote)
    return "Reusable on this build after restart. Revoking stops future calls. Accepted work may continue.";
  if (!subject)
    return "Grants can be restored for the same conversation and provider build. New chats and copies start with separate permissions.";
  if (state.actors.some((a) => a.id === subject && a.restorable))
    return "Restored when this conversation resumes on the same provider build. Revoking stops future calls. Accepted work may continue.";
  return "Applies across tabs until revoked, the actor ends or this login expires. Accepted work may continue.";
}

/** Whether it has this role already, and only asks to share it. */
export const holds = (state, { subject, role }) =>
  state.assignments.some(
    (b) =>
      !b.retired &&
      !b.delegation &&
      b.subject === subject.id &&
      b.role === role.id,
  );

/** What a request is about, such as "post notifications". */
export function subjectOf({ permissions }) {
  const [{ title }] = permissions;
  return permissions.length === 1
    ? title[0].toLowerCase() + title.slice(1)
    : `use ${permissions.length} permissions`;
}

export function question(request, held) {
  const { subject, sharing, permissions } = request;
  const what = subjectOf(request);
  if (!sharing) return `Allow ${subject.address} to ${what}?`;
  if (!held)
    return `Allow ${subject.address} to ${what} and share that with others?`;
  const access =
    permissions.length === 1
      ? `permission to ${what}`
      : `${permissions.length} permissions`;
  return `Allow ${subject.address} to share its ${access}?`;
}

/** What sharing means, before the decision and after it. */
export function sharingTerms(state, { status, approval }) {
  if (status !== "pending")
    return approval?.delegable ? "Allowed" : "Asked for, not allowed";
  return `It can give this access, or part of it, to any actor in this ${state.remote ? "login" : "tab"} without asking you again. They keep it even if this actor ends, until you revoke the grant.`;
}

/** The permissions of a request in one line, for lists. */
export const summary = ({ permissions, sharing }) =>
  [...permissions.map((p) => p.title), ...(sharing ? ["Share it"] : [])].join(
    " · ",
  );

/** What kind of grant it is, if that is anything special. */
export const kindOf = (binding) =>
  binding.delegation
    ? "delegated"
    : binding.delegable
      ? "may delegate"
      : binding.managed
        ? ""
        : "launch grant";

/** What withdrawing an issued grant would end, and what it would not. */
export function impact(state, record) {
  const { assignments, actors } = state;
  const roots = assignments.filter((b) => b.issued === record.id);
  const branch = new Set(roots.map((b) => b.id));
  const descendants = [];
  for (const id of branch) {
    for (const child of assignments.filter(
      (b) => b.delegation?.parent === id,
    )) {
      branch.add(child.id);
      descendants.push(child);
    }
  }
  const status = roots.some((b) => !b.retired)
    ? "active"
    : descendants.length
      ? "delegated"
      : "saved only";
  const affected = [...roots, ...descendants].map((b) => {
    const actor = actors.find((a) => a.id === b.subject);
    const role = grantedRole(state, b);
    const others = new Set(
      assignments
        .filter(
          (a) => a.subject === b.subject && !a.retired && !branch.has(a.id),
        )
        .map((a) => grantedRole(state, a))
        .filter((r) => r.target === role.target)
        .flatMap((r) => r.actions),
    );
    return {
      id: b.id,
      name:
        (actor?.address ?? b.subject) +
        (b.delegation ? " · delegated" : "") +
        (b.retired ? " · retired" : ""),
      // What it may still do, because of other grants.
      remaining: role.actions.filter((a) => others.has(a)),
    };
  });
  return { status, affected };
}

/** The issued grants that a filter leaves, the latest first. */
export function matching(issued, { grant, person, from, before }) {
  return issued
    .filter(
      (g) =>
        (!grant || g.authority === grant || g.ancestors.includes(grant)) &&
        (!person || g.approver.id === person) &&
        (!from || g.issuedAt >= Date.parse(from)) &&
        (!before || g.issuedAt < Date.parse(before)),
    )
    .sort((a, b) => b.issuedAt - a.issuedAt);
}
/** The grants, branches and people that a filter can choose from. */
export function choices(issued) {
  const grants = new Map();
  const people = new Map();
  for (const grant of issued) {
    grants.set(grant.authority, "Grant · " + grant.authority);
    for (const root of grant.ancestors) grants.set(root, "Branch · " + root);
    const { id, address } = grant.approver;
    people.set(id, address + " · " + id);
  }
  return { grants, people };
}
