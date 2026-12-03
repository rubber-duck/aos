// Exercise the real sandboxed stdio MCP transport used by both ACP clients.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const output = (frame) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
let mcp, lines;
async function request(id, method, params = {}) {
  mcp.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
  );
  const { value } = await lines.next();
  const reply = JSON.parse(value);
  assert.equal(reply.id, id);
  assert.ok(reply.result);
  return reply.result;
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === "initialize") {
    assert.equal(process.cwd(), "/work");
    assert.equal(process.env.HOME, "/home/actor");
    assert.deepEqual(params.clientCapabilities, {});
    output({ id, result: { protocolVersion: 1 } });
  } else if (method === "session/new") {
    assert.deepEqual(params.mcpServers, []);
    const file =
      process.argv[2] === "agy"
        ? "/home/actor/.gemini/config/mcp_config.json"
        : "/home/actor/.config/muse/settings.json";
    const server = JSON.parse(readFileSync(file, "utf8")).mcpServers.aos;
    mcp = spawn(server.command, server.args, {
      stdio: ["pipe", "pipe", "inherit"],
    });
    lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
    await request(1, "initialize", { protocolVersion: "2025-03-26" });
    const menu = await request(2, "tools/list");
    assert.ok(menu.tools.some((tool) => tool.name === "read_file"));
    output({ id, result: { sessionId: "fixture" } });
  } else if (method === "session/prompt") {
    const path = params.prompt.at(-1).text;
    assert.equal(
      existsSync(path),
      false,
      "host canary visible inside provider",
    );
    if (path === "fail") {
      output({
        id,
        error: { code: -32603, message: "fixture provider failure" },
      });
      continue;
    }
    const tool = await request(3, "tools/call", {
      name: "read_file",
      arguments: { file_path: "canary.txt" },
    });
    assert.ok(!tool.isError);
    const text = JSON.parse(tool.content[0].text).text;
    output({
      id: "deny",
      method: "session/request_permission",
      params: {
        sessionId: "fixture",
        toolCall: {
          toolCallId: "shell",
          name: "run_command",
          title: "MCP Tool read_file",
          rawInput: { ServerName: "aos", ToolName: "read_file" },
        },
        options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
      },
    });
    output({
      id: "fs",
      method: "fs/read_text_file",
      params: { sessionId: "fixture", path },
    });
    output({
      method: "session/update",
      params: {
        sessionId: "fixture",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "private" },
        },
      },
    });
    output({
      method: "session/update",
      params: {
        sessionId: "fixture",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    });
    globalThis.promptId = id;
  } else if (id === "deny") {
    assert.equal(result.outcome.outcome, "cancelled");
  } else if (id === "fs") {
    assert.equal(error.code, -32601);
    output({ id: globalThis.promptId, result: { stopReason: "end_turn" } });
  }
}
