import { incoming } from "./shell.mjs";

// Long enough to notice after one read, short enough to mean "now".
const lit = 6000;

// An eye that is always in the tray, so its place never changes. It lights up
// while an assistant reads this screen and names that assistant.
export async function startReading(host, shell, openAccess) {
  const address = "/apps/reading";
  let timer,
    name,
    following = false,
    shown;
  const entry = host.register(
    address,
    {
      actorType: "reading",
      description: "Show when an assistant reads this screen",
      messages: {
        "reading.changed": incoming("Update who reads this screen"),
        "app.overlay": incoming("Open the permissions that allow it"),
      },
    },
    async (request) => {
      if (request.from.id !== host.driver.actor.id)
        throw Error("Only the Shell can change this sign");
      if (request.message.type === "app.overlay") openAccess();
      else {
        const { text, active } = request.message.payload;
        await host.rpc(
          entry,
          shell.address,
          "shell.persist",
          {
            widgets: [
              {
                anchor: "top-right",
                layout: "tray",
                items: [
                  {
                    icon: "eye",
                    text,
                    action: "reading:access",
                    tone: active ? "amber" : undefined,
                  },
                ],
              },
            ],
          },
          request,
        );
        entry.state = { active, text };
        entry.revision++;
      }
      await host.reply(entry, request, "reading.applied", {});
    },
    false,
  );
  await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
    ...shell.background,
    subject: entry.actor.id,
  });
  async function show() {
    const active = following || !!timer;
    const text = active
      ? `${name ?? "An agent"} is reading your screen`
      : "Nobody is reading your screen";
    if (shown === text) return;
    shown = text;
    await host.call(address, "reading.changed", { text, active });
  }
  const update = () =>
    void show().catch((error) => host.errors.push(String(error)));
  await show();
  return {
    /** One read. `reader` is the address the host vouches for. */
    read(reader) {
      const part = reader.split("/").filter((p) => p && p !== "local")[0] ?? "";
      const word = part.replace(/[^a-zA-Z0-9]/g, "").slice(0, 9) || "An agent";
      name = word[0].toUpperCase() + word.slice(1);
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        update();
      }, lit);
      update();
    },
    /** Someone receives every change, not only single reads. */
    follow(active) {
      following = active;
      update();
    },
  };
}
