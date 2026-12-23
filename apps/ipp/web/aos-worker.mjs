import { shellSession } from "./shell-session.mjs";
import { startAccess } from "./access.mjs";
import { applications } from "./apps.mjs";
import { role, startWorldManager } from "./instances.mjs";
import { startNotifications } from "./notifications.mjs";
import { startReading } from "./reading.mjs";
import { connectRegistry } from "./registry.mjs";
import { BrowserHost } from "./runtime/browser/host.mjs";
import { startScreenService } from "./screen-service.mjs";
import { screenView } from "./screen-view.mjs";
import { startServices } from "./services.mjs";
import { incoming, startShell } from "./shell.mjs";
import { startStatus } from "./status.mjs";
import { startVoice } from "./voice-control.mjs";
import { startWorlds } from "./worlds.mjs";

// Only the page can create the opaque-origin sandbox. Give the AOS host
// a private channel for the ordinary startActor protocol.
function createWorker(source, deferred = false) {
  const { port1, port2 } = new MessageChannel();
  postMessage({ type: "isolate", source, deferred, channel: port2 }, [port2]);
  return {
    enableRendering: () => port1.postMessage({ kind: "render" }),
    send: (value) => port1.postMessage(value),
    onMessage(callback) {
      port1.onmessage = (event) => callback(event.data);
    },
    close() {
      port1.postMessage({ kind: "terminate" });
      port1.close();
    },
  };
}

async function load(path) {
  const response = await fetch(path);
  if (!response.ok) throw Error("Sign in again");
  return response;
}
function failed(error) {
  postMessage({ type: "failure", error: String(error) });
}
// A native client keeps these files itself, so its server is not the origin
// they were loaded from.
async function run({ standalone = false, server, speech = true }) {
  const storage = `aos-screen-${crypto.randomUUID()}`;
  const host = await BrowserHost.create({
    namespace: "/local",
    localRoots: standalone ? [] : ["/world", "/apps"],
    wasmModule: "./aos_browser.js",
    bridge: await (await load("/runtime/js/actor.js")).text(),
    storage,
    packageDelivery: !standalone,
    createWorker,
  });
  // Each surface owns a fresh IPP runtime. Retire its world references when
  // this connection to IndexedDB closes, including on worker termination.
  indexedDB.deleteDatabase(storage);
  const url = new URL("/aos", server);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = `?controller=${host.driver.actor.id}&auth=${host.auth.actor.id}`;
  const alias = await host.connect(url.href, "/server");
  const link = host.peers.get(alias).ws;
  link.addEventListener("close", () => failed("Disconnected from AOS"));
  const manager = "/world";
  const target = standalone ? `${host.namespace}/standalone` : manager;
  const build = await (
    await load(standalone ? "/screen.json" : "/world.json")
  ).json();
  const { state: session } = await host.call(`${alias}/session`, "get-state");
  if ((standalone ? session.build : session.world) !== build.id)
    throw Error("Server did not authorize this build");
  let apps;
  async function loadApps() {
    if (!apps) {
      const loaded = await (await load("/apps.json")).json();
      if (
        Object.keys(session.apps).length !== Object.keys(loaded).length ||
        Object.entries(loaded).some(
          ([name, app]) => session.apps[name] !== app.id,
        )
      )
        throw Error("Server did not authorize this build");
      apps = loaded;
    }
    return apps;
  }
  const peer = host.peers.get(alias);
  peer.operator = session.access === true;
  peer.accessSource = session.accessSource;
  const voice = speech && session.voice === true;
  let voiceEvents;
  if (voice) {
    const address = host.namespace + "/voice-events";
    voiceEvents = host.register(
      address,
      {
        actorType: "voice-events",
        description: "Private voice lifecycle for this browser",
        messages: {
          "voice.ended": incoming("End the current microphone session"),
        },
      },
      async (request) => {
        if (
          request.from.id !== session.voiceSource ||
          request.from.address !== alias + "/session"
        )
          throw Error("Unexpected voice source");
        const { session: id, phase } = request.message.payload;
        postMessage({ type: "voice-ended", id, phase });
      },
      false,
    );
    const record = host.core({ op: "description", address });
    const grant = await role(host, "voice-events", record, ["voice.ended"]);
    await host.call(host.namespace + "/_auth", "auth.roles.assign", {
      ...grant,
      subject: session.voiceSource,
    });
  }
  const shortcuts = Object.fromEntries(
    Object.entries(session.applications ?? {})
      .filter(([, app]) => app.shortcut)
      .map(([name, app]) => [app.shortcut, name]),
  );
  // Build IDs are pinned for this authenticated connection. The signed
  // heartbeat detects silent link loss without a second session RPC.
  let deadline;
  peer.onSnapshot = () => {
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      failed("Lost contact with AOS");
      link.close();
    }, 15000);
  };
  peer.onSnapshot();
  link.addEventListener("close", () => clearTimeout(deadline));
  let screen, shell, screenService, painted;
  let busy = 0;
  function changed() {
    if (
      !busy &&
      painted !== undefined &&
      shell &&
      shell.snapshot().revision !== painted
    )
      postMessage({ type: "overlays" });
  }
  globalThis.onmessage = async ({ data }) => {
    try {
      if (data.op === "start") {
        if (standalone) {
          await host.spawn(target, build);
          screen = (name, payload) => host.call(target, name, payload);
        } else {
          const grant = await startWorldManager(host, manager, build);
          shell = await startShell(host, manager, changed);
          shell.session = await shellSession(
            host,
            alias,
            session,
            data.preview,
          );
          const { toggleStatus, setPending } = await startStatus(
            host,
            shell,
            link,
            shell.session.saved?.status ?? data.preferences,
            (value) => postMessage({ type: "status-preferences", value }),
            () => postMessage({ type: "open-access" }),
          );
          const reading =
            session.screenSource &&
            (await startReading(host, shell, () =>
              postMessage({ type: "open-access" }),
            ));
          const talk = voice ? await startVoice(host, shell) : undefined;
          await startNotifications(host, shell);
          const services = await startServices(host, alias, session, () =>
            postMessage({ type: "overlays" }),
          );
          const access = await startAccess(
            host,
            data.access,
            services.accessChanged,
            setPending,
            alias,
          );
          await connectRegistry(
            host,
            services,
            access,
            manager,
            shell,
            createWorker,
          );
          const view = screenView(
            (address) => host.entries.get(address)?.actor.id ?? address,
          );
          const repaint = () => postMessage({ type: "overlays" });
          screenService = await startScreenService(host, view, repaint, {
            gateway: session.screenSource,
            reading,
          });
          const worlds =
            session.worldSource &&
            (await startWorlds(host, alias, session, repaint));
          if (session.screenSource) {
            const { address } = screenService;
            const record = host.core({ op: "description", address });
            const grant = await role(host, "screen-view", record, [
              "shell.read",
              "shell.focus",
              "shell.reveal",
            ]);
            await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
              ...grant,
              subject: session.screenSource,
            });
          }
          screen = applications(
            host,
            manager,
            grant,
            loadApps,
            talk,
            shell,
            toggleStatus,
            services,
            access,
            view,
            worlds,
          );
          host.policyChanged = () => {
            host.auth.access.prune();
            if (shell.prune()) changed();
          };
        }
        postMessage({
          type: "started",
          build: build.id,
          voice,
          shortcuts,
          pin: build.graph?.[`${build.package}@${build.version}`]?.["@ipp/sdk"],
        });
      } else if (data.op === "call") {
        const server = [
          "voice.offer",
          "voice.connected",
          "voice.status",
          "voice.stop",
        ].includes(data.name);
        busy++;
        try {
          const value = server
            ? await host.call(
                `${alias}/session`,
                data.name,
                data.name === "voice.offer"
                  ? { ...data.payload, callbackId: voiceEvents.actor.id }
                  : data.payload,
              )
            : await screen(data.name, data.payload);
          if (value.overlay) painted = value.overlay.revision;
          if (value.overlay || data.name === "screen.point")
            screenService?.changed();
          postMessage({ type: "reply", id: data.id, value });
        } finally {
          busy--;
          changed();
        }
      }
    } catch (error) {
      if (data.op === "call" && data.name.startsWith("voice."))
        postMessage({ type: "reply", id: data.id, value: { phase: "failed" } });
      else failed(error);
    }
  };
  postMessage({ type: "connected" });
}
globalThis.onmessage = ({ data }) => run(data).catch(failed);
