import { incoming } from "./shell.mjs";

const labels = {
  idle: "Talk",
  connecting: "Connecting",
  live: "Stop talking",
  muted: "Stop talking",
  denied: "Microphone blocked",
  device: "Microphone disconnected",
  busy: "Voice in use in another tab",
  failed: "Voice failed. Try again",
  unsupported: "Voice unavailable here",
};
// The microphone is lit for as long as it is heard.
const tones = { live: "accent", connecting: "accent" };
/** What the page handles itself, by the action of the tray icon. */
const gestures = { "voice:toggle": "toggle", "voice:mute": "mute" };

// The page owns the microphone, because capture has to begin inside a user
// gesture. This actor shows the state of that conversation in the tray, so it
// is reachable from every application and visible while the bar is hidden. It
// also keeps the voice with the agent that the message line names. `ask` sends
// to the server, and `ended` stops the page when that has failed.
export async function startVoice(host, shell, { turned, ask, ended }) {
  const address = "/apps/voice";
  let turn = null,
    // The agent in the message line, and the conversation by voice. Its
    // `partner` is the agent that the server lets it speak for.
    front = null,
    call,
    // What the server has seen: the agent has the user's words.
    thinking = false,
    speaking = false;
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
        const items = [
          {
            icon: "mic",
            text: labels[phase],
            action: "voice:toggle",
            tone: tones[phase],
            // How loud both are, beside it. The page knows that.
            ...((phase === "live" || phase === "muted") && { meters: true }),
          },
        ];
        if (phase === "live" || phase === "muted")
          items.push({
            icon: "muted",
            text: phase === "muted" ? "Unmute" : "Mute",
            action: "voice:mute",
            tone: phase === "muted" ? "accent" : undefined,
          });
        await host.rpc(
          entry,
          shell.address,
          "shell.persist",
          { widgets: [{ anchor: "top-right", layout: "tray", items }] },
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
  function update() {
    const { phase } = entry.state;
    const now =
      phase === "connecting"
        ? phase
        : phase !== "live" && phase !== "muted"
          ? null
          : speaking
            ? "speaking"
            : thinking
              ? "thinking"
              : phase === "muted"
                ? phase
                : "listening";
    if (now === turn) return;
    turn = now;
    turned();
  }
  async function setPhase(phase) {
    await host.call(address, "voice.phase", { phase });
    if (phase !== "live" && phase !== "muted") {
      thinking = speaking = false;
      if (phase !== "connecting") call = undefined;
    }
    update();
  }
  /** Go where the message line has gone. One change after another. */
  async function follow() {
    const mine = call;
    if (!mine?.open || mine.going) return;
    mine.going = true;
    try {
      while (call === mine && mine.asked !== front) {
        mine.asked = front;
        const { partner, phase } = await ask("voice.partner", {
          partner: front,
        });
        if (phase === "failed") throw Error("Voice failed");
        mine.partner = partner ?? null;
        if (call === mine) turned();
      }
    } catch {
      // It could still speak for the agent before. So it ends.
      if (call === mine) ended(mine.id, "failed");
    } finally {
      mine.going = false;
    }
  }
  await setPhase("idle");
  return {
    address,
    setPhase,
    /** Whose turn it is, as in the `Senses` of world/room.ts. */
    get turn() {
      return turn;
    },
    /** Whether the microphone is open, also while the agent thinks or speaks. */
    get hears() {
      return entry.state.phase === "live";
    },
    /** The agent this voice speaks for. Without one it is the voice agent. */
    get partner() {
      return turn ? (call?.open ? call.partner : front) : null;
    },
    /** The message line names this agent, or none. */
    faces(agent = null) {
      front = agent;
      void follow();
    },
    /** Start a conversation with the agent in front. */
    async offer(payload) {
      const mine = { id: payload.session, asked: front };
      call = mine;
      const answer = await ask("voice.offer", { ...payload, partner: front });
      if (call === mine && answer.sdp) {
        mine.partner = answer.partner ?? null;
        mine.open = true;
        turned();
        void follow();
      }
      return answer;
    },
    /** The server says that the user cannot send to that agent any more. */
    lost(id) {
      if (call?.id !== id) return;
      call.partner = null;
      turned();
    },
    /** One of them got louder, or is quiet with a level of 0. */
    heard({ who, level }) {
      if (who === "agent") speaking = level > 0;
      // Any sound starts a turn of the agent. A cough does not take it away.
      if (speaking || (who === "you" && level >= 0.5)) thinking = false;
      update();
    },
    /** What the server knows of the agent. */
    thinks(value) {
      thinking = value && !!turn && turn !== "connecting";
      update();
    },
    /** Says which controls of the Shell need the user's own gesture. */
    mark({ controls }) {
      for (const c of controls)
        if (c.owner === address) c.voice = gestures[c.action];
    },
  };
}
