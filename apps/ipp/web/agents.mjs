import { working } from "./agent-status.ts";
import { role } from "./areas.mjs";
import { incoming } from "./shell.mjs";

// What an agent does now. The server words the step it is on, and the window
// of the conversation says the same.
function stepOf({ step, stopping, writing }) {
  if (stopping) return "Stopping…";
  return step || (writing ? "Writes" : "Thinks");
}

/**
 * The state, in the colors of the floors, and a few words about it. The last
 * value tells that it failed and the user has seen that.
 */
function stateOf(row, ask) {
  if (ask) return ["attention", ask];
  if (working(row)) return ["busy", stepOf(row)];
  const { status, unseen } = row;
  // After a stop the user knows that messages wait. Anything else is news.
  if (row.held && status === "completed") return ["attention", "Messages wait"];
  if (status === "failed" || status === "unavailable")
    return [unseen ? "error" : undefined, "Failed", !unseen];
  if (status === "interrupted" || status === "unknown")
    return [unseen ? "error" : undefined, "Interrupted", !unseen];
  if (status === "conflict") return [undefined, "Read only"];
  if (status === "stopped") return [undefined, "Stopped by you"];
  if (!row.count) return [undefined, "Nothing asked yet"];
  return [unseen ? "done" : undefined, "Finished"];
}

const minute = 60_000;
function timeOf(row, now) {
  if (working(row)) {
    const minutes = Math.floor((now - row.updated) / minute);
    if (minutes < 1) return "now";
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
  }
  const at = row.ended ?? (row.count ? row.updated : undefined);
  if (!at) return "";
  const date = new Date(at);
  return date.toDateString() === new Date(now).toDateString()
    ? [date.getHours(), date.getMinutes()]
        .map((n) => String(n).padStart(2, "0"))
        .join(":")
    : date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/**
 * The list the Shell shows: each agent with the windows it opened. When it
 * opens, what works or wants something comes first, then the latest. `asks` has a few words for
 * each agent that waits for the user.
 */
export function agentList(rows, { windows, asks, current, labels, now }) {
  const agents = rows
    .map((row) => {
      const [tone, step, broken = false] = stateOf(row, asks.get(row.path));
      return {
        id: row.id,
        title: row.title,
        name: labels.get(row.provider) ?? row.provider,
        tone,
        broken,
        step,
        time: timeOf(row, now),
        updated: row.updated,
        current: row.path === current,
        windows: windows.filter((w) => w.agent === row.path),
        queued: row.queued ?? 0,
        held: row.held === true,
      };
    })
    .sort(
      (a, b) =>
        Number(!!b.tone) - Number(!!a.tone) ||
        b.updated - a.updated ||
        a.id.localeCompare(b.id),
    );
  const known = new Set(rows.map((row) => row.path));
  return {
    agents,
    windows: windows.filter((w) => !known.has(w.agent)),
    count: (tone) => agents.filter((a) => a.tone === tone).length,
  };
}

/**
 * Follows the agents of this login. The server sends every row once and then
 * the ones that change, so a new screen and an open one work the same way.
 * `onMessages` gets what the messages of these agents do on the server.
 */
export async function startAgents(host, link, repaint, onMessages) {
  const { alias, session } = link;
  const rows = new Map();
  const labels = new Map(
    (session.applications?.chat?.options?.agents ?? []).map((a) => [
      a.id,
      a.label,
    ]),
  );
  const source = session.eventSource;
  if (source) {
    const address = `${host.namespace}/agents`;
    const entry = host.register(
      address,
      {
        actorType: "agents",
        description: "Private updates to the list of agents on this screen",
        messages: {
          "agents.changed": incoming("Add, change or remove one agent"),
          "agents.messages": incoming("What their messages do"),
        },
      },
      async (request) => {
        if (
          request.from.id !== source ||
          request.from.address !== `${alias}/session`
        )
          throw Error("Unexpected source of agents");
        if (request.message.type === "agents.messages")
          return onMessages(request.message.payload);
        const { agent, gone } = request.message.payload;
        if (gone) rows.delete(gone);
        else rows.set(agent.id, agent);
        repaint();
      },
      false,
    );
    const record = host.core({ op: "description", address });
    const grant = await role(host, "agents", record, [
      "agents.changed",
      "agents.messages",
    ]);
    await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
      ...grant,
      subject: source,
    });
    await link.follow(() => {
      // It sends all of them again. One that is gone by now is not among them.
      rows.clear();
      return link.call("agents.open", { callbackId: entry.actor.id });
    });
  }
  const find = (path) => [...rows.values()].find((row) => row.path === path);
  let ticking, held;
  return {
    /** Whether this server runs agents at all. */
    available: !!source,
    find,
    /** An agent as the user knows it, or nothing. */
    nameOf(path) {
      const row = find(path);
      return (
        row && `${labels.get(row.provider) ?? row.provider} · ${row.title}`
      );
    },
    list(context) {
      const now = Date.now();
      // "2 min" has to move on while somebody looks at it.
      clearTimeout(ticking);
      const busy = [...rows.values()].filter(working);
      if (context.open && busy.length)
        ticking = setTimeout(
          repaint,
          Math.min(
            ...busy.map((r) => minute - ((now - r.updated) % minute) + 50),
          ),
        );
      const list = agentList([...rows.values()], { ...context, labels, now });
      // Nothing may move under the pointer while the list is open. What is new
      // goes to the end until it is opened again.
      const place = held ?? new Map();
      for (const { id } of list.agents)
        if (!place.has(id)) place.set(id, place.size);
      list.agents.sort((a, b) => place.get(a.id) - place.get(b.id));
      held = context.open ? place : undefined;
      return list;
    },
    /** The user has this agent in front and is there. */
    look(path) {
      const row = find(path);
      if (!row?.unseen || working(row)) return;
      row.unseen = false;
      link
        .call("agents.seen", { id: row.id, ended: row.ended })
        .catch((error) =>
          console.warn("Could not note that a result was seen", error),
        );
      repaint();
    },
  };
}
