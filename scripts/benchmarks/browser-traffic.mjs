import { BrowserHost } from "../../runtime/browser/host.mjs";
import { watchTraffic } from "../../apps/ipp/web/traffic.mjs";

const spec = {
  actorType: "probe",
  description: "Benchmark",
  messages: {
    echo: {
      description: "Echo",
      directions: ["incoming"],
      schema: { type: "object" },
    },
    result: {
      description: "Echo result",
      directions: ["outgoing"],
      schema: { type: "object" },
    },
  },
};

async function measure({ operation, observe }) {
  const host = await BrowserHost.create({
    wasmModule: "/work/browser/release/aos_browser.js",
    namespace: "/local",
    localRoots: ["/apps", "/world"],
    trustedActors: true,
    storage: crypto.randomUUID(),
  });
  try {
    let displayed = false;
    let invalid = false;
    if (observe) {
      const traffic = watchTraffic(host, "/server", {
        isAgent: () => false,
        placeOf: (path) => path,
        show(signals) {
          // Every question goes the same way and is answered.
          for (const { kind, from, to } of signals) {
            displayed = true;
            if (
              kind !== "answer" &&
              (kind !== "ask" ||
                from !== "/apps/sender" ||
                to !== "/apps/probe")
            )
              invalid = true;
          }
        },
      });
      await traffic.ready;
      if (!host.router.observed) throw Error("Traffic observer did not start");
    }
    const tap = host.entries.get("/local/_traffic");
    const probe = host.register("/apps/probe", spec, (request) =>
      host.reply(probe, request, "result", request.message.payload),
    );
    const visible = operation === "echo";
    const sender = visible && host.register("/apps/sender", spec, () => {});
    async function batch(count) {
      const start = performance.now();
      for (let i = 0; i < count; i++) {
        if (visible) {
          const reply = await host.rpc(sender, probe.actor, operation, {
            ok: true,
          });
          if (!reply.ok) throw Error("Missing echo");
        } else {
          const reply = await host.call(probe.actor, operation, {});
          if (reply.revision !== 0) throw Error("Unexpected state");
        }
        await probe.queue;
        if (tap) await tap.queue;
      }
      const elapsed = performance.now() - start;
      if (host.errors.length) throw Error(host.errors.join("\n"));
      return elapsed / count;
    }
    // Warm past token capacity, then time serial calls with no instrumentation.
    await batch(1200);
    const batchesMs = [];
    for (let i = 0; i < 9; i++) batchesMs.push(await batch(100));
    const core = host.core;
    const calls = {};
    const notices = {};
    // Count notifications at the listener. Local deliveries can be admitted
    // inside drain without a separate accept call from JavaScript.
    const handler = tap?.handler;
    if (tap) {
      tap.handler = (event) => {
        const { type } = event.message.payload.record;
        notices[type] = (notices[type] ?? 0) + 1;
        return handler(event);
      };
    }
    host.core = (request) => {
      const { op } = request;
      calls[op] = (calls[op] ?? 0) + 1;
      return core(request);
    };
    const instrumented = 200;
    await batch(instrumented);
    host.core = core;
    if (tap) tap.handler = handler;
    if (
      (notices["route.accepted"] ?? 0) !==
      (visible && observe ? instrumented * 2 : 0)
    )
      throw Error("Unexpected number of traffic notices");
    if (core({ op: "pending" })) throw Error("Unfinished deliveries");
    // Let the last batch for the World leave outside the measured interval.
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (invalid || displayed !== (visible && observe))
      throw Error("Unexpected traffic display");
    for (const counts of [calls, notices])
      for (const key of Object.keys(counts)) counts[key] /= instrumented;
    return { batchesMs, calls, notices, displayed };
  } finally {
    await host.close();
  }
}

self.onmessage = async ({ data }) => {
  try {
    self.postMessage(await measure(data));
  } catch (error) {
    self.postMessage({ error: String(error.stack ?? error) });
  }
};
