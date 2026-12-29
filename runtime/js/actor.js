// Portable isolate/worker bridge. Native and browser drivers exchange these
// JSON operations; only the host creates trusted AOS sender identities.
(() => {
  let serial = 0;
  const pending = new Map();
  const operations = [];
  const wake = globalThis.__aosWake;
  const modules = new Map();
  let active;
  let context;
  let queue = Promise.resolve();
  // CPU-only web primitives needed by portable SDKs. Native timers are pumped
  // by __aosDrain; they never grant networking, filesystem or DOM access.
  const timers = new Map();
  let timerId = 0;
  if (typeof globalThis.setTimeout === "undefined") {
    globalThis.setTimeout = (callback, delay = 0, ...args) => {
      if (timers.size >= 1024) throw new Error("Actor timer limit reached");
      const id = ++timerId;
      timers.set(id, {
        at: Date.now() + Math.max(0, Number(delay) || 0),
        callback: () => callback(...args),
      });
      return id;
    };
    globalThis.clearTimeout = (id) => timers.delete(id);
  }
  globalThis.queueMicrotask ??= (callback) => {
    void Promise.resolve().then(callback);
  };
  const epoch = Date.now();
  globalThis.performance ??= { now: () => Date.now() - epoch };
  globalThis.TextEncoder ??= class {
    get encoding() {
      return "utf-8";
    }
    encode(text = "") {
      const out = [];
      for (const char of String(text)) {
        let n = char.codePointAt(0);
        if (n >= 0xd800 && n <= 0xdfff) n = 0xfffd;
        if (n < 128) out.push(n);
        else if (n < 2048) out.push(0xc0 | (n >> 6), 0x80 | (n & 63));
        else if (n < 65536)
          out.push(0xe0 | (n >> 12), 0x80 | ((n >> 6) & 63), 0x80 | (n & 63));
        else
          out.push(
            0xf0 | (n >> 18),
            0x80 | ((n >> 12) & 63),
            0x80 | ((n >> 6) & 63),
            0x80 | (n & 63),
          );
      }
      return new Uint8Array(out);
    }
  };
  globalThis.TextDecoder ??= class {
    constructor(label = "utf-8", options = {}) {
      if (!["utf-8", "utf8"].includes(label.toLowerCase()))
        throw new Error("Only UTF-8 is supported");
      this.fatal = !!options.fatal;
      this.ignoreBOM = !!options.ignoreBOM;
    }
    decode(input = new Uint8Array(), options = {}) {
      if (options.stream)
        throw new Error("Streaming UTF-8 decode is not supported");
      const bytes = ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);
      let text = "",
        firstPoint = true;
      for (let i = 0; i < bytes.length; ) {
        const first = bytes[i++];
        let n = first,
          remaining = 0,
          lower = 128,
          upper = 191;
        if (first >= 0xc2 && first <= 0xdf) {
          n = first & 31;
          remaining = 1;
        } else if (first >= 0xe0 && first <= 0xef) {
          n = first & 15;
          remaining = 2;
          if (first === 0xe0) lower = 160;
          if (first === 0xed) upper = 159;
        } else if (first >= 0xf0 && first <= 0xf4) {
          n = first & 7;
          remaining = 3;
          if (first === 0xf0) lower = 144;
          if (first === 0xf4) upper = 143;
        } else if (first >= 128) n = -1;
        while (remaining > 0) {
          if (i === bytes.length || bytes[i] < lower || bytes[i] > upper) {
            n = -1;
            break;
          }
          n = (n << 6) | (bytes[i++] & 63);
          remaining--;
          lower = 128;
          upper = 191;
        }
        if (n < 0) {
          if (this.fatal) throw new TypeError("Invalid UTF-8");
          n = 0xfffd;
        }
        if (!(firstPoint && n === 0xfeff && !this.ignoreBOM))
          text += String.fromCodePoint(n);
        firstPoint = false;
      }
      return text;
    }
  };
  function operation(op, args = {}, cause) {
    const id = ++serial;
    operations.push({ id, op, args, cause });
    if (wake && operations.length === 1) queueMicrotask(wake);
    return new Promise((resolve, reject) =>
      pending.set(id, { resolve, reject }),
    );
  }
  globalThis.__aosHost = Object.freeze({
    op(op, args, cause) {
      // Ending a delivery frees work. A refused release would keep it for good.
      if (pending.size >= 128 && op !== "release-cause")
        return Promise.reject(new Error("host operation queue full"));
      return operation(op, args, cause);
    },
  });
  // Actor code can throw anything, including a value without a string form.
  function errorText(error) {
    try {
      return String(error);
    } catch {
      return "Error without a description";
    }
  }
  globalThis.__aosDrain = () => {
    for (const [id, timer] of [...timers])
      if (timers.has(id) && timer.at <= Date.now()) {
        timers.delete(id);
        timer.callback();
      }
    return operations.splice(0);
  };
  // The native driver takes operations as text. An operation with a value that
  // JSON cannot express fails alone.
  globalThis.__aosDrainText = () => {
    const drained = globalThis.__aosDrain();
    try {
      return JSON.stringify(drained);
    } catch {
      const texts = drained.flatMap((operation) => {
        try {
          return [JSON.stringify(operation)];
        } catch (error) {
          globalThis.__aosComplete({
            id: operation.id,
            error: errorText(error),
          });
          return [];
        }
      });
      return `[${texts}]`;
    }
  };
  // Query after the microtask checkpoint. Synchronous host completions and
  // timer callbacks can enqueue work after the previous drain returned.
  globalThis.__aosDelay = () => {
    if (operations.length) return 0;
    let next = Infinity;
    for (const { at } of timers.values()) next = Math.min(next, at);
    if (!Number.isFinite(next)) return null;
    return Math.max(0, Math.min(2147483647, Math.ceil(next - Date.now())));
  };
  globalThis.__aosComplete = (reply) => {
    const waiter = pending.get(reply.id);
    if (!waiter) return;
    pending.delete(reply.id);
    if (reply.error) waiter.reject(new Error(reply.error));
    else waiter.resolve(reply.value);
  };
  globalThis.__aosLoad = (build) => {
    function load(path) {
      if (modules.has(path)) return modules.get(path).exports;
      const module = { exports: {} };
      modules.set(path, module);
      const code = build.files[path.replace(/\.ts$/, ".js")];
      if (code === undefined) throw new Error(`Pinned module missing: ${path}`);
      const require = (specifier) => {
        const target = build.imports[path]?.[specifier];
        if (!target)
          throw new Error(`Undeclared import ${specifier} from ${path}`);
        return load(target);
      };
      new Function("exports", "require", "module", code)(
        module.exports,
        require,
        module,
      );
      return module.exports;
    }
    const sdk = build.imports[build.entry]?.["@aos"];
    if (!sdk || load(sdk).Context?.bridgeVersion !== 2)
      throw Error("Incompatible actor bridge. Rebuild with @aos 2");
    active = load(build.entry).default;
    if (!active?.description || typeof active.receive !== "function")
      throw new Error("Package export is not an actor");

    const Context = load(sdk).Context;
    globalThis.__aosStart = (address, options) => {
      context = new Context(address, options, active);
      queue = context.restore().then(() => active.start?.(context));
      queue.then(
        () => operation("ready"),
        (error) => operation("fatal", { error: errorText(error) }),
      );
    };
    return {
      description: active.description,
      state: active.inspect?.(active.initialState) ?? active.initialState,
    };
  };
  // Authenticated one-reply return path. Never interpret reply types as commands.
  globalThis.__aosReply = (message) => active.receiveReply?.(message);
  globalThis.__aosReceive = (message) => {
    // The actor can edit its copy of the message. Settle the original delivery.
    const id = message.id;
    queue = queue.then(async () => {
      // The host can refuse a report, for example when the caller is gone. That
      // concerns this delivery only. All later ones and the stop hook wait for
      // `queue`, so it must not reject.
      const settle = (op, args) => operation(op, args, id).catch(() => {});
      try {
        // Claim the already authorized delivery; this only checks cancellation.
        await operation("begin-message", {}, id);
        const ctx = context.forMessage(message);
        if (message.message.type === "_observation")
          await active.receiveObservation?.(message, ctx);
        else await active.receive(message, ctx);
      } catch (error) {
        await settle("handler-error", { error: errorText(error) });
      } finally {
        await settle("complete-message");
      }
    });
  };
  globalThis.__aosStop = () => {
    queue = queue
      .then(() => active.stop?.(context))
      .then(() => operation("stopped"));
    queue.catch((error) => operation("fatal", { error: errorText(error) }));
  };
})();
