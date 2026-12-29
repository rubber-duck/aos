import { incoming } from "./shell.mjs";

// Long enough to notice after one read, short enough to mean "now".
const lit = 6000;

// An eye that is always in the tray, so its place never changes. While
// assistants read this screen it names them, and what they were given is marked
// where it is, see `Senses` in world/room.ts. `nameOf` finds the name of an
// agent that the user knows, and `changed` hears about every new or old mark.
export async function startReading(
  host,
  shell,
  { openAccess, nameOf = () => undefined, changed = () => {} },
) {
  const address = "/apps/reading";
  // Who has read lately and what they got, by their address.
  const readers = new Map();
  const given = new Map();
  let followers = [],
    timer,
    count = 0,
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
        const { names } = request.message.payload;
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
                    text: "Nobody is reading your screen",
                    action: "reading:access",
                    names,
                  },
                ],
              },
            ],
          },
          request,
        );
        entry.state = { active: names.length > 0, names };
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
  function name(reader) {
    const known = nameOf(reader)
      ?.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim();
    if (known) return known;
    const part =
      reader
        .split("/")
        .filter((p) => p && !["local", "server", "apps"].includes(p))[0] ?? "";
    // In full: the sign shortens what does not fit.
    const word = part.replace(/[^\p{L}\p{N}]+/gu, " ").trim() || "An agent";
    return word[0].toUpperCase() + word.slice(1);
  }
  async function show() {
    const names = [...new Set([...followers, ...readers.keys()].map(name))];
    const text = JSON.stringify(names);
    if (shown === text) return;
    shown = text;
    await host.call(address, "reading.changed", { names });
  }
  const update = () =>
    void show().catch((error) => host.errors.push(String(error)));
  /** Forgets what is over, and looks again when the next one is. */
  function expire() {
    clearTimeout(timer);
    const now = performance.now();
    let next = Number.POSITIVE_INFINITY;
    for (const [reader, until] of readers)
      if (until <= now) readers.delete(reader);
      else next = Math.min(next, until);
    for (const [key, { until }] of given)
      if (until <= now) given.delete(key);
      else next = Math.min(next, until);
    if (next < Number.POSITIVE_INFINITY)
      timer = setTimeout(
        () => {
          expire();
          changed();
        },
        next - now + 1,
      );
    update();
  }
  /** Marks the elements with these numbers, which somebody has now. */
  function light(numbers, picture = false) {
    const until = performance.now() + lit;
    count++;
    for (const number of numbers)
      given.set(number, { n: count, until, picture });
    expire();
    changed();
  }
  await show();
  return {
    /** Someone reads. `reader` is the address the host vouches for. */
    read(reader) {
      readers.set(reader, performance.now() + lit);
      expire();
    },
    light,
    /** These receive every change, not only single reads. */
    follow(addresses) {
      followers = addresses;
      update();
    },
    /**
     * What was given away just now, by the number of the element: at which read,
     * and whether it was a `picture`.
     */
    given,
  };
}
