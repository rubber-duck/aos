import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  readdir,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { modules, tasks } from "./benchmarks/typescript-quotes.mjs";

import { currencyModules } from "./benchmarks/typescript-currency.mjs";
import { editorTraceMetrics } from "./benchmarks/typescript-editor-trace.mjs";

const root = resolve(process.argv[2]);
const typeProbe = `import { calculateQuote, checkoutQuote, renderQuote, billableWeight, type Parcel, type Quote } from "./index";
declare const p: readonly Parcel[];
const q: Quote = checkoutQuote(p);
const r: Quote = calculateQuote(p);
const label: string = renderQuote(q);
const w: number = billableWeight(p);
`;
const expressProbe = `import { type DeliverySpeed } from "./index";
type Equal<A,B> = (<T>()=>T extends A?1:2) extends (<T>()=>T extends B?1:2) ? true:false;
const speedType: Equal<DeliverySpeed,"standard"|"express"> = true;
const speedOnQuote: Equal<Quote["speed"],DeliverySpeed> = true;
const a: Quote = calculateQuote(p,"express");
const b: Quote = checkoutQuote(p,"standard");
// @ts-expect-error speed is a required public member
const missing: Quote = {weight:0,cents:0};
// @ts-expect-error unknown delivery speeds are rejected
calculateQuote(p,"overnight");
// @ts-expect-error unknown delivery speeds are rejected
checkoutQuote(p,"overnight");
`;
const currencyProbe = `import {
  type Currency, type EstimateRequest, type QuoteRecord, type ShipmentManifest,
  type QuoteCreated, quoteBatch, returnEstimate, quoteRequest, saveQuote, restoreQuote,
  quoteCreated, shipmentManifest, receiptLine
} from "./index";
type Equal<A,B> = (<T>()=>T extends A?1:2) extends (<T>()=>T extends B?1:2) ? true:false;
const exactCurrency: Equal<Currency,"USD"|"EUR"> = true;
const quoteCurrency: Equal<Quote["currency"],Currency> = true;
declare const currency: Currency;
const selected: Quote = calculateQuote(p,currency);
const checkout: Quote = checkoutQuote(p,currency);
const batch: Quote[] = quoteBatch([p],currency);
const returns: Quote = returnEstimate(p,currency);
const req: EstimateRequest = {parcels:p,currency};
const quoted: Quote = quoteRequest(req);
const oldInputs: Quote[] = [checkoutQuote(p), returnEstimate(p), quoteRequest({parcels:p}), ...quoteBatch([p])];
const record: QuoteRecord = saveQuote(q);
const restored: Quote = restoreQuote({grams:37,amountCents:2});
const recent: Quote = restoreQuote(record);
const event: QuoteCreated = quoteCreated(q);
const manifest: ShipmentManifest = shipmentManifest("1",q);
const currencies: Currency[] = [event.currency,manifest.currency,q.currency];
const receipt: string = receiptLine(q);
// @ts-expect-error Quotes require a currency
const incompleteQuote: Quote = {weight: 1,cents: 2};
// @ts-expect-error Unsupported currency
calculateQuote(p,"CAD");
`;
function run(program, args, cwd) {
  const p = spawnSync(program, args, { cwd, encoding: "utf8", timeout: 30000 });
  if (p.status !== 0)
    throw new Error(
      p.error?.message || p.stdout + p.stderr || String(p.signal),
    );
  return p.stdout;
}
async function grade(task, sources) {
  const dir = await mkdtemp(join(tmpdir(), "astra-ts-quality-"));
  try {
    for (const [name, code] of Object.entries(sources)) {
      if (
        name.split("/").some((s) => !s || s === ".." || s === ".") ||
        name.includes("\\")
      )
        throw new Error("Invalid project member");
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    await writeFile(
      join(dir, "__consumer.ts"),
      typeProbe +
        ({ express: expressProbe, currency: currencyProbe }[task] ?? ""),
    );
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmitOnError: true,
          types: [],
          target: "ES2022",
          module: "Node16",
          moduleResolution: "node16",
          outDir: "out",
        },
        include: ["**/*.ts"],
        exclude: ["out"],
      }),
    );
    run(
      process.execPath,
      [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
      dir,
    );
    const checks = resolve(
      task === "currency"
        ? "scripts/benchmarks/typescript-currency-checks.cjs"
        : "scripts/benchmarks/typescript-quote-checks.cjs",
    );
    const observed = JSON.parse(
      run(
        process.execPath,
        [
          "--permission",
          "--allow-fs-read=" + dir,
          "--allow-fs-read=" + checks,
          checks,
          task,
          join(dir, "out"),
        ],
        dir,
      ),
    );
    return { strictPublicTypes: true, ...observed };
  } catch (e) {
    return { error: String(e.message) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const runs = [];
const pending = [];
for (const name of (await readdir(root)).sort()) {
  const dir = join(root, name);
  if (!existsSync(join(dir, "experiment.json"))) continue;
  const experiment = JSON.parse(await readFile(join(dir, "experiment.json")));
  const { task, access } = experiment;
  const startingModules = task === "currency" ? currencyModules : modules;
  if (task !== "currency" && !Object.hasOwn(tasks, task))
    throw new Error("Unknown benchmark task");
  if (
    !existsSync(join(dir, "sources.json")) ||
    !existsSync(join(dir, "report.json"))
  ) {
    pending.push(name);
    continue;
  }
  const report = JSON.parse(await readFile(join(dir, "report.json")));
  const sources = JSON.parse(await readFile(join(dir, "sources.json")));
  const quality = await grade(task, sources);
  await writeFile(join(dir, "quality.json"), JSON.stringify(quality, null, 2));
  const { tokens, byTool, allToolCalls, taskMs, setupMs, toolMs, resultBytes } =
    report.metrics;
  const results = report.trace.filter((e) => e.kind === "tool_result");
  const editorUsage =
    task === "currency" ? editorTraceMetrics(report.trace) : null;
  if (editorUsage?.aliasBindings) {
    const { replayAliasBytes } = await import(
      "./benchmarks/typescript-alias-replay.mjs"
    );
    editorUsage.aliasReplay = await replayAliasBytes(
      dir,
      startingModules,
      report.trace,
    );
  }
  runs.push({
    task,
    access,
    ...(experiment.block && { block: experiment.block }),
    model: report.config.model,
    effort: report.config.effort,
    status: report.status,
    checksPassed: Object.values(quality).filter((x) => x === true).length,
    quality,
    changed: [
      ...new Set([...Object.keys(startingModules), ...Object.keys(sources)]),
    ].filter((n) => sources[n] !== startingModules[n]),
    completed:
      report.status === "completed" &&
      Object.values(quality).every((x) => x === true),
    tokens,
    uncachedInput: tokens.inputTokens - tokens.cachedInputTokens,
    allToolCalls,
    byTool,
    schemaBytes: Buffer.byteLength(JSON.stringify(report.config.tools)),
    aliasedCalls: report.trace.filter(
      (e) =>
        e.kind === "tool_request" && JSON.stringify(e.arguments).includes('"$'),
    ).length,
    ...editorUsage,
    taskMs,
    setupMs,
    toolMs,
    resultBytes,
    errors: results.filter(
      (e) =>
        !e.success || ["rejected", "stale", "error"].includes(e.result?.status),
    ).length,
    traceDropped: report.traceDropped ?? 0,
  });
}
await writeFile(join(root, "comparison.json"), JSON.stringify(runs, null, 2));
if (pending.length)
  console.log("Awaiting completed evidence for", pending.join(", "));
console.table(
  runs.map((r) => ({
    task: r.task,
    ...(r.block && { block: r.block }),
    access: r.access,
    ...(r.block && { aliasReuses: r.aliasReuses, emits: r.emitCalls }),
    quality: r.checksPassed,
    calls: r.allToolCalls,
    input: r.tokens.inputTokens,
    cached: r.tokens.cachedInputTokens,
    output: r.tokens.outputTokens,
    total: r.tokens.totalTokens,
    seconds: (r.taskMs / 1000).toFixed(1),
    errors: r.errors,
  })),
);
