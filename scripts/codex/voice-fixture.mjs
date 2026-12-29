// Deterministic provider control fixture. Media interoperability is tested separately.
import { createInterface } from "node:readline";
import { disabledFeatures } from "./policy.mjs";

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let tools = [],
  next = 1000;
const pending = new Map();
let closeAfterConnect = false;
let screenAfterConnect = false;
let talkAfterConnect = false;
let speakAfterConnect = false;
let speaks = false;
// Whom the caller is with in Chat, and what the last one of them answered.
let partner,
  answer = "";
const agentIn = (text) => /"agent":"([^"]+)"/.exec(text)?.[1];
const said = (role, text) =>
  send({
    method: "thread/realtime/transcript/done",
    params: { threadId: "voice-fixture", role, text },
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The provider writes down what each side has said, once it is complete.
async function converse() {
  talkAfterConnect = false;
  for (const [role, text] of [
    ["user", "Which one is almost full?"],
    ["assistant", "events-db is."],
  ]) {
    await sleep(4000);
    said(role, text);
  }
}
// Pass on what the caller says to the agent they are with.
async function speak(text) {
  if (speakAfterConnect) {
    speakAfterConnect = false;
    said("user", "What is in the queue?");
    await callTool("aos_delegate", {
      prompt: "chat-fixture: What is in the queue?",
      agent: partner,
    });
    said("assistant", "I have asked.");
  } else if (text.startsWith("News from an agent in Chat.")) {
    const news = JSON.parse(text.slice(text.indexOf("{")));
    answer = `${news.outcome}: ${news.text}`;
    said("assistant", answer);
  } else if (text.startsWith("The caller is with")) {
    const before = partner;
    partner = agentIn(text);
    if (!partner) return;
    said("user", "And what did the other one say?");
    // Words that were still meant for the one before must not land here.
    const late = await callTool("aos_delegate", {
      prompt: "chat-fixture: Too late",
      agent: before ?? "codex/0000000000000000",
    });
    const { status } = await callTool("aos_work_status", {});
    await callTool("aos_delegate", {
      prompt: `chat-fixture: The other one: ${answer}. Late words: ${late.status}. You: ${status}`,
      agent: partner,
    });
  }
}
const callTool = (tool, args) => {
  if (!tools.some((t) => t.name === tool))
    throw new Error("Undeclared voice tool");
  const id = ++next;
  send({
    method: "item/tool/call",
    id,
    params: { threadId: "voice-fixture", tool, arguments: args },
  });
  return new Promise((resolve) => {
    pending.set(id, ({ success, contentItems }) => {
      const value = JSON.parse(contentItems[0].text);
      // End the conversation instead of trying again for ever.
      if (success) resolve(value);
      else
        send({
          method: "thread/realtime/error",
          params: { threadId: "voice-fixture", message: value.error },
        });
    });
  });
};
// Act on the caller's screen, as a model would after "what is this?".
async function useScreen() {
  screenAfterConnect = false;
  for (;;) {
    const seen = await callTool("aos_read_screen", {});
    if (seen.text) {
      const [, element] = /(\d+) database "events-db"/.exec(seen.text);
      await callTool("aos_point", {
        elements: [Number(element)],
        note: "Almost full",
      });
      await callTool("aos_open_stage", {
        title: "Free up space",
        place: "shell",
        near: Number(element),
        elements: [
          {
            type: "choice",
            id: "how",
            label: "Which first?",
            options: ["Old events", "Archive"],
          },
        ],
      });
      return;
    }
    for (const role of [
      "screen-reader",
      "screen-highlighter",
      "stage-presenter",
    ]) {
      const { id } = await callTool("aos_request_access", {
        role,
        purpose: "Answer a question about the screen.",
        reason: "The caller asked about something they see.",
      });
      while ((await callTool("aos_access_status", { id })).status === "pending")
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}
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
    closeAfterConnect = params.transport.sdp.includes(
      "s=browser-fixture-close",
    );
    screenAfterConnect = params.transport.sdp.includes(
      "s=browser-fixture-screen",
    );
    talkAfterConnect = params.transport.sdp.includes("s=browser-fixture-talk");
    speaks = speakAfterConnect = params.transport.sdp.includes(
      "s=browser-fixture-partner",
    );
    partner = agentIn(params.prompt);
    // Test the browser signaling exchange only. This is not a media peer.
    if (params.transport.sdp.includes("s=browser-fixture"))
      send({
        method: "thread/realtime/sdp",
        params: {
          threadId: "voice-fixture",
          sdp: "v=0\r\ns=fixture-answer\r\n",
        },
      });
  } else if (
    method === "thread/realtime/appendText" &&
    params.role === "developer" &&
    closeAfterConnect
  ) {
    // Drop the provider while the browser's peer and microphone are still live.
    send({
      method: "thread/realtime/error",
      params: { threadId: "voice-fixture", message: "Lost provider" },
    });
  } else if (
    method === "thread/realtime/appendText" &&
    params.role === "developer" &&
    screenAfterConnect
  )
    void useScreen();
  else if (
    method === "thread/realtime/appendText" &&
    params.role === "developer" &&
    talkAfterConnect
  )
    void converse();
  else if (
    method === "thread/realtime/appendText" &&
    params.role === "developer" &&
    speaks
  )
    void speak(params.text);
  else if (
    method === "thread/realtime/appendText" &&
    /^On your Stage /.test(params.text)
  )
    void callTool("aos_point", {
      elements: [1],
      note: params.text.split("): ").at(-1),
    });
  else if (method === "thread/realtime/appendText" && params.role === "user") {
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
