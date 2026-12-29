import { startActor } from "./actor.mjs";
import { pipe, readStream, upload } from "./streams.mjs";
import {
  attachTokens,
  detachTokens,
  sendTokenMessage,
  tokenFrame,
} from "./token-link.mjs";

const definition = (description, directions = ["incoming"]) => ({
  directions,
  description,
  schema: { type: "object" },
});
const actorDescription = (actorType, messages) => ({
  actorType,
  description: actorType,
  messages: Object.fromEntries(
    messages.map((name) => [name, definition(name)]),
  ),
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

// What becomes of a message that was accepted, and of the question that it was.
const passages = ["route.accepted", "route.enqueued", "route.settled"];

// Only the core's authorized watch set can enable tracing. Compile its
// selectors when it changes, outside the per-message path. Sampling and
// per-recipient filtering still run in the core.
function routerInterest(entry, { traceFilters, watchCount }) {
  if (!traceFilters) return;
  entry.routerWatchCount = watchCount;
  const send = [
    "route.attempt",
    "route.rejected",
    "span.started",
    "span.ended",
  ];
  // Union of all matching interests. A wildcard watch excludes an operation
  // only if all other wildcard watches exclude it and none explicitly ask for it.
  function interested(types) {
    const allowed = new Set();
    let excluded;
    for (const { kinds, operations, excludeOperations } of traceFilters) {
      if (kinds.length && !types.some((type) => kinds.includes(type))) continue;
      const skip = new Set(excludeOperations);
      if (operations.length) {
        for (const op of operations) if (!skip.has(op)) allowed.add(op);
      } else if (excluded) {
        for (const op of excluded) if (!skip.has(op)) excluded.delete(op);
      } else {
        excluded = skip;
      }
    }
    if (!excluded) return allowed.size ? (op) => allowed.has(op) : undefined;
    for (const op of allowed) excluded.delete(op);
    return (op) => !excluded.has(op);
  }
  entry.traceRoute = { send: interested(send) };
  for (const type of [...send, ...passages]) {
    entry.traceRoute[type] = interested([type]);
  }
}

/** A real browser AOS host. The page is the host trust boundary, actor workers are isolated. */
export class BrowserHost {
  static async create({
    wasmModule,
    namespace = "/web",
    localRoots = [],
    bridge,
    storage = "aos",
    trustedActors = false,
    trustedPeers = false,
    packageHost,
    packageDelivery = false,
    createWorker,
  }) {
    const moduleUrl = new URL(
      wasmModule,
      globalThis.document?.baseURI ?? globalThis.location.href,
    );
    moduleUrl.searchParams.set("aos-instance", crypto.randomUUID());
    const init = (await import(moduleUrl.href)).default;
    const wasm = await init();
    const encoder = new TextEncoder(),
      decoder = new TextDecoder();
    const core = (request) => {
      const bytes = encoder.encode(
        JSON.stringify({ ...request, now: Math.floor(Date.now() / 1000) }),
      );
      const ptr = wasm.aos_alloc(bytes.length);
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      const result = wasm.aos_call(ptr, bytes.length),
        address = Number(result & 0xffffffffn),
        length = Number(result >> 32n);
      let response;
      try {
        response = JSON.parse(
          decoder.decode(new Uint8Array(wasm.memory.buffer, address, length)),
        );
      } finally {
        wasm.aos_free(address, length);
      }
      if (response.pressure) {
        for (const actor of response.pressure) {
          const entry = host.entries.get(actor.address);
          if (entry?.actor.id === actor.id) {
            entry.observed = true;
            host.scheduleObservations(entry);
          }
        }
        queueMicrotask(() => host.flushLifetimes());
      }
      if (response.error) throw new Error(response.error);
      return response.value;
    };
    const instance = `browser-${crypto.randomUUID()}`;
    core({
      op: "init",
      namespace,
      localRoots,
      instance,
      trustedPeers,
      seed: [...crypto.getRandomValues(new Uint8Array(32))],
    });
    const db = await new Promise((yes, no) => {
      const r = indexedDB.open(storage, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("state");
      r.onsuccess = () => yes(r.result);
      r.onerror = () => no(r.error);
    });
    const host = new BrowserHost(core, {
      namespace,
      instance,
      bridge,
      db,
      trustedActors,
      packageHost,
      packageDelivery,
      createWorker,
    });
    host.installServices();
    return host;
  }
  constructor(core, options) {
    // Local revocation and owner retirement must invalidate cached
    // contributions even when there is no UI input. Batch one mutation turn.
    let queued = false;
    this.core = (request) => {
      const result = core({
        ...request,
        mono: performance.now(),
        unix: Date.now(),
      });
      if (
        !queued &&
        (request.op === "remove" ||
          request.op === "continue-subject" ||
          (request.op === "auth" &&
            [
              "roles.assign",
              "roles.activate",
              "roles.migrate",
              "roles.invalidate",
              "roles.revoke",
              "delegate",
              "revoke-delegation",
              "resources.update",
              "guard",
            ].includes(request.operation)))
      ) {
        queued = true;
        queueMicrotask(() => {
          queued = false;
          this.policyChanged?.();
          this.refreshObservers();
          if (this.registry) this.flushLifetimes();
        });
      }
      return result;
    };
    Object.assign(this, options);
    this.entries = new Map();
    this.peers = new Map();
    this.pending = new Map();
    // The requests that somebody still waits for, by their ID, and to whom they
    // went. One leaves `pending` a moment earlier, when its answer arrives.
    this.asked = new Map();
    this.builds = new Map();
    this.serial = 0;
    this.errors = [];
    this.cancelWaiters = new Map();
  }
  routingEvent(e, type, fields = {}) {
    if (
      !this.router?.traceRoute?.[type]?.(e.message.type) ||
      e.message.type.startsWith("_") ||
      e.message.type === "otlp.export" ||
      (e.trace && !(e.trace.flags & 1))
    )
      return;
    this.core({
      op: "emit",
      actor: this.router.actor,
      signal: "traces",
      host: true,
      record: {
        type,
        operation: e.message.type,
        kind: e.message.type,
        from: e.from.address,
        to: e.to,
        requested: e.to,
        messageId: e.id,
        reply: !!e.reply_to,
        // Only what has a waiter here is known to expect an answer.
        asks: !e.reply_to && this.asked.has(e.id),
        trace: e.trace,
        ...e.trace,
        ...fields,
        time: Date.now(),
      },
    });
    this.scheduleObservations(this.router);
  }
  /**
   * Whether an answer to the message `id` can still come. It is over once the
   * sender has stopped waiting, or once the receiver on this host is gone or has
   * let go of the message without an answer.
   */
  awaits(id) {
    const to = this.asked.get(id);
    if (!to) return false;
    if ([...this.peers.keys()].some((alias) => to.startsWith(`${alias}/`)))
      return true;
    return !!this.entries.get(to)?.deliveries.has(id);
  }
  /**
   * Reports who sent to whom, which of it asks, and how a question has ended.
   * Records can get lost when there are too many at once. `onWaits` tells when to
   * look at `awaits` again for what is still open.
   */
  watchRouting(listener, { excludeOperations = [], onWaits } = {}) {
    this.onWaits = onWaits;
    const entry = this.register(
      this.namespace + "/_traffic",
      actorDescription("traffic", []),
      (event) => {
        const r = event.message.payload.record;
        if (event.message.type === "_observation" && passages.includes(r.type))
          listener(r);
      },
      true,
      true,
    );
    return this.rpc(entry, this.router.actor, "_observe.traces", {
      filter: {
        kinds: passages,
        excludeOperations,
      },
    }).catch((e) => {
      this.errors.push(String(e));
    });
  }
  installServices() {
    this.router = this.register(
      this.namespace + "/_router",
      actorDescription("router", []),
      () => {},
      true,
      true,
    );

    this.driver = this.register(
      `${this.namespace}/controller`,
      actorDescription("browser-controller", ["activity", "state-changed"]),
      () => {},
      true,
    );
    const operations = [
      "identity",
      "check",
      "roles",
      "types.define",
      "resources.register",
      "resources.update",
      "guard",
      "roles.publish",
      "roles.activate",
      "roles.migrate",
      "roles.preview-invalidation",
      "roles.invalidate",
      "roles.assign",
      "roles.revoke",
      "delegable-grants",
      "delegate",
      "revoke-delegation",
      "deliveries",
      "catalog",
      "tokens",
      "hosts",
      "access.subscribe",
      "access.changed",
      "access.count",
      "access.read",
      "access.change",
    ];
    this.auth = this.register(
      `${this.namespace}/_auth`,
      actorDescription(
        "authorization",
        operations.map((op) => `auth.${op}`),
      ),
      async (request) => {
        const type = request.message.type;
        if (type === "auth.access.changed") {
          await this.accessChanged(request);
          await this.reply(this.auth, request, "auth.result", {});
          return;
        }
        if (type === "auth.hosts" || type.startsWith("auth.access.")) {
          // Only a locally authorized caller can use this host's operator
          // delegation. Never relay an incoming peer's credentials.
          if (
            this.entries.get(request.from.address)?.actor.id !== request.from.id
          )
            throw Error("Local authorization caller required");
          const result =
            type === "auth.hosts"
              ? {
                  hosts: [
                    this.namespace,
                    ...[...this.peers.values()]
                      .filter((p) => p.operator)
                      .map((p) => p.alias),
                  ],
                }
              : await this.operatorAccess(request);
          await this.reply(this.auth, request, "auth.result", result);
          return;
        }
        let verified;
        if (type === "auth.delegate") {
          const { actor, local } = this.core({
            op: "delegation-target",
            subject: request.from.id,
            args: request.message.payload,
          });
          this.auth.access?.checkRecipient(
            request.message.payload.binding,
            actor,
          );
          if (!local) {
            const registry = "/" + actor.address.split("/")[1] + "/_registry";
            const record = await this.rpc(
              this.auth,
              registry,
              "registry.describe",
              { address: actor.address },
              request,
            );
            verified = record.actor;
          }
        }
        const result = this.core({
          op: "auth",
          verified,
          caller: request.from,
          key: `${this.auth.actor.id}:${request.id}`,
          accepted: true,
          operation: request.message.type.slice(5),
          args: request.message.payload,
        });
        await this.flushCancellations();
        await this.reply(this.auth, request, "auth.result", result);
      },
      true,
      true,
    );
    this.registry = this.register(
      `${this.namespace}/_registry`,
      {
        actorType: "registry",
        description: "Registration discovery and lifetime subscriptions",
        messages: {
          "registry.list": definition("Visible local registrations"),
          "registry.describe": definition("Describe a local registration"),
          ...this.core({ op: "lifetime.definitions" }),
        },
      },
      async (request) => {
        const remote = !this.entries.has(request.from.address);
        const visible = (address) =>
          !remote || address.startsWith(this.namespace + "/");
        const { type, payload } = request.message;
        if (
          type === "registry.lifetime.get" ||
          type === "registry.lifetime.subscribe" ||
          type === "registry.lifetime.unsubscribe"
        ) {
          const result = this.core({
            op: "lifetime.request",
            message: request,
          });
          if (type === "registry.lifetime.unsubscribe" && payload.all === true)
            return;
          await this.reply(
            this.registry,
            request,
            type !== "registry.lifetime.unsubscribe"
              ? "registry.lifetime.snapshot"
              : "registry.lifetime.released",
            result,
          );
        } else if (request.message.type === "registry.list") {
          const actors = this.core({ op: "records" })
            .filter((r) => {
              if (!visible(r.actor.address)) return false;
              try {
                this.core({
                  op: "check",
                  subject: request.from.id,
                  action: "discover",
                  target: r.actor.id,
                });
                return true;
              } catch {
                return false;
              }
            })
            .map((r) => r.actor);
          await this.reply(this.registry, request, "registry.actors", {
            actors,
          });
        } else {
          if (!visible(request.message.payload.address))
            throw Error("unknown actor");
          const record = this.core({
            op: "description",
            address: request.message.payload.address,
          });
          this.core({
            op: "check",
            subject: request.from.id,
            action: "describe",
            target: record.actor.id,
          });
          await this.reply(
            this.registry,
            request,
            "registry.description",
            record,
          );
        }
      },
      true,
      true,
    );
    this.packages = this.register(
      `${this.namespace}/_packages`,
      actorDescription("packages", [
        "packages.list",
        "packages.build",
        "packages.publish",
        "packages.spawn",
        ...(this.packageDelivery ? ["packages.install"] : []),
      ]),
      async (request) => {
        const p = request.message.payload;
        let result;
        if (request.message.type === "packages.install") {
          if (!this.packages.install)
            throw Error("Package delivery unavailable");
          result = await this.packages.install(request);
        } else if (request.message.type === "packages.spawn") {
          this.core({
            op: "host-action",
            subject: request.from.id,
            action: "actor.spawn",
          });
          const built = await this.getBuild(p.name, p.version, p.export);
          const actor = await this.spawn(p.address, built, p.options ?? {}, {
            trusted: p.authority === "scoped" ? false : this.trustedActors,
            grants: p.grants ?? [],
          });
          result = { address: actor.actor.address, build: built.id };
        } else if (request.message.type === "packages.build") {
          const built = await this.getBuild(p.name, p.version, p.export);
          result = { build: built.id, graph: built.graph };
        } else
          result = await this.rpc(
            this.entries.get(request.from.address) ?? this.packages,
            `${this.packageHost}/_packages`,
            request.message.type,
            p,
          );
        await this.reply(this.packages, request, "packages.result", result);
      },
      true,
      true,
    );
  }
  async accessChanged(request) {
    const peer = [...this.peers.values()].find(
      (p) =>
        p.operator &&
        request.from.address === p.alias + "/_auth" &&
        request.from.id === p.accessSource,
    );
    if (!peer) throw Error("Unknown access authority");
    const subscriber = peer.accessSubscriber;
    const valid = () => {
      if (
        !subscriber ||
        this.entries.get(subscriber.address)?.actor.id !== subscriber.id
      )
        return false;
      try {
        this.core({
          op: "check",
          subject: subscriber.id,
          action: "auth.access.subscribe",
          target: this.auth.actor.id,
        });
        return true;
      } catch {
        return false;
      }
    };
    if (!valid()) return;
    const result = await this.rpc(
      this.auth,
      request.from,
      "auth.access.count",
      {},
      request,
    );
    if (valid())
      await this.rpc(
        this.auth,
        subscriber,
        "access.changed",
        { host: peer.alias, ...result },
        request,
      );
  }
  async operatorAccess(request) {
    const { host, args = {} } = request.message.payload;
    const type = request.message.type;
    const operation = type.slice("auth.access.".length);
    if (!["subscribe", "count", "read", "change"].includes(operation))
      throw Error("Unknown access operation");
    if (host === this.namespace && this.auth.access)
      return this.auth.access.operator(operation, args, request.from);
    const peer = this.peers.get(host);
    if (!peer?.operator) throw Error("Unavailable authorization host");
    const call = () =>
      this.rpc(
        this.auth,
        { address: host + "/_auth", id: peer.accessSource },
        type,
        args,
        request,
      );
    if (operation === "subscribe") {
      // Bind before sending. A concurrent change can overtake the response.
      const previous = peer.accessSubscriber;
      peer.accessSubscriber = request.from;
      try {
        return await call();
      } catch (error) {
        if (peer.accessSubscriber === request.from)
          peer.accessSubscriber = previous;
        throw error;
      }
    }
    const result = await call();
    if (operation === "read") {
      // Only rewrite host-owned address fields. Statements and actor IDs
      // must survive crossing the mount verbatim.
      const translate = (address) => {
        if (!address.startsWith(peer.namespace + "/"))
          throw Error("Unexpected operator target outside the peer");
        return host + address.slice(peer.namespace.length);
      };
      for (const actor of [...result.actors, ...result.targets])
        actor.address = translate(actor.address);
      for (const record of result.issued) {
        record.subject.address = translate(record.subject.address);
        record.target = translate(record.target);
      }
      for (const row of [...result.pending, ...result.history]) {
        row.subject.address = translate(row.subject.address);
        row.target = translate(row.target);
      }
    }
    return result;
  }
  register(
    address,
    description,
    handler,
    trusted = this.trustedActors,
    system = false,
  ) {
    const actor = this.core({
      op: "register",
      address,
      description,
      trusted,
      system,
    });
    const entry = {
      actor,
      handler,
      state: {},
      revision: 0,
      deliveries: new Map(),
      queue: Promise.resolve(),
      observed: false,
    };
    this.entries.set(address, entry);
    return entry;
  }
  flushLifetimes() {
    for (const [observer, payload] of this.core({ op: "lifetime.changes" })) {
      // Exact, separately authorized sends. A lost callback is recoverable
      // by requesting a fresh snapshot of this same registration.
      void this.route(
        this.envelope(
          this.registry,
          observer,
          "registry.lifetime.changed",
          payload,
        ),
      ).catch((error) => {
        if (error.message === "ActorGone")
          this.core({
            op: "lifetime.release",
            observer,
            subscription: payload.subscription,
          });
        else this.errors.push(String(error));
      });
    }
  }
  async connect(endpoint, preferred = "/native") {
    const alias = this.core({ op: "alias", preferred });
    const ws = new WebSocket(endpoint);
    const greeted = deferred();
    // It can fail before anyone waits for it. The caller hears of that too.
    greeted.promise.catch(() => {});
    const peer = { alias, ws, endpoint };
    this.peers.set(alias, peer);
    const timer = setTimeout(
      () => greeted.reject(new Error("Host handshake timeout")),
      10000,
    );
    ws.onmessage = ({ data }) => {
      try {
        if (
          typeof data !== "string" ||
          new TextEncoder().encode(data).length > 131072
        )
          throw new Error("Invalid control frame size");
        const value = JSON.parse(data);
        if (value.channel) {
          if (value.channel !== "control" || value.version !== "aos/0.4")
            throw new Error("Unsupported host handshake");
          Object.assign(peer, {
            namespace: value.namespace,
            instance: value.instance,
            remote_alias: value.mount_alias,
          });
          if (!value.auth) throw new Error("Peer lacks token protocol");
          peer.hello = value;
          ws.send(
            JSON.stringify({
              auth: "proof",
              proof: this.core({
                op: "tokens.proof",
                local: peer.localHello,
                remote: peer.hello,
              }),
            }),
          );
        } else if (value.auth === "proof") {
          this.core({
            op: "tokens.verify-peer",
            proof: value.proof,
            local: peer.localHello,
            remote: peer.hello,
          });
          this.core({
            op: "mount",
            alias,
            namespace: peer.namespace,
            instance: peer.instance,
            remote_alias: peer.remote_alias,
          });
          attachTokens(this, peer, peer.hello.auth);
          ws.send(JSON.stringify({ auth: "ready" }));
        } else if (value.auth === "ready") {
          if (!peer.issuer) throw new Error("Peer ready before authentication");
          greeted.resolve(alias);
        } else if (value.auth) {
          void tokenFrame(this, peer, value).catch((error) => {
            this.errors.push(String(error));
            ws.close();
          });
        } else {
          void Promise.reject(
            new Error("Unsigned peer delivery rejected"),
          ).catch((error) => this.errors.push(String(error)));
        }
      } catch (error) {
        greeted.reject(error);
        this.errors.push(String(error));
        ws.close();
      }
    };
    ws.onclose = () => {
      detachTokens(peer);
      this.core({ op: "unmount", alias, issuer: peer.issuer });
      this.peers.delete(alias);
      for (const entry of this.entries.values())
        entry.lifetimePeers?.delete(peer);
      this.forgetObservers((actor) => actor.address.startsWith(alias + "/"));
      greeted.reject(new Error("Peer disconnected"));
      for (const [id, p] of this.pending)
        if (p.to.startsWith(`${alias}/`)) {
          this.pending.delete(id);
          p.reject(new Error("Peer disconnected; outcome unknown"));
        }
    };
    ws.onerror = () => greeted.reject(new Error("Host connection failed"));
    try {
      await new Promise((yes, no) => {
        ws.onopen = yes;
        ws.addEventListener("error", no, { once: true });
      });
      peer.localHello = {
        channel: "control",
        version: "aos/0.4",
        namespace: this.namespace,
        instance: this.instance,
        mount_alias: alias,
        auth: this.core({ op: "tokens.issuer" }),
        nonce: crypto.randomUUID(),
      };
      ws.send(JSON.stringify(peer.localHello));
      return await greeted.promise;
    } finally {
      clearTimeout(timer);
    }
  }
  envelope(entry, to, type, payload, cause, reply = false) {
    const pinned = typeof to !== "string";
    if (
      pinned &&
      (!to ||
        typeof to.address !== "string" ||
        typeof to.id !== "string" ||
        !to.id)
    )
      throw new Error("Expected address or ActorRef");
    const id = `${this.instance}:m${++this.serial}`;
    return {
      id,
      trace: this.core({
        op: "trace.send",
        id,
        kind: type,
        source: entry.actor.id,
        sender: cause?.from?.id,
        message: cause?.id,
        trace: cause?.trace,
      }),
      from: entry.actor,
      to: pinned ? to.address : to,
      ...(pinned && { to_id: to.id }),
      correlation: cause?.correlation ?? id,
      causation: cause?.id ?? null,
      reply_to: reply ? cause.id : null,
      message: { type, payload },
    };
  }
  async route(envelope, state) {
    // An opaque state record can stay out of per-peer WASM translation.
    const extra = state ? ',"record":'.length + state.bytes : 0;
    if (
      new TextEncoder().encode(JSON.stringify(envelope)).length + extra >
      65536
    )
      throw new Error("Control message exceeds 64 KiB");
    this.core({ op: "source", from: envelope.from });
    if (
      !this.router?.traceRoute?.send?.(envelope.message.type) ||
      envelope.message.type.startsWith("_") ||
      envelope.message.type === "otlp.export" ||
      (envelope.trace && !(envelope.trace.flags & 1))
    )
      return this.enqueueSelected(envelope, state);
    this.routingEvent(envelope, "route.attempt");
    const start = performance.now();
    const fields = {
      name: "send",
      startTime: Date.now(),
      sender: envelope.from,
      correlation: envelope.correlation,
      causation: envelope.causation,
      replyTo: envelope.reply_to,
    };
    this.routingEvent(envelope, "span.started", fields);
    let outcome = "enqueued";
    try {
      return await this.enqueueSelected(envelope, state);
    } catch (e) {
      outcome = "failed";
      this.routingEvent(envelope, "route.rejected");
      throw e;
    } finally {
      this.routingEvent(envelope, "span.ended", {
        ...fields,
        durationMs: performance.now() - start,
        outcome,
      });
    }
  }
  async enqueueSelected(envelope, state) {
    const type = envelope.message.type;
    const watch =
      type.startsWith("_observe.") ||
      type === "_unobserve" ||
      type === "shell.follow";
    // A concrete local destination already has a queue. Rust still validates
    // both endpoints in accept or reply-validate. Select watch targets before
    // recording an outbound interest, even when they look local.
    const local = this.entries.get(envelope.to);
    if (
      !watch &&
      !state &&
      local &&
      (envelope.to_id === undefined || envelope.to_id === local.actor.id)
    ) {
      if (!this.settleReply(envelope)) return this.deliverTo(local, envelope);
      return;
    }
    const selection = this.core({
      op: "select",
      address: envelope.to,
      to_id: envelope.to_id,
    });
    if (watch) this.core({ op: "watch.sent", envelope });
    if (selection.remote) {
      if (
        !envelope.reply_to &&
        !["_observation", "_ready", "_unobserve"].includes(type)
      )
        this.core({
          op: "host-action",
          subject: envelope.from.id,
          action: "peer.send",
        });
      const peer = this.peers.get(selection.remote);
      if (!peer || peer.ws.readyState !== WebSocket.OPEN)
        throw new Error("Peer disconnected");
      if (peer.ws.bufferedAmount > 131072)
        throw new Error("Peer control queue full");
      if (
        envelope.message.type === "registry.lifetime.subscribe" &&
        envelope.to === peer.alias + "/_registry"
      ) {
        const observer = this.entries.get(envelope.from.address);
        observer.lifetimePeers ??= new Set();
        observer.lifetimePeers.add(peer);
      }
      await sendTokenMessage(
        this,
        peer,
        this.core({ op: "encode", alias: peer.alias, envelope }),
        state,
      );
      this.routingEvent(envelope, "route.enqueued");
      return;
    }
    if (state) throw new Error("ActorGone");
    for (const actor of selection.local)
      await this.deliver({ ...envelope, to: actor.address });
  }
  async deliver(envelope, peer, token) {
    if (token && envelope.to.includes("*"))
      throw new Error("Token delivery requires one recipient");
    this.core({ op: "source", from: envelope.from, peer });
    if (peer && !envelope.to.startsWith(`${this.namespace}/`))
      throw new Error("Peer forwarding is not allowed");
    if (this.settleReply(envelope, peer, token)) return;
    const selection = this.core({
      op: "select",
      address: envelope.to,
      to_id: envelope.to_id,
    });
    if (selection.remote) throw new Error("Peer forwarding is not allowed");
    for (const actor of selection.local)
      await this.deliverTo(
        this.entries.get(actor.address),
        { ...envelope, to: actor.address },
        peer,
        token,
      );
  }
  settleReply(envelope, peer, token) {
    const pending = this.pending.get(envelope.reply_to);
    if (pending) {
      this.core({ op: "reply-validate", envelope, peer, token });
      this.pending.delete(envelope.reply_to);
      const { type, payload } = envelope.message;
      // One that was cancelled, or whose actor crashed, may have had an effect.
      if (type !== "error") pending.outcome = "answered";
      else if (
        payload.origin !== "host" ||
        !["delivery-cancelled", "crashed"].includes(payload.code)
      )
        pending.outcome = "failed";
      if (!pending.fullReply && envelope.message.type === "error")
        pending.reject(new Error(envelope.message.payload.message));
      else pending.resolve(envelope);
      this.routingEvent(envelope, "route.accepted", { settles: true });
      return true;
    }
    return false;
  }
  async deliverTo(entry, e, peer, token) {
    try {
      const result = this.core({
        op: "accept",
        envelope: e,
        peer,
        token,
        router: entry === this.router || undefined,
      });
      if (result.control || result.ready) {
        if (entry === this.router) routerInterest(entry, result);
        entry.observed = true;
        if (result.control)
          await this.reply(entry, e, result.control, result.payload);
        this.scheduleObservations(entry);
        return;
      }
      this.queueAccepted(entry, e);
    } catch (error) {
      this.routingEvent(e, "route.rejected");
      // A one-way fanout can produce replies with no waiter. A rejected
      // local reply must not abort delivery to the remaining recipients.
      if (token || (e.to_id && !e.reply_to)) throw error;
      if (!e.reply_to)
        await this.reply(entry, e, "error", {
          code: "rejected",
          message: String(error),
          origin: "host",
        });
    }
  }
  queueAccepted(entry, e) {
    this.scheduleObservations(entry);
    entry.deliveries.set(e.id, e);
    this.routingEvent(e, "route.accepted");
    // Recipient verification may await a peer. Keep local revocations
    // responsive and recheck the selected parent when the lookup returns.
    const independent =
      entry === this.auth && e.message.type === "auth.delegate";
    const handling = (independent ? Promise.resolve() : entry.queue)
      .then(async () => {
        let workerDelivery = false;
        try {
          if (
            !entry.worker ||
            ["get-state", "health"].includes(e.message.type)
          ) {
            this.core({ op: "begin", key: `${entry.actor.id}:${e.id}` });
            this.scheduleObservations(entry);
          }
          if (e.message.type === "get-state")
            await this.reply(entry, e, "state", {
              revision: entry.revision,
              state: entry.state,
            });
          else if (e.message.type === "health")
            await this.reply(entry, e, "healthy", {
              status: "ok",
              detail: "Browser worker host",
            });
          else {
            workerDelivery = !!entry.worker;
            await entry.handler(e);
          }
        } catch (error) {
          if (!String(error).includes("DeliveryCancelled")) {
            this.core({ op: "failure", key: `${entry.actor.id}:${e.id}` });
            await this.reply(entry, e, "error", {
              code: "browser-handler",
              message: String(error),
              origin: "host",
            });
          }
          workerDelivery = false;
        } finally {
          if (!workerDelivery) this.complete(entry, e.id);
        }
      })
      .catch((error) => this.errors.push(String(error)));
    if (!independent) entry.queue = handling;
  }
  complete(entry, id, operation = "complete") {
    if (this.core({ op: operation, key: `${entry.actor.id}:${id}` }))
      entry.deliveries.delete(id);
    if (this.asked.has(id)) this.onWaits?.();
    this.scheduleObservations(entry);
  }
  async flushCancellations() {
    for (const event of this.core({ op: "take-cancellations" })) {
      const e = event.envelope,
        entry = this.entries.get(e.to);
      if (entry && event.queued) entry.deliveries.delete(e.id);
      for (const wake of this.cancelWaiters.get(event.key) ?? []) wake();
      this.cancelWaiters.delete(event.key);
      if (!e.reply_to)
        await this.reply(this.registry, e, "error", {
          code: "delivery-cancelled",
          origin: "host",
          message:
            "DeliveryCancelled: work removed or cancellation requested; prior effects may have occurred",
        });
    }
  }
  reply(entry, request, type, payload) {
    if (request.message.type === "_observation") return Promise.resolve();
    if (entry.deliveries.has(request.id))
      this.core({ op: "reply.sent", key: `${entry.actor.id}:${request.id}` });
    if (
      request.message.type === "health" &&
      type === "healthy" &&
      this.core({
        op: "lifetime.report",
        actor: entry.actor,
        status: payload.status,
      })
    )
      this.flushLifetimes();
    return this.route(
      this.envelope(entry, request.from, type, payload, request, true),
    );
  }
  async rpc(
    entry,
    to,
    type,
    payload = {},
    cause,
    timeoutMs = 30000,
    signal,
    fullReply = false,
  ) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86410000)
      throw Error("Invalid call deadline");
    const e = this.envelope(entry, to, type, payload, cause),
      waiting = deferred();
    // The peer can go while the message is still on its way out. The caller
    // hears of it below, so until then nobody has missed it.
    waiting.promise.catch(() => {});
    const timer = setTimeout(() => {
      this.pending.delete(e.id);
      waiting.reject(new Error(`Request timed out: ${type}; outcome unknown`));
    }, timeoutMs);
    const pending = {
      ...waiting,
      to: e.to,
      from: entry.actor.address,
      fullReply,
      // Until an answer says otherwise.
      outcome: "unknown",
    };
    this.pending.set(e.id, pending);
    this.asked.set(e.id, e.to);
    let accepted = false;
    const abort = () => waiting.reject(signal.reason);
    try {
      this.core({
        op: "wait",
        id: e.id,
        source: entry.actor,
        to: e.to,
        to_id: e.to_id,
      });
      await this.route(e);
      accepted = true;
      signal?.throwIfAborted();
      signal?.addEventListener("abort", abort, { once: true });
      const reply = await waiting.promise;
      return fullReply
        ? {
            from: reply.from,
            type: reply.message.type,
            payload: reply.message.payload,
          }
        : reply.message.payload;
    } finally {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      this.pending.delete(e.id);
      this.asked.delete(e.id);
      this.core({ op: "unwait", id: e.id });
      if (accepted) {
        const { outcome } = pending;
        this.routingEvent(e, "route.settled", { asks: true, outcome });
        this.onWaits?.();
      }
    }
  }
  call(to, type, payload = {}) {
    return this.rpc(this.driver, to, type, payload);
  }
  channelCall(entry, cause) {
    const call = (to, type, payload) =>
      this.rpc(entry, to, type, payload, cause);
    call.nativeName = (name) => {
      const alias = `/${name.split("/")[1]}`,
        peer = this.peers.get(alias);
      if (!peer) throw new Error("No native stream host mounted");
      return peer.namespace + name.slice(alias.length);
    };
    return call;
  }
  async getBuild(name, version, exportName = ".") {
    if (!this.packageHost)
      throw new Error("Configure a package host before loading actors");
    const result = await this.call(
      `${this.packageHost}/_packages`,
      "packages.build",
      { name, version, export: exportName, platform: "browser" },
    );
    if (this.builds.has(result.build)) return this.builds.get(result.build);
    const artifact = await this.call(
      `${this.packageHost}/_packages`,
      "packages.artifact",
      { build: result.build },
    );
    const build = JSON.parse(
      new TextDecoder().decode(
        await readStream(this.channelCall(this.driver), artifact.stream.name),
      ),
    );
    if (build.id !== result.build || build.platform !== "browser")
      throw new Error("Invalid browser package artifact");
    this.builds.set(build.id, build);
    return build;
  }
  async stateRecord(key, save) {
    return new Promise((yes, no) => {
      const tx = this.db.transaction("state", save ? "readwrite" : "readonly"),
        store = tx.objectStore("state"),
        request = store.get(key);
      let record;
      request.onsuccess = () => {
        record = request.result ?? { version: 0, value: null };
        if (save) {
          if (record.version !== save.expectedVersion) {
            tx.abort();
            return;
          }
          record = { version: record.version + 1, value: save.value };
          store.put(record, key);
        }
      };
      tx.oncomplete = () => yes(record);
      tx.onabort = tx.onerror = () =>
        no(tx.error ?? new Error("State version conflict"));
    });
  }
  async spawn(address, build, options = {}, authority = {}) {
    if (typeof build === "string") build = this.builds.get(build);
    if (build?.platform !== "browser")
      throw new Error("A pinned browser build is required");
    let entry;
    try {
      const worker = await startActor({
        bridge: this.bridge,
        createWorker: authority.createWorker ?? this.createWorker,
        build,
        address,
        options: { ...options, platform: "browser" },
        metadata: (meta) => {
          entry = this.register(
            address,
            meta.description,
            (request) => entry.worker.send(request),
            authority.trusted ?? this.trustedActors,
          );
          if (authority.previous)
            this.core({
              op: "continue-subject",
              previous: authority.previous,
              next: entry.actor.id,
            });
          for (const grant of authority.grants ?? []) {
            if (!Number.isSafeInteger(grant.expectedRevision))
              throw Error("Launch grant requires expectedRevision");
            this.core({
              op: "auth",
              caller: this.driver.actor,
              operation: "roles.assign",
              args: { ...grant, subject: entry.actor.id },
            });
          }
          entry.state = meta.state;
          entry.build = build;
          entry.managedState = authority.managedState;
          entry.options = options;
        },
        dispatch: (operation) => this.dispatch(entry, operation),
        crashed: (error) => this.crashed(entry, error),
      });
      entry.worker = worker;
      return entry;
    } catch (error) {
      if (entry) this.remove(entry);
      throw error;
    }
  }
  /** An actor ended by itself. It keeps its address until somebody stops it. */
  crashed(entry, error) {
    entry.failure = error;
    this.errors.push(`${entry.actor.address} crashed: ${error}`);
    // Whoever waits for its answer would wait in vain.
    for (const request of entry.deliveries.values())
      if (!request.reply_to)
        void this.reply(entry, request, "error", {
          code: "crashed",
          message: "The actor has crashed; outcome unknown",
          origin: "host",
        }).catch(() => {});
    // And nobody waits for the answers to its own questions any longer.
    for (const wait of entry.waits ?? []) wait.abort();
    this.actorCrashed?.(entry);
  }
  forgetObservers(matches) {
    this.refreshObservers();
    for (const peer of this.peers.values())
      if (peer.accessSubscriber && matches(peer.accessSubscriber))
        peer.accessSubscriber = undefined;
  }
  refreshObservers() {
    for (const entry of this.entries.values()) this.scheduleObservations(entry);
  }
  scheduleObservations(entry) {
    if (!entry.observed || entry.flushScheduled) return;
    entry.flushScheduled = true;
    queueMicrotask(() => {
      entry.flushScheduled = false;
      if (this.entries.get(entry.actor.address) !== entry) return;
      const result = this.core({
        op: "drain",
        actor: entry.actor,
        routerWatchCount: entry.routerWatchCount,
      });
      if (entry === this.router) routerInterest(entry, result);
      const { batch, records, screen, ready, active } = result;
      entry.observed = active;
      entry.onFollow?.(screen);
      for (const [watch, target] of Object.entries(ready ?? {}))
        void this.route(
          this.envelope(entry, target, "_ready", { watch }),
        ).catch(() => {});
      if (result.retry) this.scheduleObservations(entry);
      const encoded = [];
      for (const { local, observer, payload, record: index } of batch) {
        const record = records[index];
        if (local) {
          const recipient = this.entries.get(local.to);
          if (recipient?.actor.id !== local.to_id) continue;
          // Admission is complete. Keep one record across the WASM boundary,
          // then isolate the mutable JS copies handed to individual handlers.
          local.message.payload.record = structuredClone(record);
          this.queueAccepted(recipient, local);
          continue;
        }
        let state;
        if (payload.signal === "state") {
          if (!encoded[index]) {
            const text = JSON.stringify(record);
            encoded[index] = {
              text,
              bytes: new TextEncoder().encode(text).length,
            };
          }
          state = encoded[index];
        } else {
          // Host traces and activity may need per-peer address translation.
          payload.record = structuredClone(record);
        }
        const event = this.envelope(entry, observer, "_observation", payload);
        event.causation = record.causation ?? null;
        event.correlation = record.correlation ?? event.id;
        void this.route(event, state).catch((error) => {
          if (this.entries.get(entry.actor.address) !== entry) return;
          const gone = /ActorGone|observation ended/.test(String(error));
          this.core({
            op: "loss",
            actor: entry.actor,
            signal: payload.signal,
            watch: payload.watch,
            gone,
          });
          if (
            gone ||
            (payload.signal === "state" &&
              record.type !== "state.resync" &&
              !/full/i.test(String(error)))
          )
            this.scheduleObservations(entry);
        });
      }
    });
  }
  async publish(entry, signal, type, payload, cause) {
    if (!entry.observed) return;
    this.core({
      op: "emit",
      actor: entry.actor,
      signal,
      record: {
        type,
        payload,
        correlation: cause?.correlation,
        causation: cause?.id,
      },
    });
    this.scheduleObservations(entry);
  }
  async view(entry, state, cause) {
    const previous = entry.state;
    const set = {},
      remove = [];
    for (const [key, value] of Object.entries(state))
      if (JSON.stringify(value) !== JSON.stringify(previous[key]))
        set[key] = value;
    for (const key of Object.keys(previous))
      if (!(key in state)) remove.push(key);
    entry.state = structuredClone(state);
    if (Object.keys(set).length || remove.length) {
      const baseRevision = entry.revision++;
      await this.publish(
        entry,
        "state",
        "state-changed",
        { baseRevision, revision: entry.revision, set, remove },
        cause,
      );
    }
  }
  async dispatch(entry, operation) {
    // A parked read or an explicitly extended call can outlive a worker.
    // Cancel its transport wait as well as rejecting the JS operation.
    if (
      (operation.op === "pipe" && operation.args?.operation === "read-wait") ||
      (operation.op === "call" && operation.args?.timeoutMs !== undefined)
    ) {
      const controller = new AbortController();
      entry.waits ??= new Set();
      entry.waits.add(controller);
      try {
        return await this.dispatchOperation(
          entry,
          operation,
          controller.signal,
        );
      } finally {
        entry.waits.delete(controller);
        controller.abort();
      }
    }
    return this.dispatchOperation(entry, operation);
  }
  async dispatchOperation(entry, operation, signal) {
    const { cause, op } = operation;
    const special = [
      "complete-message",
      "release-cause",
      "handler-error",
      "cancellation-status",
      "cancellation-wait",
    ];
    // execute still checks cancellation before a checkpoint starts. Once
    // admitted, always return its version even if revocation races storage.
    if (!cause || special.includes(op) || op === "checkpoint")
      return this.execute(entry, operation, signal);
    const key = `${entry.actor.id}:${cause}`;
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () =>
        reject(
          new Error(
            "DeliveryCancelled: work cancelled; earlier effects may have occurred",
          ),
        );
    });
    const listeners = this.cancelWaiters.get(key) ?? [];
    listeners.push(cancel);
    this.cancelWaiters.set(key, listeners);
    try {
      return await Promise.race([
        this.execute(entry, operation, signal),
        cancelled,
      ]);
    } finally {
      const pending = this.cancelWaiters.get(key);
      if (pending) {
        const remaining = pending.filter((fn) => fn !== cancel);
        if (remaining.length) this.cancelWaiters.set(key, remaining);
        else this.cancelWaiters.delete(key);
      }
    }
  }
  async execute(entry, { op, args = {}, cause }, signal) {
    const request = cause ? entry.deliveries.get(cause) : undefined;
    if (
      cause &&
      !request &&
      !["complete-message", "release-cause", "handler-error"].includes(op)
    )
      throw new Error("DeliveryCancelled: causal context expired");
    const deliveryKey = `${entry.actor.id}:${cause}`;
    if (
      request &&
      ![
        "complete-message",
        "release-cause",
        "handler-error",
        "cancellation-status",
        "cancellation-wait",
      ].includes(op)
    )
      this.core({ op: "ensure", key: deliveryKey });
    const call = this.channelCall(entry, request),
      key = `${entry.actor.address}|${entry.build.package}`;
    const action =
      op === "spawn"
        ? "actor.spawn"
        : op === "restart"
          ? "actor.restart"
          : [
                "pipe",
                "read-text",
                "read-binary",
                "publish-text",
                "upload-text",
              ].includes(op)
            ? "stream.transfer"
            : null;
    if (action)
      this.core({ op: "host-action", subject: entry.actor.id, action });
    if (
      ["call", "request", "send", "reply"].includes(op) &&
      args.type?.startsWith("_") &&
      (op === "reply" ||
        !/^_observe\.(?:activity|state|logs|metrics|traces)$|^_unobserve$/.test(
          args.type,
        ))
    )
      throw Error("Reserved system message");
    switch (op) {
      case "instrument":
        this.core({
          op: "instrument",
          actor: entry.actor,
          record: args,
          cause:
            request ?? this.envelope(entry, entry.actor, "lifecycle.start", {}),
        });
        this.scheduleObservations(entry);
        return null;
      case "begin-message":
        this.core({ op: "begin", key: deliveryKey });
        this.scheduleObservations(entry);
        return null;
      case "retain-cause":
        if (request) this.core({ op: "retain", key: deliveryKey });
        return null;
      case "release-cause":
        if (request) this.complete(entry, cause, "release");
        return null;
      case "cancellation-status":
        return request
          ? this.core({ op: "cancelled", key: deliveryKey })
          : false;
      case "cancellation-wait":
        if (!request) throw new Error("No active delivery");
        if (this.core({ op: "cancelled", key: deliveryKey })) return null;
        await new Promise((resolve) => {
          const list = this.cancelWaiters.get(deliveryKey) ?? [];
          list.push(resolve);
          this.cancelWaiters.set(deliveryKey, list);
        });
        return null;
      case "auth": {
        const result = this.core({
          op: "auth",
          caller: entry.actor,
          key: request ? deliveryKey : undefined,
          operation: args.operation,
          args,
        });
        await this.flushCancellations();
        return result;
      }
      case "complete-message":
        this.complete(entry, cause);
        return null;
      case "handler-error":
        if (request) this.core({ op: "failure", key: deliveryKey });
        if (request && !String(args.error).includes("DeliveryCancelled"))
          await this.reply(entry, request, "error", {
            code: "handler",
            message: args.error,
            origin: "actor",
          });
        return null;
      case "restore":
        return entry.managedState
          ? entry.managedState()
          : this.stateRecord(key);
      case "checkpoint": {
        const record = await (entry.managedState
          ? entry.managedState(args)
          : this.stateRecord(key, args));
        await this.view(entry, args.view, request);
        return record;
      }
      case "view":
        await this.view(entry, args.state, request);
        return null;
      case "event":
        await this.publish(
          entry,
          "activity",
          "activity",
          {
            phase: args.phase,
            detail: args.detail,
            data: args.data,
            requester: request?.from ?? entry.actor,
            request: request?.id ?? "lifecycle.start",
            entry: null,
          },
          request,
        );
        return null;
      case "request":
      case "call":
        return this.rpc(
          entry,
          args.to,
          args.type,
          args.payload,
          request,
          args.timeoutMs,
          signal,
          op === "request",
        );
      case "send": {
        const envelope = this.envelope(
          entry,
          args.to,
          args.type,
          args.payload,
          request,
        );
        await this.route(envelope);
        return envelope.id;
      }
      case "reply":
        if (!request) throw new Error("Reply needs an accepted request");
        await this.reply(entry, request, args.type, args.payload);
        return null;
      case "hosts":
        return [this.namespace, ...this.peers.keys()];
      case "sleep":
        await new Promise((resolve) => setTimeout(resolve, args.ms));
        return null;
      case "pipe":
        return pipe(call, args.name, args.operation, args.bytes, signal);
      case "read-text":
      case "read-binary": {
        const bytes = await readStream(call, args.name, args.maxBytes);
        if (op === "read-binary") return { bytes: Array.from(bytes) };
        return { text: new TextDecoder().decode(bytes), bytes: bytes.length };
      }
      case "publish-text":
        return upload(
          call,
          this.packageHost,
          new TextEncoder().encode(args.text),
        );
      case "upload-text":
        return upload(call, args.host, new TextEncoder().encode(args.text));
      case "spawn": {
        if (args.stopWithCaller === true)
          throw Error("stopWithCaller requires a native host");
        if (args.scoped === true) {
          if (
            typeof args.name !== "string" ||
            !args.name ||
            args.name.includes("/") ||
            args.name.startsWith("_")
          )
            throw Error("child name must be one non-system path segment");
          if (!Array.isArray(args.grants))
            throw Error("Scoped launch requires grants");
          if (!Array.isArray(args.profiles) || args.profiles.length)
            throw Error("Browser launch does not support process profiles");
        }
        const build = await this.getBuild(
          args.package,
          args.version,
          args.export,
        );
        const child = await this.spawn(
          `${entry.actor.address}/${args.name}`,
          build,
          args.options,
          args.scoped === true ? { trusted: false, grants: args.grants } : {},
        );
        return args.scoped === true ? child.actor : child.actor.address;
      }
      case "restart": {
        const build = args.build ? this.builds.get(args.build) : entry.build;
        if (!build || build.package !== entry.build.package)
          throw new Error(
            "Restart must select a pinned build of the same package",
          );
        setTimeout(() => {
          void this.restart(entry, build).catch((error) =>
            this.errors.push(String(error)),
          );
        }, 0);
        return null;
      }
      case "stop-self":
        setTimeout(() => {
          void this.stop(entry).catch((error) =>
            this.errors.push(String(error)),
          );
        }, 0);
        return null;
      default:
        throw new Error(`Browser host operation is not supported: ${op}`);
    }
  }
  remove(entry, continuing = false) {
    for (const wait of entry.waits ?? []) wait.abort();
    for (const [source, watch] of this.core({
      op: "watch.releases",
      actor: entry.actor,
    })) {
      if (!this.entries.has(source.address))
        void this.route(
          this.envelope(entry, source, "_unobserve", { watch }),
        ).catch(() => {});
    }
    entry.onFollow?.(false);
    entry.deliveries.clear();
    this.onWaits?.();
    for (const address of [entry.actor.address]) {
      const old = this.entries.get(address);
      if (old) {
        // Release only observations made by this exact subscriber. The
        // owning peer also drops subscriptions if the original link ends.
        for (const peer of old.lifetimePeers ?? []) {
          if (this.peers.get(peer.alias) === peer)
            void this.route(
              this.envelope(
                old,
                peer.alias + "/_registry",
                "registry.lifetime.unsubscribe",
                { all: true },
              ),
            ).catch(() => {});
        }
        this.forgetObservers((actor) => actor.id === old.actor.id);
        this.core({
          op: "remove",
          actor: old.actor,
          continuing: continuing && old === entry,
        });
        this.entries.delete(address);
      }
    }
  }
  async stop(entry, continuing = false) {
    try {
      await entry.worker?.close();
      entry.closeService?.();
    } finally {
      this.remove(entry, continuing);
    }
  }
  async restart(entry, build) {
    const { address } = entry.actor,
      options = entry.options;
    await this.stop(entry, true);
    await this.spawn(address, build, options, {
      trusted: false,
      previous: entry.actor.id,
    });
  }
  async close() {
    const failures = [];
    const entries = [...this.entries.values()];
    for (const entry of [
      ...entries.filter((e) => e.worker),
      ...entries.filter((e) => e.closeService),
    ])
      try {
        await this.stop(entry);
      } catch (error) {
        failures.push(error);
      }
    for (const peer of this.peers.values()) peer.ws.close();
    for (const pending of this.pending.values())
      pending.reject(new Error("Host closed"));
    this.pending.clear();
    this.db.close();
    if (failures.length)
      throw new AggregateError(failures, "Browser actor shutdown failed");
  }
}
