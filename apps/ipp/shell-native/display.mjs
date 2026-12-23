import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// Kinds and codes of IPP's window events, in IPP's order.
const kinds = [
  undefined,
  "move",
  "down",
  "up",
  "wheel",
  "key",
  "text",
  "blur",
  "resize",
  "close",
];
const names = {
  1: "Tab",
  2: "Tab",
  3: "Enter",
  5: "Escape",
  6: "ArrowLeft",
  7: "ArrowRight",
  8: "ArrowUp",
  9: "ArrowDown",
  10: "Home",
  11: "End",
  14: "Backspace",
  15: "Delete",
  16: "a",
};
// AppKit counts left, right, middle. The web counts left, middle, right.
const buttons = [0, 2, 1];

/** Read one batch of window events from IPP's development channel. */
export function readWindowEvents(data, id) {
  const bytes = Buffer.from(data);
  if (bytes[0] === 4) throw Error(bytes.subarray(1).toString());
  if (bytes[0] !== 6) return;
  const count = bytes.readUInt32LE(5);
  if (bytes.readUInt32LE(1) !== id || bytes.length !== 9 + count * 176)
    throw Error("Unexpected window events");
  return Array.from({ length: count }, (_, i) => {
    const at = 9 + i * 176;
    const code = bytes.readUInt32LE(at + 4);
    const [x, y, dx, dy] = [16, 24, 32, 40].map((n) =>
      bytes.readDoubleLE(at + n),
    );
    const type = kinds[bytes.readUInt32LE(at)];
    const shift = (bytes.readUInt32LE(at + 8) & 1) !== 0 || code === 2;
    if (type === "resize")
      return { type, width: x / dx, height: y / dx, dpr: dx };
    if (type === "key")
      return { type, key: names[code], shift, meta: code === 16 };
    if (type === "text") {
      const length = Math.min(128, bytes.readUInt32LE(at + 12));
      return { type, text: bytes.toString("utf8", at + 48, at + 48 + length) };
    }
    return { type, x, y, dx, dy, shift, button: buttons[code] ?? 0 };
  }).filter((event) => event.type && (event.type !== "key" || event.key));
}

/**
 * IPP draws into its own window. Nothing is copied. IPP implements this on
 * macOS only for now. Its channel has no push, so ask for input once per
 * display frame for as long as the window is open.
 */
export async function rendererWindow(url) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(Error("No window channel"));
  });
  let serial = 0;
  let size = { width: 1, height: 1 };
  return {
    capture: false,
    async *events() {
      while (socket.readyState === WebSocket.OPEN) {
        const id = ++serial;
        const batch = await new Promise((resolve, reject) => {
          socket.onclose = () => resolve([{ type: "close" }]);
          socket.onmessage = ({ data }) => {
            try {
              const events = readWindowEvents(data, id);
              if (events) resolve(events);
            } catch (error) {
              reject(error);
            }
          };
          const ask = Buffer.alloc(5);
          ask[0] = 10;
          ask.writeUInt32LE(id, 1);
          socket.send(ask);
        });
        for (const event of batch) {
          if (event.type === "resize") size = event;
          // Points arrive as a share of the window.
          else if (event.x !== undefined) {
            event.x *= size.width;
            event.y *= size.height;
          }
          yield event;
        }
        await new Promise((resolve) => setTimeout(resolve, 8));
      }
    },
    close: () => socket.close(),
  };
}

/** Show captured frames in the small window helper of AOS. */
export function helperWindow(path) {
  const child = spawn(path, ["--shell"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = new Promise((resolve) => {
    child.once("error", resolve);
    child.once("exit", (code) =>
      resolve(code ? Error("The window could not open") : undefined),
    );
  });
  child.stdin.on("error", () => {});
  let latest, writing;
  async function write() {
    writing = true;
    while (latest) {
      const { pixels, viewport } = latest;
      latest = undefined;
      const header = Buffer.alloc(8);
      header.writeUInt32LE(viewport.width);
      header.writeUInt32LE(viewport.height, 4);
      child.stdin.write(header);
      await new Promise((done) =>
        child.stdin.write(new Uint8Array(pixels), done),
      );
    }
    writing = false;
  }
  return {
    capture: true,
    async *events() {
      for await (const line of createInterface({ input: child.stdout }))
        yield JSON.parse(line);
      const error = await exit;
      if (error) throw error;
    },
    // Only the newest picture matters when the window falls behind.
    show(frame) {
      latest = frame;
      if (!writing) void write();
    },
    close: () => child.stdin.end(),
  };
}
