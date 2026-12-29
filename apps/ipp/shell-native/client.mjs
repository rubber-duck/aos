import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { runInThisContext } from "node:vm";
import { Worker } from "node:worker_threads";
import { setConnection } from "../connection.mjs";
import { IppHostClient } from "../ipp/generated.js";
import { webSocketTransport } from "../ipp/transport.js";
import { sendScreen } from "../screen-image.mjs";
import { attachShell } from "../shell-client.mjs";
import { drawerMark } from "../logo.mjs";
import { actorThreads, rendererPort } from "./actors.mjs";
import { approvals } from "./approvals.mjs";
import { NativeCanvas, nativeInput } from "./input.mjs";
import { nativeLoading } from "./loading.mjs";

const root = join(import.meta.dirname, "..");
const read = (name) => readFile(join(root, name));
const json = async (name) => JSON.parse(await read(name));
const buffer = async (name) => {
  const { buffer, byteOffset, length } = await read(name);
  return buffer.slice(byteOffset, byteOffset + length);
};

/**
 * Sign in as the login page does. Returns cookies for this server only.
 * `workspaces` are the ones that clients on this machine had, the first one
 * first. The server picks one that no running client uses, or adds one.
 */
export async function signIn(server, code, workspaces = []) {
  const { origin } = new URL(server);
  const response = await fetch(`${origin}/login`, {
    method: "POST",
    body: code,
    redirect: "error",
    headers: {
      Origin: origin,
      ...(workspaces.length && { Cookie: workspaces.join("; ") }),
    },
  });
  if (!response.ok) throw Error("AOS did not accept this access code");
  const cookies = response.headers.getSetCookie().map((c) => c.split(";")[0]);
  const named = (name) => cookies.find((c) => c.split("=")[0].endsWith(name));
  return { cookie: named("session"), workspace: named("workspace") };
}

/**
 * Sign in and come back to the workspace of a client that has ended. `file`
 * has one line for each workspace of this machine. More than one is there only
 * if several clients ran at once.
 */
export async function signInAgain(server, code, file) {
  const text = await readFile(file, "utf8").catch(() => "");
  const known = text.split("\n").filter(Boolean);
  const { cookie, workspace } = await signIn(server, code, known);
  if (workspace && !known.includes(workspace)) {
    await mkdir(dirname(file), { recursive: true });
    // Another client can add its own at the same time.
    const end = !text || text.endsWith("\n") ? "" : "\n";
    await appendFile(file, `${end}${workspace}\n`, { mode: 0o600 });
  }
  return { cookie, workspace };
}

export async function startRenderer(path, { window = false, egl } = {}) {
  // Without a window of its own, IPP hands out each picture in small pieces,
  // one per frame it draws. Let it draw as often as it can, or one picture
  // takes over a second. This keeps a processor core busy.
  const mode = window ? "--window" : "--uncapped";
  const args = ["--bind", "127.0.0.1:0", "--egl-dir", egl, mode];
  const child = spawn(path, args, {
    env: window ? process.env : { ...process.env, EGL_PLATFORM: "surfaceless" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  const lines = createInterface({ input: child.stdout });
  const line = await Promise.race([
    new Promise((resolve) => lines.once("line", resolve)),
    exit.then(() => undefined),
  ]);
  if (!line) throw Error("The IPP renderer could not start");
  const { url, presentation } = JSON.parse(line);
  return {
    url,
    presentation,
    exit,
    async close() {
      child.kill();
      await exit;
    },
  };
}

/**
 * Show the Shell of `server` on `display`. `ask` brings an access request to
 * the operator outside the Shell. See approvals.mjs.
 */
export async function openShell({
  server,
  cookie,
  renderer,
  display,
  ask,
  launch = "",
  onFrame = () => {},
}) {
  const { origin, host } = new URL(server);
  const client = await IppHostClient.connectTransport(
    webSocketTransport(renderer.url),
  );
  const loading = nativeLoading(client, display);
  const [grid, binary, world, apps, native] = await Promise.all([
    read("grid.js"),
    buffer("grid.wasm"),
    json("world.json"),
    json("apps.json"),
    json("sdk.json"),
  ]);
  const library = String(grid);
  runInThisContext(library, { filename: "grid.js" });

  const canvas = new NativeCanvas();
  const keys = new EventTarget();
  const input = nativeInput(canvas, keys);
  const pending = new Map();
  const access = new MessageChannel();
  const { promise: closed, resolve: finish } = Promise.withResolvers();
  let serial = 0,
    connections = 0,
    pixelRatio = 1,
    resized = () => {},
    stopped = false,
    shell;
  const actors = actorThreads({
    library,
    binary,
    native,
    bundled: [world, ...Object.values(apps)],
    connect: () => rendererPort(renderer.url, ++connections),
  });
  const aos = new Worker(new URL("./worker.mjs", import.meta.url), {
    workerData: { server: origin, cookie },
    name: "aos-host",
  });

  function close(error) {
    if (stopped) return;
    stopped = true;
    shell?.close();
    actors.close();
    requests.close();
    for (const { reject } of pending.values()) reject(Error("Closed"));
    loading.close();
    void Promise.allSettled([aos.terminate(), client.close()]).then(() => {
      display.close();
      finish(error);
    });
  }
  const call = (name, payload) =>
    new Promise((resolve, reject) => {
      pending.set(++serial, { resolve, reject });
      aos.postMessage({ id: serial, op: "call", name, payload });
    });
  // This part of the Shell is still a browser device.
  const elsewhere = (what) => shell?.notice(`${what} in a browser at ${host}`);
  const requests = approvals(access.port1, ask, (text) => shell?.notice(text));

  // Fades and slides need a few more pictures after the last change. IPP's
  // own window draws them itself.
  let until = 0,
    following = false,
    scene;
  async function follow(least = 600) {
    const { opening, areas } = scene;
    // An application's floor builds up, and then its panels fade in.
    const built = Math.max(0, ...areas.map((area) => area.builtAt));
    const left = opening ? Number.POSITIVE_INFINITY : built - Date.now();
    until = Math.max(until, performance.now() + Math.max(0, left) + least);
    if (following) return;
    following = true;
    while (!stopped && performance.now() < until) {
      const frame = await shell.recapture().catch(() => {});
      if (frame && !stopped) display.show(frame);
      await new Promise((resolve) => setTimeout(resolve, 33));
    }
    following = false;
  }

  async function attach(shortcuts) {
    shell = await attachShell({
      client,
      canvas,
      keys,
      call,
      spatial: true,
      loadFont: (path) => buffer(path.slice(1)),
      renderer: globalThis.ippGrid.default ?? globalThis.ippGrid,
      attachInput: input.attachInput,
      platformInput: (editor) => ({
        ...editor,
        attach: () => elsewhere("Attach files"),
      }),
      launch,
      reducedMotion: () => false,
      pixelRatio: () => pixelRatio,
      watchSize(changed) {
        resized = changed;
        if (canvas.clientWidth) changed();
        return () => {
          resized = () => {};
        };
      },
      capture: display.capture,
      shortcuts,
      openAccess: () => requests.open(),
      // IPP shows one view at a time. The mark flies before the Shell appears.
      arriving: ({ overlay }) => loading.land(drawerMark(overlay)),
      presented(frame, first) {
        if (first) loading.close();
        if (display.capture) {
          display.show(frame);
          scene = frame.scene;
          if (shell) void follow();
        }
        onFrame(frame);
      },
      moved: () => {
        if (display.capture && shell && scene) void follow();
      },
      failed: close,
    });
    loading.reach(3);
  }

  aos.on("error", close);
  aos.on("message", (data) => {
    if (stopped) return;
    switch (data.type) {
      case "screen-image":
        void sendScreen(data.port, shell, () => stopped);
        break;
      case "connected":
        loading.reach(1);
        aos.postMessage({ op: "start", access: access.port2 }, [access.port2]);
        break;
      case "connection":
        setConnection(data.value);
        break;
      case "isolate":
        actors.start(data);
        break;
      case "started":
        loading.reach(2);
        attach(data.shortcuts).catch(close);
        break;
      case "overlays":
        void shell?.refresh();
        break;
      case "lights":
        // The floor that got a message lights up a little longer.
        if (display.capture && shell && scene)
          void follow(1000 * data.seconds + 1000);
        break;
      case "open-access":
        requests.open();
        break;
      case "reply":
        pending.get(data.id)?.resolve(data.value);
        pending.delete(data.id);
        break;
      case "failure":
        close(Error(data.error));
    }
  });
  void renderer.exit.then(() => close(Error("The IPP renderer stopped")));
  aos.postMessage({ server: origin, speech: false });

  void (async () => {
    for await (const event of display.events()) {
      if (stopped) return;
      if (event.type === "close") break;
      if (event.type === "resize") {
        canvas.clientWidth = event.width;
        canvas.clientHeight = event.height;
        pixelRatio = event.dpr ?? 1;
        if (!shell) loading.resize({ ...event, dpr: pixelRatio });
        resized();
      } else input.handle(event).catch(close);
    }
    close();
  })().catch(close);
  return {
    call,
    closed,
    close() {
      close();
      return closed;
    },
  };
}
