import { nativeAgent } from "@aos/agent-runtime";
import type { ObjectValue } from "@aos";
import { joinModel } from "./model";

// Streaming JSON accepts only user prompts. Priority affects ordering at a
// turn boundary and never signals or restarts the running CLI.
export default nativeAgent("agy", async (session) => {
  const resume = session.resumeId;
  session.toolsReady = !resume;
  const { model, effort } = session.review.config;
  const channel = await session.connect("agy", [
    ...(resume ? ["--conversation", resume] : []),
    ...(model ? ["--model", joinModel(model as string, effort)] : []),
  ]);
  let conversation: string | undefined;
  session.receive = async (frame) => {
    if (frame.event !== "init" && frame.event !== "result") return;
    const result = frame.result as ObjectValue | undefined;
    const id = frame.conversation_id ?? result?.conversation_id;
    if (id) {
      if (typeof id !== "string" || (conversation && id !== conversation))
        throw Error("Antigravity conversation changed");
      const identified = session.identify(id);
      conversation = id;
      session.toolsReady = true;
      await identified;
    }
    if (!result) return;
    const interrupted = result.finished_reason === "interrupted";
    if (!conversation && !result.error)
      throw Error("Missing Antigravity conversation ID");
    session.finish(interrupted, {
      text: result.response ?? "",
      error:
        interrupted || result.status === "SUCCESS"
          ? null
          : (result.error ?? "Antigravity turn failed"),
    });
  };
  return {
    start: (inputs) =>
      channel.process.write({
        event: "user",
        message: { content: inputs },
      }),
  };
});
