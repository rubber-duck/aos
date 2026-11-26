import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { summarizeTrace } from "./benchmark-trace.mjs";

const root = resolve(process.argv[2] ?? "work/benchmarks/ipp-20261030");
const runs = [];
for (const name of await readdir(root)) {
  let report, input;
  try {
    report = JSON.parse(
      await readFile(join(root, name, "report.json"), "utf8"),
    );
    input = JSON.parse(await readFile(join(root, name, "input.json"), "utf8"));
  } catch {
    continue;
  }
  const requests = report.trace.filter((e) => e.kind === "tool_request");
  const results = report.trace.filter((e) => e.kind === "tool_result");
  const generic = summarizeTrace(
    report.trace.map((e) => ({ ...e, type: e.kind })),
  );
  const files = new Set(generic.modelVisibleFiles);
  for (const entry of results.filter((e) => e.tool.startsWith("typescript_"))) {
    for (const item of entry.result?.items ?? [])
      if (item.file && item.source?.text) files.add(item.file);
  }
  const totals = report.metrics.tokens;
  let findings = null;
  if (name.includes("review")) {
    try {
      findings = JSON.parse(
        report.text
          .trim()
          .replace(/^```(?:json)?\s*/, "")
          .replace(/\s*```$/, ""),
      ).findings;
    } catch {
      /* Keep the original answer when it is prose. */
    }
  }
  let quality = null;
  try {
    quality = JSON.parse(
      await readFile(join(root, name, "quality", "quality.json"), "utf8"),
    ).map(({ name, passed, error }) => ({
      name,
      passed,
      ...(error ? { error } : {}),
    }));
  } catch {
    /* Not yet validated. */
  }
  runs.push({
    name,
    profile: input.profile,
    task: input.writable ? "implementation" : "review",
    status: report.completion?.status ?? report.status,
    environment: report.environment ?? null,
    trace: {
      complete: !report.traceDropped,
      droppedRecords: report.traceDropped ?? 0,
    },
    excluded:
      name.startsWith("preflight") ||
      name.startsWith("pilot-") ||
      name.includes("failure") ||
      report.status !== "completed",
    error: report.error ?? report.completion?.error,
    metrics: {
      ...report.metrics,
      uncachedInputTokens: totals
        ? totals.inputTokens - totals.cachedInputTokens
        : null,
      toolSchemaBytes: Buffer.byteLength(JSON.stringify(report.config.tools)),
      languageCalls: Object.entries(report.metrics.byTool)
        .filter(([tool]) => tool.startsWith("typescript_"))
        .reduce((sum, [, count]) => sum + count, 0),
      domainErrors: results.filter(
        (e) => e.result?.status === "error" || (e.result?.error && e.success),
      ).length,
      sourceFiles: [...files].sort(),
      fsReturnedLines: generic.modelVisibleReturnedLines,
      fsRepeatedLines: generic.repeatedSourceLines,
      errors: results
        .filter((e) => !e.success)
        .map((e) => ({
          tool: e.tool,
          arguments: requests.find((r) => r.callId === e.callId)?.arguments,
          result: e.result,
        })),
    },
    findings,
    answer: report.text ?? "",
    quality,
  });
}
await writeFile(
  join(root, "comparison.json"),
  JSON.stringify(
    {
      metricNotes: {
        tokens:
          "Provider cumulative usage; cached input is part of input, reasoning is part of output. Do not sum them again.",
        latency:
          "Task wall time includes model/tool communication; setup is separate. Tool latency uses actor wall timestamps.",
        lines:
          "FS line counts include visible read/grep output; semantic snippet files are listed but not added to FS line counts.",
        trace:
          "When trace.complete is false, detailed source/error analysis covers only the retained prefix. Aggregate tool and token metrics cover the full session.",
        quality:
          "Independent checks score artifacts, not provider completion claims. Review findings still require manual adjudication.",
        exclusions:
          "Preflight/configuration failures and capacity-interrupted attempts retained separately.",
      },
      runs,
    },
    null,
    2,
  ),
);
console.table(
  runs.map((r) => ({
    run: r.name,
    status: r.status,
    calls: r.metrics.toolCalls,
    languageTools: r.metrics.languageCalls,
    tokens: r.metrics.tokens?.totalTokens,
    uncached: r.metrics.uncachedInputTokens,
    seconds: Math.round(r.metrics.taskMs / 1000),
  })),
);
