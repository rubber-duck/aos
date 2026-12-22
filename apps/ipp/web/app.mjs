import { accessCenter } from "./access-center.mjs";
import "./login.mjs";
import { inputPlatform } from "./input-platform.mjs";
import { IppHostClient, MAX_MESSAGE_BYTES } from "./ipp/generated.js";
import { createWorkerHost } from "./ipp/worker.js";
import { navigation, pickControl } from "./navigation.mjs";
import { overlayCanvas } from "./overlay-canvas.mjs";
import { present } from "./presentation.mjs";
import { createIsolatedWorker } from "./runtime/browser/actor.mjs";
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
  observer,
  input,
  conversation,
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
  observer?.disconnect();
  input?.close();
  access?.close();
  conversation?.stop();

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

let runtime, refresh;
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

async function attach(voice, shortcuts) {
  let overlay;
  const client = await IppHostClient.connectTransport(owner.connect());

  async function loadFont(path) {
    const response = await fetch(path);
    if (!response.ok) throw Error("Font unavailable " + path);
    return response.arrayBuffer();
  }
  const [font, iconBytes] = await Promise.all([
    loadFont(spatial ? "/shure-tech-mono.ippf" : "/font.ippf"),
    spatial ? loadFont("/tabler.ippf") : undefined,
  ]);
  const mode = new URLSearchParams(location.search).get("fx");
  const effects = { bloom: mode !== "off" };
  const renderer = spatial && (await shellRenderer());
  if (renderer) {
    const notice = (label) =>
      draw(() =>
        screen.hint({
          label,
          x: canvas.clientWidth / 2,
          y: canvas.clientHeight - 80,
        }),
      );
    const editor = renderer.createShellInput(
      client,
      canvas,
      controlAt,
      (payload) => draw(() => screen.input(payload)),
      notice,
    );
    input = inputPlatform(canvas, editor, notice);
  }
  const screen = await present(client, call, font, {
    iconBytes,
    compositor: spatial
      ? overlayCanvas(client, renderer.createOverlay, input)
      : undefined,
    layout: () =>
      spatial
        ? {
            launch: location.hash.slice(1),
            ...effects,
            reducedMotion: matchMedia("(prefers-reduced-motion: reduce)")
              .matches,
          }
        : {},
  });
  let areas = [];
  let controls = [];
  let modal = false,
    menu;
  let drawing = Promise.resolve(),
    first = true;
  function draw(operation) {
    const queued = performance.now();
    drawing = drawing
      .then(async () => {
        if (closed) return;
        const frame = await operation();
        if (closed) return;
        performance.measure(first ? "aos.first-frame" : frame.action, {
          start: first ? 0 : queued,
          detail: {
            sequence: frame.sequence,
            actorMs: frame.actorMs,
            presentationMs: frame.presentationMs,
          },
        });
        areas = frame.scene.subgrids;
        if (first)
          report("presented", {
            world,
            pin,
            sequence: frame.sequence,
            drawCalls: frame.drawCalls,
          });
        first = false;
        modal = !!frame.scene.overlay?.modal;
        overlay = frame.scene.overlay;
        menu = overlay?.menu;
        controls = frame.scene.controls;
        if (frame.action !== "screen.hint") {
          visibleHint = undefined;
        }
        canvas.dataset.voice = frame.scene.voice;
        canvas.dataset.sequence = frame.sequence;
        canvas.dispatchEvent(new CustomEvent("presented", { detail: frame }));
        status.hidden = true;
      })
      .catch(shutdown);
    return drawing;
  }
  refresh = () => draw(() => screen.refresh());
  if (spatial && voice)
    conversation = createVoice(
      (name, payload) =>
        name === "screen.level"
          ? draw(() => screen.level(payload))
          : call(name, payload),
      (phase) => draw(() => screen.voice(phase)),
    );
  function controlAt(x, y) {
    return pickControl(controls, x, y);
  }
  let hoverTimer, visibleHint;
  function hintAt(target, x, y) {
    if (!target || modal || menu) return;
    if (target.hover) {
      const rowY =
        y - target.y - (x - target.x - target.width / 2) * target.slope;
      const row = target.hover.find(
        (r) => rowY >= r.top && rowY < r.top + r.height,
      );
      if (!row) return;
      const { address, action } = target;
      return {
        key: JSON.stringify([address, action, row.id]),
        hover: { address, action, id: row.id },
      };
    }
    const label = target.tip;
    if (label) return { key: label, label };
  }
  function hover(x, y, immediate = false) {
    const hint = hintAt(controlAt(x, y), x, y);
    clearTimeout(hoverTimer);
    if (hint?.key === visibleHint) {
      if (immediate && hint) {
        visibleHint = undefined;
        draw(() => screen.hint({}));
      }
      return;
    }
    const show = () => {
      if (closed || controls.length === 0) return;
      if (hint && hint.key !== hintAt(controlAt(x, y), x, y)?.key) return;
      visibleHint = hint?.key;
      draw(() =>
        screen.hint(
          hint?.hover
            ? { hover: hint.hover }
            : hint
              ? { label: hint.label, x, y }
              : {},
        ),
      );
    };
    if (immediate || !hint) show();
    else hoverTimer = setTimeout(show, 200);
  }
  // Tell the Shell where the pointer came to rest, so an assistant can tell
  // what "this one" means. Nothing is drawn. A touch counts until the next.
  let pointTimer;
  function point(at) {
    clearTimeout(pointTimer);
    pointTimer = setTimeout(() => {
      if (!closed && !first) void call("screen.point", at).catch(() => {});
    }, 150);
  }
  if (spatial) {
    canvas.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "touch") {
        if (!e.buttons) hover(e.offsetX, e.offsetY);
        point({ x: e.offsetX, y: e.offsetY });
      }
    });
    canvas.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch") return;
      hover(-1, -1);
      point({});
    });
    canvas.addEventListener("pointerdown", (e) =>
      point({ x: e.offsetX, y: e.offsetY }),
    );
    canvas.addEventListener("pointerdown", () => clearTimeout(hoverTimer));
  }
  function activate(x, y) {
    const target = controlAt(x, y);
    if (target?.hover && target.address === overlay?.active) {
      hover(x, y, true);
      return;
    }
    // Browser capture and playback must begin inside the user's gesture.
    // Pressing anything else keeps the conversation going, so you can point
    // at something while you talk about it.
    if (target?.voice) return conversation?.toggle();
    if (target?.editor) return;
    if (target?.inputAction === "submit") return input.send();
    if (target?.inputAction === "attach") return input.attach();
    const hit = target?.tray
      ? { tray: target.tray, action: target.action }
      : target && !target.overlay
        ? { address: target.address, action: target.action }
        : undefined;
    draw(() => screen.press({ x, y, revision: target?.revision, hit }));
  }
  observer = new ResizeObserver(() =>
    draw(() =>
      screen.resize({
        width: canvas.clientWidth,
        height: canvas.clientHeight,
        dpr: devicePixelRatio,
      }),
    ),
  );
  observer.observe(canvas);
  // Resolve registered shortcuts before the IPP text relay consumes a key.
  // Leave navigation inside a nonempty editor and IME candidate selection alone.
  if (spatial) {
    addEventListener(
      "keydown",
      (event) => {
        if (
          event.isComposing ||
          event.keyCode === 229 ||
          event.defaultPrevented ||
          event.repeat ||
          event.altKey ||
          event.shiftKey ||
          first ||
          modal ||
          menu
        )
          return;
        const editing = event.target.dataset?.ippNativeText;
        if (editing) {
          const picker =
            controls.find((c) => c.editor)?.editor.mode === "search";
          if (
            !event.metaKey &&
            !event.ctrlKey &&
            !(picker && !event.target.value)
          )
            return;
        } else if (event.target !== document.body && event.target !== canvas)
          return;
        const shortcut =
          (event.ctrlKey || event.metaKey ? "mod+" : "") +
          event.key.toLowerCase();
        if (!overlay?.shortcuts?.includes(shortcut)) return;
        event.preventDefault();
        event.stopPropagation();
        const value = {
          instance: overlay.active,
          revision: overlay.revision,
          key: shortcut,
        };
        draw(() => screen.key(value));
      },
      true,
    );
    addEventListener("keydown", (event) => {
      if (
        event.isComposing ||
        event.defaultPrevented ||
        event.target.dataset?.ippNativeText
      )
        return;
      if (
        event.repeat ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        first
      )
        return;
      const key = event.key.toLowerCase();
      if (modal) {
        if (key === "escape") draw(() => screen.dismiss());
        return;
      }
      if (key === "escape" && menu) draw(() => screen.dismiss());
      else if (key === "escape") {
        conversation?.stop();
        if (overlay?.marks) draw(() => screen.dismiss());
      } else if (key === "home" || key === "p")
        draw(() => screen.view(key === "home" ? "world" : "plan"));
      else if (key === "b") {
        effects.bloom = !effects.bloom;
        const settings = { ...effects };
        draw(() => screen.effects(settings));
      } else if (Object.hasOwn(shortcuts, key)) {
        draw(() => screen.toggle(shortcuts[key]));
      } else if (key === "a") {
        access.open();
      } else if (key === "s") {
        draw(() => screen.toggle("status"));
      } else if (key === "enter" || key === "v") {
        conversation?.toggle();
      } else if (/^[1-9]$/.test(key)) {
        const area = areas[Number(key) - 1];
        if (area) draw(() => screen.view("focus", area.address));
      }
    });
  }
  if (spatial) {
    // At most one command waiting behind a presented frame, even when
    // high-frequency trackpad events arrive faster than the GPU.
    let pendingMotion, pendingScroll, pendingShelf;
    navigation(canvas, {
      activate,
      controlAt,
      reposition(update) {
        if (modal || menu) return;
        if (pendingShelf?.address === update.address) {
          Object.assign(pendingShelf, update);
          return;
        }
        pendingShelf = update;
        draw(() => {
          if (pendingShelf === update) pendingShelf = undefined;
          return screen.reposition(update);
        });
      },
      scroll(target, change) {
        if (modal) return;
        const {
          address,
          scroll: { id },
        } = target;
        // A thumb drag is absolute. Wheels accumulate fractional rows.
        if (pendingScroll?.address === address && pendingScroll.id === id) {
          if (change.position !== undefined) {
            pendingScroll.position = change.position;
            pendingScroll.delta = 0;
          } else pendingScroll.delta += change.delta;
          return;
        }
        const update = { address, id, delta: 0, ...change };
        pendingScroll = update;
        draw(() => {
          if (pendingScroll === update) pendingScroll = undefined;
          return screen.scroll(update);
        });
      },
      move(delta) {
        if (modal) return;
        if (pendingMotion) {
          for (let i = 0; i < 5; i++) pendingMotion[i] += delta[i];
          return;
        }
        pendingMotion = delta;
        draw(() => {
          const motion = pendingMotion;
          pendingMotion = undefined;
          return screen.navigate(motion);
        });
      },
    });
  } else {
    canvas.addEventListener("pointermove", (e) => {
      canvas.style.cursor = controlAt(e.offsetX, e.offsetY)
        ? "pointer"
        : "default";
    });
    canvas.addEventListener("click", (event) =>
      activate(event.offsetX, event.offsetY),
    );
  }
}

async function receive({ data }) {
  if (closed) return;
  switch (data.type) {
    case "overlays":
      return refresh?.();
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
      conversation?.ended(data.id, data.phase);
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
  if (document.hidden) conversation?.stop();
});
addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});

aos.postMessage({ standalone: !spatial });
addEventListener("hashchange", () => location.reload());
