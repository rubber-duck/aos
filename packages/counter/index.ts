import { defineActor, message } from "@aos";
export default defineActor({
  description: {
    actorType: "counter",
    description: "Persisted observable counter",
    messages: {
      increment: message(["incoming"], "Increment durable count"),
      counted: message(["outgoing"], "Current count"),
      echo: message(["incoming"], "Message lifetime regression check"),
      restart: message(["incoming"], "Choose a lifecycle restart"),
      publish: message(["incoming"], "Publish generated package source"),
      spawn: message(["incoming"], "Spawn a generated package actor"),
      result: message(["outgoing"], "Package operation result"),
    },
  },
  initialState: { count: 0, privateValue: "persisted but not observable" },
  inspect: (state) => ({ count: state.count }),
  async receive(request, ctx) {
    if (request.message.type === "publish") {
      await ctx.reply(
        request,
        "result",
        await ctx.publish(request.message.payload),
      );
      return;
    }
    if (request.message.type === "spawn") {
      const address = await ctx.spawn({
        name: "generated",
        package: "@test/generated",
        version: "1.0.0",
      });
      await ctx.reply(request, "result", { address });
      return;
    }
    if (request.message.type === "echo") {
      await ctx.reply(request, "counted", { count: ctx.state.count });
      return;
    }
    if (request.message.type === "restart") {
      await ctx.reply(request, "counted", { count: ctx.state.count });
      await ctx.restart();
      return;
    }
    await ctx.update((state) => {
      state.count++;
    });
    await ctx.emit("counter.incremented", "Counter incremented");
    await ctx.reply(request, "counted", { count: ctx.state.count });
  },
});
