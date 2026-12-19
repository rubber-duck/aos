import {
  defineActor,
  message,
  type ActorRef,
  type Context,
  type Message,
} from "@aos";

// The assistant keeps only its outstanding review. It has no project grant
// handle at launch and cannot administer policy or spawn arbitrary packages.
let pending:
  | {
      caller: Message;
      ctx: Context;
      worker: ActorRef;
      request: string;
      grant: string;
    }
  | undefined;

export default defineActor({
  initialState: {},
  description: {
    actorType: "delegating-assistant",
    description: "Start one reviewer for a project",
    messages: {
      start: message(["incoming"], "Start a project review"),
      "review-complete": message(["incoming"], "Reviewer outcome"),
      result: message(["outgoing"], "Return the verified outcome"),
    },
  },
  async receive(caller, ctx) {
    if (caller.message.type === "review-complete") {
      if (
        !pending ||
        caller.from.id !== pending.worker.id ||
        pending.request !== caller.message.payload.request
      )
        throw Error("Unexpected reviewer");
      const review = pending;
      pending = undefined;
      try {
        await review.ctx.reply(review.caller, "result", {
          worker: review.worker,
          grant: review.grant,
          outcome: caller.message.payload,
        });
      } finally {
        await review.ctx.release();
      }
      return;
    }
    const actions = ["read-lines"];
    const [from, other] = await ctx.auth.self.delegableGrants(
      "/js/filesystem",
      { actions },
    );
    if (!from || other) throw Error("Expected one eligible project grant");
    const { id, address } = await ctx.call("/js/codex", "session.open");
    if (typeof id !== "string" || typeof address !== "string")
      throw Error("Missing worker registration");
    const worker = { id, address };
    try {
      const grant = await ctx.auth.delegate({ from, to: worker, actions });
      const { request } = await ctx.call(worker, "review", {
        prompt: "work-fixture",
      });
      if (typeof request !== "string") throw Error("Missing review ID");
      await ctx.retain();
      pending = { caller, ctx, worker, request, grant: grant.id };
    } catch (error) {
      await ctx.call(worker, "session.close").catch(() => {});
      throw error;
    }
  },
});
