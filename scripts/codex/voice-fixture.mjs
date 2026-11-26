// Deterministic provider control fixture. Media interoperability is tested separately.
import { createInterface } from "node:readline";
import { disabledFeatures } from "./policy.mjs";

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let tools = [],
  next = 1000;
const pending = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line),
    { id, method, params = {} } = request;
  if (!method) {
    pending.get(id)?.(request.result);
    pending.delete(id);
    continue;
  }
  let result = {};
  if (method === "initialize") result = { userAgent: "codex/0.167.0 fixture" };
  else if (method === "config/read")
    result = {
      config: {
        features: Object.fromEntries(
          disabledFeatures.map((f) => [f, f === "realtime_conversation"]),
        ),
        web_search: "disabled",
        mcp_servers: {},
      },
    };
  else if (method === "account/read") result = { account: { type: "chatgpt" } };
  else if (method === "thread/start") {
    tools = params.dynamicTools;
    result = {
      thread: { id: "voice-fixture" },
      model: params.model,
      reasoningEffort: "high",
      instructionSources: [],
    };
  } else if (method === "thread/realtime/start") {
    if (!params.transport?.sdp?.includes("opus"))
      throw new Error("Voice must offer Opus over WebRTC");
    send({
      method: "thread/realtime/started",
      params: { threadId: "voice-fixture", version: "v3" },
    });
  } else if (
    method === "thread/realtime/appendText" &&
    params.role === "user"
  ) {
    const task = JSON.parse(params.text);
    if (!tools.some((t) => t.name === task.tool))
      throw new Error("Undeclared voice tool");
    const call = ++next;
    send({
      method: "item/tool/call",
      id: call,
      params: {
        threadId: "voice-fixture",
        tool: task.tool,
        arguments: task.arguments,
      },
    });
    pending.set(call, (result) =>
      send({
        method: "thread/realtime/item/completed",
        params: {
          threadId: "voice-fixture",
          item: {
            type: "transcriptSegment",
            role: "assistant",
            text: JSON.stringify(result),
          },
        },
      }),
    );
  } else if (method === "thread/realtime/stop")
    send({
      method: "thread/realtime/closed",
      params: { threadId: "voice-fixture" },
    });
  if (id !== undefined) send({ id, result });
}
