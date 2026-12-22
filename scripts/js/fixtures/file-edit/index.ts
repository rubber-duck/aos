import { defineActor, message } from "@aos";

export default defineActor({
  description: {
    actorType: "file-editor",
    description: "Spawns file-edit jobs for the configured entry",
    messages: {
      "edit.open": message(["incoming"], "Start a named child job", {
        type: "object",
        properties: {
          name: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" },
        },
        required: ["name"],
        additionalProperties: false,
      }),
      "edit.opened": message(
        ["outgoing"],
        "Child name relative to this editor",
      ),
    },
  },
  initialState: {},
  async receive(request, ctx) {
    const name = request.message.payload.name as string;
    await ctx.spawn({
      name,
      package: "@demo/file-edit",
      version: "1.0.0",
      export: "./job",
      options: ctx.options,
    });
    await ctx.reply(request, "edit.opened", { name });
  },
});
