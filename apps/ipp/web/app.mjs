import { accessCenter } from "./access-center.mjs";
import "./login.mjs";
import { inputPlatform } from "./input-platform.mjs";
import { IppHostClient, MAX_MESSAGE_BYTES } from "./ipp/generated.js";
import { createWorkerHost } from "./ipp/worker.js";
import { createIsolatedWorker } from "./runtime/browser/actor.mjs";
import { attachShell } from "./shell-client.mjs";
import { createVoice } from "./voice.mjs";

// Only the opt-in loopback preview can be embedded. Transfer the logical
// Shell layout and first presentation receipt across the origin boundary.
// The preview never receives editor access or permission to switch releases.
const query = new URLSearchParams(location.search);
const ticket = query.get("preview");
const studio = query.get("studio");
const embedded =
  parent !== window && ticket && /^http:\/\/127\.0\.0\.1:\d+$/.test(studio);
function report(type, details = {}) {
  if (embedded) parent.postMessage({ ticket, type, ...details }, studio);
}
const layout = embedded
  ? new Promise((resolve) => {
      function receive(event) {
        if (
          event.origin !== studio ||
          event.source !== parent ||
          event.data?.ticket !== ticket
        )
          return;
        removeEventListener("message", receive);
        resolve(event.data.layout ?? null);
      }
      addEventListener("message", receive);
      report("connected");
    })
  : undefined;
let world, pin;

const preferencesKey = "aos.status.v1";
function readPreferences() {
  try {
    return JSON.parse(localStorage.getItem(preferencesKey));
  } catch {
    return null;
  }
}
const spatial = location.hash !== "#screen";
const access = spatial ? accessCenter() : null;
const canvas = document.querySelector("canvas");
const status = document.querySelector("#status");
const aos = new Worker("/aos-worker.mjs", { type: "module", name: "aos-host" });
const pending = new Map();
const isolates = new Set();
let serial = 0,
  owner,
  shell,
  closed = false;
function call(name, payload) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    aos.postMessage({ id, op: "call", name, payload });
  });
}
function shutdown(error) {
  if (closed) return;
  closed = true;
  if (error !== "Session closed") report("failed", { error: String(error) });
  shell?.close();
  access?.close();
  aos.terminate();
  for (const close of isolates) close();
  void owner?.close();
  for (const request of pending.values()) request.reject(error);
  pending.clear();
  canvas.remove();
  status.hidden = false;
  status.querySelector("p").textContent = String(error);
  status.querySelector("a").hidden = false;
}

let runtime;
function gridRuntime() {
  runtime ??= Promise.all(
    ["grid.js", "grid.wasm"].map(async (file) => {
      const response = await fetch(file);
      if (!response.ok) throw Error("Grid renderer unavailable");
      return file.endsWith(".js") ? response.text() : response.arrayBuffer();
    }),
  );
  return runtime;
}

// Share the single authenticated grid download with the Shell. Only the
// bundled renderer runs here. Actor sources stay in the isolated workers.
async function shellRenderer() {
  const [library] = await gridRuntime();
  const url = URL.createObjectURL(
    new Blob([library, "\nexport default ippGrid;"], {
      type: "text/javascript",
    }),
  );
  try {
    return (await import(url)).default;
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function startActor({ source, channel, deferred }) {
  const [library, binary] = spatial ? await gridRuntime() : [""];
  const grid = binary?.slice(0);
  const worker = await createIsolatedWorker(`
    ${library}
    addEventListener("message",e=>{
      if(e.data.kind==="endpoint") {
        if(e.data.grid) ippGrid.initialize(e.data.grid);
        globalThis.ippEndpoint=e.data.endpoint;
      }
    });
    ${source}`);
  if (closed) return worker.close();
  let endpoint;
  const close = () => {
    isolates.delete(close);
    channel.close();
    worker.close();
    endpoint?.dispose();
  };
  isolates.add(close);
  function enableRendering() {
    if (endpoint) return;
    endpoint = owner.openPort();
    const { port, connection } = endpoint;
    worker.send(
      { kind: "endpoint", endpoint: { port, connection }, grid },
      grid ? [port, grid] : [port],
    );
  }
  if (!deferred) enableRendering();
  worker.onMessage((message) => channel.postMessage(message));
  channel.onmessage = ({ data }) => {
    if (data.kind === "terminate") close();
    else if (data.kind === "render") enableRendering();
    else worker.send(data);
  };
}

async function loadFont(path) {
  const response = await fetch(path);
  if (!response.ok) throw Error("Font unavailable " + path);
  return response.arrayBuffer();
}
// Key events reach the window. An unfocused page reports its body.
const keys = {
  home: document.body,
  addEventListener: (...args) => addEventListener(...args),
};
async function attach(voice, shortcuts) {
  const client = await IppHostClient.connectTransport(owner.connect());
  shell = await attachShell({
    client,
    canvas,
    keys,
    call,
    spatial,
    loadFont,
    renderer: spatial && (await shellRenderer()),
    platformInput: (editor, notice) => inputPlatform(canvas, editor, notice),
    createConversation: spatial && voice ? createVoice : undefined,
    launch: location.hash.slice(1),
    bloom: query.get("fx") !== "off",
    reducedMotion: () => matchMedia("(prefers-reduced-motion: reduce)").matches,
    pixelRatio: () => devicePixelRatio,
    watchSize(changed) {
      const observer = new ResizeObserver(changed);
      observer.observe(canvas);
      return () => observer.disconnect();
    },
    shortcuts,
    openAccess: () => access.open(),
    presented(frame, first) {
      status.hidden = true;
      if (first)
        report("presented", {
          world,
          pin,
          sequence: frame.sequence,
          drawCalls: frame.drawCalls,
        });
    },
    failed: shutdown,
  });
}

async function receive({ data }) {
  if (closed) return;
  switch (data.type) {
    case "overlays":
      return shell?.refresh();
    case "connected":
      performance.measure("aos.connected", { start: 0 });
      status.querySelector("p").textContent = "Opening AOS…";
      owner = createWorkerHost(
        new URL("./ipp/wasm-worker.js", import.meta.url),
        new URL("./ipp/runtime.wasm", import.meta.url),
        MAX_MESSAGE_BYTES,
        { canvas: canvas.transferControlToOffscreen() },
      );
      aos.postMessage(
        {
          op: "start",
          preview: await layout,
          preferences: spatial ? readPreferences() : null,
          access: access?.port,
        },
        access ? [access.port] : [],
      );
      break;
    case "voice-ended":
      shell?.voiceEnded(data.id, data.phase);
      break;
    case "open-access":
      access?.open();
      break;
    case "status-preferences":
      try {
        localStorage.setItem(preferencesKey, JSON.stringify(data.value));
      } catch {
        // Preference changes still apply for this tab without local storage.
      }
      break;
    case "isolate":
      return startActor(data);
    case "layout":
      report("layout", { layout: data.layout });
      break;
    case "started":
      world = data.build;
      pin = data.pin;
      return attach(data.voice, data.shortcuts);
    case "reply":
      pending.get(data.id)?.resolve(data.value);
      pending.delete(data.id);
      break;
    case "failure":
      shutdown(data.error);
      break;
  }
}
aos.onmessage = (event) => receive(event).catch(shutdown);
aos.onerror = (event) => shutdown(event.message || "Unable to start AOS");
addEventListener("pagehide", () => shutdown("Session closed"));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) shell?.pause();
});
addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});

aos.postMessage({ standalone: !spatial, server: location.href });
addEventListener("hashchange", () => location.reload());
