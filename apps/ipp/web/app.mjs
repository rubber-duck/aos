import { accessCenter } from "./access-center.mjs";
import { accessLink } from "./access-link.mjs";
import { accessWorld } from "./access-world.mjs";
import { setConnection } from "./connection.mjs";
import "./login.mjs";
import { inputPlatform } from "./input-platform.mjs";
import { IppHostClient, MAX_MESSAGE_BYTES } from "./ipp/generated.js";
import { createWorkerHost } from "./ipp/worker.js";
import { keepLight, lightAt, lightOf } from "./light.mjs";
import { loading } from "./loading.mjs";
import { drawerMark } from "./logo.mjs";
import { remember } from "./remembered.mjs";
import { createIsolatedWorker } from "./runtime/browser/actor.mjs";
import { sendScreen } from "./screen-image.mjs";
import { scheme } from "./schemes.mjs";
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

const spatial = location.hash !== "#screen";
const canvas = document.querySelector("canvas");
const lessMotion = matchMedia("(prefers-reduced-motion: reduce)");
const reducedMotion = () => lessMotion.matches;
// How the user has set the light on this screen. The camera tells the World, see
// grid/neon.js. Panels are drawn by each application, by the Shell and by this
// page.
const look = lightAt(query);
const dressed = new Set();
/** `wear` takes the look that AOS has now, and every other one from then on. */
function dress(wear) {
  dressed.add(wear);
  wear({ ...look });
  return () => dressed.delete(wear);
}
const link = spatial ? accessLink() : null;
const accessPage = link?.join(accessCenter);
if (accessPage) dress(accessPage.look);
// The same in IPP, if the address asks for it with `approvals=ipp`.
const accessPanel =
  query.get("approvals") === "ipp"
    ? link?.join((post) => accessWorld({ post, canvas, reducedMotion }))
    : undefined;
let access = accessPage;
// Pressing Review reaches this page through the Shell actor. Whether the user
// did press something is up to the browser to say.
function openAccess(event, request) {
  const user = event?.isTrusted ?? navigator.userActivation?.isActive ?? false;
  void Promise.resolve(access.open(user, request)).catch((error) => {
    console.error(error);
    access.close();
    access = accessPage;
    access.open(user, request);
  });
}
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
  accessPage?.close();
  accessPanel?.stop();
  link?.close();
  aos.terminate();
  for (const close of isolates) close();
  void owner?.close();
  for (const request of pending.values()) request.reject(error);
  pending.clear();
  canvas.remove();
  loading.fail(String(error));
}

let runtime;
function gridRuntime() {
  runtime ??= Promise.all(
    ["grid.js", "grid.wasm"].map(async (file) => {
      const response = await fetch(file);
      if (!response.ok) throw Error("Grid renderer unavailable");
      return file.endsWith(".js") ? response.text() : response.arrayBuffer();
    }),
  ).catch((error) => {
    // The next application asks again.
    runtime = undefined;
    throw error;
  });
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
    globalThis.aosScheme=${JSON.stringify(scheme)};
    ${library}
    addEventListener("message",e=>{
      if(e.data.kind==="endpoint") {
        if(e.data.grid) ippGrid.initialize(e.data.grid);
        globalThis.ippEndpoint=e.data.endpoint;
      } else if(e.data.kind==="look") {
        e.stopImmediatePropagation();
        if(typeof ippGrid!=="undefined") ippGrid.setLook(e.data.look);
      }
    });
    ${source}`);
  if (closed) return worker.close();
  let endpoint;
  const undress = dress((look) => worker.send({ kind: "look", look }));
  const close = () => {
    isolates.delete(close);
    undress();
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

/**
 * Opens this page again with other colors. Every material, panel and picture has
 * them from the start, and the server and this browser keep all that is open.
 */
function repaint(scheme) {
  remember({ scheme });
  const address = new URL(location.href);
  address.searchParams.delete("scheme");
  history.replaceState(null, "", address);
  location.reload();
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
  const renderer = spatial && (await shellRenderer());
  if (renderer) dress(renderer.setLook);
  // Its page stays in charge until IPP has shown that it can do this.
  void accessPanel
    ?.attach({
      connect: owner.connectTrusted,
      renderer,
      loadFont,
      reported: console.error,
    })
    .then((ready) => {
      if (ready) access = accessPanel;
      else console.warn("This IPP cannot protect Access control.");
    })
    .catch(console.error);
  shell = await attachShell({
    client,
    canvas,
    keys,
    call,
    spatial,
    loadFont,
    renderer,
    taken: (event) => accessPanel?.takes(event) ?? false,
    platformInput: (editor, notice) => inputPlatform(canvas, editor, notice),
    createConversation: spatial && voice ? createVoice : undefined,
    launch: location.hash.slice(1),
    bloom: query.get("fx") !== "off",
    light: { ...look, scheme },
    relit({ scheme: other, ...change }) {
      if (other && other !== scheme) return repaint(other);
      Object.assign(look, lightOf({ ...look, ...change }));
      keepLight(look);
      for (const wear of dressed) wear({ ...look });
    },
    reducedMotion,
    pixelRatio: () => devicePixelRatio,
    watchSize(changed) {
      const observer = new ResizeObserver(changed);
      observer.observe(canvas);
      // The layout says whether to move less as well.
      lessMotion.addEventListener("change", changed);
      return () => {
        observer.disconnect();
        lessMotion.removeEventListener("change", changed);
      };
    },
    shortcuts,
    copy: (text) => navigator.clipboard.writeText(text),
    openAccess,
    presented(frame, first) {
      if (first) return loading.finish(drawerMark(frame.scene.overlay));
    },
    opened(frame) {
      report("presented", {
        world,
        pin,
        sequence: frame.sequence,
        drawCalls: frame.drawCalls,
      });
    },
    failed: shutdown,
  });
  loading.reach(3);
}

async function receive({ data }) {
  if (closed) return;
  switch (data.type) {
    case "screen-image":
      return sendScreen(
        data.port,
        shell,
        () =>
          closed ||
          accessPanel?.visible ||
          !!document.querySelector("dialog[open]"),
      );
    case "overlays":
      return shell?.refresh();
    case "connected":
      performance.measure("aos.connected", { start: 0 });
      loading.reach(1, "Opening AOS…");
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
          access: link?.port,
        },
        link ? [link.port] : [],
      );
      break;
    case "connection":
      setConnection(data.value);
      // Its other end is on the server.
      if (data.value.state === "lost") shell?.pause();
      break;
    case "voice-ended":
      shell?.voiceEnded(data.id, data.phase);
      break;
    case "open-access":
      openAccess(undefined, data.request);
      break;
    case "isolate":
      // The host hears it as the failure of this one application.
      return startActor(data).catch((error) => {
        console.warn("Could not start an application", error);
        data.channel.postMessage({ kind: "failed", error: String(error) });
      });
    case "layout":
      report("layout", { layout: data.layout });
      break;
    case "started":
      loading.reach(2);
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
  else aos.postMessage({ op: "wake" });
});
addEventListener("online", () => aos.postMessage({ op: "wake" }));
addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});

aos.postMessage({ standalone: !spatial, server: location.href });
addEventListener("hashchange", () => location.reload());
