import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { IppHostClient } from "./ipp/generated.js";
import { present } from "./presentation.mjs";

const directory = import.meta.dirname;
function launch(name, args = [], env = process.env) {
  const child = spawn(join(directory, name), args, {
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const exit = new Promise((resolve) => {
    child.once("error", (err) => resolve(err));
    child.once("exit", (code, signal) =>
      resolve(
        code === 0 ? null : Error(`${name} exited with ${signal || code}`),
      ),
    );
  });
  child.stdin.on("error", () => child.kill());
  return {
    child,
    exit,
    async next() {
      const { done, value } = await lines.next();
      if (done) throw (await exit) ?? Error(`${name} closed`);
      return JSON.parse(value);
    },
    async stop() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      if (name === "gles_host") child.kill();
      await exit;
      clearTimeout(timer);
    },
  };
}

// A single AOS host manages the screen actors. Every output gets a separate
// IPP surface and world, which can be closed without stopping its neighbors.
export async function createApp({ state, onFailure, onClose } = {}) {
  const bytes = await readFile(join(directory, "saira-text.ippf"));
  const font = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.length,
  );
  const host = launch("aos-native", [
    "app-host",
    "--bundle",
    directory,
    ...(state ? ["--state", state] : []),
  ]);
  let serial = 0,
    queue = Promise.resolve(),
    closed = false;
  const windows = new Set();
  host.exit.then((error) => {
    if (!closed) onFailure?.(error ?? Error("AOS host exited"));
  });
  function request(message) {
    const reply = queue.then(async () => {
      host.child.stdin.write(`${JSON.stringify(message)}\n`);
      const response = await host.next();
      if (response.error) throw Error(response.error);
      return response.result;
    });
    queue = reply.catch(() => {});
    return reply;
  }
  async function open({ display = true, onFrame = () => {}, selection } = {}) {
    if (closed) throw Error("App closed");
    const window = ++serial;
    const renderer = launch(
      "gles_host",
      ["--bind", "127.0.0.1:0", "--egl-dir", process.env.EGL_DIR ?? "/lib64"],
      { ...process.env, EGL_PLATFORM: "surfaceless" },
    );
    let client,
      screen,
      view,
      started = false,
      closing;
    const call = (name, payload) =>
      request({ op: "call", window, name, payload });
    function close() {
      closing ??= (async () => {
        await view?.stop();
        try {
          await screen?.close();
        } finally {
          if (started)
            await request({ op: "close", window }).catch(console.error);
          await client?.close().catch(console.error);
          await renderer.stop();
          windows.delete(close);
        }
      })();
      return closing;
    }
    renderer.exit.then((error) => {
      if (!closing) onFailure?.(error ?? Error("IPP renderer exited"));
    });
    windows.add(close);
    try {
      const ready = await renderer.next();
      if (ready.event !== "ready") throw Error("IPP failed to start");
      client = await IppHostClient.connectWebSocket(ready.url);
      await request({
        op: "open",
        window,
        options: { url: ready.url, selection },
      });
      started = true;
      screen = await present(client, call, font, { capture: true });
      if (!display)
        return { resize: screen.resize, press: screen.press, close };
      view = launch("aos-window");
      async function run() {
        const sent = [];
        while (!closing) {
          const event = await view.next();
          let frame;
          if (event.type === "open") {
            // The supervised development screen has a single checkpoint.
            if (selection === undefined)
              void open({ onFrame }).catch(console.error);
            continue;
          }
          if (event.type === "presented") {
            onFrame(window, sent.shift());
            continue;
          }
          if (event.type === "resize") frame = await screen.resize(event);
          else if (event.type === "press") frame = await screen.press(event);
          else continue;
          sent.push({ ...frame, pixels: undefined });
          const header = Buffer.alloc(8);
          header.writeUInt32LE(frame.viewport.width);
          header.writeUInt32LE(frame.viewport.height, 4);
          const input = view.child.stdin;
          input.write(header);
          await new Promise((resolve, reject) =>
            input.write(new Uint8Array(frame.pixels), (error) =>
              error ? reject(error) : resolve(),
            ),
          );
        }
      }
      void run()
        .catch((e) => {
          if (!closing && view.child.exitCode !== 0) {
            onFailure?.(e);
            throw e;
          }
        })
        .finally(async () => {
          try {
            await close();
          } finally {
            if (!windows.size) await stop();
          }
        })
        .catch((error) => {
          console.error(error);
          process.exitCode = 1;
        });
      return { close };
    } catch (error) {
      await close();
      throw error;
    }
  }
  async function stop() {
    if (closed) return;
    closed = true;
    try {
      await Promise.all([...windows].map((close) => close()));
    } finally {
      await host.stop();
      onClose?.();
    }
  }
  return { open, close: stop };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const app = await createApp();
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => app.close());
  try {
    await app.open({
      onFrame: (window, frame) =>
        console.log(
          JSON.stringify({
            window,
            sequence: frame.sequence,
            action: frame.action,
            actorMs: frame.actorMs,
            presentationMs: frame.presentationMs,
          }),
        ),
    });
  } catch (error) {
    await app.close();
    throw error;
  }
}
