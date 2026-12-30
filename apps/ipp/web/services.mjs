import { role } from "./areas.mjs";
import { incoming } from "./shell.mjs";

// A local grant permits using the adapter. The login's pinned build and
// route list further restrict which operations it may delegate. The peer
// still authorizes the controller for each individual operation.
function allowed(routes, path, action, subscription = false) {
  if (
    typeof path !== "string" ||
    !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)?$/i.test(path)
  )
    return false;
  const [parent, child] = path.split("/");
  return routes.some(
    (r) =>
      r.path === parent &&
      (subscription
        ? child
          ? r.childSubscriptions
          : r.subscriptions
        : child
          ? r.childActions
          : r.actions
      )?.includes(action),
  );
}
export async function startServices(host, link, repaint) {
  const { alias, session } = link;
  const address = host.namespace + "/services";
  const dirty = new Map();
  function invalidate(actor) {
    // Access decisions can outlive the requesting actor. A replacement
    // must keep its own pending redraw, and refresh is an optional hook.
    if (host.entries.get(actor.address)?.actor.id !== actor.id) return;
    const record = host.core({ op: "description", address: actor.address });
    if (
      !record?.description.messages["app.refresh"] &&
      !host.entries.get(actor.address).installedBuild &&
      !host.entries.get(actor.address).rendering
    )
      return;
    const notify = !dirty.size;
    dirty.set(actor.address, actor.id);
    if (notify) repaint();
  }
  let events;
  // Which application follows what on the server.
  const followed = new Map();
  const service = host.register(
    address,
    {
      actorType: "application-services",
      description:
        "Refresh a live surface or delegate a scoped server operation",
      messages: {
        "app.invalidate": incoming("Schedule an application redraw"),
        "app.call": incoming("Call a server operation assigned to this build"),
      },
    },
    async (request) => {
      const {
        from,
        message: { type, payload },
      } = request;
      const entry = host.entries.get(from.address);
      const name = from.address.slice("/apps/".length);
      if (
        entry?.actor.id !== from.id ||
        from.address !== "/apps/" + name ||
        !Object.hasOwn(session.apps, name) ||
        entry.build?.id !== session.apps[name]
      )
        throw Error("Unknown application");
      let result = {};
      if (type === "app.invalidate") {
        invalidate(from);
      } else {
        const { path, action, data } = payload;
        const routes = session.applications[name]?.routes ?? [];
        const subscription = allowed(routes, path, action, true);
        if (
          type !== "app.call" ||
          (!subscription && !allowed(routes, path, action)) ||
          !data ||
          typeof data !== "object" ||
          Array.isArray(data)
        )
          throw Error("Application route denied");
        result = await host.rpc(
          host.driver,
          alias + "/" + path,
          action,
          subscription
            ? {
                ...data,
                listener: from.id,
                ...(action.endsWith(".subscribe") && {
                  callbackId: events.actor.id,
                }),
              }
            : data,
          request,
        );
        if (subscription) {
          const { id } = from;
          if (action.endsWith(".subscribe"))
            followed.set(`${id} ${path}`, { id, name, path, action });
          else followed.delete(`${id} ${path}`);
        }
      }
      await host.reply(service, request, "app.result", result);
    },
    false,
  );
  // Keep the reverse channel separate from outgoing RPCs. The server
  // session can reach only the app incarnation that subscribed.
  if (session.eventSource) {
    const target = address + "/events";
    events = host.register(
      target,
      {
        actorType: "application-events",
        description: "Deliver server events to the subscribed application",
        messages: {
          "app.event": incoming("Receive a scoped application event"),
        },
      },
      async (request) => {
        const { app, listener, path, data } = request.message.payload;
        const entry = host.entries.get("/apps/" + app);
        if (
          request.from.id !== session.eventSource ||
          request.from.address !== alias + "/session" ||
          !Object.hasOwn(session.apps, app) ||
          entry?.actor.id !== listener ||
          entry?.build?.id !== session.apps[app] ||
          !allowed(
            session.applications[app]?.routes ?? [],
            path,
            request.message.payload.action,
            true,
          )
        )
          throw Error("Application subscription unavailable");
        await host.rpc(
          host.driver,
          entry.actor,
          "app.event",
          { path, data },
          request,
        );
        await host.reply(events, request, "app.received", {});
      },
      false,
    );
    const record = host.core({ op: "description", address: target });
    const deliver = await role(host, "app-events", record, ["app.event"]);
    await host.call(host.namespace + "/_auth", "auth.roles.assign", {
      ...deliver,
      subject: session.eventSource,
    });
  }
  // The server forgot who follows what. The application knows where it was, so
  // it subscribes again itself.
  await link.follow(async () => {
    for (const [key, { id, name, path, action }] of [...followed]) {
      const entry = host.entries.get(`/apps/${name}`);
      if (entry?.actor.id !== id) {
        followed.delete(key);
        continue;
      }
      const data = { resume: action };
      await host
        .call(entry.actor, "app.event", { path, data })
        .catch((error) => {
          if (link.lost) throw error;
          console.warn(`${name} does not follow ${path} any more`, error);
        });
    }
  });
  const record = await host.call(
    host.namespace + "/_registry",
    "registry.describe",
    { address },
  );
  return {
    address,
    alias,
    dirty,
    invalidate,
    accessChanged(actor) {
      const entry = host.entries.get(actor.address);
      if (entry?.actor.id !== actor.id) return;
      if (!entry.accessChanged) return invalidate(actor);
      void entry
        .accessChanged()
        .catch((e) => console.warn("Package access update failed", e));
    },
    session,
    refresh: await role(host, "app-refresh", record, ["app.invalidate"]),
    remote: await role(host, "app-remote", record, ["app.call"]),
  };
}
