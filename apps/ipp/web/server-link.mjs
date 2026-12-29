import { connection, setConnection } from "./connection.mjs";

// The server signs a snapshot every two seconds and ends a request after 15.
// What was silent for that long does not come back by itself.
const silence = 15_000;
// The wait before the next try. It doubles, so that a server which is down for
// a night is not asked all the time, and ends where nobody has to wait for
// long once it is back.
const soonest = 500,
  latest = 30_000;

export const updated = "AOS was updated. Reload to go on with the new version.";

/** Why the link cannot come back, in words for the user. */
class Ended extends Error {}

/**
 * The link to the server. Everything on this host stays when it is lost. The
 * same controller connects again, so the server knows it, and each routine
 * passed to `follow` runs again to catch up. `ended` hears of a link that
 * cannot come back.
 */
export async function serverLink(host, server, ended) {
  const alias = "/server";
  const url = new URL("/aos", server);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = `?controller=${host.driver.actor.id}&auth=${host.auth.actor.id}`;
  const session = {};
  const routines = [];
  let peer,
    running = false,
    known,
    heard,
    deadline,
    // The question whether the server is there, and the wait before it.
    asking,
    waiting,
    wait;

  function hear() {
    heard = Date.now();
    clearTimeout(deadline);
    deadline = setTimeout(cut, silence);
  }
  /** Give up. A silent link can take long to notice that by itself. */
  function cut() {
    clearTimeout(deadline);
    asking?.abort();
    if (!peer) return;
    const { ws } = peer;
    ws.onmessage = null;
    ws.close();
    ws.onclose?.();
  }
  function closed() {
    peer = undefined;
    clearTimeout(deadline);
    // While it is lost, the try that opened this link fails and goes on.
    if (connection.current.state === "lost") return;
    if (!running) return ended("Disconnected from AOS");
    setConnection({ state: "lost", since: Date.now() });
    void recover();
  }
  async function open() {
    const opening = host.connect(url.href, alias);
    const link = host.peers.get(alias);
    const release = link.ws.onclose;
    link.ws.onclose = () => {
      link.ws.onclose = null;
      release();
      closed();
    };
    peer = link;
    await opening;
    link.onSnapshot = hear;
    hear();
    const { state } = await host.call(`${alias}/session`, "get-state");
    // Build IDs and actors are pinned for as long as the page is open.
    const { world, build, apps } = state;
    const version = JSON.stringify([link.instance, world, build, apps]);
    known ??= version;
    if (known !== version) throw new Ended(updated);
    link.operator = state.access === true;
    link.accessSource = state.accessSource;
    Object.assign(session, state);
  }
  async function retry() {
    asking = new AbortController();
    hear();
    // The server refuses a link without a reason. Any file says whether it is
    // there and whether this login still counts.
    const answer = await fetch(new URL("/connection.mjs", server), {
      cache: "no-store",
      signal: asking.signal,
    });
    await answer.arrayBuffer();
    asking = undefined;
    if (answer.status === 401)
      throw new Ended("Your login has ended. Sign in again.");
    if (!answer.ok) throw Error(`The server answered ${answer.status}`);
    hear();
    await open();
    for (const routine of routines) await routine();
    if (!peer) throw Error("The link was lost again");
  }
  async function recover() {
    wait = soonest;
    for (;;) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, wait);
        waiting = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      waiting = undefined;
      wait = Math.min(Math.max(soonest, 2 * wait), latest);
      try {
        await retry();
        return setConnection({ state: "connected" });
      } catch (error) {
        cut();
        if (error instanceof Ended) return ended(error.message);
        console.info("AOS cannot be reached yet:", String(error));
      }
    }
  }

  await open();
  return {
    alias,
    session,
    get lost() {
      return !peer;
    },
    /** From now on a lost link is opened again. Before, it ends the start. */
    keep() {
      running = true;
      if (!peer) ended("Disconnected from AOS");
    },
    /** Do this now, and again each time after the link was lost. */
    async follow(routine) {
      await routine();
      routines.push(routine);
    },
    /** Ask the session on the server. A refusal is worded for the user. */
    async call(type, payload) {
      if (!peer) throw Error("AOS is not connected. This was not sent.");
      const link = peer;
      try {
        return await host.call(`${alias}/session`, type, payload);
      } catch (error) {
        if (link === peer) throw error;
        throw Error("The connection was lost. This may not have arrived.");
      }
    },
    /** Somebody looks at this Shell, or the network is back. Try now. */
    wake() {
      if (connection.current.state === "lost") {
        wait = 0;
        waiting?.();
        // Asked over the old network, it may never get an answer.
        asking?.abort();
      } else if (peer && Date.now() - heard > silence) cut();
    },
  };
}
