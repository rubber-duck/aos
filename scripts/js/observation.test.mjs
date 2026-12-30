import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { connect, host } from "./semantic-transport.mjs";

const { outputFiles } = await build({
  entryPoints: ["packages/aos/observation.ts"],
  bundle: true,
  format: "esm",
  write: false,
});
const { otlp, LatencyWatchdog, OtlpExporter, ObservedState } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

const actor = `
import {defineActor,message} from "@aos";
export default defineActor({
 description:{actorType:"fixture",description:"Exercise tracing and an ordinary collector",messages:{
  work:message(["incoming"],"Run instrumented work"),
  "otlp.export":message(["incoming"],"Receive one OTLP JSON request"),
  "done":message(["outgoing"],"Done")
 }},
 initialState:{received:0,last:""},
 async receive(m,ctx){
 if(m.message.type==="otlp.export"){
 const {path,body}=m.message.payload;
 if(!path||!body)throw Error("Missing collector body");
 await ctx.update(s=>{s.received++;s.last=JSON.stringify(body)});
 }else{
 await ctx.span("fixture.part",async()=>{
 await ctx.log("fixture.progress",9,{step:1});
 await ctx.measure("counter","fixture.items",1);
 });
 if(m.message.payload.fail)throw Error("fixture failure");
 }
 await ctx.reply(m,"done",{});
 }
});
`;
test("state fan-out preserves each watch's sequence, identity and recipient", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aos-observation-share-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await host(["source", "--root", root]);
  const clients = [];
  t.after(async () => {
    for (const c of clients) c.close();
    await runtime.close();
  });
  const path = "/source/filesystem";
  const caller = await connect(runtime.endpoint);
  clients.push(caller);
  const subscriptions = [];
  for (const peer of ["first", "second", "third"]) {
    const client = await connect(runtime.endpoint, { peer });
    clients.push(client);
    subscriptions.push(await client.call(path, "_observe.state"));
    if (peer === "first") await caller.call(path, "list");
  }
  await caller.call(path, "list");
  const notices = await Promise.all(
    clients.slice(1).map((c) =>
      c.waitForEvent((e) => e.observation?.record?.payload?.revision === 2, {
        timeoutMs: 5000,
      }),
    ),
  );
  assert.equal(new Set(notices.map((e) => e.id)).size, 3);
  assert.equal(new Set(notices.map((e) => e.to_id)).size, 3);
  for (const [i, event] of notices.entries()) {
    assert.equal(event.observation.watch, subscriptions[i].watch);
    assert.equal(event.observation.request, subscriptions[i].request);
    assert.equal(event.observation.sequence, i === 0 ? 2 : 1);
    assert.deepEqual(event.observation.source, event.from);
    assert.deepEqual(event.observation.record, notices[0].observation.record);
  }
});

test("draining a saturated control link repairs the final state without another edit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aos-observation-backlog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await host(["source", "--root", root]);
  const gate = Promise.withResolvers();
  const clients = [];
  t.after(async () => {
    gate.resolve();
    for (const c of clients) c.close();
    await runtime.close();
  });
  const caller = await connect(runtime.endpoint);
  clients.push(caller);
  const observer = await connect(runtime.endpoint, {
    peer: "observer",
    observationAcks: gate.promise,
  });
  clients.push(observer);
  const path = "/source/filesystem";
  await observer.call(path, "_observe.state");
  // Hold every receipt while the independent caller fills the link. It sends
  // 128 notices ahead of their receipts and keeps 128 more in its queue.
  for (let i = 0; i < 300; i++) await caller.call(path, "list");
  const snapshot = await caller.call(path, "get-state");
  assert.ok(snapshot.observation.dropped.state > 0);
  assert.equal(observer.events.length, 128);
  gate.resolve();
  const notice = await observer.waitForEvent(
    (e) => e.observation?.record.type === "state.resync",
    { timeoutMs: 5000 },
  );
  assert.equal(notice.observation.record.revision, snapshot.revision);
});

test("real worker observations cross a transport and export complete OTLP JSON through a separate receiver", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aos-observation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await host([
    "js",
    "--state",
    root,
    "--root",
    root,
    "--mode",
    "serve-fixture",
    ...[
      "@rust",
      "@python",
      "@typescript",
      "@ipp",
      "@aos/voice",
      "@aos/agy",
      "@aos/muse",
      "@aos/codex",
      "@aos/claude",
      "@aos/agent-runtime",
      "@aos/agent-tools",
      "@aos/code-editor",
      "@aos/filesystem",
      "@aos/process",
    ].flatMap((n) => ["--exclude-package", n]),
  ]);
  const client = await connect(runtime.endpoint);
  t.after(async () => {
    client.close();
    await runtime.close();
  });
  const { call } = client;
  const name = "@test/observation",
    version = "1.0.0",
    registry = "/js/_packages";
  await call(registry, "packages.publish", {
    package: {
      manifest: {
        manifestVersion: 1,
        name,
        version,
        description: "Runtime observation fixture",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^2.0.0" },
      },
      modules: { "./index.ts": actor },
    },
  });
  const spawn = async (address) =>
    (await call(registry, "packages.spawn", { name, version, address })).actor;
  const source = await spawn("/js/source"),
    collector = await spawn("/js/collector");
  const traces = await call(source, "_observe.traces");
  await call(source, "_observe.logs", { filter: { severity: 9 } });
  await call(source, "_observe.metrics");
  const wait = async (match) =>
    client.waitForEvent((e) => e.observation && match(e.observation.record), {
      timeoutMs: 5000,
    });
  await assert.rejects(
    call(source, "work", { fail: true, secret: "never-export" }),
    /fixture failure/,
  );
  const event = await wait(
    (r) => r.type === "span.ended" && r.name === "process",
  );
  const { record, watch } = event.observation;
  assert.equal(record.outcome, "failed");
  assert.equal(watch, traces.watch);
  assert.equal(record.sender.address, "/tester/driver");
  assert.equal(record.target.id, source.id);
  assert.equal(record.target.address, "/remote/source");
  const log = await wait((r) => r.type === "log");
  const custom = await wait(
    (r) => r.name === "fixture.part" && r.type === "span.ended",
  );
  assert.equal(custom.observation.record.parentSpanId, record.spanId);
  assert.equal(log.observation.provenance, "actor");
  assert.equal(log.observation.record.traceId, record.traceId);
  assert.equal(otlp(log).path, "/v1/logs");
  const metric = await wait((r) => r.operations?.work?.errors === 1);
  assert.equal(metric.observation.record.instruments["fixture.items"].value, 1);
  assert.equal(otlp(metric).path, "/v1/metrics");
  const exporter = new OtlpExporter({ call }, collector, 8);
  exporter.observe(event);
  await exporter.flush();
  const result = (await call(collector, "get-state")).state;
  assert.equal(result.received, 1);
  const span = JSON.parse(result.last).resourceSpans[0].scopeSpans[0].spans[0];
  assert.match(span.traceId, /^[a-f0-9]{32}$/);
  assert.match(span.spanId, /^[a-f0-9]{16}$/);
  assert.equal(span.spanId, record.spanId);
  assert.equal(span.status.code, 2);
  assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
  assert.doesNotMatch(result.last, /never-export/);
  const unavailable = new OtlpExporter(
    { call },
    { ...collector, id: collector.id + "-gone" },
    1,
  );
  unavailable.observe(event);
  await unavailable.flush();
  assert.equal(unavailable.rejected, 1);
  assert.equal(unavailable.dropped, 1);
  await call(source, "_unobserve", { watch });
  await call(source, "_unobserve", { watch });
});
test("watchdog isolates latency by operation and treats gaps as unknown", () => {
  const w = new LatencyWatchdog("a", "render", {
    minSamples: 10,
    consecutive: 2,
    queueMs: 10,
    handlerMs: 500,
  });
  const measure = (sequence, count, sum) =>
    w.observe({
      from: { id: "actor" },
      message: {
        payload: {
          signal: "metrics",
          watch: "a",
          sequence,
          record: {
            operations: {
              render: {
                returned: count,
                queueMs: { count, sum: 0 },
                handlerMs: { count, sum },
              },
            },
          },
        },
      },
    }).status;
  assert.equal(measure(1, 100, 10000), "unknown");
  assert.equal(measure(2, 110, 20000), "unknown");
  assert.equal(measure(3, 120, 30000), "slow-handler");
  assert.equal(measure(5, 130, 31000), "unknown");
  for (let i = 1; i <= 19; i++)
    assert.equal(measure(5 + i, 130 + i, 31000 + i * 1000), "unknown");
  assert.equal(measure(25, 150, 51000), "slow-handler");
});
test("inspection snapshots cover early deltas, repair gaps and never follow a replacement", async () => {
  const source = { id: "worker", address: "/js/worker" };
  let n = 0,
    snapshot = { revision: 3, state: { counter: 3, old: true } };
  const view = new ObservedState(
    {
      observe: async () => ({ source, watch: String(++n), sequence: 0 }),
      call: async () => {
        if (!snapshot) throw Error("unavailable");
        return snapshot;
      },
      unobserve: async () => {},
    },
    source,
  );
  await view.attach();
  const change = (watch, sequence, revision, from = source) =>
    view.receive({
      from,
      message: {
        payload: {
          watch,
          signal: "state",
          sequence,
          record: {
            type: "state-changed",
            payload: {
              revision,
              baseRevision: revision - 1,
              set: { counter: revision },
              remove: ["old"],
            },
          },
        },
      },
    });
  await change("1", 1, 2);
  assert.equal(view.state.counter, 3);
  await change("1", 2, 4);
  assert.deepEqual(view.state, { counter: 4 });
  snapshot = { revision: 8, state: { counter: 8 } };
  await change("1", 4, 7);
  assert.equal(view.revision, 8);
  assert.equal(await change("1", 5, 9), false);
  assert.equal(await change("2", 1, 9, { ...source, id: "new" }), false);
  snapshot = null;
  await assert.rejects(change("2", 1, 10), /unavailable/);
  assert.equal(view.stale, true);
  await view.close();
});
