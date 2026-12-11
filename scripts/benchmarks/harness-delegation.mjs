import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect, host } from "../js/semantic-transport.mjs";

const output = resolve(
  process.argv[2] ?? "work/benchmarks/delegation-" + Date.now(),
);
const delay = 400,
  repetitions = 5,
  widths = [1, 4];
const samples = [];
const worker = `
import {defineActor,message} from "@aos";
export default defineActor({
  description:{actorType:"bench-worker",description:"Return a checked value after a fixed delay",messages:{
    compute:message(["incoming"],"Compute"), computed:message(["outgoing"],"Computed value")
  }},initialState:{},
  async receive(req,ctx) {
    const {run,slot,delay}=req.message.payload;
    const started=Date.now();
    await ctx.sleep(Number(delay));
    await ctx.reply(req,"computed",{run,slot,value:(Number(slot)+1)**2,started,finished:Date.now()});
  }
});`;
const root = await mkdtemp(join(tmpdir(), "aos-worker-bench-"));
await mkdir(output, { recursive: true });
let runtime, client;
async function review(address, prompt) {
  const start = performance.now();
  const since = client.events.length;
  const accepted = await client.call(address, "review", { prompt });
  for (;;) {
    const events = client.events.slice(since);
    const done = events.find(
      (e) =>
        e.message.type === "review-complete" &&
        e.message.payload.request === accepted.request,
    );
    if (done) {
      const elapsedMs = performance.now() - start;
      assert.equal(
        done.message.payload.status,
        "completed",
        JSON.stringify(done.message.payload),
      );
      const phases = events.map((e) => e.message.payload.phase);
      const provider = address.split("/").at(-1);
      return {
        text: done.message.payload.text,
        elapsedMs,
        toolCalls: phases.filter((p) => p === provider + ".tool-request")
          .length,
        generations: phases.filter(
          (p) =>
            p === provider + ".turn-started" || p === provider + ".resumed",
        ).length,
      };
    }
    if (!client.connected || performance.now() - start > 60000)
      throw new Error("Missing benchmark completion: " + prompt);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
function peakOverlap(answers) {
  const edges = answers
    .flatMap((a) => [
      [a.started, 1],
      [a.finished, -1],
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let peak = 0,
    live = 0;
  for (const [, change] of edges) {
    live += change;
    peak = Math.max(peak, live);
  }
  return peak;
}
const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
  runtime = await host([
    "js",
    "--root",
    root,
    "--state",
    join(root, "state"),
    "--mode",
    "serve-fixture",
    ...["@rust", "@python", "@ipp", "@typescript", "@aos/voice"].flatMap(
      (n) => ["--exclude-package", n],
    ),
  ]);
  client = await connect(runtime.endpoint);
  const packages = "/js/_packages";
  await client.call(packages, "packages.publish", {
    package: {
      manifest: {
        manifestVersion: 1,
        name: "@bench/worker",
        version: "1.0.0",
        description: "Controlled delegation benchmark",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^1.0.0" },
      },
      modules: { "./index.ts": worker },
    },
  });
  for (let slot = 0; slot < Math.max(...widths); slot++)
    await client.call(packages, "packages.spawn", {
      address: `/js/bench-worker-${slot}`,
      name: "@bench/worker",
      version: "1.0.0",
    });
  for (const provider of ["codex", "claude", "agy", "muse"]) {
    const address = `/js/${provider}`;
    await client.call(packages, "packages.spawn", {
      address,
      name: `@aos/${provider}`,
      version: "^1.0.0",
      options: {
        fixture: true,
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
      },
    });
    await client.call(address + "/_events", "subscribe");
    for (const width of widths) {
      for (let iteration = 0; iteration <= repetitions; iteration++) {
        for (const mode of iteration % 2
          ? ["async", "sync"]
          : ["sync", "async"]) {
          const run = `${provider}-${width}-${iteration}-${mode}`;
          const { text, ...timing } = await review(
            address,
            "bench-delegation " + JSON.stringify({ run, width, delay, mode }),
          );
          const answers = JSON.parse(text);
          assert.deepEqual(
            answers.map((a) => [a.run, a.slot, a.value]),
            Array.from({ length: width }, (_, slot) => [
              run,
              slot,
              (slot + 1) ** 2,
            ]),
          );
          assert.equal(timing.toolCalls, width);
          const sample = {
            provider,
            width,
            iteration,
            mode,
            warmup: iteration === 0,
            ...timing,
            peakWorkers: peakOverlap(answers),
            answers,
          };
          assert.equal(sample.peakWorkers, mode === "sync" ? 1 : width);
          samples.push(sample);
        }
      }
      console.log(`${provider} ${width} worker(s) verified`);
    }
  }
  const groups = [];
  for (const provider of ["codex", "claude", "agy", "muse"])
    for (const width of widths) {
      const group = { provider, width };
      for (const mode of ["sync", "async"]) {
        const rows = samples.filter(
          (r) =>
            r.provider === provider &&
            r.width === width &&
            r.mode === mode &&
            !r.warmup,
        );
        group[mode] = {
          medianMs: median(rows.map((r) => r.elapsedMs)),
          minMs: Math.min(...rows.map((r) => r.elapsedMs)),
          maxMs: Math.max(...rows.map((r) => r.elapsedMs)),
          medianGenerations: median(rows.map((r) => r.generations)),
          medianCalls: median(rows.map((r) => r.toolCalls)),
          medianPeakWorkers: median(rows.map((r) => r.peakWorkers)),
        };
      }
      group.speedup = group.sync.medianMs / group.async.medianMs;
      groups.push(group);
    }
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(
      { fixture: true, delay, repetitions, widths, groups, samples },
      null,
      2,
    ) + "\n",
  );
  console.log(JSON.stringify(groups));
} finally {
  client?.close();
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
}
