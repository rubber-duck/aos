import { nativeAgent } from "@aos/agent-runtime";
import type { Json, ObjectValue } from "@aos";
import { configArgs, verifyConfig, EFFORT } from "./policy";
import { internalDiscovery } from "./internal-tools";

export default nativeAgent("codex", async (session) => {
  const { root, review, hooks } = session;
  const { model, instructions, readOnly } = review.config;
  if (model !== "gpt-6.1-sol" && model !== "gpt-6-astra")
    throw Error("Unsupported Codex model");
  const names = new Set(review.menu.map((t) => t.name));
  async function connect(disabled: string[]) {
    const rpc = await session.connect(
      "codex",
      root.options.fixture
        ? []
        : configArgs(
            disabled,
            (root.options.hookPath ??
              "/opt/aos/scripts/codex/deny-tools.mjs") as string,
          ),
    );
    const info = await rpc.request("initialize", {
      clientInfo: { name: "aos_actor", version: "1.0" },
      capabilities: { experimentalApi: true },
    });
    if (!/\/(0\.162\.1|0\.172\.0|0\.177\.1) /.test(String(info.userAgent)))
      throw Error("Unsupported Codex app-server version");
    await rpc.process.write({ method: "initialized" });
    return rpc;
  }
  const probe = await connect([]);
  const config = (await probe.request("config/read", { includeLayers: false }))
    .config as ObjectValue;
  const disabled = Object.keys(config.mcp_servers ?? {});
  await session.disconnect();
  const rpc = await connect(disabled);
  const account = (await rpc.request("account/read")).account as ObjectValue;
  if (account?.type !== "chatgpt")
    throw Error("ChatGPT subscription sign-in required");
  verifyConfig(
    (await rpc.request("config/read", { includeLayers: false }))
      .config as Parameters<typeof verifyConfig>[0],
  );
  const thread = await rpc.request("thread/start", {
    model,
    allowProviderModelFallback: false,
    cwd: "/work",
    runtimeWorkspaceRoots: [],
    environments: [],
    ephemeral: true,
    sandbox: readOnly ? "read-only" : "workspace-write",
    approvalPolicy: "never",
    dynamicTools: review.menu,
    baseInstructions: instructions,
    config: { model_reasoning_effort: EFFORT },
  });
  if (
    thread.model !== model ||
    thread.reasoningEffort !== EFFORT ||
    (thread.instructionSources as Json[])?.length
  )
    throw Error(
      "Unexpected Codex model, reasoning effort or instruction sources",
    );
  const threadId = (thread.thread as ObjectValue).id;
  if (typeof threadId !== "string" || !threadId)
    throw Error("Missing Codex thread");
  session.id = threadId;
  Object.assign(review.config, {
    auth: "chatgpt",
    coordinatorExclusivityVerified: false,
  });
  let turnId: Json = null,
    starting: Promise<ObjectValue> | undefined,
    usage: Json = null,
    finalText = "";
  session.receive = async ({ id, method, params }) => {
    const p = (params ?? {}) as ObjectValue;
    if (p.threadId && p.threadId !== threadId) return;
    if (method === "turn/started" && starting && !turnId)
      turnId = (p.turn as ObjectValue).id;
    if (p.turnId && p.turnId !== turnId) return;
    if (id != null && typeof method === "string") {
      if (method === "item/tool/call") {
        if (!names.has(p.tool) || p.namespace)
          throw Error("Tool outside the AOS allowlist");
        const result = await hooks.tool({
          id: p.callId,
          method: "tools/call",
          params: { name: p.tool, arguments: p.arguments },
        });
        await rpc.process.write({
          id,
          result: {
            success: !result.isError,
            contentItems: (result.content as ObjectValue[]).map((b) =>
              b.type === "image"
                ? ({
                    type: "inputImage",
                    imageUrl: "data:" + b.mimeType + ";base64," + b.data,
                  } as ObjectValue)
                : ({ type: "inputText", text: b.text } as ObjectValue),
            ),
          },
        });
      } else if (method === "item/permissions/requestApproval")
        await rpc.process.write({
          id,
          result: { permissions: {}, scope: "turn" },
        });
      else if (method.endsWith("/requestApproval"))
        await rpc.process.write({ id, result: { decision: "decline" } });
      else
        await rpc.process.write({
          id,
          error: { code: -32601, message: "Only AOS tools are supported" },
        });
      return;
    }
    if (method === "item/agentMessage/delta")
      await hooks.chunk(p.delta as string);
    if (method === "thread/tokenUsage/updated") {
      usage = p.tokenUsage;
      await hooks.evidence({ kind: "usage", usage });
    }
    if (method === "item/started" || method === "item/completed") {
      const item = p.item as ObjectValue;
      if (internalDiscovery(item, method === "item/completed"))
        await hooks.evidence({ kind: "native_helper", method, item });
      else if (
        [
          "commandExecution",
          "fileChange",
          "mcpToolCall",
          "webSearch",
          "imageGeneration",
          "collabAgentToolCall",
        ].includes(String(item.type))
      ) {
        await hooks.evidence({
          kind: "forbidden_tool",
          method,
          item: {
            type: item.type,
            tool: item.tool ?? null,
            server: item.server ?? null,
          },
        });
        throw Error("Unexpected non-AOS tool activity: " + item.type);
      } else if (item.type === "dynamicToolCall" && !names.has(item.tool))
        throw Error("Unexpected dynamic tool");
      else if (item.type === "agentMessage" && method === "item/completed") {
        if (item.phase === "final_answer") finalText = item.text as string;
        await hooks.evidence({
          kind: "assistant_message",
          phase: item.phase ?? null,
          text: item.text,
        });
      }
    }
    if (method === "turn/completed") {
      const turn = p.turn as ObjectValue;
      if (!starting || turn.id !== turnId) return;
      turnId = null;
      starting = undefined;
      const text =
        (turn.items as ObjectValue[] | undefined)
          ?.filter(
            (i) => i.type === "agentMessage" && i.phase === "final_answer",
          )
          .map((i) => i.text)
          .join("\n") || finalText;
      const cancelled =
        turn.status === "interrupted" || turn.status === "cancelled";
      session.finish(cancelled, {
        ...(text ? { text } : {}),
        usage,
        error:
          turn.status === "completed" || cancelled
            ? null
            : (turn.error ?? "Codex turn failed"),
      });
    }
  };
  return {
    async start(input) {
      usage = null;
      finalText = "";
      const current = rpc.request("turn/start", {
        threadId,
        effort: EFFORT,
        input,
      });
      starting = current;
      const response = await current;
      if (starting === current) turnId = (response.turn as ObjectValue).id;
    },
    async interrupt() {
      const current = starting;
      if (!current) return;
      const result = await current;
      if (starting !== current) return;
      try {
        await rpc.request("turn/interrupt", {
          threadId,
          turnId: (result.turn as ObjectValue).id,
        });
      } catch (error) {
        if (starting === current) throw error;
      }
    },
  };
});
