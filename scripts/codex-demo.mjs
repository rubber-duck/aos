import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const fixture = args.includes("--fixture");
const lsp = args.includes("--lsp-tools");
const output = resolve(
  flag("--output") ?? (await mkdtemp(join(tmpdir(), "aos-codex-evidence-"))),
);
await mkdir(output, { recursive: true });
const root = fixture
  ? join(output, "fixture-source")
  : resolve(flag("--root") ?? ".");
if (fixture) {
  if (lsp) {
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "Cargo.toml"),
      '[package]\nname="review-fixture"\nversion="0.1.0"\nedition="2024"\n[lib]\npath="nested/review.rs"\n[workspace]\n',
    );
  }
  await mkdir(join(root, "nested"), { recursive: true });
  await writeFile(
    join(root, "nested/review.rs"),
    lsp
      ? "pub fn example() -> u8 { 7 }\npub fn caller() -> u8 { example() }\n"
      : "pub fn example() -> u8 { 7 }\n",
  );
}
if (fixture)
  await writeFile(
    join(root, "nested/budget.txt"),
    `${"日本語".repeat(20)}\n`.repeat(12),
  );
const binary = resolve("target/debug/aos-native");
const processes = [];
function launch(role, argv) {
  const child = spawn(binary, argv, { stdio: ["ignore", "pipe", "pipe"] });
  child.exited = once(child, "exit");
  child.logs = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => {
    child.logs.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    child.logs.stderr += chunk;
  });
  child.role = role;
  processes.push(child);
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
  } finally {
    clearTimeout(timer);
    lines.close();
  }
  throw new Error("source exited before ready");
}
try {
  const source = launch("source", [
    lsp ? "lsp-source" : "source",
    "--root",
    root,
    ...(lsp
      ? [
          "--server",
          execFileSync("rustup", ["which", "rust-analyzer"], {
            encoding: "utf8",
          }).trim(),
        ]
      : []),
  ]);
  const endpoint = await ready(source);
  const client = launch("codex-client", [
    "codex-review",
    "--connect",
    endpoint,
    "--output",
    output,
    "--harness",
    resolve("scripts/codex/server.mjs"),
    ...(fixture ? ["--fixture"] : []),
    ...(args.includes("--file-tools") ? ["--file-tools"] : []),
    ...(lsp ? ["--lsp-tools"] : []),
    ...(args.includes("--benchmark") ? ["--benchmark"] : []),
  ]);
  console.log(
    `${fixture ? "Deterministic fixture" : "Subscription-backed gpt-6.1-sol/high"} review running. Evidence: ${output}`,
  );
  const timer = setTimeout(() => client.kill("SIGTERM"), 650000);
  const [code] = await client.exited;
  clearTimeout(timer);
  assert.equal(code, 0, client.logs.stderr || "Codex scenario failed");
  const report = JSON.parse(
    await readFile(join(output, "codex-report.json"), "utf8"),
  );
  assert.equal(report.deltasReconstructed, true);
  assert.equal(report.cleanup, true);
  console.log(report.reviews.map((review) => review.text).join("\n\n"));
  console.log(
    `Observed both actors and independent feeds. ${report.toolBoundary}`,
  );
} finally {
  for (const child of processes)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  const cleanup = setTimeout(() => {
    for (const child of processes)
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
  }, 5000);
  await Promise.allSettled(processes.map((child) => child.exited));
  clearTimeout(cleanup);
  for (const child of processes)
    for (const stream of ["stdout", "stderr"])
      await writeFile(
        join(output, `${child.role}.${stream}.log`),
        child.logs[stream],
      );
  console.log(`Evidence retained at ${output}`);
}
