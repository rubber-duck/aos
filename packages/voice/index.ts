import {
  type Context,
  defineActor,
  type Json,
  type Message,
  message,
  type ObjectValue,
} from "@aos";
import { realtime, voiceControls } from "@aos/agent-runtime";

type Worker = {
  address: string;
  id: string;
  provider: string;
  revision: number;
  work: ObjectValue | null;
  updatedAt: number;
  stale: boolean;
};
const workers = new Map<string, Worker>();
const watches = new Map<string, import("@aos").Watch>();
let root: Context;
let voice: ReturnType<typeof realtime>;
const object = (properties: ObjectValue = {}, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const text = { type: "string", minLength: 1, maxLength: 8192 };
export const tools = [
  {
    name: "aos_delegate",
    description:
      "Delegate a task to a discovered text worker. Acceptance means queued, not completed.",
    inputSchema: object({ address: text, prompt: text }, ["address", "prompt"]),
  },
  {
    name: "aos_work_status",
    description:
      "Inspect current worker summaries and freshness without interrupting them. Refresh if needed.",
    inputSchema: object({ refresh: { type: "boolean" } }),
  },
  {
    name: "aos_work_history",
    description:
      "Read persisted task outcomes from a worker; pass workId for details, otherwise list recent work.",
    inputSchema: object({ address: text, workId: text }, ["address"]),
  },
  {
    name: "aos_reply_to_work",
    description:
      "Send user input correlated to a worker task. This queues a follow-up; it does not resume a suspended provider call.",
    inputSchema: object({ address: text, workId: text, text }, [
      "address",
      "workId",
      "text",
    ]),
  },
];
async function publish(): Promise<void> {
  const values = [...workers.values()];
  await root.update((s) => {
    s.workers = values as unknown as Json;
  });
}
async function snapshot(worker: Worker): Promise<void> {
  try {
    const state = await root.call(worker, "get-state");
    if ((state.revision as number) < worker.revision) return;
    worker.revision = state.revision as number;
    worker.work = ((state.state as ObjectValue).work ??
      null) as ObjectValue | null;
    worker.updatedAt = Date.now();
    worker.stale = false;
  } catch {
    worker.stale = true;
  }
}
async function discover(): Promise<void> {
  const found = new Set<string>();
  const hosts =
    (root.options.hosts as string[] | undefined) ?? (await root.hosts());
  for (const host of hosts) {
    try {
      const catalog = await root.call(`${host}/_registry`, "registry.list");
      for (const actor of catalog.actors as ObjectValue[]) {
        const address = actor.address as string;
        if (address.includes("/_") || address === root.address) continue;
        const details = await root.describe(address);
        const description = details.description as ObjectValue;
        const provider = description.actorType as string;
        const messages = description.messages as ObjectValue;
        if (!messages.review || !messages["work.get"] || !messages["work.list"])
          continue;
        if (!["codex", "claude", "agy", "muse"].includes(provider)) continue;
        found.add(address);
        const existing = workers.get(address);
        if (
          existing?.id === actor.id &&
          !existing.stale &&
          ["state", "activity"].every(
            (signal) =>
              watches.get(address + ":" + signal)?.source.id === actor.id,
          )
        ) {
          await snapshot(existing);
          continue;
        }
        if (workers.size >= 16 && !existing) continue;
        const worker: Worker = {
          address,
          id: actor.id as string,
          provider,
          revision: 0,
          work: null,
          updatedAt: 0,
          stale: true,
        };
        workers.set(address, worker);
        for (const signal of ["state", "activity"] as const) {
          const watch = await root.observe({ address, id: worker.id }, signal);
          watches.set(address + ":" + signal, watch);
        }
        await snapshot(worker);
      }
    } catch (error) {
      await root.emit("voice.discovery-failed", "Host discovery failed", {
        host,
        error: String(error),
      });
    }
  }
  for (const [address, worker] of workers)
    if (!found.has(address)) worker.stale = true;
  await publish();
}
async function status(refresh = false): Promise<ObjectValue> {
  if (refresh) {
    for (const worker of workers.values()) await snapshot(worker);
    await publish();
  }
  return {
    phase: root.state.phase,
    media: root.state.media ?? null,
    workers: [...workers.values()].map((w) => ({
      ...w,
      stale: w.stale || Date.now() - w.updatedAt > 10000,
    })),
    at: Date.now(),
  } as unknown as ObjectValue;
}
function workerAt(address: string): Worker {
  const worker = workers.get(address);
  if (!worker) throw new Error("Unknown worker; run voice.discover first");
  if (worker.stale) throw new Error("Worker view is stale; refresh first");
  return worker;
}
async function delegate(
  ctx: Context,
  address: string,
  prompt: string,
  parent?: string,
): Promise<ObjectValue> {
  const worker = workerAt(address);
  const accepted = await ctx.call(worker, "review", { prompt });
  const task = {
    address,
    workerId: worker.id,
    workId: accepted.request,
    parent: parent ?? null,
    prompt: prompt.slice(0, 400),
    acceptedAt: Date.now(),
  };
  await ctx.update((s) => {
    s.delegations = [...(s.delegations as Json[]), task].slice(-32);
  });
  await ctx.emit("voice.delegated", "Worker accepted a task", task);
  return task;
}
async function invoke(
  name: string,
  args: ObjectValue,
  ctx = root,
): Promise<Json> {
  switch (name) {
    case "aos_delegate":
      return delegate(ctx, args.address as string, args.prompt as string);
    case "aos_work_status":
      return status(args.refresh === true);
    case "aos_work_history": {
      workerAt(args.address as string);
      return ctx.call(
        args.address as string,
        args.workId ? "work.get" : "work.list",
        args.workId ? { id: args.workId } : { limit: 8 },
      );
    }
    case "aos_reply_to_work": {
      workerAt(args.address as string);
      const work = await ctx.call(args.address as string, "work.get", {
        id: args.workId,
      });
      return delegate(
        ctx,
        args.address as string,
        `User follow-up for task ${args.workId} (${String(work.objective).slice(0, 300)}):\n${args.text}`,
        args.workId as string,
      );
    }
    default:
      throw new Error("Tool outside voice AOS allowlist");
  }
}
export default defineActor({
  description: {
    actorType: "voice",
    description:
      "Voice interface to text agents; bounded work summaries and independent audio lifecycle",
    messages: {
      "voice.discover": message(
        ["incoming"],
        "Discover available agent workers",
        object(),
      ),
      "voice.status": message(
        ["incoming"],
        "Current work and freshness",
        object({ refresh: { type: "boolean" } }),
      ),
      "voice.delegate": message(
        ["incoming"],
        "Delegate a task",
        tools[0].inputSchema,
      ),
      "voice.history": message(
        ["incoming"],
        "Persisted worker outcomes",
        tools[2].inputSchema,
      ),
      "voice.reply": message(
        ["incoming"],
        "Correlated user follow-up",
        tools[3].inputSchema,
      ),
      ...voiceControls,
      "review-complete": message(
        ["incoming"],
        "Worker completion signal; query persisted work for detail",
      ),
      activity: message(["outgoing"], "Voice activity"),
      "state-changed": message(["outgoing"], "Revisioned state deltas"),
    },
  },
  initialState: {
    phase: "idle",
    threadId: null,
    media: null,
    workers: [],
    delegations: [],
    error: null,
  } as ObjectValue,
  async start(ctx) {
    root = ctx;
    voice = realtime(ctx, ctx.options, tools, invoke, status, (change) =>
      ctx.update(change),
    );
    await ctx.update((s) => {
      s.phase = "idle";
      s.threadId = null;
      s.media = null;
      s.workers = [];
    });
    await discover();
  },
  async receiveObservation(request, ctx) {
    const { signal, watch, record } = request.message.payload;
    if (watches.get(request.from.address + ":" + signal)?.watch !== watch)
      return;
    if (record.type === "state.resync") {
      const worker = workers.get(request.from.address);
      if (worker) {
        await snapshot(worker);
        await publish();
      }
      return;
    }
    if (record.type !== "activity" && record.type !== "state-changed") return;
    await workerUpdate(
      request,
      ctx,
      record.type,
      record.payload as ObjectValue,
    );
  },
  async receive(request: Message, ctx: Context) {
    const type = request.message.type;
    const args = request.message.payload;
    if (type === "stream.webrtc.changed") {
      await voice.mediaChanged(request.from, args);
      return;
    }
    if (type === "review-complete")
      return workerUpdate(request, ctx, type, args);
    let result: Json = { accepted: true };
    switch (type) {
      case "voice.discover":
        await discover();
        result = await status();
        break;
      case "voice.status":
        result = await status(args.refresh === true);
        break;
      case "voice.delegate":
        result = await invoke("aos_delegate", args, ctx);
        break;
      case "voice.history":
        result = await invoke("aos_work_history", args, ctx);
        break;
      case "voice.reply":
        result = await invoke("aos_reply_to_work", args, ctx);
        break;
      default:
        await voice.control(type, args, ctx);
    }
    await ctx.reply(request, "voice.result", result as ObjectValue);
  },
  async stop() {
    await voice.stop();
    for (const watch of watches.values())
      await root.unobserve(watch).catch(() => {});
    watches.clear();
  },
});

async function workerUpdate(
  request: Message,
  ctx: Context,
  type: string,
  args: ObjectValue,
) {
  if (["state-changed", "activity", "review-complete"].includes(type)) {
    const worker = workers.get(request.from.address);
    if (!worker || worker.id !== request.from.id) return;
    if (type === "state-changed") {
      if ((args.revision as number) <= worker.revision) return;
      if (args.baseRevision !== worker.revision) await snapshot(worker);
      else {
        const changes = args.set as ObjectValue;
        if ("work" in changes) worker.work = changes.work as ObjectValue | null;
        if ((args.remove as string[]).includes("work")) worker.work = null;
        worker.revision = args.revision as number;
        worker.updatedAt = Date.now();
        worker.stale = false;
      }
      await publish();
      void voice.contextualize();
    } else if (type === "review-complete") {
      await snapshot(worker);
      await publish();
      void voice.contextualize();
    } else if (String(args.phase).startsWith("work."))
      await ctx.emit("voice.worker-activity", "Worker reported progress", {
        address: worker.address,
        phase: args.phase,
        data: args.data ?? null,
      });
    return;
  }
}
