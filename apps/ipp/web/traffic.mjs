// Shows the messages between actors as light in the World. Both hosts report
// what they accepted: this one directly, and the server for the agents of this
// login. A report says who sent to whom, and whether it answers or is an error. What was
// said never gets here.

// How the hosts and the Shell keep themselves running is not worth a light.
const quiet = new Set([
  "access.changed",
  "activity",
  "cancel",
  "describe",
  "discover",
  "get-state",
  "health",
  "state",
  "healthy",
  "state-changed",
  "subscribe",
  "subscribed",
  "unsubscribe",
]);

/**
 * The path of an actor that takes part, or nothing. `/apps/chat` stays as it
 * is and `/server/codex/1` becomes `codex/1`, as the server reports it.
 */
export function partyOf(address, alias) {
  if (address.startsWith("/apps/"))
    return address.includes("/_") ? undefined : address;
  if (!address.startsWith(`${alias}/`)) return;
  const path = address.slice(alias.length + 1);
  if (path === "session" || path.startsWith("os/") || /(^|\/)_/.test(path))
    return;
  return path;
}

// It shows the conversations and reads them all the time.
const chat = "/apps/chat";

/**
 * Reports what `host` accepts to `show`, a few messages at a time. `isAgent`
 * tells whether a path is a conversation, and `inFront` which of them is on
 * screen. That one is where the Chat window is. The others have no place.
 */
export function watchTraffic(host, alias, { isAgent, inFront, show }) {
  let waiting = [];
  function flush() {
    const front = inFront();
    const signals = waiting.map((signal) => {
      const at = (path) => (path === front ? chat : path);
      return { ...signal, from: at(signal.from), to: at(signal.to) };
    });
    waiting = [];
    show(signals);
  }
  function add({ from, to, reply, failed }) {
    if (from === to) return;
    // What Chat and its conversations tell each other is no news.
    if ([from, to].includes(chat) && [from, to].some(isAgent)) return;
    if (!waiting.length) setTimeout(flush, 40);
    // Whatever is more than this within a moment could not be told apart.
    if (waiting.length < 24) waiting.push({ from, to, reply, failed });
  }
  host.onAccepted = ({ from, to, message, reply_to }) => {
    if (quiet.has(message.type)) return;
    const [sender, receiver] = [from.address, to].map((a) => partyOf(a, alias));
    if (!sender || !receiver) return;
    const reply = !!reply_to;
    const failed = reply && message.type === "error";
    add({ from: sender, to: receiver, reply, failed });
  };
  return {
    /** Messages on the server. Both ends are paths there. */
    reported(signals) {
      signals.forEach(add);
    },
  };
}
