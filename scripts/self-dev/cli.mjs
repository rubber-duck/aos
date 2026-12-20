import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { authority } from "./authority.mjs";
import { launcher } from "./launcher.mjs";
import { build, configuration, reproduce } from "./release.mjs";

const home = resolve("work/self-dev");
await mkdir(home, { recursive: true, mode: 0o700 });
const display =
  Boolean(process.env.DISPLAY) && !process.argv.includes("--headless");
const report = (value) => console.log(JSON.stringify(value));
const controller = new AbortController();
const policy = await authority();
const { operator } = policy;
const signal = AbortSignal.any([controller.signal, operator.signal]);
const dev = launcher(home, { display, report, operator });
const input = createInterface({ input: process.stdin, output: process.stdout });
const lines = input[Symbol.asyncIterator]();
function interrupt() {
  controller.abort();
  input.close();
}
input.on("SIGINT", interrupt);
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

async function command(line) {
  const [op, arg] = line.trim().split(/\s+/);
  switch (op) {
    case "status":
      await operator.require("observe");
      return dev.status();
    case "config":
      await operator.require("observe");
      return configuration(home, dev.status().active);
    case "reproduce":
      await operator.require("build");
      return reproduce(home, arg, { signal });
    case "build":
      await operator.require("build");
      if (arg && arg !== "--refresh") throw Error("Use build [--refresh]");
      return {
        candidate: await build(home, dev.status().active, {
          signal,
          refresh: arg === "--refresh",
        }),
      };
    case "activate":
      return dev.activate(arg);
    case "rollback":
      return dev.rollback();
    case "press":
      return dev.press(Number(arg));
    default:
      throw Error(
        "Use build [--refresh], config, reproduce <id>, activate <id>, status, rollback, press <0|1|2> or quit",
      );
  }
}

try {
  const status = await dev.resume();
  report(status);
  console.log(
    "Use build [--refresh], config, reproduce <id>, activate <id>, status, rollback, quit" +
      (display ? "" : " or press <0|1|2>"),
  );
  for await (const line of lines) {
    if (line.trim() === "quit" || controller.signal.aborted) break;
    try {
      report(await command(line));
    } catch (error) {
      report({ error: error.message });
    }
  }
} finally {
  input.close();
  await Promise.all([dev.close(), policy.close()]);
}
