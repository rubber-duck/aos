import { defineActor, grantActorAccess, message } from "@aos";
export default defineActor({
  description: {
    actorType: "rust-project-factory",
    description:
      "Opens Rust project actors backed by rust-analyzer, with semantic messages and raw requests. mode=raw preserves transparent JSON-RPC sessions.",
    messages: {
      "project.open": message(
        ["incoming"],
        "Open a Rust project. Default semantic mode initializes rust-analyzer and synchronizes source through the configured filesystem actor. Raw mode leaves the entire LSP conversation to the caller.",
        {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1 },
            project: { type: "string" },
            mode: { enum: ["semantic", "raw"] },
          },
          required: ["name"],
          additionalProperties: false,
        },
      ),
      "project.opened": message(
        ["outgoing"],
        "New project actor address, mode and native server root URI.",
      ),
    },
  },
  initialState: { opened: 0 },
  async receive(request, ctx) {
    if (request.message.type !== "project.open")
      throw new Error("Unknown factory message");
    const mode = request.message.payload.mode ?? "semantic";
    if (mode !== "raw" && !ctx.options.filesystem)
      throw new Error(
        "Configure a filesystem actor with the same root as the rust-analyzer profile",
      );
    const address = await ctx.spawn({
      name: request.message.payload.name as string,
      package: "@rust",
      version: "1.1.0",
      stopWithCaller: true,
      export: mode === "raw" ? "./raw" : "./project",
      options: {
        processService: ctx.options.processService,
        profile: ctx.options.profile ?? "rust-analyzer",
        filesystem: ctx.options.filesystem ?? null,
        streamLsp: true,
        owner: request.from.address,
        ownerId: request.from.id,
        project: request.message.payload.project ?? ".",
      },
    });
    await grantActorAccess(ctx, address, request.from.id);
    await ctx.update((state) => {
      state.opened++;
    });
    const state = await ctx.call(address, "get-state");
    await ctx.reply(request, "project.opened", {
      address,
      mode,
      rootUri: (state.state as { rootUri: string }).rootUri,
    });
  },
});
