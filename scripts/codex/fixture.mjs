// Deterministic app-server protocol fixture. It is never evidence of a live model.
import { createInterface } from "node:readline";
import { disabledFeatures, EFFORT, MODEL } from "./policy.mjs";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const pending = new Map();
let serial = 1000;
let turns = 0;
const threadId = "fixture-thread";
let tools;
async function call(turnId, tool, args, expectError = false) {
  if (!tools.some((t) => t.name === tool))
    throw new Error("fixture tool not declared");
  const id = ++serial;
  const callId = `fixture-call-${id}`;
  const item = {
    type: "dynamicToolCall",
    id: callId,
    tool,
    arguments: args,
    status: "inProgress",
  };
  send({ method: "item/started", params: { threadId, turnId, item } });
  send({
    method: "item/tool/call",
    id,
    params: { threadId, turnId, callId, tool, arguments: args },
  });
  const result = await new Promise((resolve, reject) =>
    pending.set(id, { resolve, reject }),
  );
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { ...item, status: result.success ? "completed" : "failed" },
    },
  });
  if (!result.success && !expectError)
    throw new Error(result.contentItems[0].text);
  if (result.success && expectError) throw new Error("expected a tool failure");
  return JSON.parse(result.contentItems[0].text);
}
async function review(turnId, prompt) {
  if (prompt.includes("fail-session")) {
    process.exit(7);
  }
  if (tools.some((t) => t.name === "read_file")) {
    await call(turnId, "glob_file_search", { pattern: "**/*.rs" });
    await call(turnId, "grep_files", { pattern: "pub fn", include: "**/*.rs" });
    const source = await call(turnId, "read_file", {
      file_path: "nested/review.rs",
      offset: 1,
      limit: 10,
    });
    if (!source.text.includes("pub fn example"))
      throw new Error("common file tool did not read source");
    await call(turnId, "read_file", { file_path: "missing.rs" }, true);
    await call(
      turnId,
      "write_file",
      { file_path: "denied.txt", content: "read-only" },
      true,
    );
  } else {
    await call(turnId, "aos_discover", {});
    const actors = await call(turnId, "aos_discover", { host: "/source" });
    const target = actors.actors.find((actor) =>
      actor.address.endsWith("/filesystem"),
    ).address;
    await call(turnId, "aos_describe", { address: target });
    const message = (type, payload) =>
      call(turnId, "aos_send", {
        to: target,
        type,
        payload,
        expectReply: true,
      });
    await message("list", {});
    await message("list", { directory: "nested" });
    const missing = await message("open", { entry: "missing.txt" });
    if (missing.type !== "error") throw new Error("missing file did not fail");
    await call(
      turnId,
      "aos_read_stream",
      { name: "/source/_streams/missing" },
      true,
    );
    const opened = await message("open", { entry: "nested/review.rs" });
    const stream = await call(turnId, "aos_read_stream", opened.payload);
    if (!stream.text.includes("pub fn example"))
      throw new Error("fixture did not read real source bytes");
  }
  const text =
    "Reviewed nested/review.rs:1 through the filesystem actor's named stream. No defect found in this small fixture.";
  send({
    method: "item/agentMessage/delta",
    params: { threadId, turnId, itemId: "answer", delta: text },
  });
  send({
    method: "thread/tokenUsage/updated",
    params: { threadId, tokenUsage: { total: { totalTokens: 100 } } },
  });
  send({
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        status: "completed",
        items: [{ type: "agentMessage", phase: "final_answer", text }],
        error: null,
      },
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (pending.has(message.id)) {
    const p = pending.get(message.id);
    pending.delete(message.id);
    p.resolve(message.result);
    continue;
  }
  const { id, method, params = {} } = message;
  let result;
  if (method === "initialize") result = { userAgent: "aos-fixture" };
  else if (method === "initialized") continue;
  else if (method === "config/read")
    result = {
      config: {
        features: Object.fromEntries(
          disabledFeatures.map((name) => [name, false]),
        ),
        web_search: "disabled",
        mcp_servers: {},
      },
    };
  else if (method === "account/read") result = { account: { type: "chatgpt" } };
  else if (method === "thread/start") {
    tools = params.dynamicTools;
    result = {
      thread: { id: threadId },
      model: MODEL,
      reasoningEffort: EFFORT,
      instructionSources: [],
    };
  } else if (method === "turn/start") {
    const turnId = `fixture-turn-${++turns}`;
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({
      method: "turn/started",
      params: { threadId, turn: { id: turnId } },
    });
    void review(turnId, params.input[0].text).catch((error) =>
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId,
            status: "failed",
            items: [],
            error: { message: error.message },
          },
        },
      }),
    );
    continue;
  } else {
    send({
      id,
      error: { code: -32601, message: "fixture method not supported" },
    });
    continue;
  }
  send({ id, result });
}
