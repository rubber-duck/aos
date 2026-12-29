import { localAccessPolicy } from "./access-policy.mjs";
import { accessStore } from "./access-store.mjs";
import { role } from "./areas.mjs";
import { incoming } from "./shell.mjs";

const operations = {
  "access.roles": incoming("List requestable roles in this browser session"),
  "access.request": incoming(
    "Ask the operator for a role for yourself. Only if you will share it, add delegable: true and say in sharing who gets it and why. That also works for a role you hold.",
  ),
  "access.status": incoming("Read the outcome of your request"),
};

// The controller owns the only administrative channel. The ordinary AOS
// mailbox has no decision, assignment or arbitrary policy operation.
export async function startAccess(host, port, invalidate, onRequests, link) {
  const address = `${host.namespace}/access`;
  const counts = { [host.namespace]: 0 };
  const versions = new Map();
  // What waits for a decision on each host, for the Shell's own list.
  const requested = new Map();
  // How the user decided here, by the address of the request.
  const decisions = new Map();
  let operate;
  const reading = new Set();
  function publishCount(scope, size, version) {
    if (versions.has(scope) && version <= versions.get(scope)) return;
    counts[scope] = size;
    versions.set(scope, version);
    const count = Object.values(counts).reduce((sum, n) => sum + n, 0);
    port.postMessage({ count, counts, changed: scope, version });
    if (size) void list(scope);
    else if (requested.delete(scope)) onRequests();
  }
  // The feed only counts. Read the requests themselves when there are any.
  async function list(scope) {
    if (!operate || reading.has(scope)) return;
    reading.add(scope);
    try {
      for (;;) {
        const { pending, version } = await snapshot(scope);
        if (version < versions.get(scope)) continue;
        if (pending.length) requested.set(scope, pending);
        else requested.delete(scope);
        break;
      }
    } catch (error) {
      // A change while reading brings another count, which starts over.
      console.info("Access requests changed while reading", error);
    } finally {
      reading.delete(scope);
    }
    onRequests();
  }
  const service = host.register(
    address,
    {
      actorType: "access-requests",
      description: "Self-service role requests for this browser session",
      messages: {
        ...operations,
        "access.changed": incoming(
          "Apply a change from the local authorization service",
        ),
      },
    },
    async (request) => {
      const { type, payload } = request.message;
      if (type === "access.changed") {
        if (request.from.id !== host.auth.actor.id)
          throw Error("Local authorization service required");
        publishCount(payload.host, payload.count, payload.version);
        await host.reply(service, request, "access.result", {});
        return;
      }
      const value = host.auth.access.receive(request.from, type, payload);
      await host.reply(service, request, "access.result", value);
    },
    false,
  );
  const requests = await role(
    host,
    "request-access",
    host.core({ op: "description", address }),
    Object.keys(operations),
  );
  const store = host.peers.get(link.alias)?.operator
    ? await accessStore(host, link.alias)
    : null;
  host.auth.access = localAccessPolicy(
    host,
    service.actor,
    requests,
    invalidate,
    (count, version) => publishCount(host.namespace, count, version),
    store,
  );

  host.auth.access.restore();
  // Only the private operator port below can originate these operations.
  // The public mailbox forwards self-service requests with their real sender.
  const authority = host.namespace + "/_auth";
  const delegation = await role(
    host,
    "delegate-access",
    host.core({ op: "description", address: authority }),
    ["auth.delegable-grants", "auth.delegate", "auth.revoke-delegation"],
  );
  const grant = await role(
    host,
    "access-operator",
    host.core({ op: "description", address: authority }),
    [
      "auth.hosts",
      "auth.access.subscribe",
      "auth.access.read",
      "auth.access.change",
    ],
  );
  await host.call(authority, "auth.roles.assign", {
    ...grant,
    subject: service.actor.id,
  });
  const { hosts } = await host.rpc(service, authority, "auth.hosts");
  operate = (scope, operation, args = {}) =>
    host.rpc(service, authority, "auth.access." + operation, {
      host: scope,
      args,
    });
  const peers = hosts.filter((scope) => scope !== host.namespace);
  if (peers.length) {
    const deliver = await role(
      host,
      "access-events",
      host.core({ op: "description", address: authority }),
      ["auth.access.changed"],
    );
    for (const scope of peers) {
      const subject = host.peers.get(scope).accessSource;
      await host.call(authority, "auth.roles.assign", { ...deliver, subject });
    }
    await link.follow(async () => {
      await store?.load();
      for (const scope of peers) {
        // A fresh attachment always returns the complete count and version.
        const { count, version } = await operate(scope, "subscribe");
        publishCount(scope, count, version);
      }
    });
  }

  async function snapshot(scope) {
    const state = await operate(scope, "read");
    let offset = 0;
    while (state.next !== undefined) {
      if (state.next <= offset) throw Error("Invalid access page");
      offset = state.next;
      const page = await operate(scope, "read", { offset });
      if (
        state.policyVersion !== page.policyVersion ||
        state.version !== page.version
      )
        throw Error("Policy changed while reading. Refresh the view.");
      for (const key of [
        "actors",
        "targets",
        "assignments",
        "issued",
        "roles",
        "pending",
        "history",
      ])
        state[key].push(...page[key]);
      if (page.unavailableRoles)
        state.unavailableRoles.push(...page.unavailableRoles);
      state.next = page.next;
    }
    publishCount(scope, state.pending.length, state.version);
    return { ...state, remote: scope !== host.namespace };
  }

  port.onmessage = async ({ data }) => {
    const { scope = host.namespace, ...command } = data;
    let error;
    // The request can be gone before the answer to this is here.
    const decided = `access:${scope}/${command.id}`;
    if (["approve", "deny"].includes(command.op))
      decisions.set(decided, { no: command.op === "deny" });
    try {
      if (!hosts.includes(scope)) throw Error("Unknown authorization host");
      if (command.op !== "read") await operate(scope, "change", command);
    } catch (cause) {
      decisions.delete(decided);
      error = cause.message;
    }
    try {
      port.postMessage({ scope, error, state: await snapshot(scope) });
    } catch (cause) {
      port.postMessage({ scope, error: error ?? cause.message });
    }
  };
  for (const scope of hosts) if (counts[scope]) void list(scope);
  return {
    address,
    requests,
    delegation,
    /** How the user decided about a request on this screen, if so. */
    decided(address) {
      const decision = decisions.get(address);
      decisions.delete(address);
      return decision;
    },
    /** Requests that wait for the user, in the words of this host's policy. */
    waiting: () =>
      [...requested].flatMap(([scope, items]) =>
        items.map(({ id, subject, permissions, sharing, requested }) => ({
          address: `access:${scope}/${id}`,
          scope,
          id,
          agent: subject.address,
          local: scope === host.namespace,
          created: requested,
          what: permissions.length === 1 ? permissions[0].title : undefined,
          size: permissions.length,
          sharing: !!sharing,
        })),
      ),
  };
}
