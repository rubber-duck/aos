import {
  defineActor,
  grantActorAccess,
  message,
  type Context,
  type ObjectValue,
  type Permission,
  type LaunchGrant,
} from "@aos";

// The trusted host chooses the package and its bindings. Opening a conversation
// never accepts a caller-selected package, tool profile or service address.
let root: Context;
let provider: string;
let version: string;
let bindings: ObjectValue;
let backend: string;

async function role(ctx: Context, name: string, permissions: Permission[]) {
  const role = await ctx.auth.admin.publishRole({
    name,
    permissions,
    expectedRevision: 0,
  });
  await ctx.auth.admin.activateRole({
    role: role.id,
    revision: 1,
    expectedActiveRevision: null,
  });
  return role.id;
}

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
      "session.opened": message(
        ["outgoing"],
        "Exact registration of the session actor",
      ),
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
    const host = "/" + ctx.address.split("/")[1];
    const permission = async (target: string, action: string) => {
      const { authorization } = await ctx.describe(target);
      const resource = (authorization as ObjectValue).resource as ObjectValue;
      return { resourceType: resource.resourceType as string, action };
    };
    backend = await role(ctx, "session-backend", [
      await permission(host + "/os/process", "process.open"),
      await permission(host + "/_streams", "resolve"),
      { resourceType: "$host::type::operations", action: "stream.transfer" },
      { resourceType: "$host::type::operations", action: "peer.send" },
    ]);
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
    const grants: LaunchGrant[] = [
      { role: backend, expectedRevision: 1, scope: { kind: "all" } },
    ];
    if (request.from.address.split("/")[1] === ctx.address.split("/")[1]) {
      const description = await ctx.describe(request.from.address);
      const messages = (description.description as ObjectValue)
        .messages as ObjectValue;
      if (messages["review-complete"]) {
        const resource = (description.authorization as ObjectValue)
          .resource as ObjectValue;
        if (resource.owner !== request.from.id) throw Error("ActorGone");
        grants.push({
          expectedRevision: 1,
          role: await role(ctx, "completion-" + name, [
            {
              resourceType: resource.resourceType as string,
              action: "review-complete",
            },
          ]),
          scope: { kind: "resource", id: resource.id as string },
        });
      }
    }
    const profiles =
      provider === "claude" ? ["claude", "claude-stream"] : [provider];
    if (provider === "codex" && bindings.voice) profiles.push("codex-voice");
    const child = await ctx.spawnScoped({
      grants,
      profiles,
      name,
      package: "@aos/" + provider,
      version,
      options: bindings,
    });
    try {
      await grantActorAccess(ctx, child, request.from.id);
      await ctx.reply(request, "session.opened", child);
    } catch (error) {
      // The opener may have disconnected or its delivery may be revoked.
      await root.call(child, "session.close").catch(() => {});
      throw error;
    }
  },
});
