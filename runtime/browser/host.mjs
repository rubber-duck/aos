import {
  attachTokens,
  detachTokens,
  tokenFrame,
  sendTokenMessage,
} from "./token-link.mjs";
import { startActor } from "./actor.mjs";
import { pipe, readStream, upload } from "./streams.mjs";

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

/** A real browser AOS host. The page is the host trust boundary, actor workers are isolated. */
export class BrowserHost {
  static async create({
    wasmModule,
    namespace = "/web",
    bridge,
    storage = "aos",
    trustedActors = false,
    trustedPeers = false,
    packageHost,
  }) {
    const moduleUrl = new URL(wasmModule, document.baseURI);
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
      if (response.error) throw new Error(response.error);
      return response.value;
    };
    const instance = `browser-${crypto.randomUUID()}`;
    core({
      op: "init",
      namespace,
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
    });
    host.installServices();
    return host;
  }
  constructor(core, options) {
    this.core = core;
    Object.assign(this, options);
    this.entries = new Map();
    this.peers = new Map();
    this.pending = new Map();
    this.builds = new Map();
    this.serial = 0;
    this.errors = [];
    this.cancelWaiters = new Map();
  }
  installServices() {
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
      "roles.assign",
      "roles.revoke",
      "deliveries",
      "catalog",
      "tokens",
    ];
    this.auth = this.register(
      `${this.namespace}/_auth`,
      actorDescription(
        "authorization",
        operations.map((op) => `auth.${op}`),
      ),
      async (request) => {
        const result = this.core({
          op: "auth",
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
      actorDescription("registry", ["registry.list", "registry.describe"]),
      async (request) => {
        if (request.message.type === "registry.list") {
          const actors = this.core({ op: "records" })
            .filter((r) => {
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
      ]),
      async (request) => {
        const p = request.message.payload;
        let result;
        if (request.message.type === "packages.spawn") {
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
      count: 0,
      observers: new Map(),
    };
    this.entries.set(address, entry);
    return entry;
  }
  async connect(endpoint, preferred = "/native") {
    const alias = this.core({ op: "alias", preferred });
    const ws = new WebSocket(endpoint);
    const greeted = deferred();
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
          if (value.channel !== "control" || value.version !== "aos/0.3")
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
        version: "aos/0.3",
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
    const id = `${this.instance}:m${++this.serial}`;
    return {
      id,
      from: entry.actor,
      to,
      correlation: cause?.correlation ?? id,
      causation: cause?.id ?? null,
      reply_to: reply ? cause.id : null,
      message: { type, payload },
    };
  }
  async route(envelope) {
    if (JSON.stringify(envelope).length > 65536)
      throw new Error("Control message exceeds 64 KiB");
    this.core({ op: "source", from: envelope.from });
    const selection = this.core({ op: "select", address: envelope.to });
    if (selection.remote) {
      if (!envelope.reply_to)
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
      await sendTokenMessage(
        this,
        peer,
        this.core({ op: "encode", alias: peer.alias, envelope }),
      );
      return;
    }
    for (const actor of selection.local)
      await this.deliver({ ...envelope, to: actor.address });
  }
  async deliver(envelope, peer, token) {
    if (token && envelope.to.includes("*"))
      throw new Error("Token delivery requires one recipient");
    this.core({ op: "source", from: envelope.from, peer });
    if (peer && !envelope.to.startsWith(`${this.namespace}/`))
      throw new Error("Peer forwarding is not allowed");
    const pending = this.pending.get(envelope.reply_to);
    if (pending) {
      this.core({ op: "reply-validate", envelope, peer, token });
      this.pending.delete(envelope.reply_to);
      if (envelope.message.type === "error")
        pending.reject(new Error(envelope.message.payload.message));
      else pending.resolve(envelope);
      return;
    }
    const selection = this.core({ op: "select", address: envelope.to });
    if (selection.remote) throw new Error("Peer forwarding is not allowed");
    for (const actor of selection.local) {
      const e = { ...envelope, to: actor.address },
        entry = this.entries.get(actor.address);
      try {
        if (entry.count >= 128) throw new Error("Actor inbox full");
        this.core({ op: "accept", envelope: e, peer, token });
        entry.deliveries.set(e.id, e);
        entry.count++;
        entry.queue = entry.queue
          .then(async () => {
            let workerDelivery = false;
            try {
              if (
                !entry.worker ||
                ["get-state", "health"].includes(e.message.type)
              )
                this.core({ op: "begin", key: `${entry.actor.id}:${e.id}` });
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
              if (!String(error).includes("DeliveryCancelled"))
                await this.reply(entry, e, "error", {
                  code: "browser-handler",
                  message: String(error),
                  origin: "host",
                });
              workerDelivery = false;
            } finally {
              if (!workerDelivery) this.complete(entry, e.id);
            }
          })
          .catch((error) => this.errors.push(String(error)));
      } catch (error) {
        if (token) throw error;
        if (!e.reply_to)
          await this.reply(entry, e, "error", {
            code: "rejected",
            message: String(error),
            origin: "host",
          });
      }
    }
  }
  complete(entry, id, operation = "complete") {
    if (
      this.core({ op: operation, key: `${entry.actor.id}:${id}` }) &&
      entry.deliveries.delete(id)
    )
      entry.count--;
  }
  async flushCancellations() {
    for (const event of this.core({ op: "take-cancellations" })) {
      const e = event.envelope,
        entry = this.entries.get(e.to);
      if (entry && event.queued && entry.deliveries.delete(e.id)) entry.count--;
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
    return this.route(
      this.envelope(entry, request.from.address, type, payload, request, true),
    );
  }
  async rpc(entry, to, type, payload = {}, cause) {
    const e = this.envelope(entry, to, type, payload, cause),
      waiting = deferred();
    const timer = setTimeout(() => {
      this.pending.delete(e.id);
      waiting.reject(new Error(`Request timed out: ${type}; outcome unknown`));
    }, 30000);
    this.pending.set(e.id, { ...waiting, to, from: entry.actor.address });
    this.core({ op: "wait", id: e.id, source: entry.actor, to });
    try {
      await this.route(e);
      return (await waiting.promise).message.payload;
    } finally {
      clearTimeout(timer);
      this.pending.delete(e.id);
      this.core({ op: "unwait", id: e.id });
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
          for (const grant of authority.grants ?? [])
            this.core({
              op: "auth",
              caller: this.driver.actor,
              operation: "roles.assign",
              args: { ...grant, subject: entry.actor.id },
            });
          entry.state = meta.state;
          entry.build = build;
          entry.options = options;
          for (const suffix of ["_state-changes", "_events"]) {
            const feed = this.register(
              `${address}/${suffix}`,
              actorDescription("outbox", ["subscribe", "unsubscribe"]),
              async (request) => {
                const subscribers = entry.observers.get(suffix);
                if (request.message.type === "subscribe")
                  subscribers.set(request.from.id, request.from);
                else {
                  subscribers.delete(request.from.id);
                  this.core({
                    op: "unobserve",
                    observer: request.from.id,
                    feed: feed.actor.id,
                  });
                }
                await this.reply(
                  feed,
                  request,
                  request.message.type === "subscribe"
                    ? "subscribed"
                    : "unsubscribed",
                  { active: subscribers.size > 0 },
                );
              },
              true,
              true,
            );
            entry.observers.set(suffix, new Map());
          }
        },
        dispatch: (operation) => this.dispatch(entry, operation),
      });
      entry.worker = worker;
      return entry;
    } catch (error) {
      if (entry) this.remove(entry);
      throw error;
    }
  }
  async publish(entry, suffix, type, payload, cause) {
    for (const observer of entry.observers.get(suffix)?.values() ?? []) {
      try {
        const feed = this.entries.get(`${entry.actor.address}/${suffix}`);
        this.core({
          op: "check",
          subject: observer.id,
          action: "subscribe",
          target: feed.actor.id,
        });
        this.core({
          op: "observe",
          source: entry.actor.id,
          target: observer.id,
          kind: type,
          observer: observer.id,
          feed: feed.actor.id,
        });
        await this.route(
          this.envelope(entry, observer.address, type, payload, cause),
        );
      } catch (error) {
        this.errors.push(String(error));
      }
    }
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
        "_state-changes",
        "state-changed",
        { baseRevision, revision: entry.revision, set, remove },
        cause,
      );
    }
  }
  async dispatch(entry, operation) {
    const { cause, op } = operation;
    const special = [
      "complete-message",
      "release-cause",
      "handler-error",
      "cancellation-status",
      "cancellation-wait",
    ];
    if (!cause || special.includes(op)) return this.execute(entry, operation);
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
      return await Promise.race([this.execute(entry, operation), cancelled]);
    } finally {
      const pending = this.cancelWaiters.get(key);
      if (pending) {
        const remaining = pending.filter((fn) => fn !== cancel);
        if (remaining.length) this.cancelWaiters.set(key, remaining);
        else this.cancelWaiters.delete(key);
      }
    }
  }
  async execute(entry, { op, args = {}, cause }) {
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
    switch (op) {
      case "begin-message":
        this.core({ op: "begin", key: deliveryKey });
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
        if (request && !String(args.error).includes("DeliveryCancelled"))
          await this.reply(entry, request, "error", {
            code: "handler",
            message: args.error,
            origin: "actor",
          });
        return null;
      case "restore":
        return this.stateRecord(key);
      case "checkpoint": {
        const record = await this.stateRecord(key, args);
        await this.view(entry, args.view, request);
        return record;
      }
      case "view":
        await this.view(entry, args.state, request);
        return null;
      case "event":
        await this.publish(
          entry,
          "_events",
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
      case "call":
        return call(args.to, args.type, args.payload);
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
        return pipe(call, args.name, args.operation, args.bytes);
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
        const build = await this.getBuild(
          args.package,
          args.version,
          args.export,
        );
        const child = await this.spawn(
          `${entry.actor.address}/${args.name}`,
          build,
          args.options,
        );
        return child.actor.address;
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
    for (const id of entry.deliveries.keys()) this.complete(entry, id);
    for (const address of [
      entry.actor.address,
      ...["_state-changes", "_events"].map(
        (s) => `${entry.actor.address}/${s}`,
      ),
    ]) {
      const old = this.entries.get(address);
      if (old) {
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
