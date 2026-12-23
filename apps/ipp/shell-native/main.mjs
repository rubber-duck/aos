// Sign in to an AOS server and show its Shell in a native window.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { terminalPrompt } from "./approvals.mjs";
import { openShell, signIn, startRenderer } from "./client.mjs";
import { helperWindow, rendererWindow } from "./display.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "egl-dir": { type: "string" }, app: { type: "string" } },
});
const server = new URL(positionals[0] ?? "http://127.0.0.1:8787");
// The code and the session travel unencrypted, so they stay on this machine
// or inside the tunnel that ends here.
if (!["127.0.0.1", "localhost"].includes(server.hostname))
  throw Error(
    "Connect through a tunnel, such as: ssh -L 8787:127.0.0.1:8787 HOST",
  );
const mac = process.platform === "darwin";
const bin = join(import.meta.dirname, "../..");
const egl =
  values["egl-dir"] ??
  process.env.IPP_EGL_LIBRARY_DIR ??
  process.env.EGL_DIR ??
  (mac ? undefined : "/lib64");
if (!egl) throw Error("Pass --egl-dir with the folder of ANGLE's libraries");

async function accessCode() {
  if (process.env.AOS_APP_CODE) return process.env.AOS_APP_CODE;
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (await terminal.question("Access code: ")).trim();
  } finally {
    terminal.close();
  }
}

// This only tells one client's conversations from another's. It grants
// nothing without the access code.
const folder = join(
  process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"),
  "aos/shell",
);
const saved = join(folder, `${server.host.replace(":", "-")}.workspace`);
const previous = await readFile(saved, "utf8").catch(() => undefined);
const { cookie, workspace } = await signIn(
  server,
  await accessCode(),
  previous,
);
if (workspace && workspace !== previous) {
  await mkdir(folder, { recursive: true });
  await writeFile(saved, workspace, { mode: 0o600 });
}

const renderer = await startRenderer(join(bin, "gles_host"), {
  window: mac,
  egl,
});
const prompt = terminalPrompt();
try {
  const shell = await openShell({
    ask: prompt.ask,
    server,
    cookie,
    renderer,
    display: mac
      ? await rendererWindow(renderer.presentation)
      : helperWindow(join(bin, "aos-window")),
    launch: values.app,
  });
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => shell.close());
  const error = await shell.closed;
  if (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  prompt.close();
  await renderer.close();
}
