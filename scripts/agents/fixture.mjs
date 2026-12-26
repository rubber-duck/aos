// Native streaming JSON and Muse Session Protocol peers sharing a real MCP child.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { ModelInbox, skillFixture } from "./model-inbox-fixture.mjs";
import { StopFixture } from "./stop-fixture.mjs";

const agy = process.argv[2] === "agy";
if (agy && process.argv.at(-1) === "models") {
  // One line per model, and every effort is a model of its own.
  const response = [
    "gemini-fixture-high\tGemini Fixture (High)",
    "gemini-fixture-low\tGemini Fixture (Low)",
    "gemini-fixture-medium\tGemini Fixture (Medium)",
    "orchestrator-fixture\tOrchestrator (Fixture)",
    "--not-a-model\tAn option",
  ].join("\n");
  console.log(
    JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response },
    }),
  );
  process.exit();
}
// What the session was asked to use, for tests that choose a model.
let model = agy ? process.argv[process.argv.indexOf("--model") + 1] : undefined;
if (agy && !process.argv.includes("--model")) model = undefined;
let effort;
const root = agy
  ? "/home/actor/.gemini/antigravity-cli"
  : "/home/actor/.local/share/muse";
let resumed = agy && process.argv.includes("--conversation");
let sessionId = resumed
  ? process.argv[process.argv.indexOf("--conversation") + 1]
  : randomUUID();

function journal(prompt, blocks) {
  const title = agy ? "Antigravity" : "Muse";
  if (prompt === "chat-fixture: settings")
    prompt = [model ?? "its own model", effort].filter(Boolean).join(" / ");
  const answer =
    title +
    " received " +
    (prompt === "chat-fixture: native" ? "native continuation" : prompt);
  if (!existsSync(root)) return answer;
  const db = new DatabaseSync(
    root + (agy ? "/conversation_summaries.db" : "/session-index.db"),
  );
  try {
    if (prompt === "chat-fixture: native") {
      assert.ok(resumed);
      assert.ok(!JSON.stringify(blocks).includes("Saved answer"));
      const prior = agy
        ? db
            .prepare(
              "SELECT agent_body FROM conversations_fts WHERE conversation_id=?",
            )
            .get(sessionId)?.agent_body
        : readFileSync(
            db
              .prepare(
                "SELECT session_log_path FROM sessions WHERE session_id=?",
              )
              .get(sessionId).session_log_path,
            "utf8",
          );
      assert.ok(prior.includes("Saved answer"));
    }
    if (agy) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id PRIMARY KEY,title,preview,last_modified_time,step_count);CREATE TABLE IF NOT EXISTS conversations_fts(conversation_id,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets,chunk_index INTEGER PRIMARY KEY)",
      );
      db.prepare(
        "INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?,?)",
      ).run(sessionId, prompt, prompt, Date.now(), 2);
      db.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,NULL)").run(
        sessionId,
        prompt,
        answer,
        "[[0,0]]",
        "[[1,0]]",
      );
    } else {
      const dir = root + "/sessions/2026/12/18/" + sessionId;
      mkdirSync(dir, { recursive: true });
      const file = dir + "/session.jsonl";
      db.exec(
        "CREATE TABLE IF NOT EXISTS sessions(session_id PRIMARY KEY,session_name,title,first_user_prompt,workspace_root,model_id,updated_at_us,session_log_path,prompt_count)",
      );
      db.prepare(
        "INSERT OR REPLACE INTO sessions VALUES (?,?,?,?,?,?,?,?,?)",
      ).run(
        sessionId,
        null,
        prompt,
        prompt,
        "/work",
        "fixture",
        Date.now() * 1000,
        file,
        1,
      );
      for (const event of [
        { kind: "started", prompt },
        { kind: "assistant_message_committed", text: answer },
      ]) {
        appendFileSync(
          file,
          JSON.stringify({
            payload: { kind: "run", event },
            recorded_at: Date.now() * 1000,
          }) + "\n",
        );
      }
    }
  } finally {
    db.close();
  }
  return answer;
}
assert.equal(process.cwd(), "/work");
assert.equal(process.env.HOME, "/home/actor");
const file = agy
  ? "/home/actor/.gemini/config/mcp_config.json"
  : "/home/actor/.config/muse/settings.json";
const server = JSON.parse(readFileSync(file, "utf8")).mcpServers.aos;
const mcp = spawn(server.command, server.args, {
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
let serial = 0,
  turnId;
const emit = (frame) =>
  process.stdout.write(
    JSON.stringify(agy ? frame : { jsonrpc: "2.0", ...frame }) + "\n",
  );
async function request(method, params = {}) {
  const id = ++serial;
  mcp.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
  );
  const { value } = await lines.next();
  const reply = JSON.parse(value);
  assert.equal(reply.id, id);
  assert.ok(reply.result, JSON.stringify(reply.error));
  return reply.result;
}
// Listing models opens no session, and then nobody answers for the tools.
let connected = false;
async function connect() {
  if (connected) return;
  connected = true;
  await request("initialize", { protocolVersion: "2025-03-26" });
  const menu = await request("tools/list");
  assert.ok(menu.tools.some((t) => t.name === "aos_send"));
}
if (agy) await connect();
const call = async (name, args) => {
  const result = await request("tools/call", { name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result.content));
  return JSON.parse(result.content[0].text);
};
function finish(text, terminal = "completed") {
  if (agy) {
    emit({
      event: "result",
      result: {
        conversation_id: sessionId,
        status: terminal === "completed" ? "SUCCESS" : "ERROR",
        response: text,
        ...(terminal === "cancelled" ? { finished_reason: "interrupted" } : {}),
      },
    });
  } else {
    if (text)
      emit({
        method: "item/completed",
        params: {
          sessionId,
          item: {
            turnId,
            kind: "agentMessage",
            messagePhase: "finalAnswer",
            text,
          },
        },
      });
    emit({ method: "turn/completed", params: { sessionId, turnId, terminal } });
  }
  turnId = undefined;
}
const inbox = new ModelInbox(finish);
const stop = new StopFixture({
  // Antigravity reports a reply only once the turn has ended.
  say(text) {
    if (!agy)
      emit({
        method: "item/completed",
        params: {
          sessionId,
          item: {
            turnId,
            kind: "agentMessage",
            messagePhase: "commentary",
            text,
          },
        },
      });
  },
  finish,
  call: (args) => call("aos_send", args),
  resumed: () => resumed,
});
if (agy) {
  emit({ event: "init", conversation_id: sessionId, init: { agent: "aos" } });
}
async function readFileTurn() {
  const { text } = await call("read_file", { file_path: "canary.txt" });
  if (!agy) {
    emit({ id: "denied", method: "fs/read", params: { sessionId } });
    emit({
      method: "item/completed",
      params: {
        sessionId,
        item: { turnId, kind: "reasoning", text: "private" },
      },
    });
  } else
    emit({
      event: "step_update",
      step_update: { conversation_id: sessionId, text: "private" },
    });
  finish(text);
}
function askPermission(approvalId) {
  const toolName = "mcp__aos__read_file";
  emit({
    id: approvalId,
    method: "approval/request",
    params: {
      approvalId,
      sessionId,
      turnId,
      toolName,
      currentRequirementId: { approvalId, sourceIndex: 0 },
      subject: {
        kind: "tool",
        toolName: approvalId === "unknown" ? "shell" : toolName,
      },
      availableChoices: [
        { scope: "session", decision: "approvedForSession", choiceId: "keep" },
        { scope: "once", decision: "approved", choiceId: "allow" },
        { scope: "once", decision: "abort", choiceId: "deny" },
      ],
    },
  });
}
const ids = new Set();
for await (const line of createInterface({ input: process.stdin })) {
  const { event, message, id, method, params, error } = JSON.parse(line);
  let blocks;
  if (agy) {
    assert.equal(event, "user");
    blocks = message.content;
    turnId = 1;
  } else {
    if (method === "initialize") {
      emit({ id, result: { serverInfo: { name: "muse" } } });
      continue;
    }
    if (method === "initialized") continue;
    if (method === "model/list") {
      const tiers = ["minimal", "low", "medium", "high", "xhigh", "max"];
      const models = [
        { modelId: "muse-fixture-2", variants: tiers },
        { modelId: "muse-fixture-1", variants: tiers.slice(1, 4) },
        { modelId: "muse-unknown", variants: "unknown" },
        { modelId: "--not-a-model", variants: tiers },
      ].map((entry) => ({
        ...entry,
        defaultReasoningEffort: Array.isArray(entry.variants)
          ? entry.variants.at(-1)
          : undefined,
      }));
      emit({ id, result: { models, source: "fakeCatalog" } });
      continue;
    }
    if (id === "unknown" || id === "read") {
      assert.equal(error, undefined);
      continue;
    }
    if (id === "denied") {
      assert.equal(error.code, -32601);
      continue;
    }
    await connect();
    assert.match(
      params.commandId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.ok(!ids.has(params.commandId));
    ids.add(params.commandId);
    if (method === "session/resume") {
      assert.equal(params.excludeItems, true);
      resumed = true;
      sessionId = params.sessionId;
      model = params.modelId;
      emit({ id, result: { session: { sessionId }, pendingRequests: [] } });
      continue;
    }
    if (method === "session/start") {
      assert.equal(params.approvalMode, "onRequest");
      model = params.modelId;
      emit({ id, result: { session: { sessionId } } });
      continue;
    }
    assert.equal(params.sessionId, sessionId);
    if (method === "approval/decide") {
      assert.deepEqual(params.requirementId, {
        approvalId: params.approvalId,
        sourceIndex: 0,
      });
      emit({ id, result: { status: "accepted" } });
      if (params.approvalId === "unknown") {
        assert.equal(params.choiceId, "deny");
        askPermission("read");
      } else {
        assert.equal(params.approvalId, "read");
        assert.equal(params.choiceId, "allow");
        await readFileTurn();
      }
      continue;
    }
    if (method === "turn/interrupt") {
      assert.equal(params.turnId, turnId);
      emit({ id, result: { status: "accepted" } });
      if (!stop.interrupt()) finish("", "cancelled");
      continue;
    }
    assert.equal(method, "turn/start");
    turnId = params.commandId;
    emit({ id, result: { turnId, status: "accepted" } });
    blocks = params.input;
    effort = params.reasoningEffort;
  }
  if (inbox.deliver(blocks)) continue;
  let prompt = blocks[0].text;
  if (prompt.startsWith("stop-fixture: ")) {
    void stop.start(prompt, blocks);
    continue;
  }
  const send = (args) => call("aos_send", args);
  if (prompt.startsWith("chat-fixture:")) {
    if (prompt === "chat-fixture: skills $aos-build-actor")
      prompt = await skillFixture(blocks, blocks[1].text, call);
    finish(journal(prompt, blocks));
    continue;
  }
  if (prompt.startsWith("bench-delegation ")) {
    // The benchmark continues across prompts. Keep reading the next turn
    // while the simulated model waits for a worker's reply.
    void inbox.start(prompt, send);
    continue;
  }
  if (await inbox.start(prompt, send)) {
    if (agy && prompt === "delegate-active") {
      // Hold generation open long enough to queue both worker replies.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      finish("");
    }
    continue;
  }
  assert.equal(
    existsSync(prompt),
    false,
    "host canary visible inside provider",
  );
  if (prompt === "fail") {
    finish("", "failed");
    continue;
  }
  if (agy) await readFileTurn();
  else askPermission("unknown");
}
mcp.stdin.end();
