// One disposable native application per process group. Only the logical
// selection crosses launches. No world IDs, ports or pixels cross this IPC.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dir, state, selection, mode] = process.argv.slice(2);
const { createApp } = await import(pathToFileURL(join(dir, "native.mjs")));
const display = mode === "window";
let stopping = false;
function frame(_window, { scene, drawCalls, sequence }) {
  if (!stopping)
    process.send({
      event: "frame",
      selected: scene.model.selected,
      drawCalls,
      sequence,
    });
}
const app = await createApp({
  state,
  onFailure(error) {
    if (!stopping) {
      console.error(error);
      process.exit(1);
    }
  },
  onClose() {
    if (!stopping) process.exit(0);
  },
});
async function close() {
  if (stopping) return;
  stopping = true;
  await app.close();
  process.exit(0);
}
process.on("disconnect", close);
process.on("SIGTERM", close);
try {
  const view = await app.open({
    display,
    selection: Number(selection),
    onFrame: frame,
  });
  let current;
  if (!display) {
    current = await view.resize({ width: 960, height: 680 });
    frame(1, current);
  }
  process.on("message", async (command) => {
    if (command === "stop") return close();
    if (display || stopping) return;
    const target = current.scene.controls[command];
    current = await view.press({ x: target.x + 1, y: target.y + 1 });
    frame(1, current);
  });
} catch (error) {
  console.error(error);
  process.exit(1);
}
