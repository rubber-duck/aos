import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export async function host(args, env = undefined) {
  const graceful =
    args[0] === "js" &&
    args.some((arg) => ["serve", "serve-fixture"].includes(arg));
  const process = spawn(
    "target/debug/aos-native",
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
export async function connect(endpoint) {
  const ws = new WebSocket(endpoint),
    pending = new Map(),
    events = [];
  let serial = 0,
    greet;
  const greeting = new Promise((r) => {
    greet = r;
  });
  ws.onmessage = ({ data }) => {
    const value = JSON.parse(data);
    if (value.channel) greet(value);
    else if (pending.has(value.reply_to)) {
      pending.get(value.reply_to)(value);
      pending.delete(value.reply_to);
    } else if (value.to === "/tester/_registry" && !value.reply_to) {
      // This peer drives tests; it is not another application host. Answer its
      // advertised registry honestly rather than leaving actor discovery hanging.
      const type = value.message?.type;
      const supported = type === "registry.list";
      ws.send(
        JSON.stringify({
          id: `semantic-registry-${++serial}`,
          from: { id: "semantic-test:registry", address: "/tester/_registry" },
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
    } else events.push(value);
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.send(
    JSON.stringify({
      channel: "control",
      version: "aos/0.3",
      namespace: "/tester",
      instance: "semantic-test",
      mount_alias: "/remote",
    }),
  );
  const hello = await greeting;
  const native = (address) =>
    address.replace(/^\/remote(?=\/)/, hello.namespace);
  const call = async (address, type, payload = {}) => {
    const id = `semantic-${++serial}`;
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
        from: { id: "semantic-test:1", address: `${hello.mount_alias}/driver` },
        to: native(address),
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
    get connected() {
      return ws.readyState === WebSocket.OPEN;
    },
    close: () => ws.close(),
  };
}
