// Shows the messages between actors as light in the World. Both hosts report
// what they accepted: this one directly, and the server for the agents of this
// login. A report says who sent to whom, whether an answer is awaited, and what
// became of it. What was said never gets here.
//
// Reports can get lost when there are too many. So a question is never open just
// because nobody said that it has ended: the host that keeps the place for the
// answer knows whether it still waits. The server settles its own questions, and
// tells again what is open when this screen connects. The ones of this host are
// checked here.

// How the hosts and the Shell keep themselves running is not worth a light.
const quiet = [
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
];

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
/** What follows within this many milliseconds goes to the World together. */
const moment = 40,
  pause = 250;
/** How long the report of an outcome may take after its question has ended. */
const late = 1000;
/** What one message to the World holds. A control message takes 64 KiB. */
const portion = 48 * 1024;
const endings = { answered: "answer", failed: "failed", unknown: "lost" };

/**
 * Reports what `host` accepts to `show`, as a list of `Signal` (world/room.ts).
 * `isAgent` tells whether a path is a conversation, and `placeOf` where in the
 * World a path is.
 */
export function watchTraffic(host, alias, { isAgent, placeOf, show }) {
  // What is open, by its ID in the World.
  const open = new Map();
  // The questions of this host, by the ID of the message.
  const own = new Map();
  let news = [],
    serial = 0,
    flushing,
    last = -Infinity,
    checking;

  function flush() {
    flushing = undefined;
    last = performance.now();
    let signals = [],
      size = 0;
    for (const { begins, ends } of news)
      for (const signal of [begins, ends]) {
        if (!signal) continue;
        const { length } = JSON.stringify(signal);
        if (size + length > portion) {
          show(signals);
          signals = [];
          size = 0;
        }
        size += length + 1;
        signals.push(signal);
      }
    news = [];
    if (signals.length) show(signals);
  }
  function schedule() {
    if (flushing) return;
    const wait = Math.max(moment, last + pause - performance.now());
    flushing = setTimeout(flush, wait);
  }
  const sameWay = (a, b) =>
    ["kind", "from", "to", "by"].every((name) => a?.[name] === b?.[name]);
  function begin({ id, kind, from, to, by = "agent", count = 1, resting }) {
    if (from === to) return false;
    // What Chat and its conversations tell each other is no news.
    if ([from, to].includes(chat) && [from, to].some(isAgent)) return false;
    const way = { kind, by, from: placeOf(from), to: placeOf(to) };
    const same =
      kind === "tell" && news.find(({ begins }) => sameWay(begins, way));
    if (same) same.begins.count += count;
    else
      news.push({ begins: { id, ...way, count, ...(resting && { resting }) } });
    if (kind !== "tell") open.set(id, { kind, by, from, to, placed: way });
    schedule();
    return true;
  }
  function end(id, kind) {
    if (!open.delete(id)) return;
    const ends = { id, kind };
    const one = news.find(({ begins }) => begins?.id === id);
    if (!one) news.push({ ends });
    else {
      one.ends = ends;
      // It is over before the World has heard of it. Several of these are one.
      const same = news.find(
        (n) =>
          n !== one &&
          n.ends?.kind === kind &&
          sameWay(n.begins, one.begins) &&
          one.begins.kind === "ask",
      );
      if (same) {
        same.begins.count += one.begins.count;
        news = news.filter((n) => n !== one);
      }
    }
    schedule();
  }

  function settle(message, kind) {
    const one = own.get(message);
    own.delete(message);
    if (one) end(one.id, kind);
  }
  // A lost report had a full queue in front of it, and `onWaits` comes whenever
  // somebody stops to wait. So whatever has ended is found here.
  function check() {
    checking = undefined;
    const now = performance.now();
    let again = false;
    for (const [message, one] of own) {
      if (host.awaits(message)) one.over = undefined;
      else {
        one.over ??= now;
        if (now - one.over >= late) settle(message, "lost");
        else again = true;
      }
    }
    if (again) checkSoon();
  }
  function checkSoon() {
    if (own.size && !checking) checking = setTimeout(check, late / 4);
  }

  const ready = host.watchRouting(
    ({ type, messageId, from, to, asks, settles, outcome }) => {
      if (type === "route.settled") return settle(messageId, endings[outcome]);
      const sender = partyOf(from, alias);
      const receiver = partyOf(to, alias);
      // The end of a question says what the answer to it is.
      if (!sender || !receiver || settles) return;
      const id = `here-${++serial}`;
      const kind = asks ? "ask" : "tell";
      if (!begin({ id, kind, from: sender, to: receiver }) || !asks) return;
      own.set(messageId, { id });
      // Reports come a little later, so its end may have gone by already.
      if (!host.awaits(messageId)) checkSoon();
    },
    {
      excludeOperations: quiet,
      onWaits: checkSoon,
    },
  );
  return {
    ready,
    /**
     * News of the server. Both ends are paths there. With `all` they are
     * everything that is open, so whatever else came from there is over.
     */
    reported({ messages, all }) {
      if (all) {
        const known = new Set(messages.map(({ id }) => id));
        for (const id of open.keys())
          if (!id.startsWith("here-") && !known.has(id)) end(id, "close");
      }
      for (const message of messages) {
        if (!message.from) end(message.id, message.kind);
        else if (!open.has(message.id)) begin(message);
      }
    },
    /** The place of an actor may have changed, and what is open goes along. */
    placed() {
      for (const [id, { from, to, placed, ...one }] of open) {
        const now = { from: placeOf(from), to: placeOf(to) };
        if (now.from === placed.from && now.to === placed.to) continue;
        const way = { ...one, ...now };
        open.set(id, { ...one, from, to, placed: way });
        const waiting = news.find(({ begins }) => begins?.id === id);
        if (waiting) Object.assign(waiting.begins, now);
        else news.push({ begins: { id, ...way, resting: true } });
        schedule();
      }
    },
  };
}
