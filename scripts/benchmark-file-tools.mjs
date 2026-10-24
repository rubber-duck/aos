import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function summarize(report) {
  const payloads = report.events.map((e) => e.message.payload);
  const calls = payloads.filter((p) => p.phase === "codex.tool-requested");
  const usage =
    payloads.filter((p) => p.phase === "codex.usage").at(-1)?.data?.usage
      ?.total ?? null;
  const state = report.final["/review/codex"].state;
  const files = [
    ...new Set(
      payloads
        .filter(
          (p) =>
            ["read-lines.completed", "stream.available"].includes(p.phase) &&
            p.entry,
        )
        .map((p) => p.entry),
    ),
  ].sort();
  return {
    model: report.model,
    effort: report.effort,
    modelCalls: calls.length,
    callsByTool: Object.fromEntries(
      [...new Set(calls.map((p) => p.data.tool))]
        .sort()
        .map((name) => [
          name,
          calls.filter((p) => p.data.tool === name).length,
        ]),
    ),
    providerTokens: usage,
    uncachedInputTokens:
      usage?.inputTokens !== undefined && usage?.cachedInputTokens !== undefined
        ? usage.inputTokens - usage.cachedInputTokens
        : null,
    reviewWallMs:
      report.reviews.length === 1
        ? (report.reviews[0].elapsedMs ?? null)
        : null,
    scenarioWallMs: report.scenarioWallMs ?? null,
    consumedStreamBytes: state.bytesRead,
    successfulHelperActorCalls: state.fileToolActorCalls ?? null,
    successfulActorCalls:
      state.fileToolActorCalls ??
      (payloads.some(
        (p) => p.phase === "codex.tool-result" && p.data.success === false,
      )
        ? null
        : calls.filter(
            (p) =>
              p.data.tool !== "aos_discover" ||
              typeof p.data.arguments?.host === "string",
          ).length),
    streams:
      state.fileToolDownloads ??
      calls.filter((p) => p.data.tool === "aos_read_stream").length,
    toolFailures: payloads.filter(
      (p) => p.phase === "codex.tool-result" && p.data.success === false,
    ).length,
    filesRead: files,
    review: report.reviews.map((r) => ({
      status: r.status,
      truncated: r.truncated,
      text: r.text,
    })),
    independentFeedsVerified: report.independentFeedsVerified,
    deltasReconstructed: report.deltasReconstructed,
    cleanup: report.cleanup,
  };
}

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
async function main() {
  const args = process.argv.slice(2);
  const option = (name) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const output = resolve(
    option("--output") ??
      (await mkdtemp(join(tmpdir(), "aos-file-tools-benchmark-"))),
  );
  const repo = resolve(option("--source-repo") ?? ".");
  const ref = option("--source-ref") ?? "HEAD";
  await mkdir(output, { recursive: true });
  const sourceCommit = await command("git", ["rev-parse", `${ref}^{commit}`], {
    cwd: repo,
  });
  const source = join(output, "source");
  await mkdir(source);
  const archive = join(output, "source.tar");
  await command(
    "git",
    ["archive", "--format=tar", `--output=${archive}`, sourceCommit],
    { cwd: repo },
  );
  await command("tar", ["-xf", archive, "-C", source]);
  const reports = {};
  const timings = {};
  for (const mode of ["generic", "file-tools"]) {
    const dir = join(output, mode);
    console.log(`Running ${mode} review of ${sourceCommit}; evidence ${dir}`);
    const start = performance.now();
    try {
      const log = await command(process.execPath, [
        "scripts/codex-demo.mjs",
        "--benchmark",
        "--root",
        source,
        "--output",
        dir,
        ...(mode === "file-tools" ? ["--file-tools"] : []),
      ]);
      timings[mode] = performance.now() - start;
      await writeFile(join(output, `${mode}.log`), log);
    } catch (error) {
      await writeFile(join(output, `${mode}.failure.log`), String(error));
      throw error;
    }
    const report = JSON.parse(
      await readFile(join(dir, "codex-report.json"), "utf8"),
    );
    assert(!report.fixture);
    assert(report.cleanup);
    assert(report.deltasReconstructed);
    assert.equal(report.model, "gpt-6.1-sol");
    assert.equal(report.effort, "high");
    reports[mode] = report;
  }
  assert.equal(reports.generic.prompt, reports["file-tools"].prompt);
  const historical = option("--previous");
  const result = {
    sourceCommit,
    prompt: reports.generic.prompt,
    executionOrder: ["generic", "file-tools"],
    historical: historical
      ? summarize(JSON.parse(await readFile(historical, "utf8")))
      : null,
    runs: Object.fromEntries(
      Object.entries(reports).map(([mode, report]) => [
        mode,
        { ...summarize(report), processWallMs: timings[mode] },
      ]),
    ),
    limitations: [
      "One run per interface; model outputs, file coverage and provider scheduling vary.",
      "Historical run used a discovery-specific prompt; its unrecorded elapsed time is null, not estimated.",
      "Matched runs use identical tracked source and user prompt; tool definitions/instructions necessarily differ.",
      "Provider cached input is reported separately. Total token count is not a price or billing estimate.",
      "Stream bytes include selected text/search results for helpers versus whole-file bytes for generic reads.",
      "Coordinator-tool exclusion remains unproven; this comparison concerns observed AOS tool calls.",
      "modelCalls counts exposed AOS function invocations, not provider inference rounds or coordinator wrappers. Helper actor-call counts include successful operations only.",
    ],
  };
  await writeFile(
    join(output, "comparison.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(
    JSON.stringify(
      {
        output,
        sourceCommit,
        historical: result.historical && {
          calls: result.historical.modelCalls,
          tokens: result.historical.providerTokens,
        },
        runs: Object.fromEntries(
          Object.entries(result.runs).map(([mode, r]) => [
            mode,
            {
              calls: r.modelCalls,
              tokens: r.providerTokens,
              reviewWallMs: r.reviewWallMs,
              files: r.filesRead.length,
              bytes: r.consumedStreamBytes,
            },
          ]),
        ),
      },
      null,
      2,
    ),
  );
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
