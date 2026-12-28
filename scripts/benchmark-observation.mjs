// Run from the repository root after building the matching native host.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { host, connect } from "./js/semantic-transport.mjs";

const args = process.argv.slice(2);
const profile = args.includes("--release") ? "release" : "debug";
const positional = args.filter((arg) => arg !== "--release");
if (positional.length > 1)
  throw Error(
    "Usage: node scripts/benchmark-observation.mjs [--release] [requests]",
  );
const requests = Number(positional[0] ?? 300);
if (!Number.isSafeInteger(requests) || requests < 1)
  throw Error("Expected a positive number of list requests");

function percentiles(ms) {
  ms.sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => ["p" + p, ms[Math.floor((ms.length * p) / 100)]]),
  );
}
async function run(observers, { rejectAfterMs, trace = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "aos-observation-"));
  const clients = [];
  let server;
  try {
    server = await host(
      ["source", "--root", root],
      undefined,
      `target/${profile}/aos-native`,
    );
    const client = await connect(server.endpoint);
    clients.push(client);
    const target = "/source/filesystem";
    await client.call(target, "health");
    for (let i = 1; i <= observers; i++) {
      const observer = await connect(server.endpoint, {
        peer: String(i),
        rejectAfterMs,
      });
      clients.push(observer);
      await observer.call(target, "_observe.state");
    }
    if (trace) await client.call(target, "_observe.traces");
    const rss = () =>
      process.platform === "linux"
        ? Number(
            readFileSync("/proc/" + server.pid + "/status", "utf8").match(
              /VmRSS:\s+(\d+)/,
            )[1],
          )
        : undefined;
    async function loop(count) {
      const ms = [];
      for (let i = 0; i < count; i++) {
        const start = performance.now();
        await client.call(target, "list");
        ms.push(performance.now() - start);
      }
      return ms;
    }
    const firstRequest = performance.now();
    await loop(15);
    const beforeKiB = rss(),
      start = performance.now();
    const ms = await loop(requests);
    const elapsed = performance.now() - start;
    // Measure delivery separately from the timed requests. A rejecting peer
    // can still have outstanding negative acknowledgements at this sample.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const { metrics } = await client.call(target, "_observe.metrics");
    const spans = client.events
      .map((e) => e.observation?.record)
      .filter(
        (e) =>
          e?.type === "span.ended" &&
          e.name === "process" &&
          e.operation === "list",
      );
    console.log(
      JSON.stringify({
        profile,
        observers,
        rejectAfterMs,
        trace,
        requests,
        perSecond: (requests * 1000) / elapsed,
        roundTripMs: percentiles(ms),
        beforeKiB,
        afterKiB: rss(),
        received: clients.slice(1).map((w) => w.events.length),
        state: clients.slice(1).map((w) => {
          const first = w.events[0];
          const last = w.events.at(-1)?.observation?.record;
          return {
            firstNoticeMs: first ? w.receivedAt(first) - firstRequest : null,
            lastRevision: last?.payload?.revision ?? last?.revision ?? null,
            resyncs: w.events.filter(
              (e) => e.observation?.record.type === "state.resync",
            ).length,
          };
        }),
        dropped: metrics.dropped,
        accepted: metrics.operations.list.accepted,
        ...(trace && {
          spans: spans.length,
          queueMs: percentiles(spans.map((s) => s.queueMs)),
          handlerMs: percentiles(spans.map((s) => s.durationMs)),
        }),
      }),
    );
  } finally {
    for (const c of clients) c.close();
    await server?.close();
    rmSync(root, { recursive: true });
  }
}
for (const count of [0, 1, 3]) await run(count);
await run(1, { rejectAfterMs: 50 });
await run(0, { trace: true });
