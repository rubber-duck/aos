// Run the Shell's worker module in a Node thread. It expects a browser
// worker, so this supplies the few web features it uses and nothing more.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

const { server, cookie } = workerData;
const origin = new URL(server).origin;
const base = new URL("../", import.meta.url);
const types = { ".json": "application/json", ".wasm": "application/wasm" };

globalThis.location = { href: new URL("aos-worker.mjs", base).href };
globalThis.postMessage = (value, transfer) =>
  parentPort.postMessage(value, transfer);

// The client's own files come from disk. Anything else goes to the server
// that was signed in to, and never to another one.
const local = /^\/?(\.\/)?((runtime\/js\/)?[\w.-]+\.(json|js|wasm))$/;
globalThis.fetch = (
  (fetch) =>
  async (input, options = {}) => {
    const name = input instanceof URL ? input.href : String(input);
    const file = name.startsWith(base.href)
      ? name.slice(base.href.length)
      : local.exec(name)?.[2];
    if (file && local.test(file)) {
      const bytes = await readFile(fileURLToPath(new URL(file, base)));
      const type = types[file.slice(file.lastIndexOf("."))] ?? "text/plain";
      return new Response(bytes, { headers: { "Content-Type": type } });
    }
    const url = new URL(name, origin);
    if (url.origin !== origin) throw Error("Unexpected server");
    const headers = { ...options.headers, Cookie: cookie, Origin: origin };
    return fetch(url, { ...options, headers, redirect: "error" });
  }
)(globalThis.fetch);

globalThis.WebSocket = class extends WebSocket {
  constructor(url) {
    const { host } = new URL(url);
    if (host !== new URL(origin).host) throw Error("Unexpected server");
    super(url, { headers: { Cookie: cookie, Origin: origin } });
  }
};

// The host keeps actor state in IndexedDB and deletes it when the connection
// ends. A Map lives exactly that long. Only the calls the host makes exist.
const later = (request, value) =>
  queueMicrotask(() => {
    request.result = value;
    request.onsuccess?.();
  });
function database() {
  const records = new Map();
  return {
    createObjectStore() {},
    close: () => records.clear(),
    transaction() {
      const pending = new Map();
      const tx = {
        aborted: false,
        abort() {
          tx.aborted = true;
        },
        objectStore: () => ({
          get(key) {
            const request = {};
            later(request, structuredClone(records.get(key)));
            // The transaction ends once its request was handled.
            setImmediate(() => {
              if (tx.aborted) return tx.onabort?.();
              for (const [key, value] of pending) records.set(key, value);
              tx.oncomplete?.();
            });
            return request;
          },
          put: (value, key) => pending.set(key, structuredClone(value)),
        }),
      };
      return tx;
    },
  };
}
globalThis.indexedDB = {
  open() {
    const request = { result: database() };
    queueMicrotask(() => {
      request.onupgradeneeded?.();
      request.onsuccess?.();
    });
    return request;
  },
  deleteDatabase() {},
};

await import("../aos-worker.mjs");
parentPort.on("message", (data) => globalThis.onmessage?.({ data }));
