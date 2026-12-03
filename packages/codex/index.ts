import {
  type Context,
  defineActor,
  type Json,
  type Message,
  message,
  type ObjectValue,
  workInstructions,
  workProgressTool,
} from "@aos";
import {
  ActorTools,
  FileTools,
  filesystemTools,
  LanguageTools,
  ProcessTools,
  processTools,
  selectTools,
  utf8Length,
} from "@aos/agent-tools";
import { JsonRpc, FramedProcess as Process } from "@aos/process";
import { imageData } from "./images";
import { internalDiscovery } from "./internal-tools";
import {
  configArgs,
  dynamicTools,
  EFFORT,
  MODEL,
  verifyConfig,
} from "./policy";

let rpc: JsonRpc;
let root: Context;
let model = MODEL;
let active: { request: Message; ctx: Context } | undefined;
const queued: { request: Message; ctx: Context }[] = [];
let output = "";
let pendingText = "";
let flushPending = false;
let failed = false;
let turnTools = 0;
const allowed = new Set(dynamicTools.map((tool) => tool.name));
let fileBinding: string | undefined;
let readOnly = true;
const languages: LanguageTools[] = [];
let captureTrace = false;
let trace: ObjectValue[] = [];
let traceBytes = 0;
let traceDropped = 0;
const newToolMetrics = () => ({
  toolCalls: 0,
  toolErrors: 0,
  operationErrors: 0,
  nativeHelperCalls: 0,
  toolMs: 0,
  resultBytes: 0,
  byTool: {} as Record<string, number>,
});
let toolMetrics = newToolMetrics();
let usage: Json = null;
let finalAnswer = "";
let report: ObjectValue = {};
let sessionConfig: ObjectValue = {};
let processes: ProcessTools;
const fileToolNames = new Set<string>();
const actorTools = new ActorTools();
function record(value: ObjectValue): void {
  if (!captureTrace) return;
  const entry = { at: Date.now(), ...value };
  const bytes = utf8Length(JSON.stringify(entry));
  // Instrumentation must never impose a task budget. Retain a bounded prefix,
  // report missing detail, and keep aggregate counters independently.
  if (traceDropped || traceBytes + bytes > 16 * 1024 * 1024) {
    traceDropped++;
    return;
  }
  traceBytes += bytes;
  trace.push(entry);
}
async function flush(): Promise<void> {
  if (!active || !pendingText) return;
  const text = pendingText;
  pendingText = "";
  await active.ctx.emit("codex.output", "Public assistant output appended", {
    text,
  });
}
async function tool(
  ctx: Context,
  name: string,
  args: ObjectValue,
): Promise<Json> {
  if (name === "aos_update_work") {
    if (!active) throw new Error("No active work");
    await ctx.work.progress(active.request.id, args);
    return { updated: true, workId: active.request.id };
  }
  const language = languages.find((binding) => binding.operations.has(name));
  if (language) return language.call(name, args);
  if (processTools.some((tool) => tool.name === name))
    return processes.call(name, args);
  if (fileBinding && fileToolNames.has(name))
    return new FileTools(ctx, fileBinding, readOnly).call(name, args);
  return actorTools.call(ctx, name, args);
}

async function fail(error: Error): Promise<void> {
  if (failed) return;
  failed = true;
  report = {
    status: "failed",
    text: finalAnswer || output,
    usage,
    toolCalls: turnTools,
    error: String(error),
  };
  // A failed tool/protocol boundary must stop the backend, not merely change
  // the public status while an external turn keeps running.
  try {
    if (rpc) await rpc.close();
    if (processes) await processes.close();
  } catch {
    /* Host teardown also closes owned processes. */
  }
  const cancelled = active
    ? await active.ctx.cancellation.requested().catch(() => false)
    : false;
  await root.update((state) => {
    state.phase = cancelled ? "cancelled" : "failed";
    state.lastError = String(error);
    state.queued = 0;
    state.turn = null;
  });
  await root.emit("codex.failed", "Codex session failed", {
    error: String(error),
  });
  const requests = [...(active ? [active] : []), ...queued.splice(0)];
  active = undefined;
  for (const item of requests) {
    const status = (await item.ctx.cancellation.requested().catch(() => false))
      ? "cancelled"
      : "failed";
    await root.work.finish(item.request.id, status, { error: String(error) });
    try {
      await root.send(item.request.from.address, "review-complete", {
        request: item.request.id,
        status,
        error: String(error),
      });
    } catch {
      /* An unavailable requester must not prevent other completions. */
    } finally {
      await item.ctx.release();
    }
  }
}
async function startNext(): Promise<void> {
  if (active || failed || !queued.length) return;
  active = queued.shift();
  const current = active;
  if (!current) return;
  if (await current.ctx.cancellation.requested())
    throw new Error("Codex task was revoked before starting");
  await current.ctx.work.start(current.request.id);
  output = "";
  pendingText = "";
  turnTools = 0;
  trace = [];
  traceBytes = 0;
  traceDropped = 0;
  toolMetrics = newToolMetrics();
  usage = null;
  finalAnswer = "";
  report = { status: "running" };
  record({ kind: "prompt", text: current.request.message.payload.prompt });
  await current.ctx.update((state) => {
    state.phase = "running";
    state.queued = queued.length;
  });
  const turn = await rpc.request("turn/start", {
    threadId: current.ctx.state.session,
    effort: EFFORT,
    input: [{ type: "text", text: current.request.message.payload.prompt }],
  });
  // A completion notification may already have arrived during the request.
  if (active === current)
    await current.ctx.update((state) => {
      state.turn = (turn.turn as ObjectValue).id;
    });
}
async function receive(frame: ObjectValue, root: Context): Promise<void> {
  const ctx = active?.ctx ?? root;
  await ctx.retain();
  try {
    await processFrame(frame, ctx);
  } finally {
    await ctx.release();
  }
}
async function processFrame(frame: ObjectValue, root: Context): Promise<void> {
  const method = frame.method as string;
  const params = (frame.params ?? {}) as ObjectValue;
  const ctx = root;
  if (frame.id !== undefined && method) {
    if (method === "item/tool/call") {
      if (!allowed.has(params.tool as string) || params.namespace)
        throw new Error("Tool outside the AOS allowlist");
      let success = true;
      const workId = active?.request.id;
      if (!workId) throw new Error("Codex tool call outside an active task");
      const tracksOperation = params.tool !== "aos_update_work";
      let result: Json;
      let imageUrl: string | undefined;
      const started = Date.now();
      record({
        kind: "tool_request",
        tool: params.tool,
        callId: params.callId,
        arguments: params.arguments,
      });
      try {
        turnTools++;
        if (tracksOperation)
          await ctx.work.operation(
            workId,
            params.tool as string,
            params.callId,
            "running",
          );
        await ctx.emit("codex.tool-request", `Requested ${params.tool}`, {
          tool: params.tool,
          callId: params.callId,
        });
        if (params.tool === "aos_view_image") {
          const name = (params.arguments as ObjectValue).name as string;
          const binary = await ctx.readBinary(name);
          const bytes = binary.bytes as number[];
          const image = imageData(bytes);
          imageUrl = image.imageUrl;
          result = { name, bytes: bytes.length, mediaType: image.mediaType };
        } else
          result = await tool(
            ctx,
            params.tool as string,
            params.arguments as ObjectValue,
          );
        await ctx.update((state) => {
          state.tools = (state.tools as number) + 1;
          if (params.tool === "aos_read_stream")
            state.bytesRead =
              (state.bytesRead as number) +
              ((result as ObjectValue).bytes as number);
        });
      } catch (error) {
        success = false;
        result = { error: String(error) };
      }
      const elapsedMs = Date.now() - started;
      if (tracksOperation) {
        const operationFailed =
          !success ||
          (result as ObjectValue)?.status === "error" ||
          (result as ObjectValue)?.type === "error" ||
          (result as ObjectValue)?.isError === true;
        await ctx.work.operation(
          workId,
          params.tool as string,
          params.callId,
          operationFailed ? "failed" : "succeeded",
          operationFailed ? JSON.stringify(result).slice(0, 256) : undefined,
        );
      }
      const resultBytes =
        utf8Length(JSON.stringify(result)) +
        (imageUrl ? utf8Length(imageUrl) : 0);
      toolMetrics.toolCalls++;
      toolMetrics.toolErrors += success ? 0 : 1;
      toolMetrics.operationErrors +=
        !success || (result as ObjectValue)?.status === "error" ? 1 : 0;
      toolMetrics.toolMs += elapsedMs;
      toolMetrics.resultBytes += resultBytes;
      const name = params.tool as string;
      toolMetrics.byTool[name] = (toolMetrics.byTool[name] ?? 0) + 1;
      record({
        kind: "tool_result",
        tool: params.tool,
        callId: params.callId,
        success,
        elapsedMs,
        result,
        resultBytes,
        ...(imageUrl ? { imageBytes: (result as ObjectValue).bytes } : {}),
      });
      await rpc.process.write({
        id: frame.id,
        result: {
          success,
          contentItems: [
            { type: "inputText", text: JSON.stringify(result) },
            ...(success && imageUrl ? [{ type: "inputImage", imageUrl }] : []),
          ],
        },
      });
      await ctx.emit(
        "codex.tool-result",
        `${params.tool} ${success ? "completed" : "failed"}`,
        { tool: params.tool, callId: params.callId, workId, success },
      );
      return;
    }
    if (method === "item/permissions/requestApproval")
      await rpc.process.write({
        id: frame.id,
        result: { permissions: {}, scope: "turn" },
      });
    else if (method.endsWith("/requestApproval"))
      await rpc.process.write({
        id: frame.id,
        result: { decision: "decline" },
      });
    else
      await rpc.process.write({
        id: frame.id,
        error: {
          code: -32601,
          message: "Only AOS dynamic tools are supported",
        },
      });
    await ctx.emit("codex.tool-denied", "Denied unsupported server request", {
      method,
    });
    return;
  }
  if (method === "turn/started") {
    await ctx.update((state) => {
      state.turn = (params.turn as ObjectValue).id;
    });
    await ctx.emit("codex.turn-started", "Codex turn started");
  } else if (method === "item/agentMessage/delta") {
    const delta = (params.delta ?? "") as string;
    output += delta;
    pendingText += delta;
    if (output.length > 128 * 1024)
      throw new Error("Codex output exceeded 128 KiB");
    if (pendingText.length >= 1024) await flush();
    else if (!flushPending) {
      flushPending = true;
      ctx
        .sleep(100)
        .then(async () => {
          flushPending = false;
          await flush();
        })
        .catch((error) => fail(error));
    }
  } else if (method === "thread/tokenUsage/updated") {
    usage = params.tokenUsage;
    record({ kind: "usage", usage });
    await ctx.emit("codex.usage", "Codex reported token usage", {
      usage: params.tokenUsage,
    });
  } else if (method === "item/started" || method === "item/completed") {
    const item = params.item as ObjectValue;
    if (internalDiscovery(item, method === "item/completed")) {
      if (method === "item/started") toolMetrics.nativeHelperCalls++;
      record({ kind: "native_helper", method, item });
      return;
    }
    if (method === "item/completed" && item.type === "agentMessage") {
      record({
        kind: "assistant_message",
        phase: item.phase ?? null,
        text: item.text ?? "",
      });
      if (item.phase === "final_answer") finalAnswer = item.text as string;
    }
    if (
      [
        "commandExecution",
        "fileChange",
        "mcpToolCall",
        "webSearch",
        "imageGeneration",
        "collabAgentToolCall",
      ].includes(item.type as string)
    ) {
      record({ kind: "forbidden_tool", method, item });
      throw new Error(`Unexpected non-AOS tool activity: ${item.type}`);
    }
    if (item.type === "dynamicToolCall") {
      if (!allowed.has(item.tool as string))
        throw new Error("Unexpected dynamic tool");
      await ctx.emit(
        method === "item/started"
          ? "codex.tool-started"
          : "codex.tool-finished",
        `${item.tool}`,
        { tool: item.tool, status: item.status ?? null },
      );
    }
  } else if (method === "turn/completed") {
    const current = active;
    if (!current) return;
    await flush();
    const turn = params.turn as ObjectValue;
    const final =
      ((turn.items ?? []) as ObjectValue[])
        .filter(
          (item) =>
            item.type === "agentMessage" && item.phase === "final_answer",
        )
        .map((item) => item.text)
        .join("\n") ||
      finalAnswer ||
      output;
    report = {
      status: turn.status,
      text: final,
      usage,
      toolCalls: turnTools,
      error: turn.error ?? null,
    };
    const workStatus =
      turn.status === "completed"
        ? "completed"
        : turn.status === "interrupted"
          ? "interrupted"
          : turn.status === "cancelled"
            ? "cancelled"
            : "failed";
    await ctx.work.finish(current.request.id, workStatus, {
      text: final,
      error: turn.error ? JSON.stringify(turn.error) : undefined,
    });
    await ctx.update((state) => {
      state.phase = "idle";
      state.turn = null;
      state.turnsCompleted = (state.turnsCompleted as number) + 1;
    });
    await ctx.emit("codex.completed", "Codex turn completed", {
      status: turn.status,
    });
    await ctx.send(current.request.from.address, "review-complete", {
      request: current.request.id,
      status: turn.status,
      text: final.slice(0, 8000),
      truncated: final.length > 8000,
      error: turn.error ?? null,
    });
    await current.ctx.release();
    active = undefined;
    output = "";
    await startNext();
  } else if (method === "error")
    await ctx.emit("codex.error", "Codex reported an error", {
      willRetry: params.willRetry ?? false,
    });
}
export default defineActor({
  work: {},
  description: {
    actorType: "codex",
    description:
      "Codex actor implemented in TypeScript. Native process actors own app-server; this actor drives the conversation and exposes bounded public activity.",
    messages: {
      review: message(["incoming"], "Queue a review prompt", {
        type: "object",
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 8192 },
        },
        required: ["prompt"],
        additionalProperties: false,
      }),
      "review-accepted": message(["outgoing"], "In-memory queue acceptance"),
      "review-complete": message(["outgoing"], "Completed review or failure"),
      "session-report": message(
        ["incoming"],
        "Read the latest task outcome, configuration and optional bounded trace. Trace is paginated in groups of eight records.",
        {
          type: "object",
          properties: { offset: { type: "integer", minimum: 0 } },
          additionalProperties: false,
        },
      ),
      "session-report.result": message(
        ["outgoing"],
        "Named JSON stream containing session evidence",
      ),
    },
  },
  initialState: {
    phase: "starting",
    model: MODEL,
    effort: EFFORT,
    session: null,
    turn: null,
    queued: 0,
    turnsCompleted: 0,
    tools: 0,
    bytesRead: 0,
    lastError: null,
  } as ObjectValue,
  async start(ctx) {
    root = ctx;
    model = (ctx.options.model as string | undefined) ?? MODEL;
    if (!["gpt-6.1-sol", "gpt-6-astra"].includes(model))
      throw new Error("Unsupported Codex model");
    fileBinding = ctx.options.filesystem as string | undefined;
    readOnly = ctx.options.readOnly !== false;
    captureTrace = ctx.options.captureTrace === true;
    const fileTools = fileBinding
      ? filesystemTools(fileBinding, { readOnly })
      : [];
    for (const tool of fileTools) fileToolNames.add(tool.name);
    processes = new ProcessTools(ctx, ctx.options.processService as string);
    let tools: ObjectValue[] = [...dynamicTools, ...fileTools, ...processTools];
    for (const spec of (ctx.options.languages ?? []) as ObjectValue[]) {
      const binding = await LanguageTools.open(
        ctx,
        spec.language as string,
        spec.factory as string,
        (spec.project ?? ".") as string,
        readOnly,
      );
      languages.push(binding);
      tools.push(...binding.definitions);
    }
    tools = selectTools(tools, ctx.options.toolProfile);
    tools.push(workProgressTool);
    allowed.clear();
    for (const tool of tools) allowed.add(tool.name as string);
    async function open(disabled: string[]): Promise<JsonRpc> {
      const process = await Process.open(
        ctx,
        ctx.options.processService as string,
        "codex",
        ctx.options.fixture
          ? []
          : configArgs(
              disabled,
              (ctx.options.hookPath ??
                "/opt/aos/scripts/codex/deny-tools.mjs") as string,
            ),
      );
      const channel = new JsonRpc(process);
      channel.pump();
      try {
        const info = await channel.request("initialize", {
          clientInfo: { name: "aos_actor", version: "0.2" },
          capabilities: { experimentalApi: true },
        });
        if (
          !ctx.options.fixture &&
          !/\/(0\.162\.1|0\.172\.0) /.test(String(info.userAgent))
        )
          throw new Error("Adapter requires Codex 0.162.1 or 0.172.0");
        await process.write({ method: "initialized" });
        return channel;
      } catch (error) {
        await channel.close();
        throw error;
      }
    }
    const probe = await open([]);
    let servers: string[];
    try {
      const result = await probe.request("config/read", {
        includeLayers: false,
      });
      servers = Object.keys((result.config as ObjectValue).mcp_servers ?? {});
    } finally {
      await probe.close();
    }
    rpc = await open(servers);
    rpc.receive = (frame) => receive(frame, ctx);
    rpc.failure = (error) => {
      fail(error);
    };
    const account = await rpc.request("account/read");
    if ((account.account as ObjectValue)?.type !== "chatgpt")
      throw new Error("ChatGPT subscription sign-in required");
    const result = await rpc.request("config/read", { includeLayers: false });
    verifyConfig(result.config as Parameters<typeof verifyConfig>[0]);
    const processState = await ctx.call(rpc.process.address, "get-state");
    const instructions = `You are a software engineering agent running in AOS. Use the available AOS tools and actors to complete the user's task. File tool paths are relative to the project root. Read and follow the project's contributor instructions. ${readOnly ? "Do not modify the project's source files." : "You may edit the project's files to carry out the task."} Verify your work and report results accurately. Stop processes you start once they are no longer needed. ${workInstructions}`;
    const thread = await rpc.request("thread/start", {
      model,
      allowProviderModelFallback: false,
      cwd: (processState.state as ObjectValue).cwd,
      runtimeWorkspaceRoots: [],
      environments: [],
      ephemeral: true,
      sandbox: readOnly ? "read-only" : "workspace-write",
      approvalPolicy: "never",
      dynamicTools: tools,
      baseInstructions: instructions,
      config: { model_reasoning_effort: EFFORT },
    });
    if (thread.model !== model || thread.reasoningEffort !== EFFORT)
      throw new Error("Requested model and reasoning effort were not honored");
    if ((thread.instructionSources as Json[] | undefined)?.length)
      throw new Error("Inherited instruction files found");
    sessionConfig = {
      model: thread.model,
      effort: thread.reasoningEffort,
      tools,
      readOnly,
      captureTrace,
      toolProfile: ctx.options.toolProfile ?? "full",
      instructions,
      auth: "chatgpt",
      coordinatorExclusivityVerified: false,
    };
    await ctx.update((state) => {
      state.phase = "idle";
      state.model = model;
      state.session = (thread.thread as ObjectValue).id;
      state.turn = null;
      state.queued = 0;
      state.lastError = null;
    });
    await ctx.emit("codex.ready", "Codex JavaScript actor ready", {
      model,
      effort: EFFORT,
      auth: "chatgpt",
      coordinatorExclusivityVerified: false,
    });
  },
  async receive(request, ctx) {
    if (!["review", "session-report"].includes(request.message.type)) {
      actorTools.receive(request);
      return;
    }
    if (request.message.type === "session-report") {
      const offset = Number(request.message.payload.offset ?? 0);
      const end = Math.min(offset + 8, trace.length);
      const text = JSON.stringify({
        ...report,
        config: offset === 0 ? sessionConfig : null,
        trace: trace.slice(offset, end),
        nextOffset: end < trace.length ? end : null,
        traceBytes,
        traceDropped,
        toolMetrics,
      });
      await ctx.reply(request, "session-report.result", {
        stream: await ctx.publishText(text),
      });
      return;
    }
    if (failed) throw new Error("Codex session failed");
    if (queued.length >= 4) throw new Error("Codex review queue full");
    await ctx.work.accept(request.id, request.message.payload.prompt as string);
    await ctx.retain();
    queued.push({ request, ctx });
    await ctx.reply(request, "review-accepted", {
      request: request.id,
      queued: queued.length,
    });
    await ctx.update((state) => {
      state.queued = queued.length;
    });
    startNext().catch((error) => fail(error));
  },
  async stop() {
    if (rpc) await rpc.close();
    if (processes) await processes.close();
    for (const binding of languages) await binding.close();
  },
});
