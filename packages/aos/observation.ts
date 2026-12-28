// OTLP/HTTP JSON mapping. Keep it outside the dispatch path. Every finished
// span is self-contained, including when a live start notification was lost.
import type {
  ActorRef,
  Context,
  Json,
  ObjectValue,
  Observation,
  Watch,
} from "./index";
type Fields = Record<string, string | boolean | number>;
function attributes(fields: Fields) {
  return Object.entries(fields).map(([key, v]) => ({
    key,
    value: {
      [typeof v === "string"
        ? "stringValue"
        : typeof v === "boolean"
          ? "boolValue"
          : "doubleValue"]: v,
    },
  }));
}
function nanos(ms: Json) {
  return (
    String(Math.floor(Number(ms))) +
    String(Math.floor((Number(ms) % 1) * 1000000)).padStart(6, "0")
  );
}
function metrics(r: ObjectValue) {
  const base = {
    timeUnixNano: nanos(r.time),
    startTimeUnixNano: nanos(r.startTime),
  };
  const metrics: ObjectValue[] = [];
  function point(
    name: string,
    type: string,
    value: Json,
    unit: string,
    labels: Fields = {},
  ) {
    const data = { ...base, attributes: attributes(labels) };
    if (type === "histogram") {
      const h = value as ObjectValue;
      metrics.push({
        name,
        unit,
        histogram: {
          aggregationTemporality: 2,
          dataPoints: [
            {
              ...data,
              count: String(h.count),
              sum: h.sum,
              bucketCounts: (h.bucketCounts as number[]).map(String),
              explicitBounds: r.boundsMs,
            },
          ],
        },
      });
    } else {
      const dataPoints = [{ ...data, asDouble: Number(value) }];
      metrics.push({
        name,
        unit,
        ...(type === "counter"
          ? {
              sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints },
            }
          : { gauge: { dataPoints } }),
      });
    }
  }
  for (const [k, v] of Object.entries(r.operations as ObjectValue)) {
    for (const [name, value] of Object.entries(v as ObjectValue)) {
      const hist = typeof value === "object";
      point(
        "aos.delivery." + name,
        hist ? "histogram" : "counter",
        value,
        hist ? "ms" : "1",
        { "messaging.operation.name": k },
      );
    }
  }
  for (const name of ["outstanding", "oldestMs", "inboxFull", "hostFull"])
    point("aos." + name, "gauge", r[name], name === "oldestMs" ? "ms" : "1");
  for (const [signal, value] of Object.entries(r.dropped as ObjectValue))
    point("aos.dropped", "counter", value, "1", { signal });
  for (const [name, v] of Object.entries(r.instruments as ObjectValue)) {
    const i = v as ObjectValue;
    point("actor." + name, String(i.type), i.value, String(i.unit ?? "1"));
  }
  return metrics;
}
export function otlp(
  event: Observation,
): { path: string; body: ObjectValue } | undefined {
  const { signal, provenance, record: r } = event.message.payload;
  const resource = {
    attributes: attributes({
      "service.name": "aos",
      "service.instance.id": event.from.id,
      "aos.actor.address": event.from.address,
    }),
  };
  const scope = { name: "aos." + provenance };
  const timeUnixNano = nanos(r.time);
  const fields: Fields = {};
  for (const [key, x] of Object.entries((r.attributes ?? {}) as ObjectValue))
    if (
      typeof x === "number" ||
      typeof x === "boolean" ||
      typeof x === "string"
    )
      fields["actor." + key] = x;
  const trace = { traceId: r.traceId, spanId: r.spanId };
  if (signal === "traces" && r.type === "span.ended") {
    if (typeof r.messageId === "string")
      fields["messaging.message.id"] = r.messageId;
    for (const key of ["sender", "target"]) {
      const ref = r[key] as ActorRef | null;
      if (ref?.id) fields["aos." + key + ".id"] = ref.id;
    }
    if (typeof r.queueMs === "number") fields["aos.queue.ms"] = r.queueMs;
    if (typeof r.outcome === "string") fields["aos.outcome"] = r.outcome;
    const span = {
      ...trace,
      ...(r.parentSpanId ? { parentSpanId: r.parentSpanId } : {}),
      name: String(r.operation),
      kind: r.name === "process" ? 5 : r.name === "send" ? 4 : 1,
      startTimeUnixNano: nanos(r.startTime),
      endTimeUnixNano: timeUnixNano,
      attributes: attributes(fields),
      status: { code: r.outcome === "failed" ? 2 : 0 },
    };
    return {
      path: "/v1/traces",
      body: {
        resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [span] }] }],
      },
    };
  }
  if (signal === "metrics")
    return {
      path: "/v1/metrics",
      body: {
        resourceMetrics: [
          { resource, scopeMetrics: [{ scope, metrics: metrics(r) }] },
        ],
      },
    };
  if (signal === "logs")
    return {
      path: "/v1/logs",
      body: {
        resourceLogs: [
          {
            resource,
            scopeLogs: [
              {
                scope,
                logRecords: [
                  {
                    ...trace,
                    timeUnixNano,
                    severityNumber: r.severity,
                    body: { stringValue: r.name },
                    attributes: attributes(fields),
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  return undefined;
}
/** Use a root context. The destination must separately authorize otlp.export.
 * A blocked destination never holds source leases or grows a retry queue. */
export class OtlpExporter {
  private collecting: Observation[] = [];
  private busy = false;
  dropped = 0;
  rejected = 0;
  constructor(
    private ctx: Pick<Context, "call">,
    private destination: ActorRef,
    private batchSize: number,
  ) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1)
      throw Error("Expected a positive export batch size");
  }
  observe(event: Observation) {
    if (
      event.from.id === this.destination.id ||
      !["logs", "traces", "metrics"].includes(event.message.payload.signal)
    )
      return;
    if (this.collecting.length >= this.batchSize) {
      this.dropped++;
      return;
    }
    this.collecting.push(event);
    if (this.collecting.length === 1)
      void Promise.resolve().then(() => this.flush());
  }
  async flush() {
    if (this.busy || !this.collecting.length) return;
    this.busy = true;
    const events = this.collecting.splice(0);
    try {
      const batches = new Map<string, ObjectValue>();
      for (const e of events) {
        const item = otlp(e);
        if (!item) continue;
        const old = batches.get(item.path);
        if (old) {
          const key = Object.keys(item.body)[0];
          (old[key] as Json[]).push(...(item.body[key] as Json[]));
        } else batches.set(item.path, item.body);
      }
      for (const [path, body] of batches) {
        try {
          await this.ctx.call(this.destination, "otlp.export", { path, body });
        } catch {
          this.rejected++;
          this.dropped += (Object.values(body)[0] as Json[]).length;
        }
      }
    } finally {
      this.busy = false;
      if (this.collecting.length) void this.flush();
    }
  }
}
/** One registration and operation per watchdog. Consecutive cumulative
 * aggregates give unbiased deltas even when traces are sampled. */
export class LatencyWatchdog {
  private previous?: ObjectValue;
  private slow = 0;
  private sequence = 0;
  constructor(
    private watch: string,
    private operation: string,
    private policy: {
      minSamples: number;
      consecutive: number;
      queueMs: number;
      handlerMs: number;
    },
  ) {}
  observe(event: Observation) {
    const p = event.message.payload;
    if (p.watch !== this.watch || p.signal !== "metrics") return;
    const m = (p.record.operations as ObjectValue)[
      this.operation
    ] as ObjectValue;
    const previous = this.previous;

    const gap = p.sequence !== ++this.sequence;
    this.sequence = p.sequence;
    const result = (status: string) => ({
      source: event.from,
      operation: this.operation,
      status,
    });
    if (
      !previous ||
      !m ||
      gap ||
      Number(m.returned) < Number(previous.returned)
    ) {
      this.previous = m;
      this.slow = 0;
      return result("unknown");
    }
    for (const key of ["queueMs", "handlerMs"] as const) {
      const a = previous[key] as ObjectValue,
        b = m[key] as ObjectValue;
      const n = Number(b.count) - Number(a.count);
      if (
        n >= this.policy.minSamples &&
        (Number(b.sum) - Number(a.sum)) / n > this.policy[key]
      ) {
        this.previous = m;
        return result(
          ++this.slow >= this.policy.consecutive
            ? key === "queueMs"
              ? "backlog"
              : "slow-handler"
            : "unknown",
        );
      }
    }
    if (Number(m.returned) - Number(previous.returned) < this.policy.minSamples)
      return result("unknown");
    this.previous = m;
    this.slow = 0;
    return result("ok");
  }
}

/** One public inspection view. Call attach from a serialized handler or
 * startup, forward receiveObservation here and close on explicit detach.
 * A new registration always needs a new instance and an explicit ActorRef.
 */
export class ObservedState {
  private watch?: Watch;
  private sequence = 0;
  stale = true;
  revision = 0;
  state: ObjectValue = {};
  constructor(
    private ctx: Pick<Context, "call" | "observe" | "unobserve">,
    readonly source: ActorRef,
  ) {}
  async attach() {
    this.stale = true;
    const watch = await this.ctx.observe(this.source, "state");
    this.watch = watch;
    this.sequence = watch.sequence;
    const snapshot = await this.ctx.call(this.source, "get-state");
    if (this.watch !== watch) return;
    const { state, revision } = snapshot;
    if (
      typeof revision !== "number" ||
      revision < this.revision ||
      !state ||
      typeof state !== "object" ||
      Array.isArray(state)
    )
      throw Error("Invalid inspection snapshot");
    this.state = state;
    this.revision = revision;
    this.stale = false;
  }
  async receive(event: Observation) {
    const p = event.message.payload;
    if (
      !this.watch ||
      event.from.id !== this.source.id ||
      event.from.address !== this.source.address ||
      p.signal !== "state" ||
      p.watch !== this.watch.watch ||
      p.sequence <= this.sequence
    )
      return false;
    const delta = p.record.payload as ObjectValue;
    const gap = p.sequence !== this.sequence + 1;
    this.sequence = p.sequence;
    if (this.stale || gap || p.record.type === "state.resync")
      await this.attach();
    else if (
      typeof delta?.revision !== "number" ||
      delta.revision > this.revision
    ) {
      if (
        delta?.baseRevision !== this.revision ||
        delta.revision !== this.revision + 1
      )
        await this.attach();
      else {
        const next = { ...this.state, ...(delta.set as ObjectValue) };
        for (const key of delta.remove as string[]) delete next[key];
        this.state = next;
        this.revision = delta.revision;
      }
    }
    return true;
  }
  async close() {
    const current = this.watch;
    this.watch = undefined;
    this.stale = true;
    if (current) await this.ctx.unobserve(current);
  }
}
