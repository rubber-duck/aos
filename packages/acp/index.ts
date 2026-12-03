import {
  defineActor,
  message,
  type Context,
  type Message,
  type ObjectValue,
} from "@aos";
import {
  ActorTools,
  actorTools,
  FileTools,
  filesystemTools,
  utf8Length,
} from "@aos/agent-tools";
import { FramedProcess, JsonRpc } from "@aos/process";

type Task = { request: Message; ctx: Context };

export function acpAgent(provider: "agy" | "muse") {
  const inbox = new ActorTools();
  const queue: Task[] = [];
  let running: Promise<void> | undefined;
  let stopping = false;
  let root: Context;
  let connection: JsonRpc | undefined;

  async function turn({ ctx, request }: Task): Promise<string> {
    const binding = root.options.filesystem as string | undefined;
    const readOnly = root.options.readOnly !== false;
    const fileMenu = binding ? filesystemTools(binding, { readOnly }) : [];
    const files = binding && new FileTools(ctx, binding, readOnly);
    const process = await FramedProcess.open(
      root,
      root.options.processService as string,
      provider,
    );
    const rpc = new JsonRpc(process, { version: "2.0", timeoutMs: 60000 });
    connection = rpc;
    let session: string | undefined;
    let acceptingTools = false;
    let text = "";
    let bytes = 0;
    const menu = [
      ...actorTools.filter((t) => t.name !== "aos_view_image"),
      ...fileMenu,
    ];
    const pending = new Set<Promise<void>>();
    async function mcp(frame: ObjectValue): Promise<ObjectValue> {
      switch (frame.method) {
        case "initialize":
          return {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "aos", version: "1.0.0" },
          };
        case "ping":
          return {};
        case "tools/list":
          return {
            tools: menu.map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
            })),
          };
        case "tools/call": {
          const params = frame.params as ObjectValue;
          const name = params.name as string;
          const args = (params.arguments ?? {}) as ObjectValue;
          if (
            !acceptingTools ||
            !menu.some((t) => t.name === name) ||
            (await ctx.cancellation.requested())
          )
            throw new Error("Unpermitted AOS tool call");
          try {
            await ctx.emit(provider + ".tool-request", "Requested AOS tool", {
              tool: name,
            });
            const result =
              files && fileMenu.some((t) => t.name === name)
                ? await files.call(name, args)
                : await inbox.call(ctx, name, args);
            const value = JSON.stringify(result);
            if (utf8Length(value) > 1024 * 1024)
              throw new Error("Tool result exceeds 1 MiB");
            return { content: [{ type: "text", text: value }] };
          } catch (error) {
            return {
              isError: true,
              content: [{ type: "text", text: String(error).slice(0, 1000) }],
            };
          }
        }
        default:
          throw new Error("Unsupported MCP request");
      }
    }

    async function reply(frame: ObjectValue) {
      const response: ObjectValue = { jsonrpc: "2.0", id: frame.id };
      try {
        if (frame.method === "_aos/mcp")
          response.result = await mcp(frame.params as ObjectValue);
        else if (frame.method === "session/request_permission") {
          const params = frame.params as ObjectValue;
          const call = params.toolCall as ObjectValue;
          const input = call?.rawInput as ObjectValue | undefined;
          const option = (params.options as ObjectValue[] | undefined)?.find(
            (o) => o.kind === "allow_once" && typeof o.optionId === "string",
          );
          const toolName =
            call?.name === "call_mcp_tool" && input?.ServerName === "aos"
              ? input.ToolName
              : undefined;
          const allowed =
            acceptingTools &&
            params.sessionId === session &&
            menu.some((t) => t.name === toolName) &&
            !(await ctx.cancellation.requested());
          response.result = {
            outcome:
              allowed && option
                ? { outcome: "selected", optionId: option.optionId }
                : { outcome: "cancelled" },
          };
        } else {
          response.error = {
            code: -32601,
            message:
              "AOS does not provide ambient filesystem or terminal access",
          };
        }
      } catch (error) {
        response.error = {
          code: -32602,
          message: String(error).slice(0, 1000),
        };
      }
      await process.write(response);
    }
    rpc.receive = async (frame) => {
      if (frame.id !== undefined) {
        if (pending.size >= 64)
          throw new Error("Too many pending provider requests");
        const work = reply(frame);
        pending.add(work);
        try {
          await work;
        } finally {
          pending.delete(work);
        }
      } else if (frame.method === "session/update" && acceptingTools) {
        const params = frame.params as ObjectValue;
        const update = params.update as ObjectValue;
        if (
          params.sessionId !== session ||
          update.sessionUpdate !== "agent_message_chunk"
        )
          return;
        const content = update.content as ObjectValue;
        if (content.type !== "text" || typeof content.text !== "string") return;
        bytes += utf8Length(content.text);
        if (bytes > 131072) throw new Error("Provider output exceeds 128 KiB");
        text += content.text;
      }
    };
    void rpc.pump();
    void ctx.cancellation
      .wait()
      .then(async () => {
        if (connection === rpc) await rpc.close();
      })
      .catch(() => {});
    try {
      if (stopping || (await ctx.cancellation.requested()))
        throw new Error("Task cancelled");
      const init = await rpc.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "aos", version: "1.0.0" },
      });
      if (init.protocolVersion !== 1)
        throw new Error("Unsupported ACP protocol version");
      const opened = await rpc.request("session/new", {
        cwd: "/work",
        mcpServers: [],
      });
      if (typeof opened.sessionId !== "string" || !opened.sessionId)
        throw new Error("Missing ACP session ID");
      session = opened.sessionId;
      acceptingTools = true;
      // ACP answers session/prompt only after the entire model turn. AOS
      // revocation or actor shutdown still closes the owned process.
      rpc.options.timeoutMs = Number.POSITIVE_INFINITY;
      const result = await rpc.request("session/prompt", {
        sessionId: session,
        prompt: [
          {
            type: "text",
            text: "Workspace and tools are provided by the aos MCP server. Use those tools for all external actions.",
          },
          { type: "text", text: request.message.payload.prompt },
        ],
      });
      acceptingTools = false;
      if (result.stopReason !== "end_turn")
        throw new Error("ACP turn stopped: " + String(result.stopReason));
      if (!text.trim())
        throw new Error("Provider ended the turn without public output");
      return text;
    } finally {
      acceptingTools = false;
      connection = undefined;
      try {
        await rpc.close();
      } finally {
        await Promise.allSettled([...pending]);
      }
    }
  }

  async function drain() {
    while (queue.length) {
      const task = queue.shift() as Task;
      const { ctx, request } = task;
      let status: "completed" | "failed" | "cancelled" = "completed";
      let text = "";
      let error: string | null = null;
      try {
        await ctx.work.start(request.id);
        if (stopping || (await ctx.cancellation.requested()))
          throw new Error("Task cancelled");
        text = await turn(task);
      } catch (cause) {
        status =
          stopping || (await ctx.cancellation.requested().catch(() => false))
            ? "cancelled"
            : "failed";
        error = String(cause).slice(0, 1000);
      }
      try {
        const sender = status === "cancelled" ? root : ctx;
        await sender.work.finish(request.id, status, {
          text,
          error: error ?? undefined,
        });
        await sender.send(request.from.address, "review-complete", {
          request: request.id,
          status,
          text: text.slice(0, 8000),
          truncated: text.length > 8000,
          error,
        });
      } catch (cause) {
        await root.emit(
          provider + ".delivery-failed",
          "Unable to deliver task outcome",
          { request: request.id, error: String(cause).slice(0, 512) },
        );
      } finally {
        await ctx.release();
      }
    }
  }
  return defineActor({
    work: {},
    initialState: {} as ObjectValue,
    description: {
      actorType: provider,
      description: "Sandboxed " + provider + " CLI with AOS tools",
      messages: {
        review: message(
          ["incoming"],
          "Queue a task in a fresh provider session",
          {
            type: "object",
            properties: {
              prompt: { type: "string", minLength: 1, maxLength: 8192 },
            },
            required: ["prompt"],
            additionalProperties: false,
          },
        ),
        "review-accepted": message(["outgoing"], "Task accepted in memory"),
        "review-complete": message(
          ["outgoing"],
          "Terminal outcome for an accepted task",
        ),
      },
    },
    async start(ctx) {
      root = ctx;
    },
    async receive(request, ctx) {
      if (request.message.type !== "review") {
        inbox.receive(request);
        return;
      }
      if (stopping || queue.length >= 4)
        throw new Error("Agent queue unavailable");
      await ctx.work.accept(
        request.id,
        request.message.payload.prompt as string,
      );
      await ctx.retain();
      try {
        await ctx.reply(request, "review-accepted", {
          request: request.id,
          queued: queue.length + 1,
        });
      } catch (error) {
        try {
          await root.work.finish(request.id, "failed", {
            error: "Task acceptance reply failed",
          });
        } finally {
          await ctx.release();
        }
        throw error;
      }
      queue.push({ request, ctx });
      running ??= drain().finally(() => {
        running = undefined;
      });
    },
    async stop() {
      stopping = true;
      await connection?.close();
      await running;
    },
  });
}
