// These are ordinary AOS service actors on the browser host. They need a
// mailbox and scoped permissions, but no rendering worker or IPP transport.
const ownerActions = {
  "world.configure": "shelf.configure",
  "world.release": "shelf.release",
};
const forwards = { ...ownerActions, "screen.reposition": "shelf.reposition" };

async function actorRecord(host, address) {
  return host.call(`${host.namespace}/_registry`, "registry.describe", {
    address,
  });
}

export async function role(host, name, record, actions) {
  const { resource } = record.authorization;
  const auth = `${host.namespace}/_auth`;
  const published = await host.call(auth, "auth.roles.publish", {
    name,
    expectedRevision: 0,
    permissions: actions.map((action) => ({
      action,
      resourceType: resource.resourceType,
    })),
  });
  await host.call(auth, "auth.roles.activate", {
    role: published.id,
    revision: 1,
  });
  return {
    role: published.id,
    expectedRevision: 1,
    scope: { kind: "resource", id: resource.id, descendants: false },
  };
}

async function createInstance(host, manager, control, ownerId, grant) {
  const { address, owner } = grant;
  const prefix = manager.actor.address + "/";
  if (
    !address.startsWith(prefix) ||
    !/^[1-9][0-9]*$/.test(address.slice(prefix.length))
  )
    throw Error("Invalid world instance address");
  if (host.entries.get(owner)?.actor.id !== ownerId)
    throw Error("World requester has gone away");
  const description = {
    actorType: "world-instance",
    description: "Manage the presentation of a single spatial world",
    messages: Object.fromEntries(
      Object.entries(forwards).map(([action, target]) => [
        action,
        manager.description.messages[target],
      ]),
    ),
  };
  const auth = `${host.namespace}/_auth`;
  let binding,
    released = false;
  const entry = host.register(
    address,
    description,
    async (request) => {
      const { type, payload } = request.message;
      const drag = type === "screen.reposition";
      if (released || !binding) throw Error("World instance is unavailable");
      if (
        drag
          ? request.from.id !== host.driver.actor.id
          : request.from.id !== ownerId
      )
        throw Error("This actor does not own that world instance");
      const result = await host.rpc(
        entry,
        manager.actor.address,
        forwards[type],
        payload,
        request,
      );
      if (type === "world.release") {
        released = true;
        entry.ownerId = undefined;
        // Retire only after IPP confirms the attachment closed. Keep the
        // sender registered through the reply and drain accepted requests.
        try {
          await host.call(auth, "auth.roles.revoke", { binding: binding.id });
          await host.reply(entry, request, "world.released", result);
        } finally {
          void entry.queue.then(() => host.stop(entry));
        }
        return;
      }
      if (!drag || entry.state.x !== result.x || entry.state.z !== result.z) {
        entry.state = result;
        entry.revision++;
      }
      await host.reply(entry, request, "world.applied", result);
    },
    false,
  );
  try {
    entry.ownerId = ownerId;
    entry.state = grant;
    await host.call(auth, "auth.roles.assign", {
      ...control,
      subject: entry.actor.id,
    });
    const instance = await actorRecord(host, address);
    const access = await role(
      host,
      `instance-${grant.id}`,
      instance,
      Object.keys(ownerActions),
    );
    binding = await host.call(auth, "auth.roles.assign", {
      ...access,
      subject: ownerId,
    });
    return entry.actor;
  } catch (error) {
    await host.stop(entry);
    throw error;
  }
}

// The manager can request a specific instance for a live allocation. Only
// this host-side factory can register the actor and assign the two roles.
export async function startWorldManager(host, address, build) {
  const instances = `${host.namespace}/instances`;
  let manager, control;
  const factory = host.register(
    instances,
    {
      actorType: "world-instance-factory",
      description: "Register a spatial world for the manager",
      messages: {
        "instance.create": {
          directions: ["incoming"],
          description: "Bind one live shelf to its requesting identity",
          schema: { type: "object", required: ["ownerId", "grant"] },
        },
      },
    },
    async (request) => {
      if (!control || request.from.id !== manager.actor.id)
        throw Error("Only the world manager can create an instance");
      const { ownerId, grant } = request.message.payload;
      const actor = await createInstance(
        host,
        manager,
        control,
        ownerId,
        grant,
      );
      await host.reply(factory, request, "instance.created", actor);
    },
    false,
  );
  const create = await role(
    host,
    "create-instance",
    await actorRecord(host, instances),
    ["instance.create"],
  );
  await host.spawn(address, build, { instances }, { grants: [create] });
  manager = await actorRecord(host, address);
  control = await role(host, "manage-shelf", manager, Object.values(forwards));
  return role(host, "allocate-world", manager, ["world.allocate"]);
}
