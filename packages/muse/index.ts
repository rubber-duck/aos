import { nativeAgent } from "@aos/agent-runtime";
import type { ObjectValue } from "@aos";
import { initialize } from "./protocol";

// MSP requires UUIDv7 command IDs for idempotency within this private host.
function commandId() {
  const time = Date.now().toString(16).padStart(12, "0");
  const random = (n: number) =>
    Array.from({ length: n }, () =>
      Math.floor(Math.random() * 16).toString(16),
    ).join("");
  return (
    time.slice(0, 8) +
    "-" +
    time.slice(8) +
    "-7" +
    random(3) +
    "-" +
    (8 + Math.floor(Math.random() * 4)).toString(16) +
    random(3) +
    "-" +
    random(12)
  );
}
export default nativeAgent("muse", async (session) => {
  const rpc = await session.connect("muse", [], true);
  await initialize(rpc);
  const { model, effort } = session.review.config;
  const chosen: ObjectValue = model ? { modelId: model } : {};
  const resume = session.resumeId;
  const result = resume
    ? await rpc.request("session/resume", {
        commandId: commandId(),
        sessionId: resume,
        excludeItems: true,
        ...chosen,
      })
    : await rpc.request("session/start", {
        commandId: commandId(),
        workspaceRoot: "/work",
        approvalMode: "onRequest",
        ...chosen,
      });
  if (
    resume &&
    Array.isArray(result.pendingRequests) &&
    result.pendingRequests.length
  )
    throw Error("MSP session has unresolved requests");
  const sessionId = (result.session as ObjectValue).sessionId;
  if (typeof sessionId !== "string" || !sessionId)
    throw Error("Missing MSP session");
  await session.identify(sessionId);
  let turnId: string | undefined,
    starting: Promise<ObjectValue> | undefined,
    output = "";

  session.receive = async ({ method, params, id }) => {
    const p = params as ObjectValue;
    if (
      method === "approval/request" &&
      id != null &&
      p?.sessionId === sessionId &&
      p.turnId === turnId &&
      starting
    ) {
      // MSP separates its presentation receipt from the command that actually
      // decides the request. Grant one advertised AOS call only, never a rule.
      await rpc.process.write({ jsonrpc: "2.0", id, result: {} });
      const subject = p.subject as ObjectValue;
      const allow =
        subject?.kind === "tool" &&
        subject.toolName === p.toolName &&
        session.review.menu.some((t) => "mcp__aos__" + t.name === p.toolName) &&
        !p.protectedWrite &&
        !p.subagentOrigin;
      const choice = (p.availableChoices as ObjectValue[]).find(
        (c) =>
          c.scope === "once" && c.decision === (allow ? "approved" : "abort"),
      );
      if (!choice) throw Error("No suitable one-time Muse decision");
      await rpc.request("approval/decide", {
        commandId: commandId(),
        sessionId,
        approvalId: p.approvalId,
        requirementId: p.currentRequirementId,
        choiceId: choice.choiceId,
      });
      return;
    }
    if (id != null) {
      await rpc.process.write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Only AOS tools are supported" },
      });
      return;
    }
    if (!p || p.sessionId !== sessionId || !starting) return;
    if (method === "item/completed") {
      const item = p.item as ObjectValue;
      if (
        item.turnId === turnId &&
        item.kind === "agentMessage" &&
        typeof item.text === "string"
      ) {
        if (item.messagePhase === "finalAnswer") output = item.text;
        await session.hooks.chunk(item.text);
      }
    } else if (method === "turn/completed" && p.turnId === turnId) {
      starting = undefined;
      turnId = undefined;
      const cancelled = p.terminal === "cancelled";
      session.finish(cancelled, {
        ...(output ? { text: output } : {}),
        error:
          cancelled || p.terminal === "completed"
            ? null
            : (p.error ?? p.reason ?? "Muse turn failed"),
      });
    }
  };
  return {
    async start(input) {
      output = "";
      // MSP uses the submitted command ID as the turn ID, including queued turns.
      turnId = commandId();
      const current = rpc.request("turn/start", {
        sessionId,
        commandId: turnId,
        input,
        ...(effort ? { reasoningEffort: effort } : {}),
      });
      starting = current;
      const result = await current;
      if (result.status !== "accepted" || typeof result.turnId !== "string")
        throw Error("Muse did not accept the turn");
      if (starting === current) turnId = result.turnId;
    },
    async interrupt() {
      const current = starting;
      if (!current) return;
      const turn = await current;
      if (starting !== current) return;
      try {
        await rpc.request("turn/interrupt", {
          sessionId,
          commandId: commandId(),
          turnId: turn.turnId,
        });
      } catch (error) {
        if (starting === current) throw error;
      }
    },
  };
});
