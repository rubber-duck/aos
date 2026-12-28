const worker = `
import { defineActor, message } from "@aos";
let unblock: ((answer:string)=>Promise<void>) | undefined;
export default defineActor({
  description: { actorType: "test-worker", description: "Wait for an external release", messages: {
    review: message(["incoming"], "Accept work"), release: message(["incoming"], "Release the result"),
    "review-accepted": message(["outgoing"], "Accepted"), "review-complete": message(["outgoing"], "Final answer"),
    marked: message(["incoming"],"Mark all sends returned"), block: message(["incoming"],"Hold a tool response"), unblock: message(["incoming"],"Release the tool response"),
    released: message(["outgoing"], "Released")
  }},
  initialState: { requester: "", requestId: "", count: 0, marked: 0, blocked: false as boolean },
  async receive(req, ctx) {
    if (req.message.type === "block") {
      await ctx.retain();
      unblock = async (answer) => {await ctx.reply(req, "released", {answer});await ctx.release();};
      await ctx.update(s => {s.blocked=true;});
    } else if (req.message.type === "unblock") {
      await unblock?.(String(req.message.payload.answer)); unblock=undefined;
      await ctx.update(s => {s.blocked=false;});
      await ctx.reply(req, "released", {});
    } else if (req.message.type === "marked") {
      await ctx.update(s=>{s.marked++;});
    } else if (req.message.type === "review") {
      await ctx.reply(req, "review-accepted", {request:req.id});
      await ctx.update(s => { s.requester = req.from.address; s.requestId = req.id; s.count++; });
    } else {
      await ctx.send(ctx.state.requester, "review-complete", {request:ctx.state.requestId, status:"completed", text:req.message.payload.answer});
      await ctx.reply(req, "released", {});
    }
  }
});`;

export async function publishWorker(client) {
  const registry = "/js/_packages";
  await client.call(registry, "packages.publish", {
    package: {
      manifest: {
        manifestVersion: 1,
        name: "@test/inbox-worker",
        version: "1.0.0",
        description: "Controlled worker fixture",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^2.0.0" },
      },
      modules: { "./index.ts": worker },
    },
  });
}
