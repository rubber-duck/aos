import {
  defineActor,
  grantActorAccess,
  message,
  type Context,
  type ObjectValue,
} from "@aos";

// The trusted host chooses the package and its bindings. Opening a conversation
// never accepts a caller-selected package, tool profile or service address.
let root: Context;
let provider: string;
let version: string;
let bindings: ObjectValue;

export default defineActor({
  initialState: { next: 0 } as ObjectValue,
  description: {
    actorType: "agent-session-factory",
    description: "Open independent native conversations under this provider",
    messages: {
      "session.open": message(["incoming"], "Create a session child", {
        type: "object",
        additionalProperties: false,
      }),
      "session.opened": message(["outgoing"], "Address of the session actor"),
    },
  },
  async start(ctx) {
    root = ctx;
    const {
      provider: name,
      providerVersion = "^1.0.0",
      ...options
    } = ctx.options;
    if (
      typeof name !== "string" ||
      !["codex", "claude", "agy", "muse"].includes(name)
    )
      throw Error("Unknown session provider");
    if (typeof providerVersion !== "string")
      throw Error("Invalid provider version");
    provider = name;
    version = providerVersion;
    bindings = options;
  },
  async receive(request, ctx) {
    if (request.message.type !== "session.open")
      throw Error("Unknown factory message");
    // Reserve the address before launch. A failed launch or a deleted session
    // must not cause another conversation to inherit saved work at that address.
    let name = "";
    await ctx.update((s) => {
      s.next = Number(s.next) + 1;
      name = "session-" + s.next;
    });
    const address = await ctx.spawn({
      name,
      package: "@aos/" + provider,
      version,
      options: bindings,
    });
    try {
      await grantActorAccess(ctx, address, request.from.id);
      await ctx.reply(request, "session.opened", { address });
    } catch (error) {
      // The opener may have disconnected or its delivery may be revoked.
      await root.call(address, "session.close").catch(() => {});
      throw error;
    }
  },
});
