import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const argument = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const fixture = args.includes("--fixture");
const evidence =
  argument("--output") ?? (await mkdtemp(join(tmpdir(), "aos-js-demo-")));
await mkdir(evidence, { recursive: true });
let root = resolve(argument("--root") ?? repository);
if (fixture) {
  root = join(evidence, "source");
  await mkdir(join(root, "nested"), { recursive: true });
  await writeFile(
    join(root, "nested/review.rs"),
    "pub fn example() -> usize { 1 }\n",
  );
  await writeFile(
    join(root, "nested/budget.txt"),
    `${Array.from({ length: 12 }, (_, i) => `${i}: ${"x".repeat(180)}`).join(
      "\n",
    )}\n`,
  );
}
const binary = join(repository, "target/debug/aos-native");
const children = [];
const start = (name, args) => {
  const child = spawn(binary, args, {
    cwd: repository,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let log = "";
  let resolveReady;
  let rejectReady;
  const ready = new Promise((yes, no) => {
    resolveReady = yes;
    rejectReady = no;
  });
  const records = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    log += `${line}\n`;
    try {
      const record = JSON.parse(line);
      records.push(record);
      if (record.event === "ready") resolveReady(record);
    } catch {}
  });
  child.stderr.on("data", (data) => {
    log += data;
  });
  child.on("error", rejectReady);
  const done = new Promise((yes, no) =>
    child.on("exit", async (code) => {
      await writeFile(join(evidence, `${name}.log`), log);
      if (code === 0) yes(records);
      else {
        const error = new Error(`${name} exited ${code}: ${log.slice(-4000)}`);
        rejectReady(error);
        no(error);
      }
    }),
  );
  // Keep exit failure observable even if readiness fails first.
  done.catch(() => {});
  ready.catch(() => {});
  return { child, ready, done };
};
const timer = setTimeout(() => {
  for (const child of children) child.kill("SIGKILL");
}, 360000);
try {
  const source = start("source", ["source", "--root", root]);
  const { endpoint } = await source.ready;
  const actor = start("javascript", [
    "js",
    "--root",
    root,
    "--state",
    join(evidence, "runtime"),
    "--mode",
    fixture ? "fixture" : "live",
    "--connect",
    endpoint,
    ...(args.includes("--file-tools") ? ["--file-tools"] : []),
  ]);
  const records = await actor.done;
  const result = records.find((record) => record.event === "result");
  if (result?.result?.status !== "completed")
    throw new Error(`Review failed: ${JSON.stringify(result)}`);
  await writeFile(
    join(evidence, "report.json"),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  console.log(JSON.stringify({ evidence, ...result }, null, 2));
} finally {
  clearTimeout(timer);
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  await Promise.all(
    children.map((child) =>
      child.exitCode !== null || child.signalCode !== null
        ? undefined
        : new Promise((resolve) => child.once("exit", resolve)),
    ),
  );
}
