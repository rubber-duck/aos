import { startAccess } from "./access.mjs";
import { startAgents } from "./agents.mjs";
import { applications } from "./apps.mjs";
import { role, startWorldManager } from "./areas.mjs";
import { connection } from "./connection.mjs";
import { startNotifications } from "./notifications.mjs";
import { startReading } from "./reading.mjs";
import { connectRegistry } from "./registry.mjs";
import { BrowserHost } from "./runtime/browser/host.mjs";
import { uploadScreen } from "./screen-image.mjs";
import { startScreenService } from "./screen-service.mjs";
import { screenView } from "./screen-view.mjs";
import { serverLink, updated } from "./server-link.mjs";
import { startServices } from "./services.mjs";
import { incoming, startShell } from "./shell.mjs";
import { shellSession } from "./shell-session.mjs";
import { startStages } from "./stages.mjs";
import { watchTraffic } from "./traffic.mjs";
import { startVoice } from "./voice-control.mjs";

// Applications may load while the loading mark is on screen. A request for a
// place in the World waits here until the mark is gone.
let enter;
const entered = new Promise((resolve) => {
  enter = resolve;
});
const entering = ({ value }) =>
  value?.op === "call" && value.args?.type === "world.allocate";

// A worker that broke down answers nothing any more. Do not wait for it.
let abandon = () => {};
const broken = ({ kind, error, value }) =>
  kind === "failed" ? error : value?.op === "fatal" && value.args.error;

// Only the page can create the opaque-origin sandbox. Give the AOS host
// a private channel for the ordinary startActor protocol.
function createWorker(source, deferred = false) {
  const { port1, port2 } = new MessageChannel();
  postMessage({ type: "isolate", source, deferred, channel: port2 }, [port2]);
  let address;
  return {
    enableRendering: () => port1.postMessage({ kind: "render" }),
    send(value) {
      if (value.kind === "start") ({ address } = value);
      port1.postMessage(value);
    },
    onMessage(callback) {
      port1.onmessage = async ({ data }) => {
        if (entering(data)) await entered;
        callback(data);
        const error = broken(data);
        if (error) abandon(address, error);
      };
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
  abandon = (address, error) => {
    for (const [id, { to, reject }] of host.pending)
      if (to === address) {
        host.pending.delete(id);
        reject(Error(error));
      }
  };
  // Each surface owns a fresh IPP runtime. Retire its world references when
  // this connection to IndexedDB closes, including on worker termination.
  indexedDB.deleteDatabase(storage);
  const link = await serverLink(host, server, failed);
  const { alias, session } = link;
  const manager = "/world";
  const target = standalone ? `${host.namespace}/standalone` : manager;
  const build = await (
    await load(standalone ? "/screen.json" : "/world.json")
  ).json();
  if ((standalone ? session.build : session.world) !== build.id) throw updated;
  let apps;
  async function fetchApps() {
    const loaded = await (await load("/apps.json")).json();
    if (
      Object.keys(session.apps).length !== Object.keys(loaded).length ||
      Object.entries(loaded).some(
        ([name, app]) => session.apps[name] !== app.id,
      )
    ) {
      // No application can open any more, so this is not about one of them.
      failed(updated);
      throw Error(updated);
    }
    return loaded;
  }
  function loadApps() {
    apps ??= fetchApps().catch((error) => {
      apps = undefined;
      throw error;
    });
    return apps;
  }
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
  /** The Shell is up, so from now on it outlives the link. */
  function stay() {
    link.keep();
    let lost = false;
    connection.subscribe((value) => {
      if (lost !== (value.state === "lost")) {
        lost = !lost;
        if (shell)
          void host
            .call("/apps/notifications", "notifications.post", {
              source: "AOS",
              text: "Connection lost",
              gone: !lost,
            })
            .catch((error) => console.warn("Could not show the loss", error));
      }
      postMessage({ type: "connection", value });
    });
  }
  globalThis.onmessage = async ({ data }) => {
    try {
      if (data.op === "wake") link.wake();
      else if (data.op === "start") {
        if (standalone) {
          await host.spawn(target, build);
          screen = (name, payload) => host.call(target, name, payload);
        } else {
          const grant = await startWorldManager(host, manager, build);
          shell = await startShell(host, manager, changed);
          shell.session = await shellSession(host, link, data.preview);
          const openAccess = (request) =>
            postMessage({ type: "open-access", request });
          const repaint = () => postMessage({ type: "overlays" });
          const reading =
            session.screenSource &&
            (await startReading(host, shell, () => openAccess()));
          const talk = voice ? await startVoice(host, shell) : undefined;
          await startNotifications(host, shell);
          const services = await startServices(host, link, repaint);
          const access = await startAccess(
            host,
            data.access,
            services.accessChanged,
            repaint,
            link,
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
          screenService = await startScreenService(host, view, repaint, {
            gateway: session.screenSource,
            uploadScreen,
            reading,
          });
          let agents, stages;
          // A Stage is an actor on the server. Its place is its floor here.
          const placeOf = (path) => stages?.floorOf(`/local/${path}`) ?? path;
          const traffic = watchTraffic(host, alias, {
            isAgent: (path) => !!agents?.find(path),
            inFront() {
              const { about } = shell.snapshot();
              return about?.by === "/apps/chat" ? about.agent : undefined;
            },
            show(messages) {
              if (services.reducedMotion) return;
              const signals = messages.map((m) => ({
                ...m,
                from: placeOf(m.from),
                to: placeOf(m.to),
              }));
              host
                .call(manager, "screen.signals", { signals })
                .then(({ seconds }) => {
                  if (seconds)
                    postMessage({ type: "lights", seconds, signals });
                })
                .catch((error) => console.warn("Could not show", error));
            },
          });
          agents = await startAgents(host, link, repaint, traffic.reported);
          stages = await startStages(host, link, repaint, {
            requests: access.waiting,
            review: openAccess,
            // A window picks its own title, so a card never relies on it. Say
            // which agent opened it instead.
            nameOf(address) {
              if (address.startsWith("/apps/")) {
                const opener = host.entries.get(address)?.opener;
                return opener
                  ? `A window of ${agents.nameOf(opener) ?? opener}`
                  : address;
              }
              const path = address
                .replace(`${alias}/`, "/local/")
                .replace(/^\/local\//, "");
              return agents.nameOf(path) ?? path;
            },
          });
          if (session.screenSource) {
            const { address } = screenService;
            const record = host.core({ op: "description", address });
            const grant = await role(host, "screen-view", record, [
              "shell.screen",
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
            services,
            access,
            view,
            stages,
            agents,
            openAccess,
            enter,
          );
          host.policyChanged = () => {
            host.auth.access.prune();
            if (shell.prune()) changed();
          };
        }
        stay();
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
            ? await link.call(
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
