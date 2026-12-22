import { incoming } from "./shell.mjs";

const labels = {
  idle: "Talk",
  connecting: "Connecting",
  live: "Stop talking",
  denied: "Microphone blocked",
  device: "Microphone disconnected",
  busy: "Voice in use in another tab",
  failed: "Voice failed. Try again",
  unsupported: "Voice unavailable here",
};
const tones = { live: "accent", connecting: "amber" };

// The page owns the microphone, because capture has to begin inside a user
// gesture. This actor shows the state of that conversation in the tray, so it
// is reachable from every application and visible while the bar is hidden.
export async function startVoice(host, shell) {
  const address = "/apps/voice";
  const entry = host.register(
    address,
    {
      actorType: "voice",
      description: "Show and control this tab's voice conversation",
      messages: {
        "voice.phase": incoming("Apply the page's microphone state"),
        "app.overlay": incoming("Accept a press the page already handled"),
      },
    },
    async (request) => {
      if (request.from.id !== host.driver.actor.id)
        throw Error("Only the page can change the voice state");
      const { type, payload } = request.message;
      if (type === "voice.phase") {
        const { phase } = payload;
        if (!Object.hasOwn(labels, phase)) throw Error("Unknown voice phase");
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
                    icon: "mic",
                    text: labels[phase],
                    action: "voice:toggle",
                    tone: tones[phase],
                  },
                ],
              },
            ],
          },
          request,
        );
        entry.state = { phase };
        entry.revision++;
      } else if (type !== "app.overlay") throw Error("Unsupported action");
      await host.reply(entry, request, "voice.applied", {});
    },
    false,
  );
  await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
    ...shell.background,
    subject: entry.actor.id,
  });
  const setPhase = (phase) => host.call(address, "voice.phase", { phase });
  await setPhase("idle");
  return { address, setPhase };
}
