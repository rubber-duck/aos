import assert from "node:assert/strict";

// Both environments contain the same actors. Only subject bindings differ.
export async function reviewRoles(client, profile, { writable = false } = {}) {
  const languageOnly = profile === "language-only";
  const languageEnabled = profile === "language" || languageOnly;
  await client.call("/js/_packages", "packages.spawn", {
    name: "@typescript",
    version: "^1.0.0",
    address: "/js/typescript",
    options: { processService: "/js/os/process", filesystem: "/js/filesystem" },
  });
  const catalog = await client.call("/js/_auth", "auth.catalog");
  const permissions = [];
  const add = async (address, actions) => {
    const { authorization } = await client.call(
      "/js/_registry",
      "registry.describe",
      { address },
    );
    const resource = authorization.resource;
    const type = catalog.types.find(
      (t) =>
        t.id === resource.resourceType && t.version === resource.typeVersion,
    );
    for (const action of actions) {
      assert.ok(
        type.actions.includes(action),
        `${address}: undeclared ${action}`,
      );
      permissions.push({ resourceType: type.id, action });
    }
    return resource;
  };
  await add("/js/_registry", ["registry.list", "registry.describe"]);
  const filesystemActions = [
    "discover",
    "describe",
    "get-state",
    "health",
    "list",
    "open",
    "stat",
    "glob",
    "grep",
    "read-lines",
    ...(writable
      ? ["write", "edit-lines", "mkdir", "delete", "move", "copy"]
      : []),
  ];
  const filesystemResource = await add(
    "/js/filesystem",
    languageOnly ? [] : filesystemActions,
  );
  const processResource = await add(
    "/js/os/process",
    languageOnly ? [] : ["discover", "describe", "process.open"],
  );
  await add("/js/_streams", [
    "discover",
    "describe",
    "resolve",
    ...(languageOnly ? [] : ["create-upload"]),
  ]);
  const host = catalog.resources.find(
    (r) => r.owner === "$host" && r.key === "host",
  );
  for (const action of ["stream.transfer", "peer.send"])
    permissions.push({ resourceType: host.resourceType, action });
  const publish = async (name, entries) => {
    const role = await client.call("/js/_auth", "auth.roles.publish", {
      name,
      permissions: entries,
      expectedRevision: 0,
    });
    await client.call("/js/_auth", "auth.roles.activate", {
      role: role.id,
      revision: 1,
      expectedActiveRevision: null,
    });
    return role.id;
  };
  const common = await publish(
    languageOnly ? "review-discovery" : "review-filesystem",
    permissions,
  );
  permissions.length = 0;
  const languageResource = await add("/js/typescript", [
    "discover",
    "describe",
    "project.open",
  ]);
  const language = await publish("review-language", permissions);
  const backend = languageOnly
    ? await publish("review-backend-runtime", [
        { resourceType: processResource.resourceType, action: "process.open" },
      ])
    : null;
  async function checkLanguageAccess(actor) {
    const access = {};
    for (const action of ["discover", "describe", "project.open"])
      access[action] = await client.call("/js/_auth", "auth.check", {
        subject: actor.id,
        resource: languageResource.id,
        action,
      });
    for (const value of Object.values(access))
      assert.equal(value.status, languageEnabled ? "allowed" : "denied");
    return access;
  }
  async function checkRestrictedAccess(actor) {
    const checks = {};
    for (const [label, resource, actions] of [
      ["filesystem", filesystemResource, filesystemActions],
      ["process", processResource, ["discover", "describe"]],
    ])
      for (const action of actions) {
        const result = await client.call("/js/_auth", "auth.check", {
          subject: actor.id,
          resource: resource.id,
          action,
        });
        assert.equal(result.status, "denied", `${label}.${action}`);
        checks[`${label}.${action}`] = result;
      }
    return checks;
  }
  return {
    authority: "scoped",
    grants: [
      common,
      ...(languageEnabled ? [language] : []),
      ...(backend ? [backend] : []),
    ].map((role) => ({ role, expectedRevision: 1, scope: { kind: "all" } })),
    async grantInboxRegistration(actor) {
      // aos_accept_messages reads the worker's own current message contracts.
      const { authorization } = await client.call(
        "/js/_registry",
        "registry.describe",
        {
          address: actor.address,
        },
      );
      const resource = authorization.resource;
      const role = await publish("review-inbox", [
        { resourceType: resource.resourceType, action: "describe" },
      ]);
      await client.call("/js/_auth", "auth.roles.assign", {
        expectedRevision: 1,
        role,
        subject: actor.id,
        scope: { kind: "resource", id: resource.id, descendants: false },
      });
    },
    checkLanguageAccess,
    ...(languageOnly ? { checkRestrictedAccess } : {}),
    async inspect(actor) {
      const policy = await client.call("/js/_auth", "auth.catalog", {
        subject: actor.id,
      });
      const bindings = policy.bindings.filter((b) => b.subject === actor.id);
      assert.ok(bindings.length > 0);
      for (const binding of bindings) {
        const role = policy.roles.find((r) => r.id === binding.role);
        assert.ok(
          !(
            binding.scope.kind === "all" &&
            role.revisions[binding.roleRevision].some(
              (p) => p.resourceType === "*" && p.action === "*",
            )
          ),
          "Reviewer has administrator authority",
        );
      }
      const access = await checkLanguageAccess(actor);
      return {
        actor,
        administrator: false,
        bindings,
        languageAccess: access,
        ...(languageOnly
          ? {
              backendProcessAuthority:
                "Private adapter transport; process and arbitrary messaging tools are not model-visible",
              restrictedAccess: await checkRestrictedAccess(actor),
            }
          : {}),
      };
    },
  };
}
