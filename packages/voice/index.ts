import {
  Audio,
  type Context,
  defineActor,
  type Json,
  type Message,
  message,
  type ObjectValue,
  opusContract,
  type StreamRef,
  Streams,
} from "@aos";
import { configArgs, verifyConfig } from "@aos/codex/policy";
import { FramedProcess, JsonRpc } from "@aos/process";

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
let root: Context;
let rpc: JsonRpc | undefined;
let threadId = "";
let streams: Streams;
let audio: ObjectValue | undefined;
let rtc: ObjectValue | undefined;
let stopping = false;
let live = false;
let refreshPending = false;
const links: string[] = [];
let deliveries: Promise<void> = Promise.resolve();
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
      "Delegate a task to a discovered Codex or Claude worker. Acceptance means queued, not completed.",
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
    const description = await root.describe(worker.address);
    if ((description.actor as ObjectValue).id !== worker.id)
      throw new Error("Worker instance changed; rediscover before delegation");
    const state = await root.call(worker.address, "get-state");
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
        if (!provider.includes("codex") && !provider.includes("claude"))
          continue;
        found.add(address);
        const existing = workers.get(address);
        if (existing?.id === actor.id) {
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
        for (const suffix of ["_state-changes", "_events"])
          await root.call(`${address}/${suffix}`, "subscribe");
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
  const accepted = await ctx.call(address, "review", { prompt });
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
async function contextualize(): Promise<void> {
  if (!live || !rpc || refreshPending) return;
  refreshPending = true;
  try {
    await root.sleep(400);
    if (!live || !rpc) return;
    await rpc.request("thread/realtime/appendText", {
      threadId,
      role: "developer",
      text: `AOS work update (reported state, not independent verification). Use quietly unless a result or question matters to the user:\n${JSON.stringify(await status())}`,
    });
  } finally {
    refreshPending = false;
  }
}
async function notification(frame: ObjectValue): Promise<void> {
  const params = (frame.params ?? {}) as ObjectValue;
  if (frame.id !== undefined && frame.method) {
    if (frame.method !== "item/tool/call") {
      await rpc?.process.write({
        id: frame.id,
        error: { code: -32601, message: "Only AOS voice tools supported" },
      });
      return;
    }
    let result: Json;
    let success = true;
    try {
      if (params.namespace) throw new Error("Tool namespace forbidden");
      result = await invoke(
        params.tool as string,
        params.arguments as ObjectValue,
      );
    } catch (error) {
      success = false;
      result = { error: String(error) };
    }
    await rpc?.process.write({
      id: frame.id,
      result: {
        success,
        contentItems: [{ type: "inputText", text: JSON.stringify(result) }],
      },
    });
    return;
  }
  if (params.threadId && params.threadId !== threadId) return;
  if (frame.method === "thread/realtime/sdp") {
    if (!rtc) throw new Error("SDP without media session");
    const session = rtc.session as string;
    await streams.answer(session, params.sdp as string);
    const deadline = Date.now() + 15000;
    while (live && rtc?.session === session) {
      const status = await root.call(streams.service, "stream.webrtc.status", {
        session,
      });
      if (status.connected) {
        if (audio) await root.call(audio.address as string, "audio.start");
        await root.update((s) => {
          s.phase = "listening";
        });
        void monitorMedia(session);
        break;
      }
      if (Date.now() > deadline)
        throw new Error("Voice WebRTC connection timed out");
      await root.sleep(50);
    }
  } else if (frame.method === "thread/realtime/error") {
    await fail(JSON.stringify(params));
  } else if (frame.method === "thread/realtime/closed") {
    live = false;
    await root.update((s) => {
      s.phase = "idle";
    });
    await closeMedia();
  } else if (frame.method === "thread/realtime/item/completed") {
    const item = params.item as ObjectValue;
    if (item.type === "transcriptSegment")
      await root.emit("voice.transcript", "Public conversation transcript", {
        role: item.role,
        text: String(item.text).slice(0, 8000),
        itemId: item.id ?? null,
        final: true,
      });
  } else if (frame.method === "thread/realtime/transcript/done") {
    await root.emit("voice.transcript", "Public conversation transcript", {
      role: params.role,
      text: String(params.text).slice(0, 8000),
      final: true,
    });
  }
}
async function openProvider(): Promise<void> {
  if (rpc) return;
  const open = async (disabled: string[]) => {
    const process = await FramedProcess.open(
      root,
      root.options.processService as string,
      "codex-voice",
      root.options.fixture
        ? []
        : configArgs(disabled, root.options.hookPath as string, true),
    );
    const channel = new JsonRpc(process);
    channel.pump();
    try {
      const info = await channel.request("initialize", {
        clientInfo: { name: "aos_voice", version: "1.0" },
        capabilities: { experimentalApi: true },
      });
      if (
        !root.options.fixture &&
        !(info.userAgent as string).includes("/0.167.0 ")
      )
        throw new Error("Voice adapter requires verified Codex 0.167.0");
      await process.write({ method: "initialized" });
      return channel;
    } catch (error) {
      await channel.close();
      throw error;
    }
  };
  const probe = await open([]);
  let servers: string[];
  try {
    const config = await probe.request("config/read", { includeLayers: false });
    servers = Object.keys((config.config as ObjectValue).mcp_servers ?? {});
  } finally {
    await probe.close();
  }
  rpc = await open(servers);
  rpc.receive = (frame) => {
    const result = deliveries.then(() => notification(frame));
    deliveries = result.catch((e) => fail(String(e)));
    return result;
  };
  rpc.failure = (error) => {
    void fail(String(error));
  };
  const account = await rpc.request("account/read");
  if ((account.account as ObjectValue)?.type !== "chatgpt")
    throw new Error("ChatGPT subscription login required");
  const config = await rpc.request("config/read", { includeLayers: false });
  verifyConfig(config.config as Parameters<typeof verifyConfig>[0], true);
  const instructions =
    "You are the AOS voice interface. Delegate work through the AOS tools to Codex or Claude; do not do worker tasks yourself. Explain current work, accomplishments, and requests for user input using compact work summaries. Distinguish queued acceptance from completion, actor-reported outcomes from verified facts, and stale cached status from fresh data. Do not read hidden reasoning. Do not interrupt the user with routine tool activity. Speaking interruption does not cancel workers. User replies become correlated follow-up tasks; no implicit provider resume.";
  const thread = await rpc.request("thread/start", {
    model: "gpt-6.1-sol",
    allowProviderModelFallback: false,
    config: { model_reasoning_effort: "high" },
    runtimeWorkspaceRoots: [],
    environments: [],
    ephemeral: true,
    sandbox: "read-only",
    approvalPolicy: "never",
    dynamicTools: tools,
    baseInstructions: instructions,
  });
  if ((thread.instructionSources as Json[] | undefined)?.length)
    throw new Error("Unexpected inherited instructions");
  threadId = (thread.thread as ObjectValue).id as string;
  await root.update((s) => {
    s.threadId = threadId;
  });
}
let closingMedia: Promise<void> | undefined;
async function monitorMedia(session: string): Promise<void> {
  while (live && rtc?.session === session) {
    await root.sleep(1000);
    if (!live || rtc?.session !== session) return;
    try {
      const connection = await root.call(
        streams.service,
        "stream.webrtc.status",
        { session },
      );
      if (!connection.connected)
        throw new Error("Voice WebRTC connection lost");
      if (audio) {
        const device = await root.call(audio.address as string, "get-state");
        const state = device.state as ObjectValue;
        if (state.error || state.phase === "closed")
          throw new Error(
            `Audio device unavailable: ${state.error ?? state.phase}`,
          );
      }
    } catch (error) {
      if (live && rtc?.session === session) await fail(String(error));
      return;
    }
  }
}
async function closeMedia(): Promise<void> {
  if (closingMedia) return closingMedia;
  const device = audio,
    connection = rtc,
    connections = links.splice(0);
  audio = undefined;
  rtc = undefined;
  closingMedia = (async () => {
    if (device) {
      await root.call(device.address as string, "audio.stop").catch(() => {});
      await root.call(device.address as string, "audio.flush").catch(() => {});
    }
    for (const link of connections) await streams.close(link).catch(() => {});
    if (connection)
      await streams.close(connection.session as string).catch(() => {});
    if (device)
      await root.call(device.address as string, "audio.close").catch(() => {});
  })();
  try {
    await closingMedia;
  } finally {
    closingMedia = undefined;
    await root.update((s) => {
      s.media = null;
    });
  }
}
let failing: Promise<void> | undefined;
async function fail(error: string): Promise<void> {
  if (failing) return failing;
  live = false;
  const provider = rpc;
  rpc = undefined;
  failing = (async () => {
    if (provider) {
      provider.failure = () => {};
      await provider.close().catch(() => {});
    }
    await closeMedia();
    await root.update((s) => {
      s.phase = "failed";
      s.error = error.slice(0, 2000);
    });
    await root.emit(
      "voice.failed",
      "Voice session failed; worker tasks continue",
      { error: error.slice(0, 2000) },
    );
  })();
  try {
    await failing;
  } finally {
    failing = undefined;
  }
}
async function startAudio(args: ObjectValue): Promise<void> {
  if (live) throw new Error("Voice session already active");
  try {
    await openProvider();
    const contract = opusContract((args.channels as number) ?? 1);
    const audioService = new Audio(root, root.options.audioService as string);
    audio = await audioService.open(args.device as string, {
      capture: {
        channels: (args.captureChannels as number[]) ?? [0],
        format: contract.format,
      },
      playback: {
        channels: (args.playbackChannels as number[]) ?? [0],
        format: contract.format,
      },
    });
    rtc = await streams.webrtc(contract);
    for (const [source, sink] of [
      [audio.capture, rtc.sink],
      [rtc.source, audio.playback],
    ]) {
      const link = await streams.connect(
        source as StreamRef,
        sink as StreamRef,
      );
      links.push(link.connection as string);
    }
    live = true;
    await root.update((s) => {
      s.phase = "connecting";
      s.media = {
        audio: audio?.address ?? null,
        session: rtc?.session ?? null,
        contract: contract as Json,
      };
      s.error = null;
    });
    await rpc?.request("thread/realtime/start", {
      threadId,
      outputModality: "audio",
      version: "v3",
      transport: { type: "webrtc", sdp: (rtc.sdp as ObjectValue).sdp },
      backendReasoningStatus: false,
      prompt:
        "Act as the voice interface to AOS. Use the backing Codex AOS tools to delegate and inspect work. Let the user finish speaking before responding.",
    });
    await contextualize();
  } catch (error) {
    await fail(String(error));
    throw error;
  }
}
export default defineActor({
  description: {
    actorType: "voice",
    description:
      "Voice interface to Codex and Claude; bounded work summaries and independent audio lifecycle",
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
      "voice.start": message(
        ["incoming"],
        "Start subscription-backed voice over native Opus/WebRTC",
        object(
          {
            device: text,
            channels: { type: "integer", minimum: 1, maximum: 2 },
            captureChannels: { type: "array", items: { type: "integer" } },
            playbackChannels: { type: "array", items: { type: "integer" } },
          },
          ["device"],
        ),
      ),
      "voice.text": message(
        ["incoming"],
        "Send user text to an active voice session",
        object({ text }, ["text"]),
      ),
      "voice.interrupt": message(
        ["incoming"],
        "Flush playback; workers continue",
        object(),
      ),
      "voice.stop": message(
        ["incoming"],
        "Stop conversation/audio; workers continue",
        object(),
      ),
      "voice.result": message(["outgoing"], "Voice control result"),
      "review-complete": message(
        ["incoming"],
        "Worker completion signal; query persisted work for detail",
      ),
      activity: message(["incoming", "outgoing"], "Worker/voice activity"),
      "state-changed": message(
        ["incoming", "outgoing"],
        "Revisioned state deltas",
      ),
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
    streams = new Streams(ctx, ctx.options.streamService as string);
    await ctx.update((s) => {
      s.phase = "idle";
      s.threadId = null;
      s.media = null;
      s.workers = [];
    });
    await discover();
  },
  async receive(request: Message, ctx: Context) {
    const type = request.message.type;
    const args = request.message.payload;
    if (["state-changed", "activity", "review-complete"].includes(type)) {
      const worker = workers.get(request.from.address);
      if (!worker || worker.id !== request.from.id) return;
      if (type === "state-changed") {
        if ((args.revision as number) <= worker.revision) return;
        if (args.baseRevision !== worker.revision) await snapshot(worker);
        else {
          const changes = args.set as ObjectValue;
          if ("work" in changes)
            worker.work = changes.work as ObjectValue | null;
          if ((args.remove as string[]).includes("work")) worker.work = null;
          worker.revision = args.revision as number;
          worker.updatedAt = Date.now();
          worker.stale = false;
        }
        await publish();
        void contextualize();
      } else if (type === "review-complete") {
        await snapshot(worker);
        await publish();
        void contextualize();
      } else if (String(args.phase).startsWith("work."))
        await ctx.emit("voice.worker-activity", "Worker reported progress", {
          address: worker.address,
          phase: args.phase,
          data: args.data ?? null,
        });
      return;
    }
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
      case "voice.start":
        await startAudio(args);
        break;
      case "voice.text":
        if (!live || !rpc) throw new Error("Voice session not active");
        await rpc.request("thread/realtime/appendText", {
          threadId,
          role: "user",
          text: args.text,
        });
        break;
      case "voice.interrupt":
        if (audio) await ctx.call(audio.address as string, "audio.flush");
        await ctx.emit(
          "voice.interrupted",
          "Queued audio discarded; worker tasks continue",
        );
        break;
      case "voice.stop":
        live = false;
        if (rpc) await rpc.request("thread/realtime/stop", { threadId });
        await closeMedia();
        await ctx.update((s) => {
          s.phase = "idle";
        });
        break;
      default:
        throw new Error(`Unknown voice message: ${type}`);
    }
    await ctx.reply(request, "voice.result", result as ObjectValue);
  },
  async stop() {
    if (stopping) return;
    stopping = true;
    live = false;
    if (rpc) {
      await rpc.request("thread/realtime/stop", { threadId }).catch(() => {});
      await rpc.close();
    }
    await closeMedia();
    for (const w of workers.values())
      for (const suffix of ["_state-changes", "_events"])
        await root
          .call(`${w.address}/${suffix}`, "unsubscribe")
          .catch(() => {});
  },
});
