import { Worker } from "node:worker_threads";

const sdk = /^\/@ipp\/sdk@[^/]+\//;

// The browser and the native renderer lay out their data differently, so
// each has its own IPP SDK. It is a separate package inside every build.
// Replace that one and keep every other file the server authorized.
function forRenderer(build, native) {
  const files = Object.fromEntries(
    Object.entries(build.files).filter(([path]) => !sdk.test(path)),
  );
  const imports = Object.fromEntries(
    Object.entries(build.imports).filter(([path]) => !sdk.test(path)),
  );
  for (const [from, to] of [
    [native.files, files],
    [native.imports, imports],
  ])
    for (const [path, value] of Object.entries(from))
      if (sdk.test(path)) to[path] = value;
  return { ...build, files, imports };
}

// A worker thread is not a sandbox: its code could read files and use the
// network. Only the applications that ship with this client may run in one.
const prelude = `
  const { parentPort } = require("node:worker_threads");
  const listeners = [];
  globalThis.postMessage = (value, transfer) => parentPort.postMessage(value, transfer);
  globalThis.addEventListener = (type, listener) => {
    if (type === "message") listeners.push(listener);
  };
  parentPort.on("message", (data) => {
    for (const listener of listeners) listener({ data });
    globalThis.onmessage?.({ data });
  });`;

/** Run the actors of the Shell. `connect` gives each its own renderer link. */
export function actorThreads({ library, binary, bundled, native, connect }) {
  const trusted = new Map(
    bundled.map((build) => [build.id, forRenderer(build, native)]),
  );
  const threads = new Set();
  return {
    start({ source, channel, deferred }) {
      const worker = new Worker(
        `${prelude}
        ${library}
        addEventListener("message", ({ data }) => {
          if (data.kind !== "endpoint") return;
          ippGrid.initialize(data.grid);
          globalThis.ippEndpoint = data.endpoint;
        });
        ${source}`,
        { eval: true, env: {}, name: "aos-actor" },
      );
      let endpoint;
      const close = () => {
        if (!threads.delete(close)) return;
        channel.close();
        endpoint?.dispose();
        void worker.terminate();
      };
      threads.add(close);
      const fail = (error) => {
        if (!threads.has(close)) return;
        channel.postMessage({ kind: "failed", error });
        close();
      };
      worker.on("message", (value) => channel.postMessage(value));
      worker.on("error", (error) => fail(String(error)));
      worker.on("exit", () => fail("Actor stopped"));
      function render() {
        if (endpoint) return;
        endpoint = connect();
        const { port, connection } = endpoint;
        const grid = binary.slice(0);
        worker.postMessage(
          { kind: "endpoint", endpoint: { port, connection }, grid },
          [port, grid],
        );
      }
      if (!deferred) render();
      channel.onmessage = ({ data }) => {
        if (data.kind === "terminate") return close();
        if (data.kind === "render") return render();
        if (data.kind !== "start") return worker.postMessage(data);
        const build = trusted.get(data.build.id);
        // Use this client's copy, never the one that was sent.
        if (build) worker.postMessage({ ...data, build });
        else
          fail(
            "This app is not part of the native client. Open it in a browser.",
          );
      };
    },
    close() {
      for (const close of threads) close();
    },
  };
}

/**
 * Give an actor a message port that leads to a renderer socket. The port
 * speaks the protocol of IPP's browser worker, which actors already use.
 */
export function rendererPort(url, serial) {
  const connection = BigInt(serial);
  const { port1, port2 } = new MessageChannel();
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  // As much as one connection may have waiting in IPP's own worker.
  const credit = { messages: 256, bytes: 64 * 1024 * 1024 };
  let delivery = 0n;
  const post = (value, transfer) =>
    port1.postMessage({ connection, ...value }, transfer);
  socket.onopen = () => post({ type: "ready", credit });
  socket.onmessage = ({ data }) =>
    post({ type: "data", bytes: data, delivery: ++delivery }, [data]);
  socket.onerror = () => post({ type: "error", message: "Renderer lost" });
  socket.onclose = () => post({ type: "closed" });
  port1.onmessage = ({ data }) => {
    if (data.type === "data") {
      const parts = data.parts ?? [data.bytes];
      const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
      if (socket.readyState !== WebSocket.OPEN) return;
      // Two parts are one message.
      socket.send(
        parts.length === 1 ? parts[0] : Buffer.concat(parts.map(Buffer.from)),
      );
      post({ type: "credit", messages: 1, bytes: size });
    } else if (data.type === "close" || data.type === "dispose") socket.close();
  };
  return {
    port: port2,
    connection,
    dispose() {
      socket.close();
      port1.close();
    },
  };
}
