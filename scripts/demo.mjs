import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const directory = await mkdtemp(join(tmpdir(), "aos-demo-"));
const root = join(directory, "source");
const output = join(directory, "output");
const executable =
  process.platform === "win32"
    ? "target/debug/aos-native.exe"
    : "target/debug/aos-native";
const processes = [];
let successful = false;

function launch(args) {
  const child = spawn(executable, args, {
    stdio: ["ignore", "pipe", "inherit"],
  });
  processes.push(child);
  child.exited = once(child, "exit");
  return child;
}

async function ready(child) {
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    for await (const line of lines) {
      const value = JSON.parse(line);
      if (value.event === "ready") return value.endpoint;
    }
    throw new Error("source exited before readiness");
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

try {
  await mkdir(root);
  const binary = Buffer.from(
    Array.from(
      { length: 100003 },
      (_, index) => (index * 73 + Math.floor(index / 251)) % 256,
    ),
  );
  await writeFile(join(root, "binary.bin"), binary);
  await writeFile(join(root, "empty.bin"), Buffer.alloc(0));
  const source = launch(["source", "--root", root]);
  const endpoint = await ready(source);
  console.log(`Source host ${source.pid} is ready at ${endpoint}`);
  const client = launch([
    "client",
    "--connect",
    endpoint,
    "--output",
    output,
    "--scenario",
    "demo",
  ]);
  console.log(`Client host ${client.pid} runs reader and observer actors`);
  client.stdout.pipe(process.stdout);
  const timer = setTimeout(() => client.kill("SIGKILL"), 30000);
  const [code] = await client.exited;
  clearTimeout(timer);
  assert.equal(code, 0, "client scenario failed");
  assert.deepEqual(await readFile(join(output, "binary.bin")), binary);
  assert.equal((await readFile(join(output, "empty.bin"))).length, 0);
  const report = JSON.parse(
    await readFile(join(output, "report.json"), "utf8"),
  );
  assert.equal(report.cleanup, true);
  console.log(
    "Verified 100003 exact binary bytes, an empty stream, causal observer activity, and subscription cleanup.",
  );
  successful = true;
} finally {
  for (const child of processes) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
  await Promise.allSettled(processes.map((child) => child.exited));
  if (successful) await rm(directory, { recursive: true, force: true });
  else console.error(`Failure artifacts retained at ${directory}`);
}
