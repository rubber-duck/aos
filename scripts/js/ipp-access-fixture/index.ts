import { defineActor, message, type ActorRef, type ObjectValue } from "@aos";

// Never bundled with the application. Exercise the ordinary worker bridge
// under this actor's own identity, including negative tests.
export default defineActor<ObjectValue>({
  description: {
    actorType: "access-probe",
    description: "Test role requests and a protected notification",
    messages: {
      "probe.call": message(["incoming"], "Try an operation"),
      "probe.result": message(["outgoing"], "Result of the operation"),
    },
  },
  initialState: {},
  async receive(request, ctx) {
    const { destination, type, data } = request.message.payload;
    let result: ObjectValue;
    try {
      if (type === "delegate") {
        const actions = ["notifications.post"];
        const [from] = await ctx.auth.self.delegableGrants(
          String(destination),
          { actions },
        );
        if (!from) throw Error("No eligible grant");
        const grant = await ctx.auth.delegate({
          from,
          to: (data as ObjectValue).to as ActorRef,
          actions,
        });
        result = { parent: from.id, id: grant.id };
      } else
        result = await ctx.call(
          String(destination ?? ctx.options.access),
          String(type),
          data as ObjectValue,
        );
    } catch (error) {
      result = { error: String(error) };
    }
    await ctx.reply(request, "probe.result", result);
  },
});
