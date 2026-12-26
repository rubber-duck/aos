import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { ModelInbox, skillFixture } from "../agents/model-inbox-fixture.mjs";
import { StopFixture } from "../agents/stop-fixture.mjs";
import { spawn, spawnSync } from "node:child_process";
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
const { mcpServers } = JSON.parse(option("--mcp-config"));
assert.deepEqual(Object.keys(mcpServers), ["aos"]);
const server = mcpServers.aos;
assert.equal(server.type, "stdio");
assert.equal(process.cwd(), "/work");
assert.equal(process.env.HOME, "/home/actor");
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
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const child = spawn(server.command, server.args, {
  stdio: ["pipe", "pipe", "inherit"],
});
const replies = createInterface({ input: child.stdout })[
  Symbol.asyncIterator
]();
let serial = 0;
async function request(method, params = {}) {
  const id = ++serial;
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
  );
  const { value } = await replies.next();
  const reply = JSON.parse(value);
  assert.equal(reply.id, id);
  return reply;
}
const mcp = async (method, params) => (await request(method, params)).result;
assert.equal((await request("server/discover")).error.code, -32601);
await mcp("initialize", { protocolVersion: "2025-11-25" });
const { tools: definitions } = await mcp("tools/list");
const settings = JSON.parse(option("--settings"));
const guard = settings.hooks.PreToolUse[0].hooks[0];
assert.equal(guard.type, "command");
function guardStatus(name) {
  return spawnSync(guard.command, {
    shell: true,
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: name }),
    env: { ...process.env, ...settings.env },
  }).status;
}
assert.equal(guardStatus("Bash"), 2);
assert.equal(guardStatus("mcp__aos__undeclared"), 2);
assert.equal(guardStatus("mcp__aos__aos_update_work"), 0);
const call = (name, args = {}) => mcp("tools/call", { name, arguments: args });
const value = (result) => JSON.parse(result.content[0].text);
const inbox = new ModelInbox((text) =>
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    usage: {},
  }),
);
const stop = new StopFixture({
  say: (text) =>
    send({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        delta: { type: "text_delta", text },
      },
    }),
  finish: (text) => inbox.end(text),
  call: (args) => call("aos_send", args),
  resumed: () => args.includes("--resume"),
});
const projects = "/home/actor/.claude/projects";
const sessionId = args.includes("--resume") ? option("--resume") : randomUUID();
async function task(content) {
  const blocks = Array.isArray(content) ? content : [{ text: content }];
  let prompt = blocks[0].text;
  if (prompt === "chat-fixture: append" && args.includes("--resume")) {
    const journal =
      "/home/actor/.claude/projects/-work/" + sessionId + ".jsonl";
    assert.ok(readFileSync(journal, "utf8").includes("Saved answer"));
    for (const [type, content] of [
      ["user", prompt],
      ["assistant", "Claude received " + prompt],
    ]) {
      appendFileSync(
        journal,
        JSON.stringify({ sessionId, type, message: { content } }) + "\n",
      );
    }
  }
  send({
    type: "system",
    subtype: "init",
    session_id: sessionId,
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
  if (await stop.start(prompt, blocks)) return;
  if (
    await inbox.start(prompt, async (args) =>
      value(await call("aos_send", args)),
    )
  )
    return;
  if (["wrong-model-fixture", "forbidden-tool-fixture"].includes(prompt))
    return;
  if (prompt.startsWith("chat-fixture:")) {
    if (prompt === "chat-fixture: skills $aos-build-actor")
      prompt = await skillFixture(
        blocks,
        option("--system-prompt"),
        async (name, args) => value(await call(name, args)),
      );
    const file = projects + "/-work/" + sessionId + ".jsonl";
    if (prompt === "chat-fixture: native") {
      assert.ok(args.includes("--resume"));
      assert.ok(readFileSync(file, "utf8").includes("Saved answer"));
      assert.ok(!JSON.stringify(blocks).includes("Saved answer"));
      prompt = "native continuation";
    }
    const result =
      "Claude received " +
      (prompt === "chat-fixture: settings"
        ? option("--model") + " / " + option("--effort")
        : prompt);
    if (
      existsSync(projects) &&
      !args.includes("--no-session-persistence") &&
      prompt !== "chat-fixture: append"
    ) {
      mkdirSync(projects + "/-work", { recursive: true });
      for (const [type, content] of [
        ["user", blocks[0].text],
        ["assistant", result],
      ]) {
        appendFileSync(
          file,
          JSON.stringify({ sessionId, type, message: { content } }) + "\n",
        );
      }
    }
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      result,
      usage: {},
    });
    return;
  }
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
  if (prompt === "expired-auth-fixture") {
    send({
      type: "result",
      subtype: "success",
      is_error: true,
      errors: [],
      result: "Subscription sign-in expired",
    });
    return;
  }
  if (prompt === "cancel-fixture") {
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt === "forbidden-call-fixture") {
    send({ type: "control_request", request: { subtype: "unsupported" } });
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
  const opened = image.enqueued ? await inbox.response(image.messageId) : image;
  const viewed = await call("aos_view_image", { name: opened.payload.name });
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
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (
    frame.type === "control_request" &&
    frame.request.subtype === "interrupt"
  ) {
    send({
      type: "control_response",
      response: { subtype: "success", request_id: frame.request_id },
    });
    if (stop.interrupt()) continue;
    send({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "Interrupted",
    });
    continue;
  }
  assert.equal(frame.type, "user");
  if (!inbox.deliver(frame.message.content))
    void task(frame.message.content).catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
child.stdin.end();
