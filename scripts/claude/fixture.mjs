import assert from "node:assert/strict";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("auth") && args.includes("status")) {
  console.log(
    JSON.stringify(
      {
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
const option = (name) => args[args.indexOf(name) + 1];
assert.equal(option("--permission-mode"), "bypassPermissions");
assert.equal(option("--tools"), "");
assert.equal(option("--setting-sources"), "");
assert.equal(option("--model"), "claude-opus-5-5");
assert.ok(args.includes("--strict-mcp-config"));
assert.ok(args.includes("--disable-slash-commands"));
assert.ok(args.includes("--no-chrome"));
assert.ok(!args.includes("--bare"));
assert.deepEqual(JSON.parse(option("--mcp-config")), {
  mcpServers: { aos: { type: "sdk", name: "aos" } },
});
for (const key of [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_OAUTH_TOKEN",
])
  assert.equal(process.env[key], undefined, key);
const pending = new Map();
let serial = 0;
let definitions = [];
let statusQueries = 0;
let bridgeReady = false;
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const request = (request) =>
  new Promise((resolve, reject) => {
    const id = `fixture-${++serial}`;
    pending.set(id, { resolve, reject });
    send({ type: "control_request", request_id: id, request });
  });
const mcp = async (method, params = {}) => {
  const result = await request({
    subtype: "mcp_message",
    server_name: "aos",
    message: { jsonrpc: "2.0", id: ++serial, method, params },
  });
  return result.mcp_response.result;
};
const call = async (name, args = {}) => {
  const guard = await request({
    subtype: "hook_callback",
    callback_id: "aos_tool_guard",
    input: { hook_event_name: "PreToolUse", tool_name: `mcp__aos__${name}` },
  });
  assert.equal(guard.hookSpecificOutput.permissionDecision, "allow");
  return mcp("tools/call", { name, arguments: args });
};
const value = (result) => JSON.parse(result.content[0].text);
async function task(prompt) {
  assert.ok(statusQueries >= 2, "wait for the asynchronous MCP handshake");
  assert.ok(bridgeReady);
  send({
    type: "system",
    subtype: "init",
    session_id: "fixture-session",
    model: prompt === "wrong-model-fixture" ? "other-model" : "claude-opus-5-5",
    permissionMode: "bypassPermissions",
    claude_code_version: "fixture",
    tools: [
      ...definitions.map((t) => `mcp__aos__${t.name}`),
      "EndConversation",
      ...(prompt === "forbidden-tool-fixture" ? ["Bash"] : []),
    ],
    mcp_servers: [{ name: "aos", status: "connected" }],
  });
  if (["wrong-model-fixture", "forbidden-tool-fixture"].includes(prompt))
    return;
  if (prompt.includes("work-fixture")) {
    await call("aos_update_work", {
      summary: "Located the answer function; checking its source.",
      next: "Read main.ts",
      needsInput: null,
    });
    await call("read_file", { file_path: "main.ts", offset: 1, limit: 5 });
    if (prompt.includes("hold-work-fixture")) return;
    send({
      type: "result",
      subtype: prompt.includes("failed-work-fixture")
        ? "error_during_execution"
        : "success",
      is_error: prompt.includes("failed-work-fixture"),
      result: `Verified the answer function returns 42. ${prompt}`,
      errors: prompt.includes("failed-work-fixture")
        ? ["Fixture validation failed"]
        : [],
      usage: {},
    });
    return;
  }
  if (prompt === "cancel-fixture") {
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt === "forbidden-call-fixture") {
    await request({
      subtype: "mcp_message",
      server_name: "outside",
      message: { method: "tools/call" },
    });
    return;
  }
  if (prompt === "language-only-fixture") {
    assert.ok(
      definitions.every((t) =>
        /^(typescript_|aos_discover$|aos_describe$|aos_read_stream$|aos_update_work$)/.test(
          t.name,
        ),
      ),
    );
    const listed = value(await call("aos_discover", { host: "/js" }));
    assert.ok(
      !listed.actors.some(
        (a) => a.address === "/js/filesystem" || a.address === "/js/os/process",
      ),
    );
    const outline = value(
      await call("typescript_outline", {
        file: "main.ts",
        includeSource: true,
      }),
    );
    assert.match(JSON.stringify(outline), /answer/);
    const edit = value(
      await call("typescript_replace_function", {
        file: "main.ts",
        line: 1,
        column: 17,
        part: "body",
        code: "{ return 43; }",
      }),
    );
    assert.equal(edit.status, "ok", JSON.stringify(edit));
    await call("typescript_apply_edit", { edit: edit.edit });
    const created = value(
      await call("typescript_create_module", {
        file: "created.ts",
        code: "export const created = 7;\n",
      }),
    );
    assert.equal(created.status, "ok", JSON.stringify(created));
    await call("typescript_apply_edit", { edit: created.edit });
    for (let i = 0; i < 2; i++)
      send({
        type: "assistant",
        message: {
          id: "usage-one",
          model: "claude-opus-5-5",
          usage: { input_tokens: 1, cache_read_input_tokens: 2 },
          content: [],
        },
      });
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Language-only edit complete.",
      num_turns: 1,
      usage: { input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 3 },
    });
    return;
  }
  const listed = value(await call("aos_discover", { host: "/js" }));
  assert.ok(listed.actors.some((a) => a.address.endsWith("/filesystem")));
  const file = await call("read_file", { file_path: "main.ts" });
  assert.equal(file.isError, false);
  await call("aos_send", {
    to: "/js/filesystem",
    type: "delete",
    payload: { entry: "main.ts" },
    expectReply: true,
  });
  const admin = await call("aos_send", {
    to: "/js/_auth",
    type: "auth.roles.publish",
    payload: {
      name: "escalate",
      permissions: [{ resourceType: "*", action: "*" }],
      expectedRevision: 0,
    },
    expectReply: true,
  });
  assert.equal(admin.isError, true);
  const lang = definitions.some((t) => t.name === "typescript_outline");
  if (lang) await call("typescript_outline", { file: "main.ts" });
  const image = value(
    await call("aos_send", {
      to: "/js/filesystem",
      type: "open",
      payload: { entry: "image.png" },
      expectReply: true,
    }),
  );
  const viewed = await call("aos_view_image", { name: image.payload.name });
  assert.equal(viewed.content[1].type, "image");
  const processResult = await call("process_start", {
    profile: "node",
    args: ["-e", "console.log('through AOS')"],
    yield_ms: 1000,
  });
  assert.equal(processResult.isError, false);
  const result = value(processResult);
  assert.match(result.stdout.text, /through AOS/);
  await call("process_stop", { session: result.session });
  send({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: {
        type: "text_delta",
        text: "Fixture read source and exercised AOS tools.",
      },
    },
  });
  send({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "thinking_delta", thinking: "PRIVATE_FIXTURE_REASONING" },
    },
  });
  send({
    type: "assistant",
    message: {
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "Fixture complete." }],
    },
  });
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Fixture complete.",
    duration_ms: 10,
    num_turns: 2,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 25,
    },
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 200,
        cacheCreationInputTokens: 25,
      },
    },
  });
}
async function handle(frame) {
  if (frame.type === "control_response") {
    const p = pending.get(frame.response.request_id);
    pending.delete(frame.response.request_id);
    if (frame.response.subtype === "error")
      p?.reject(new Error(frame.response.error));
    else p?.resolve(frame.response.response);
  } else if (frame.type === "control_request") {
    let result;
    if (frame.request.subtype === "initialize") {
      assert.equal(
        frame.request.hooks.PreToolUse[0].hookCallbackIds[0],
        "aos_tool_guard",
      );
      result = {
        account: { apiProvider: "firstParty", subscriptionType: "Claude Max" },
        current_permission_mode: "bypassPermissions",
        hooks_applied: true,
        models: [{ resolvedModel: "claude-opus-5-5" }],
      };
    } else if (frame.request.subtype === "mcp_status") {
      statusQueries++;
      result = {
        mcpServers: bridgeReady
          ? [{ name: "aos", status: "connected", source: "sdk" }]
          : [],
      };
    } else
      throw new Error(`Unexpected fixture control: ${frame.request.subtype}`);
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: result,
      },
    });
    // The native CLI acknowledges initialize before connecting SDK servers.
    // Delay the handshake until the first status query to exercise that race.
    if (frame.request.subtype === "mcp_status" && statusQueries === 1) {
      await mcp("initialize");
      definitions = (await mcp("tools/list")).tools;
      bridgeReady = true;
    }
  } else if (frame.type === "user") await task(frame.message.content);
}
createInterface({ input: process.stdin }).on("line", (line) => {
  void handle(JSON.parse(line)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
    process.stdin.destroy();
  });
});
