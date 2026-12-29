// Host-only token acquisition. Actor workers never receive these credentials.
const MAX_FRAME = 131072;
function send(peer, frame, answer) {
  sendText(peer, JSON.stringify(frame), answer);
}
function sendText(peer, text, answer = false) {
  if (new TextEncoder().encode(text).length > MAX_FRAME)
    throw new Error("Token control frame exceeds bound");
  if (peer.ws.readyState !== WebSocket.OPEN)
    throw new Error("Peer disconnected");
  // The peer limits its unanswered frames, and so the answers to them. A burst
  // of answers must not end the link.
  if (!answer && peer.ws.bufferedAmount > 2 * MAX_FRAME)
    throw new Error("Peer control queue full");
  peer.ws.send(text);
}
const renewable = (error) => /token revoked|token expired/.test(error);
const pairOf = (envelope) => JSON.stringify([envelope.from.id, envelope.to]);
// The order rule of a link is in crates/aos-native/src/transport/lanes.rs. A
// refused credential also refuses what follows it from that sender to that
// target, until the sender comes back with one of the refused messages.
function held(peer, envelope) {
  const pair = pairOf(envelope);
  if (peer.refused.get(pair)?.has(envelope.id)) peer.refused.delete(pair);
  return peer.refused.has(pair);
}
async function accept(host, peer, { envelope, token }) {
  let error = null;
  if (held(peer, envelope))
    error = "PermissionDenied: token revoked for an earlier message";
  else
    try {
      await host.deliver(envelope, peer.alias, token);
    } catch (e) {
      error = e.message ?? String(e);
    }
  const retry = !!error && renewable(error);
  if (retry) {
    const pair = pairOf(envelope);
    if (!peer.refused.has(pair)) peer.refused.set(pair, new Set());
    peer.refused.get(pair).add(envelope.id);
  }
  return { error, retry };
}
export function attachTokens(host, peer, issuer) {
  host.core({ op: "tokens.trust", issuer });
  peer.issuer = issuer.id;
  peer.tokenCache = new Map();
  peer.tokenRequests = new Map();
  peer.refused = new Map();
  peer.accepting = new Map();
  const publish = () => {
    if (peer.ws.readyState !== WebSocket.OPEN) return;
    try {
      send(peer, {
        auth: "snapshot",
        snapshot: host.core({ op: "tokens.snapshot" }),
      });
    } catch (e) {
      host.errors.push(String(e));
      peer.ws.close();
    }
  };
  peer.tokenHeartbeat = setInterval(publish, 2000);
  publish();
}
export function detachTokens(peer) {
  clearInterval(peer.tokenHeartbeat);
  for (const p of peer.tokenRequests?.values() ?? [])
    p.reject(new Error("Token authority disconnected"));
  peer.tokenRequests?.clear();
}
export async function tokenFrame(host, peer, frame) {
  if (!peer.issuer) throw new Error("Token protocol was not negotiated");
  switch (frame.auth) {
    case "snapshot":
      host.core({
        op: "tokens.sync",
        issuer: peer.issuer,
        snapshot: frame.snapshot,
      });
      peer.onSnapshot?.();
      return;
    case "acquire": {
      held(peer, frame.envelope);
      let grants = [],
        error = null;
      try {
        grants = host.core({
          op: "tokens.acquire",
          envelope: frame.envelope,
          peer: peer.alias,
        });
      } catch (e) {
        error = e.message ?? String(e);
      }
      const reply = {
        auth: "granted",
        id: frame.id,
        grants,
        error,
        snapshot: host.core({ op: "tokens.snapshot" }),
      };
      if (new TextEncoder().encode(JSON.stringify(reply)).length > MAX_FRAME) {
        reply.grants = [];
        reply.error =
          "token fanout exceeds response bound; use a narrower pattern";
      }
      send(peer, reply, true);
      return;
    }
    case "granted":
    case "accepted": {
      if (frame.auth === "granted")
        host.core({
          op: "tokens.sync",
          issuer: peer.issuer,
          snapshot: frame.snapshot,
        });
      const key =
        frame.auth === "granted" ? frame.id : `${frame.id}|${frame.target}`;
      const waiting = peer.tokenRequests.get(key);
      if (waiting) {
        peer.tokenRequests.delete(key);
        waiting.resolve(frame);
      }
      return;
    }
    case "delivery": {
      // Several frames can arrive before the outcome of the first is known.
      const pair = pairOf(frame.envelope);
      const earlier = peer.accepting.get(pair);
      const accepted = earlier
        ? earlier.then(() => accept(host, peer, frame))
        : accept(host, peer, frame);
      peer.accepting.set(pair, accepted);
      const outcome = await accepted;
      if (peer.accepting.get(pair) === accepted) peer.accepting.delete(pair);
      const { id, to: target } = frame.envelope;
      send(peer, { auth: "accepted", id, target, ...outcome }, true);
      return;
    }
    default:
      throw new Error("Unknown token frame");
  }
}
// Compose only host-encoded JSON objects. User fields are never searched or
// substituted. The translated bytes can serve both acquisition and delivery.
function controlText(envelope, state) {
  let text;
  if (state) {
    const { message, ...header } = envelope;
    if (
      message.type !== "_observation" ||
      message.payload.signal !== "state" ||
      "record" in message.payload ||
      !envelope.to_id
    )
      throw new Error("Invalid state header");
    text =
      JSON.stringify(header).slice(0, -1) +
      ',"message":{"type":"_observation","payload":' +
      JSON.stringify(message.payload).slice(0, -1) +
      ',"record":' +
      state.text +
      "}}}";
  } else {
    text = JSON.stringify(envelope);
  }
  if (new TextEncoder().encode(text).length > 65536)
    throw new Error("Translated control message exceeds 64 KiB");
  return text;
}

// Messages of one sender leave for one target in order. One that waits for a
// grant holds those behind it. None waits for the receipt of another.
function enter(peer, { from, to }) {
  peer.lanes ??= { messages: [], waiting: [] };
  const { messages, waiting } = peer.lanes;
  const place = { sender: from.id, to, pattern: to.includes("*"), left: false };
  const before = (m) =>
    !m.left &&
    m.sender === place.sender &&
    (m.to === place.to || m.pattern || place.pattern);
  messages.push(place);
  const wake = () => {
    for (const resume of waiting.splice(0)) resume();
  };
  return {
    blocked: () => messages.slice(0, messages.indexOf(place)).some(before),
    change: () => new Promise((resume) => waiting.push(resume)),
    // A pattern keeps its place until all its recipients have the message.
    move(left) {
      place.left = left && !place.pattern;
      if (place.left) wake();
    },
    leave() {
      messages.splice(messages.indexOf(place), 1);
      wake();
    },
  };
}
export async function sendTokenMessage(host, peer, envelope, state) {
  if (!peer.issuer) throw new Error("Peer lacks token protocol");
  const place = enter(peer, envelope);
  try {
    await sendInTurn(host, peer, envelope, state, place);
  } finally {
    place.leave();
  }
}
async function sendInTurn(host, peer, envelope, state, place) {
  const key = JSON.stringify([
    envelope.from.id,
    envelope.to,
    envelope.to_id,
    envelope.message.type,
  ]);
  const exact = !envelope.to.includes("*") && !envelope.reply_to;
  const control = controlText(envelope, state);
  const exchange = async ({ envelope: target, ...fields }, key) => {
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error("Token exchange timeout; acceptance outcome unknown"),
            ),
          10000,
        );
        peer.tokenRequests.set(key, { resolve, reject });
        const text =
          target.to === envelope.to ? control : controlText(target, state);
        sendText(
          peer,
          JSON.stringify(fields).slice(0, -1) + ',"envelope":' + text + "}",
        );
      });
    } finally {
      clearTimeout(timer);
      peer.tokenRequests.delete(key);
    }
  };
  const validate = (g) =>
    host.core({
      op: "tokens.import",
      token: g.token,
      issuer: peer.issuer,
      subject: envelope.from.id,
      target: g.actor.id,
      reply: envelope.reply_to,
    });
  const acquire = async (e) => {
    const response = await exchange(
      { auth: "acquire", id: e.id, envelope: e },
      e.id,
    );
    if (response.error) throw new Error(response.error);
    return response.grants;
  };
  let grants = exact && peer.tokenCache.get(key);
  if (grants) {
    try {
      for (const g of grants) validate(g);
    } catch {
      grants = null;
    }
  }
  if (!grants) grants = await acquire(envelope);
  if (
    envelope.to_id &&
    !envelope.reply_to &&
    (grants.length !== 1 ||
      grants[0].actor.id !== envelope.to_id ||
      grants[0].actor.address !== envelope.to)
  )
    throw new Error("Invalid grant for ActorRef");
  for (let grant of grants) {
    const delivery = { ...envelope, to: grant.actor.address };
    // A provider launch registers multiple actors. Each policy revision
    // can stale a grant between acquisition, snapshot import and acceptance.
    for (let attempt = 0; ; attempt++) {
      let stale;
      while (place.blocked()) await place.change();
      try {
        validate(grant);
      } catch (error) {
        if (!renewable(String(error))) throw error;
        stale = String(error);
      }
      let response = { error: stale, retry: true };
      if (!stale) {
        const receipt = exchange(
          { auth: "delivery", token: grant.token, envelope: delivery },
          `${delivery.id}|${delivery.to}`,
        );
        place.move(true);
        response = await receipt;
      }
      if (!response.error) {
        if (exact) {
          if (peer.tokenCache.size >= 1024) peer.tokenCache.clear();
          peer.tokenCache.set(key, [grant]);
        }
        break;
      }
      if (!response.retry || attempt >= 4) throw new Error(response.error);
      // Only an explicit pre-acceptance credential rejection can be retried.
      place.move(false);
      peer.tokenCache.delete(key);
      if (attempt)
        await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt));
      const renewed = await acquire(delivery);
      if (
        renewed.length !== 1 ||
        renewed[0].actor.id !== grant.actor.id ||
        renewed[0].actor.address !== delivery.to
      )
        throw new Error("Recipient changed during token renewal");
      grant = renewed[0];
    }
  }
}
