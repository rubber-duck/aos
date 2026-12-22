import { defineActor, message, type ObjectValue } from "@aos";
export default defineActor<ObjectValue>({
  description: {
    actorType: "ui-agent",
    description:
      "Creates a UI on a chosen AOS host and receives its user actions",
    messages: {
      "ui.create": message(
        ["incoming"],
        "Create and attach my UI on the selected host",
      ),
      "ui.change": message(["incoming"], "Tell the UI to display new text"),
      "ui.action": message(["incoming"], "User action from my UI"),
      "state-changed": message(
        ["incoming", "outgoing"],
        "Observed UI state deltas",
      ),
      activity: message(["incoming", "outgoing"], "Observed UI activity"),
      "agent.result": message(["outgoing"], "Current UI or action result"),
    },
  },
  initialState: {
    ui: null,
    actions: [],
    text: null,
    stateChanges: 0,
    eventCount: 0,
  },
  async receive(request, ctx) {
    const p = request.message.payload;
    if (request.message.type === "ui.create") {
      const spawned = await ctx.call(`${p.host}/_packages`, "packages.spawn", {
        name: "@demo/ui",
        version: "1.0.0",
        address: `${p.host}/${ctx.address.split("/").slice(2).join("/")}/ui`,
        options: { url: p.url, socketService: p.socketService },
      });
      const address = spawned.address as string;
      await ctx.call(`${address}/_state-changes`, "subscribe");
      await ctx.call(`${address}/_events`, "subscribe");
      await ctx.call(address, "ui.bind");
      await ctx.call(address, "world.attach", { parent: p.desktop });
      await ctx.update((state) => {
        state.ui = address;
      });
      await ctx.reply(request, "agent.result", { ui: address });
    } else if (request.message.type === "ui.change") {
      const result = await ctx.call(ctx.state.ui as string, "ui.set", {
        text: p.text,
      });
      await ctx.reply(request, "agent.result", result);
    } else if (request.message.type === "ui.action") {
      await ctx.update((state) => {
        state.text = p.text;
        state.actions = [...(state.actions as ObjectValue[]), p];
      });
      await ctx.emit("agent.ui-action", "Received the user's UI action", p);
    } else if (request.message.type === "state-changed") {
      await ctx.update((state) => {
        state.stateChanges = Number(state.stateChanges) + 1;
      });
    } else if (request.message.type === "activity") {
      await ctx.update((state) => {
        state.eventCount = Number(state.eventCount) + 1;
      });
    }
  },
});
