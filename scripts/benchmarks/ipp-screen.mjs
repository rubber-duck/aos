// One scoped, nested Codex actor edits a scratch copy across all turns.
import assert from "node:assert/strict";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "@playwright/test";
import { compileScreen } from "../../apps/ipp/compile.mjs";
import { collectSessionReport } from "../js/benchmark-session.mjs";
import { startAppServer } from "../js/ipp-app-server.mjs";
import { host, connect } from "../js/semantic-transport.mjs";
import { reviewRoles } from "../js/review-roles.mjs";

const out = await mkdtemp(resolve("work/ipp-trial-"));
const root = resolve(out, "inputs");
const bundle = resolve(out, "browser");
await mkdir(root);
await cp("work/ipp-app/browser", bundle, { recursive: true });
for (const file of ["screen.ts", "drawing.ts"])
  await copyFile(resolve("apps/ipp/screen", file), resolve(root, file));

async function render(turn, metrics, submitted) {
  const source = await readFile(resolve(root, "screen.ts"), "utf8");
  await writeFile(resolve(turn, "screen.ts"), source);
  const started = performance.now();
  const build = await compileScreen("browser", source);
  await writeFile(resolve(bundle, "screen.json"), build);
  const compiled = performance.now();
  metrics.compileMs = compiled - started;
  metrics.build = JSON.parse(build).id;
  const server = await startAppServer(bundle);
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 960, height: 680 } });
    await page.goto(new URL("#screen", server.url).href);
    await page.fill("input", server.code);
    await page.click("button[type=submit]");
    await page.waitForSelector("canvas[data-sequence],#status a:visible");
    if (!(await page.locator("canvas[data-sequence]").count()))
      throw Error(await page.locator("#status").textContent());
    const observed = performance.now();
    metrics.launchToFrameMs = observed - compiled;
    metrics.promptToFrameMs = observed - submitted;
    metrics.navigation = await page.evaluate(() =>
      performance.getEntriesByType("measure").map((entry) => entry.toJSON()),
    );
    await page.screenshot({ path: resolve(turn, "screen.png") });
  } finally {
    await page?.close();
    await server.close();
  }
}

const parent = "/js/screen-benchmark";
const child = `${parent}/codex`;
const parentSource = `import {defineActor,message} from "@aos";
export default defineActor({
  description: {actorType:"timing-probe",description:"Start a nested timing probe", messages:{
    "probe.start":message(["incoming"],"Spawn the configured nested Codex actor"),
    "probe.started":message(["outgoing"],"Spawn receipt")
  }}, initialState:{},
  async receive(request,ctx) {
    const spawned=await ctx.call("/js/_packages","packages.spawn",{name:"@aos/codex",version:"^1.0.0",address:ctx.address+"/codex",authority:"scoped",grants:request.message.payload.grants,options:{processService:"/js/os/process",filesystem:"/js/filesystem",captureTrace:true,readOnly:false,toolProfile:"full"}});
    await ctx.reply(request,"probe.started",spawned);
  }
});`;
const start = performance.now();
let runtime, peer, browser;
const result = { actor: child, model: null, setupMs: null, turns: [] };
try {
  browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
  runtime = await host([
    "js",
    "--root",
    root,
    "--writable",
    "--state",
    resolve(out, "actor-state"),
    "--mode",
    "serve",
  ]);
  peer = await connect(runtime.endpoint);
  const roles = await reviewRoles(peer, "fs", { writable: true });
  await peer.call("/js/_packages", "packages.publish", {
    package: {
      manifest: {
        manifestVersion: 1,
        name: "@probe/timing",
        description: "Parent for a nested timing probe",
        version: "1.0.0",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^1.5.0" },
      },
      modules: { "./index.ts": parentSource },
    },
  });
  await peer.call("/js/_packages", "packages.spawn", {
    name: "@probe/timing",
    version: "1.0.0",
    address: parent,
  });
  const childResult = await peer.call(parent, "probe.start", {
    grants: roles.grants,
  });
  await roles.grantInboxRegistration(childResult.actor);
  for (const feed of ["_events", "_state-changes"])
    await peer.call(`${child}/${feed}`, "subscribe");
  const baseline = (await peer.call(child, "get-state")).state;
  assert.ok(baseline.session);
  result.model = baseline.model;
  result.setupMs = performance.now() - start;
  console.log(
    `Live Codex ready. Enter one edit per line or exit. Results in ${out}`,
  );
  const lines = createInterface({ input: process.stdin });
  for await (const prompt of lines) {
    if (prompt === "exit") break;
    if (!prompt.trim()) continue;
    const turn = resolve(out, `turn-${result.turns.length + 1}`);
    await mkdir(turn);
    const metrics = {};
    const submitted = performance.now();
    const { request } = await peer.call(child, "review", {
      prompt: `Only edit screen.ts. Keep the drawing.ts API and both layouts. ${prompt}`,
    });
    metrics.acceptedMs = performance.now() - submitted;
    const completion = await peer.waitForCompletion(request);
    metrics.agentMs = peer.receivedAt(completion) - submitted;
    const record = { request, prompt, metrics };
    if (completion.message.payload.status === "completed") {
      try {
        await render(turn, metrics, submitted);
      } catch (error) {
        record.error = String(error).slice(0, 2000);
      }
    }
    const report = await collectSessionReport({
      client: peer,
      address: child,
      output: turn,
      report: {
        completion: completion.message.payload,
        metrics: { ...metrics },
        trace: [],
      },
    });
    record.status = report.status;
    record.answer = report.text;
    record.sameThread =
      (await peer.call(child, "get-state")).state.session === baseline.session;
    record.traceDropped = report.traceDropped;
    record.toolCalls = report.toolMetrics.toolCalls;
    result.turns.push(record);
    await writeFile(resolve(out, "run.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(record, null, 2));
  }
} finally {
  process.stdin.pause();
  peer?.close();
  await browser?.close();
  await runtime?.close();
}
