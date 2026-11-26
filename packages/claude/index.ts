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
  actorTools,
  FileTools,
  filesystemTools,
  imageData,
  LanguageTools,
  ProcessTools,
  processTools,
  selectTools,
  utf8Length,
} from "@aos/agent-tools";
import { FramedProcess } from "@aos/process";
import { subscription } from "./authentication";
import { ClaudeConnection } from "./connection";
import {
  argumentsFor,
  EFFORT,
  MODEL,
  PREFIX,
  SERVER,
  verifyAccount,
  verifySession,
} from "./policy";

type Task = { request: Message; ctx: Context };
let root: Context;
let connection: ClaudeConnection | undefined;
let active: Task | undefined;
let failed = false;
let verified = false;
let ready = false;
const queued: Task[] = [];
const generic = new ActorTools();
let processes: ProcessTools;
const languages: LanguageTools[] = [];
let fileBinding: string | undefined;
let readOnly = true;
let tools: ObjectValue[] = [];
const names = new Set<string>();
const fileNames = new Set<string>();
let config: ObjectValue = {};
let report: ObjectValue = {};
let output = "";
let pendingText = "";
let flushScheduled = false;
let captureTrace = false;
let trace: ObjectValue[] = [];
let traceBytes = 0;
let traceDropped = 0;
const seenUsage = new Set<string>();
const newMetrics = () => ({
  toolCalls: 0,
  toolErrors: 0,
  operationErrors: 0,
  toolMs: 0,
  resultBytes: 0,
  byTool: {} as Record<string, number>,
});
let metrics = newMetrics();

function record(value: ObjectValue): void {
  if (!captureTrace) return;
  const entry = { at: Date.now(), ...value };
  const bytes = utf8Length(JSON.stringify(entry));
  if (traceDropped || traceBytes + bytes > 16 * 1024 * 1024) {
    traceDropped++;
    return;
  }
  traceBytes += bytes;
  trace.push(entry);
}
async function flush(): Promise<void> {
  if (!pendingText) return;
  const text = pendingText;
  pendingText = "";
  await root.emit("claude.output", "Public assistant output appended", {
    text,
  });
}
async function append(text: string): Promise<void> {
  // Inspection retains a bounded tail, without imposing a generation budget.
  output = (output + text).slice(-128 * 1024);
  pendingText += text;
  if (pendingText.length >= 1024) await flush();
  else if (!flushScheduled) {
    flushScheduled = true;
    void root
      .sleep(100)
      .then(async () => {
        flushScheduled = false;
        await flush();
      })
      .catch((error) => fail(error));
  }
}
async function cleanup(): Promise<void> {
  try {
    await connection?.close();
  } finally {
    if (processes) await processes.close();
    for (const binding of languages) await binding.close();
  }
}
async function fail(error: Error, status = "failed"): Promise<void> {
  if (failed) return;
  failed = true;
  report = {
    status,
    error: String(error),
    text: output,
    toolCalls: metrics.toolCalls,
  };
  try {
    await cleanup();
  } catch {
    /* Native host also reaps its owned processes. */
  }
  await root.update((state) => {
    state.phase = status;
    state.lastError = String(error);
    state.queued = 0;
  });
  await root.emit(`claude.${status}`, `Claude session ${status}`, {
    error: String(error),
  });
  const tasks = [...(active ? [active] : []), ...queued.splice(0)];
  active = undefined;
  for (const task of tasks) {
    const taskStatus = (await task.ctx.cancellation
      .requested()
      .catch(() => false))
      ? "cancelled"
      : "failed";
    await root.work.finish(task.request.id, taskStatus, {
      error: String(error),
    });
    try {
      await root.send(task.request.from.address, "review-complete", {
        request: task.request.id,
        status: taskStatus,
        error: String(error),
      });
    } catch {
      /* An unavailable requester cannot strand other deliveries. */
    } finally {
      await task.ctx.release();
    }
  }
}

async function callTool(
  name: string,
  args: ObjectValue,
  callId: Json,
): Promise<ObjectValue> {
  if (!active || !verified || failed)
    throw new Error("Claude tool call outside an active verified task");
  if (!names.has(PREFIX + name))
    throw new Error(`Tool outside the AOS allowlist: ${name}`);
  const ctx = active.ctx;
  const workId = active.request.id;
  const tracksOperation = name !== "aos_update_work";
  await ctx.retain();
  const started = Date.now();
  record({ kind: "tool_request", tool: name, callId, arguments: args });
  let result: Json;
  let image: ObjectValue | undefined;
  let success = true;
  try {
    if (tracksOperation)
      await ctx.work.operation(workId, name, callId, "running");
    await ctx.emit("claude.tool-request", `Requested ${name}`, {
      tool: name,
      callId,
    });
    const binding = languages.find((language) => language.operations.has(name));
    if (name === "aos_update_work") {
      await ctx.work.progress(workId, args);
      result = { updated: true, workId };
    } else if (name === "aos_view_image") {
      const binary = await ctx.readBinary(args.name as string);
      const bytes = binary.bytes as number[];
      const value = imageData(bytes);
      image = {
        type: "image",
        mimeType: value.mediaType,
        data: value.imageUrl.split(",")[1],
      };
      result = {
        name: args.name,
        bytes: bytes.length,
        mediaType: value.mediaType,
      };
    } else if (binding) result = await binding.call(name, args);
    else if (fileBinding && fileNames.has(name))
      result = await new FileTools(ctx, fileBinding, readOnly).call(name, args);
    else if (processTools.some((tool) => tool.name === name))
      result = await processes.call(name, args);
    else result = await generic.call(ctx, name, args);
  } catch (error) {
    success = false;
    result = { error: String(error) };
  }
  try {
    if (tracksOperation) {
      const operationFailed =
        !success ||
        (result as ObjectValue)?.status === "error" ||
        (result as ObjectValue)?.type === "error" ||
        (result as ObjectValue)?.isError === true;
      await ctx.work.operation(
        workId,
        name,
        callId,
        operationFailed ? "failed" : "succeeded",
        operationFailed ? JSON.stringify(result).slice(0, 256) : undefined,
      );
    }
    const elapsedMs = Date.now() - started;
    const resultBytes =
      utf8Length(JSON.stringify(result)) +
      (image ? utf8Length(image.data as string) : 0);
    metrics.toolCalls++;
    metrics.toolErrors += success ? 0 : 1;
    metrics.operationErrors +=
      !success || (result as ObjectValue)?.status === "error" ? 1 : 0;
    metrics.toolMs += elapsedMs;
    metrics.resultBytes += resultBytes;
    metrics.byTool[name] = (metrics.byTool[name] ?? 0) + 1;
    record({
      kind: "tool_result",
      tool: name,
      callId,
      success,
      elapsedMs,
      result,
      resultBytes,
      ...(image ? { imageBytes: (result as ObjectValue).bytes } : {}),
    });
    await ctx.update((state) => {
      state.tools = (state.tools as number) + 1;
    });
    await ctx.emit(
      "claude.tool-result",
      `${name} ${success ? "completed" : "failed"}`,
      { tool: name, callId, workId, success },
    );
    return {
      content: [
        { type: "text", text: JSON.stringify(result) },
        ...(image ? [image] : []),
      ],
      isError: !success,
    };
  } finally {
    await ctx.release();
  }
}

async function control(request: ObjectValue): Promise<ObjectValue> {
  if (request.subtype === "hook_callback") {
    const input = request.input as ObjectValue;
    if (
      request.callback_id !== "aos_tool_guard" ||
      input.hook_event_name !== "PreToolUse"
    )
      throw new Error("Unexpected Claude hook");
    const name = input.tool_name as string;
    if (!names.has(name) && name !== "EndConversation") {
      record({ kind: "forbidden_tool", tool: name });
      throw new Error(`Unexpected non-AOS tool: ${name}`);
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    };
  }
  if (request.subtype !== "mcp_message" || request.server_name !== SERVER)
    throw new Error(`Unexpected Claude control request: ${request.subtype}`);
  const rpc = request.message as ObjectValue;
  let result: ObjectValue;
  switch (rpc.method) {
    case "initialize":
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "aos", version: "1.0.0" },
      };
      break;
    case "notifications/initialized":
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = {
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      };
      break;
    case "tools/call": {
      const params = rpc.params as ObjectValue;
      result = await callTool(
        params.name as string,
        (params.arguments ?? {}) as ObjectValue,
        rpc.id ?? null,
      );
      break;
    }
    default:
      throw new Error(`Unsupported AOS MCP method: ${rpc.method}`);
  }
  return {
    mcp_response: {
      jsonrpc: "2.0",
      ...(rpc.id === undefined ? {} : { id: rpc.id }),
      result,
    },
  };
}

function usage(frame: ObjectValue): ObjectValue {
  const raw = (frame.usage ?? {}) as ObjectValue;
  const fresh = Number(raw.input_tokens ?? 0);
  const cached = Number(raw.cache_read_input_tokens ?? 0);
  const created = Number(raw.cache_creation_input_tokens ?? 0);
  const outputTokens = Number(raw.output_tokens ?? 0);
  return {
    raw,
    models: frame.modelUsage ?? {},
    total: {
      inputTokens: fresh + cached + created,
      cachedInputTokens: cached,
      cacheCreationInputTokens: created,
      uncachedInputTokens: fresh + created,
      outputTokens,
      totalTokens: fresh + cached + created + outputTokens,
    },
  };
}
async function receive(frame: ObjectValue): Promise<void> {
  if (failed) return;
  if (frame.type === "system" && frame.subtype === "init") {
    verifySession(frame, names);
    verified = true;
    config.effectiveTools = frame.tools;
    config.cliVersion = frame.claude_code_version ?? null;
    config.toolBoundaryVerified = true;
    await root.update((state) => {
      state.session = frame.session_id;
    });
    await root.emit("claude.session", "Claude tool boundary verified", {
      model: frame.model,
      permissionMode: frame.permissionMode,
      tools: frame.tools,
    });
  } else if (frame.type === "stream_event") {
    const event = frame.event as ObjectValue;
    const delta = event.delta as ObjectValue | undefined;
    if (event.type === "content_block_delta" && delta?.type === "text_delta")
      await append(delta.text as string);
  } else if (frame.type === "assistant") {
    const value = frame.message as ObjectValue;
    if (value.model && value.model !== MODEL && value.model !== "<synthetic>")
      throw new Error(`Unexpected Claude response model: ${value.model}`);
    if (
      typeof value.id === "string" &&
      value.usage &&
      !seenUsage.has(value.id)
    ) {
      seenUsage.add(value.id);
      const raw = value.usage as ObjectValue;
      // Input counters repeat across content blocks. Output here can be a
      // placeholder; the final result remains authoritative for output.
      record({
        kind: "model_usage",
        messageId: value.id,
        model: value.model ?? null,
        input: {
          input_tokens: raw.input_tokens ?? 0,
          cache_read_input_tokens: raw.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: raw.cache_creation_input_tokens ?? 0,
        },
      });
    }
    for (const block of (value.content ?? []) as ObjectValue[]) {
      if (
        block.type === "tool_use" &&
        !names.has(block.name as string) &&
        block.name !== "EndConversation"
      ) {
        record({ kind: "forbidden_tool", tool: block.name });
        throw new Error(`Unexpected non-AOS tool: ${block.name}`);
      }
      if (block.type === "text")
        record({ kind: "assistant_message", text: block.text });
    }
  } else if (frame.type === "tool_progress") {
    await root.emit("claude.progress", "Claude tool is running", {
      tool: frame.tool_name ?? null,
      seconds: frame.elapsed_time_seconds ?? null,
    });
  } else if (frame.type === "result") {
    if (!active) throw new Error("Claude completed without an active task");
    const current = active;
    await flush();
    const status =
      frame.is_error || frame.subtype !== "success" ? "failed" : "completed";
    const counts = usage(frame);
    const text = String(frame.result ?? output);
    report = {
      status,
      text,
      usage: counts,
      toolCalls: metrics.toolCalls,
      error: status === "failed" ? (frame.errors ?? frame.subtype) : null,
      provider: {
        subtype: frame.subtype,
        durationMs: frame.duration_ms ?? null,
        apiMs: frame.duration_api_ms ?? null,
        turns: frame.num_turns ?? null,
        observedModelSteps: seenUsage.size,
        estimatedCostUsd: frame.total_cost_usd ?? null,
      },
    };
    record({ kind: "usage", usage: counts });
    await current.ctx.work.finish(current.request.id, status, {
      text,
      error: report.error ? JSON.stringify(report.error) : undefined,
    });
    await root.update((state) => {
      state.phase = "idle";
      state.turn = null;
      state.turnsCompleted = (state.turnsCompleted as number) + 1;
    });
    await root.emit("claude.usage", "Claude reported token usage", {
      usage: counts,
    });
    await root.emit("claude.completed", "Claude task completed", { status });
    await current.ctx.send(current.request.from.address, "review-complete", {
      request: current.request.id,
      status,
      text: text.slice(0, 8000),
      truncated: text.length > 8000,
      error: report.error,
    });
    active = undefined;
    await current.ctx.release();
    await startNext();
  } else if (frame.type === "system" && frame.subtype === "compact_boundary") {
    record({ kind: "compaction", metadata: frame.compact_metadata ?? null });
  } else if (frame.type === "system" && frame.subtype === "status") {
    await root.emit("claude.status", "Claude activity status", {
      status: frame.status ?? null,
    });
  }
}
async function startNext(): Promise<void> {
  if (active || failed || !ready || !queued.length) return;
  const current = queued.shift() as Task;
  active = current;
  output = "";
  pendingText = "";
  trace = [];
  traceBytes = 0;
  traceDropped = 0;
  seenUsage.clear();
  metrics = newMetrics();
  report = { status: "running" };
  if (await current.ctx.cancellation.requested())
    throw new Error("Claude task was revoked before starting");
  await current.ctx.work.start(current.request.id);
  record({ kind: "prompt", text: current.request.message.payload.prompt });
  await current.ctx.update((state) => {
    state.phase = "running";
    state.queued = queued.length;
    state.turn = current.request.id;
  });
  await current.ctx.emit("claude.turn-started", "Claude task started", {
    request: current.request.id,
  });
  void current.ctx.cancellation
    .wait()
    .then(async () => {
      if (active === current)
        await fail(
          new Error("AOS revoked the running Claude task"),
          "cancelled",
        );
    })
    .catch(() => {});
  await connection?.write({
    type: "user",
    session_id: root.state.session ?? "",
    message: {
      role: "user",
      content: current.request.message.payload.prompt,
    },
    parent_tool_use_id: null,
  });
}

export default defineActor({
  work: {},
  description: {
    actorType: "claude",
    description:
      "Subscription-backed Claude Opus actor using installed native Claude Code. All external tools route through AOS and its RBAC.",
    messages: {
      review: message(["incoming"], "Queue a software engineering task", {
        type: "object",
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 8192 },
        },
        required: ["prompt"],
        additionalProperties: false,
      }),
      "review-accepted": message(
        ["outgoing"],
        "In-memory task queue acceptance",
      ),
      "review-complete": message(["outgoing"], "Task completion or failure"),
      "session-report": message(
        ["incoming"],
        "Latest outcome, tools, usage and paginated optional trace",
        {
          type: "object",
          properties: { offset: { type: "integer", minimum: 0 } },
          additionalProperties: false,
        },
      ),
      "session-report.result": message(
        ["outgoing"],
        "Named JSON stream with session evidence",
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
    lastError: null,
  } as ObjectValue,
  async start(ctx) {
    root = ctx;
    fileBinding = ctx.options.filesystem as string | undefined;
    readOnly = ctx.options.readOnly !== false;
    captureTrace = ctx.options.captureTrace === true;
    const files = fileBinding ? filesystemTools(fileBinding, { readOnly }) : [];
    for (const tool of files) fileNames.add(tool.name);
    processes = new ProcessTools(ctx, ctx.options.processService as string);
    tools = [...actorTools, ...files, ...processTools];
    try {
      const auth = await subscription(
        ctx,
        ctx.options.processService as string,
      );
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
      for (const tool of tools) names.add(PREFIX + tool.name);
      const instructions = `You are a software engineering agent running in AOS. Use the available AOS tools and actors to complete the user's task. File tool paths are relative to the project root. Read and follow the project's contributor instructions. ${readOnly ? "Do not modify the project's source files." : "You may edit the project's files to carry out the task."} Verify your work and report results accurately. Stop processes you start once they are no longer needed. ${workInstructions}`;
      const process = await FramedProcess.open(
        ctx,
        ctx.options.processService as string,
        "claude",
        argumentsFor(instructions),
      );
      connection = new ClaudeConnection(process);
      connection.control = control;
      connection.receive = receive;
      connection.failure = (error) => {
        void fail(error);
      };
      connection.pump();
      const initialized = await connection.request({
        subtype: "initialize",
        hooks: {
          PreToolUse: [{ matcher: ".*", hookCallbackIds: ["aos_tool_guard"] }],
        },
        skills: [],
      });
      verifyAccount(initialized);
      const deadline = Date.now() + 30000;
      // initialize can finish before the CLI has negotiated its SDK MCP server.
      // Do not mistake an empty/pending server list for completed discovery.
      while (true) {
        const servers = await connection.request({ subtype: "mcp_status" });
        const entries = servers.mcpServers as ObjectValue[];
        if (
          !Array.isArray(entries) ||
          entries.some((entry) => entry.name !== SERVER)
        )
          throw new Error("Claude advertised an unexpected MCP server");
        if (entries.length === 1 && entries[0].status === "connected") {
          if (entries[0].source !== "sdk")
            throw new Error(
              "AOS tool server must originate in the SDK connection",
            );
          break;
        }
        if (
          entries.some((entry) =>
            ["failed", "needs-auth", "disabled"].includes(
              entry.status as string,
            ),
          ) ||
          Date.now() >= deadline
        )
          throw new Error("Claude did not connect to the AOS tool bridge");
        await ctx.sleep(50);
      }
      config = {
        model: MODEL,
        effort: EFFORT,
        tools,
        readOnly,
        captureTrace,
        toolProfile: ctx.options.toolProfile ?? "full",
        instructions,
        auth,
        permissionMode: "bypassPermissions",
        toolBoundaryVerified: false,
      };
      ready = true;
      await ctx.update((state) => {
        state.phase = "idle";
        state.session = null;
        state.turn = null;
        state.queued = 0;
        state.lastError = null;
      });
      await ctx.emit("claude.ready", "Native Claude actor ready", {
        model: MODEL,
        effort: EFFORT,
        auth,
        permissionMode: "bypassPermissions",
      });
    } catch (error) {
      await cleanup();
      throw error;
    }
  },
  async receive(request, ctx) {
    if (request.message.type === "session-report") {
      const offset = Number(request.message.payload.offset ?? 0),
        end = Math.min(offset + 8, trace.length);
      await ctx.reply(request, "session-report.result", {
        stream: await ctx.publishText(
          JSON.stringify({
            ...report,
            config: offset === 0 ? config : null,
            trace: trace.slice(offset, end),
            nextOffset: end < trace.length ? end : null,
            traceBytes,
            traceDropped,
            toolMetrics: metrics,
          }),
        ),
      });
      return;
    }
    if (request.message.type !== "review") {
      generic.receive(request);
      return;
    }
    if (failed) throw new Error("Claude session failed");
    if (queued.length >= 4) throw new Error("Claude task queue full");
    await ctx.work.accept(request.id, request.message.payload.prompt as string);
    await ctx.retain();
    queued.push({ request, ctx });
    await ctx.update((state) => {
      state.queued = queued.length;
    });
    await ctx.reply(request, "review-accepted", {
      request: request.id,
      queued: queued.length,
    });
    void startNext().catch((error) => fail(error));
  },
  async stop() {
    failed = true;
    await cleanup();
  },
});
