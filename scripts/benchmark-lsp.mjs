import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { summarizeTrace } from "./benchmark-trace.mjs";
import { summarize } from "./benchmark-file-tools.mjs";

async function command(program, args, options = {}) {
  const child = spawn(program, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (b) => (stdout += b));
  child.stderr.on("data", (b) => (stderr += b));
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${program} exited ${code}: ${stderr}\n${stdout}`)),
    );
  });
  return stdout.trim();
}
async function manifest(root, relative = "") {
  const entries = await readdir(join(root, relative), { withFileTypes: true });
  const files = {};
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(files, await manifest(root, path));
    else
      files[path] = createHash("sha256")
        .update(await readFile(join(root, path)))
        .digest("hex");
  }
  return files;
}
const args = process.argv.slice(2);
const option = (name) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const output = resolve(
  option("--output") ??
    join(
      "work",
      "benchmarks",
      `tools-${new Date().toISOString().replaceAll(":", "-")}`,
    ),
);
const repo = resolve(option("--source-repo") ?? ".");
const ref = option("--source-ref") ?? "HEAD";
await mkdir(output, { recursive: true });
const sourceCommit = await command("git", ["rev-parse", `${ref}^{commit}`], {
  cwd: repo,
});
const archive = join(output, "source.tar");
await command(
  "git",
  ["archive", "--format=tar", `--output=${archive}`, sourceCommit],
  { cwd: repo },
);
const source = join(output, "source");
await mkdir(source);
await command("tar", ["-xf", archive, "-C", source]);
const before = await manifest(source);
await writeFile(
  join(output, "source-manifest.json"),
  JSON.stringify(before, null, 2),
);
const runs = {},
  reports = {};
const executionOrder = ["fs-only", "fs-lsp"];
for (const mode of executionOrder) {
  const dir = join(output, mode);
  console.log(`Running ${mode} review of ${sourceCommit}; evidence ${dir}`);
  await mkdir(dir, { recursive: true });
  const start = performance.now();
  try {
    const log = await command(
      process.execPath,
      [
        "scripts/codex-demo.mjs",
        "--benchmark",
        "--file-tools",
        "--root",
        source,
        "--output",
        dir,
        ...(mode === "fs-lsp" ? ["--lsp-tools"] : []),
      ],
      {
        env: {
          ...process.env,
          CARGO_TARGET_DIR: join(output, "lsp-target"),
          AOS_TOOL_TRACE: join(dir, "tool-trace.jsonl"),
        },
      },
    );
    const processWallMs = performance.now() - start;
    await writeFile(join(output, `${mode}.log`), log);
    const report = JSON.parse(
      await readFile(join(dir, "codex-report.json"), "utf8"),
    );
    assert(!report.fixture && report.cleanup && report.deltasReconstructed);
    assert.equal(report.model, "gpt-6.1-sol");
    assert.equal(report.effort, "high");
    const summary = summarize(report);
    assert(summary.providerTokens?.totalTokens > 0);
    assert(
      summary.review.length === 1 && summary.review[0].status === "completed",
    );
    assert.equal(Boolean(summary.callsByTool.lsp_query), mode === "fs-lsp");
    assert.deepEqual(
      await manifest(source),
      before,
      "review changed source tree",
    );
    const calls = report.events
      .filter((e) => e.message.payload.phase === "codex.tool-requested")
      .map((e) => e.message.payload.data);
    const trace = (await readFile(join(dir, "tool-trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    runs[mode] = {
      ...summarizeTrace(trace),
      ...summary,
      processWallMs,
      lsp: report.lspStats,
      modelReadFiles: [
        ...new Set(
          calls.flatMap((c) =>
            c.tool === "read_file"
              ? [c.arguments.file_path]
              : c.tool === "read_files"
                ? c.arguments.reads.map((r) => r.file_path)
                : [],
          ),
        ),
      ].sort(),
      lspQueries: calls
        .filter((c) => c.tool === "lsp_query")
        .map((c) => c.arguments),
    };
    reports[mode] = report;
    console.log(
      `${mode}: ${summary.modelCalls} tool calls, ${summary.providerTokens.totalTokens} total tokens, ${(summary.reviewWallMs / 1000).toFixed(1)}s review time`,
    );
  } catch (error) {
    await writeFile(join(output, `${mode}.failure.log`), String(error));
    throw error;
  }
}
assert.equal(reports["fs-only"].prompt, reports["fs-lsp"].prompt);
const result = {
  sourceCommit,
  sourceFiles: Object.keys(before).length,
  sourceUnchanged: true,
  prompt: reports["fs-only"].prompt,
  executionOrder,
  runs,
  limitations: [
    "One run per profile; this is an observed pair, not a statistical result or equal-quality comparison.",
    "Identical archived source, user prompt, model, reasoning and 50-call prompt budget. LSP adds a tool definition and instruction to use semantic queries. Actual calls are recorded; hard harness limit is 80.",
    "Runs execute sequentially FS first. Provider caching/scheduling and OS cache warmth may differ. LSP starts a fresh rust-analyzer; setupMs ends at initialization, so later indexing is included in review time.",
    "Provider cumulative token totals use the last usage event; cached input is reported separately, not subtracted from total tokens or treated as money.",
    "Model calls count exposed AOS functions, not inference rounds or coordinator wrappers. FS helper counts cover successful operations; LSP counts cover attempted internal operations including initialization. LSP source reads can increase filesRead without showing whole files to the model.",
    "External tools disabled; complete exclusion of Codex coordinator primitives remains unproven.",
  ],
};
await writeFile(
  join(output, "comparison.json"),
  JSON.stringify(result, null, 2),
);
console.log(`Comparison retained at ${join(output, "comparison.json")}`);
