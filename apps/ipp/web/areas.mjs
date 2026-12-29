// These are ordinary AOS service actors on the browser host. They need a
// mailbox and scoped permissions, but no rendering worker or IPP transport.
// Applications have these names compiled in, and saved permissions use them.
const ownerActions = {
  "world.configure": "area.configure",
  "world.release": "area.release",
};
const forwards = { ...ownerActions, "screen.reposition": "area.reposition" };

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

async function createArea(host, manager, control, ownerId, grant) {
  const { address, owner } = grant;
  const prefix = manager.actor.address + "/";
  if (
    !address.startsWith(prefix) ||
    !/^[1-9][0-9]*$/.test(address.slice(prefix.length))
  )
    throw Error("Invalid Area address");
  if (host.entries.get(owner)?.actor.id !== ownerId)
    throw Error("The application that asked for the Area has gone away");
  const description = {
    actorType: "area",
    description:
      "The place of one application in the World: its floor, title and state",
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
      if (released || !binding) throw Error("This Area is unavailable");
      // An application that broke down cannot give its floor back any more.
      const left =
        type === "world.release" &&
        host.entries.get(owner)?.actor.id !== ownerId;
      if (
        drag || left
          ? request.from.id !== host.driver.actor.id
          : request.from.id !== ownerId
      )
        throw Error("This actor does not own that Area");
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
    const record = await actorRecord(host, address);
    const access = await role(
      host,
      grant.id,
      record,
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

// The manager can request the actor of one live Area. Only
// this host-side factory can register the actor and assign the two roles.
export async function startWorldManager(host, address, build) {
  const areas = `${host.namespace}/areas`;
  let manager, control;
  const factory = host.register(
    areas,
    {
      actorType: "area-factory",
      description: "Register an Area for the World Manager",
      messages: {
        "area.create": {
          directions: ["incoming"],
          description:
            "Bind one live Area to the application that asked for it",
          schema: { type: "object", required: ["ownerId", "grant"] },
        },
      },
    },
    async (request) => {
      if (!control || request.from.id !== manager.actor.id)
        throw Error("Only the World Manager can create an Area");
      const { ownerId, grant } = request.message.payload;
      const actor = await createArea(host, manager, control, ownerId, grant);
      await host.reply(factory, request, "area.created", actor);
    },
    false,
  );
  const create = await role(
    host,
    "create-area",
    await actorRecord(host, areas),
    ["area.create"],
  );
  await host.spawn(address, build, { areas }, { grants: [create] });
  manager = await actorRecord(host, address);
  control = await role(host, "manage-area", manager, Object.values(forwards));
  return role(host, "allocate-world", manager, ["world.allocate"]);
}
