import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ipp } from "../packages.mjs";

export async function startAppServer(
  bundle = "work/ipp-app/browser",
  {
    voice = false,
    chatFixture = false,
    development = false,
    /** The folder that the code editor opens. */
    project,
    historyHome,
    historyCode = historyHome && chatFixture
      ? randomBytes(16).toString("hex")
      : undefined,
    state,
    code = randomBytes(16).toString("hex"),
  } = {},
) {
  const dir = state ?? (await mkdtemp(join(tmpdir(), "aos-test-")));
  const child = spawn(
    "work/ipp-app/native/aos-native",
    [
      "app-serve",
      "--state",
      dir,
      "--bundle",
      bundle,
      "--port",
      "0",
      ...(chatFixture || development
        ? ["--chat-bundle", "work/ipp-app/native"]
        : []),
      ...(chatFixture ? ["--chat-fixture"] : []),
      ...(development
        ? ["--development", process.cwd(), "--ipp-root", ipp]
        : []),
      ...(project ? ["--project", project] : []),
      ...(voice ? ["--voice-bundle", "work/ipp-app/native"] : []),
    ],
    {
      env: {
        ...process.env,
        AOS_APP_CODE: code,
        AOS_APP_HISTORY_CODE: historyCode,
        AOS_FIXTURE_HISTORY: historyHome,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const [url] = await Promise.race([
    once(lines, "line"),
    exit.then(() => {
      throw Error("Server failed to start");
    }),
  ]);
  return {
    url,
    code,
    historyCode,
    async close() {
      child.kill();
      await exit;
      if (!state) await rm(dir, { recursive: true, force: true });
    },
  };
}
