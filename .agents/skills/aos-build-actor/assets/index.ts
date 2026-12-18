import { defineActor, message } from "@aos";

export default defineActor<{ count: number }>({
  description: {
    actorType: "tally",
    description: "Add a positive integer to the current total",
    messages: {
      "tally.add": message(["incoming"], "Increase the total", {
        type: "object",
        properties: { amount: { type: "integer", minimum: 1, maximum: 1000 } },
        required: ["amount"],
        additionalProperties: false,
      }),
      "tally.result": message(["outgoing"], "Total after the update", {
        type: "object",
        properties: { count: { type: "integer" } },
        required: ["count"],
        additionalProperties: false,
      }),
    },
  },
  initialState: { count: 0 },
  inspect: (state) => ({ count: state.count }),
  async receive(request, ctx) {
    if (request.message.type !== "tally.add") throw Error("Unknown request");
    const amount = request.message.payload.amount as number;
    await ctx.update((state) => {
      const count = state.count + amount;
      if (!Number.isSafeInteger(count)) throw Error("Total out of range");
      state.count = count;
    });
    await ctx.reply(request, "tally.result", { count: ctx.state.count });
  },
});
