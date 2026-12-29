import { incoming } from "./shell.mjs";

// A non-spatial actor. Producers receive only the right to post a message.
// The notification actor publishes under its own scoped background grant.
export async function startNotifications(host, shell) {
  const address = "/apps/notifications";
  let serial = 0;
  const entry = host.register(
    address,
    {
      actorType: "notifications",
      description: "Session notification stack",
      messages: {
        "notifications.post": incoming("Add a short notification"),
        "app.overlay": incoming("Dismiss a notification"),
      },
    },
    async (request) => {
      const { type, payload } = request.message;
      let items = entry.state.items;
      if (type === "notifications.post") {
        if (
          typeof payload.text !== "string" ||
          !/^[ -~]{1,23}$/.test(payload.text) ||
          !payload.text.trim()
        )
          throw Error("Invalid notification");
        // The Shell also reports for an application that cannot do it itself.
        // It reports what is the case until it takes that back with `gone`, so
        // the same again only comes first. A message of an actor is always new.
        const own = request.from.id === host.driver.actor.id;
        const source = (own && payload.source) || request.from.address;
        const { text } = payload;
        const same = own
          ? items.find((i) => i.source === source && i.text === text)
          : undefined;
        const others = items.filter((item) => item !== same);
        items =
          own && payload.gone
            ? others
            : [same ?? { id: ++serial, source, text }, ...others].slice(0, 3);
      } else if (
        type === "app.overlay" &&
        request.from.id === host.driver.actor.id
      ) {
        items = items.filter((item) => "clear:" + item.id !== payload.action);
      } else throw Error("Invalid notification action");
      const widgets = items.map(({ id, source, text }) => {
        const name = source.split("/").pop().slice(0, 10);
        return {
          anchor: "top-right",
          layout: "message",
          items: [
            { text: name[0].toUpperCase() + name.slice(1), tone: "amber" },
            { text },
            { text: "x", action: "clear:" + id },
          ],
        };
      });
      await host.rpc(
        entry,
        shell.address,
        "shell.persist",
        { widgets },
        request,
      );
      entry.state = { items };
      entry.revision++;
      await host.reply(entry, request, "notifications.applied", {
        count: items.length,
      });
    },
    false,
  );
  entry.state = { items: [] };
  await host.call(host.namespace + "/_auth", "auth.roles.assign", {
    ...shell.background,
    subject: entry.actor.id,
  });
}
