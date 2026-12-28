import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export async function host(
  args,
  env = undefined,
  binary = "target/debug/aos-native",
) {
  const graceful =
    args[0] === "js" &&
    args.some((arg) => ["serve", "serve-fixture"].includes(arg));
  // The trusted integration harness drives disposable hosts with a synthetic
  // peer. A normal persistent server never grants that peer administration.
  const mode = args.indexOf("--mode");
  if (
    graceful &&
    mode !== -1 &&
    args[mode + 1] === "serve" &&
    !args.some((arg) => ["--graph-config", "--turso-config"].includes(arg))
  ) {
    args = args.with(mode + 1, "serve-harness");
  }
  const process = spawn(
    binary,
    [...args, ...(graceful ? ["--shutdown-on-stdin"] : [])],
    {
      env,
      stdio: [graceful ? "pipe" : "ignore", "pipe", "pipe"],
    },
  );
  process.stdin?.on("error", () => {});
  let errors = "";
  process.stderr.on("data", (bytes) => {
    errors += bytes;
    console.error(String(bytes));
  });
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      process.kill();
      reject(new Error(`Startup timeout: ${errors}`));
    }, 60000);
    createInterface({ input: process.stdout }).on("line", (line) => {
      const value = JSON.parse(line);
      if (value.endpoint) {
        clearTimeout(timer);
        resolve(value.endpoint);
      }
    });
    process.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Host exit ${code}: ${errors}`));
    });
  });
  return {
    pid: process.pid,
    endpoint,
    async close() {
      if (process.exitCode === null) {
        const exit = new Promise((r) => process.once("exit", r));
        const timer = setTimeout(() => process.kill("SIGKILL"), 15000);
        if (graceful) process.stdin.end();
        else process.kill();
        await exit;
        clearTimeout(timer);
        if (graceful && (process.exitCode !== 0 || process.signalCode))
          throw new Error(`Host cleanup failed: ${errors}`);
      }
    },
  };
}
export async function connect(
  endpoint,
  { onEvent, peer = "", rejectAfterMs, firstObservationAck } = {},
) {
  const instance = "semantic-test" + peer,
    namespace = "/tester" + peer;
  const driver = { address: namespace + "/driver", id: instance + ":1" };
  const registry = {
    address: namespace + "/_registry",
    id: instance + ":registry",
  };
  const ws = new WebSocket(endpoint),
    pending = new Map(),
    events = [],
    arrivals = new WeakMap(),
    waiters = new Set();
  // The host can complete before the acknowledgement's promise resumes.
  // Search the existing prefix and register synchronously in one JS turn.
  function waitForEvent(matches, { since = 0, timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      for (let i = since; i < events.length; ++i)
        if (matches(events[i])) return resolve(events[i]);
      if (ws.readyState !== WebSocket.OPEN)
        return reject(new Error("AOS host connection closed"));
      let timer;
      const finish = (error, event) => {
        clearTimeout(timer);
        waiters.delete(waiter);
        if (error) reject(error);
        else resolve(event);
      };
      const waiter = { matches, finish };
      waiters.add(waiter);
      if (timeoutMs !== undefined)
        timer = setTimeout(
          () => finish(new Error("AOS event deadline expired")),
          Math.max(0, timeoutMs),
        );
    });
  }
  ws.addEventListener("close", () => {
    for (const waiter of waiters)
      waiter.finish(new Error("AOS host connection closed"));
  });
  let serial = 0,
    greet;
  const greeting = new Promise((r) => {
    greet = r;
  });
  ws.onmessage = ({ data }) => {
    const value = JSON.parse(data);
    // The test controller owns one actor plus its registry. A pinned
    // publication must match the registration before entering the event log.
    if (value.to_id && !value.reply_to) {
      const known = [driver, registry].some(
        (ref) => ref.address === value.to && ref.id === value.to_id,
      );
      if (
        known &&
        rejectAfterMs !== undefined &&
        value.message?.type === "_observation"
      ) {
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN)
            ws.send(
              JSON.stringify({
                auth: "accepted",
                id: value.id,
                target: value.to,
                error: "mailbox full",
                retry: false,
              }),
            );
        }, rejectAfterMs);
        return;
      }
      const acknowledge = () => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(
            JSON.stringify({
              auth: "accepted",
              id: value.id,
              target: value.to,
              error: known ? null : "ActorGone",
              retry: false,
            }),
          );
      };
      if (
        known &&
        firstObservationAck &&
        value.message?.type === "_observation"
      ) {
        firstObservationAck.then(acknowledge);
        firstObservationAck = undefined;
      } else {
        acknowledge();
      }
      if (!known) return;
    }
    if (value.channel) greet(value);
    else if (pending.has(value.reply_to)) {
      pending.get(value.reply_to)(value);
      pending.delete(value.reply_to);
    } else if (value.to === registry.address && !value.reply_to) {
      // This peer drives tests; it is not another application host. Answer its
      // advertised registry honestly rather than leaving actor discovery hanging.
      const type = value.message?.type;
      const supported = type === "registry.list";
      ws.send(
        JSON.stringify({
          id: `semantic-registry-${++serial}`,
          from: registry,
          to: native(value.from.address),
          correlation: value.correlation ?? value.id,
          causation: value.id,
          reply_to: value.id,
          message: supported
            ? { type: "registry.list.result", payload: { actors: [] } }
            : {
                type: "error",
                payload: {
                  code: "not-found",
                  message: "Controller peer exposes no discoverable actors",
                  origin: "host",
                },
              },
        }),
      );
    } else {
      if (value.message?.type === "_observation") {
        const p = value.message.payload;
        value.observation = p;
        if (
          ["activity", "state"].includes(p.signal) &&
          p.record.type !== "state.resync"
        )
          value.message = { type: p.record.type, payload: p.record.payload };
      }
      arrivals.set(value, performance.now());
      events.push(value);
      for (const waiter of waiters) {
        try {
          if (waiter.matches(value)) waiter.finish(null, value);
        } catch (error) {
          waiter.finish(error);
        }
      }
      onEvent?.();
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.send(
    JSON.stringify({
      channel: "control",
      version: "aos/0.4",
      namespace,
      instance,
      mount_alias: "/remote",
    }),
  );
  const hello = await greeting;
  const native = (address) =>
    address.replace(/^\/remote(?=\/)/, hello.namespace);
  const call = async (target, type, payload = {}) => {
    const address = typeof target === "string" ? target : target.address;
    if (
      typeof target === "string" &&
      (type.startsWith("_observe.") || type === "_unobserve")
    ) {
      const { actor } = await call(
        hello.namespace + "/_registry",
        "registry.describe",
        { address: native(address) },
      );
      target = actor;
    }

    // Match the AOS wire encoder for registry-owned ActorRef fields.
    if (
      address.endsWith("/_registry") &&
      (type === "registry.lifetime.subscribe" ||
        type === "registry.lifetime.get")
    )
      payload = {
        ...payload,
        target: { ...payload.target, address: native(payload.target.address) },
      };
    const id = `semantic${peer}-${++serial}`;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout ${type}`));
      }, 45000);
      pending.set(id, (value) => {
        clearTimeout(timer);
        value.message.type === "error"
          ? reject(new Error(JSON.stringify(value.message.payload)))
          : resolve(value.message.payload);
      });
    });
    ws.send(
      JSON.stringify({
        id,
        from: { id: driver.id, address: `${hello.mount_alias}/driver` },
        to: native(address),
        ...(target?.id ? { to_id: target.id } : {}),
        correlation: id,
        causation: null,
        reply_to: null,
        message: { type, payload },
      }),
    );
    return result;
  };
  const stream = async (ref) => {
    const name = native(ref.name),
      resolved = await call("/js/_streams", "resolve", { name });
    const s = new WebSocket(resolved.endpoint);
    s.binaryType = "arraybuffer";
    const chunks = [];
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        s.close();
        reject(new Error("Stream timeout"));
      }, 10000);
      s.onmessage = ({ data }) => {
        if (typeof data !== "string") {
          chunks.push(Buffer.from(data));
          s.send(JSON.stringify({ next: true }));
        } else {
          const value = JSON.parse(data);
          if (value.status === "opened") s.send(JSON.stringify({ next: true }));
          if (value.status === "end") {
            clearTimeout(timer);
            resolve(Buffer.concat(chunks).toString());
            s.close();
          } else if (value.error) {
            clearTimeout(timer);
            reject(new Error(value.error));
            s.close();
          }
        }
      };
      s.onclose = () => {
        clearTimeout(timer);
        reject(new Error("Stream ended without EOF"));
      };
    });
    await new Promise((r, j) => {
      s.onopen = r;
      s.onerror = j;
    });
    s.send(JSON.stringify({ channel: "stream", name }));
    return result;
  };
  return {
    call,
    stream,
    events,
    waitForEvent,
    receivedAt: (event) => arrivals.get(event),
    waitForCompletion: (request, options) =>
      waitForEvent(
        (e) =>
          e.message?.type === "review-complete" &&
          e.message.payload.request === request,
        options,
      ),
    get connected() {
      return ws.readyState === WebSocket.OPEN;
    },
    close: () => ws.close(),
  };
}
