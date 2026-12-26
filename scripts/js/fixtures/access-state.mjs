// What the host tells Access control, small enough to read.
const at = Date.UTC(2026, 11, 24, 12, 3);
const actor = (name) => ({ address: `/apps/${name}`, id: `id:${name}` });
const actions = {
  health: {
    action: "health",
    title: "Check actor health",
    effect: "Check whether the actor is healthy.",
  },
  read: {
    action: "get-state",
    title: "Read actor state",
    effect: "Read the actor's inspection state.",
  },
  post: {
    action: "notifications.post",
    title: "Post notifications",
    effect: "Post messages visible across the room.",
  },
};
const role = (name, target, ...allowed) => ({
  id: `role:${name}`,
  name,
  revision: 1,
  target: `id:${target}`,
  actions: allowed.map(({ action }) => action),
});
const package_ = {
  name: "@test/probe",
  version: "1.0.0",
  build: "sha256:" + "0f".repeat(32),
};

export function accessState() {
  const roles = [
    role("health-check", "chat", actions.health),
    role("progress-reporter", "notifications", actions.post),
  ];
  const ask = (id, name, more) => ({
    id,
    package: package_,
    subject: actor(name),
    role: roles[1],
    target: "/apps/notifications",
    permissions: [actions.post],
    purpose: "Tell you when the nightly build breaks.",
    reason: "Builds take about 20 minutes.",
    requested: at,
    status: "pending",
    ...more,
  });
  const target = (name, ...list) => ({ ...actor(name), actions: list });
  return {
    policyVersion: 7,
    version: 1,
    approvalRoot: "branch",
    approvalGrant: "connection",
    actors: ["build-watch", "chat", "notifications", "reporter"].map(actor),
    targets: [
      target("chat", actions.read, actions.health),
      target("notifications", actions.read, actions.health, actions.post),
    ],
    roles,
    unavailableRoles: [],
    assignments: [
      {
        id: "binding:1",
        role: roles[1].id,
        roleRevision: 1,
        subject: "id:reporter",
        scope: { kind: "resource", id: "id:notifications", descendants: false },
        pinned: roles[1],
        effectiveActions: roles[1].actions,
        managed: true,
        issued: "issued:1",
      },
    ],
    issued: [
      {
        id: "issued:1",
        authority: "connection",
        ancestors: ["branch"],
        approver: { address: "/local/access", id: "id:access" },
        request: "old",
        revision: 1,
        subject: actor("reporter"),
        resource: "id:notifications",
        target: "/apps/notifications",
        role: roles[1].name,
        permissions: [actions.post],
        issuedAt: at,
        delegable: false,
      },
    ],
    pending: [
      ask("one", "build-watch", { sharing: "The export worker." }),
      ask("two", "chat"),
    ],
    history: [ask("old", "reporter", { status: "approved", decided: at })],
  };
}
