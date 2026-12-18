// Short-lived metadata actor. No thread, user prompt or model tools.
import { defineActor, message, type Context, type ObjectValue } from "@aos";
import { FramedProcess, JsonRpc } from "@aos/process";
import { initialize, launchArgs, readModels } from "./provider";

function maskedEmail(email: unknown) {
  if (typeof email !== "string") return "";
  const parts = /^([a-z0-9])[^@\s]*@([a-z0-9.-]{1,63})$/i.exec(email);
  return parts ? parts[1] + "***@" + parts[2] : "";
}

async function discover(ctx: Context): Promise<ObjectValue> {
  const process = await FramedProcess.open(
    ctx,
    String(ctx.options.processService),
    "codex",
    launchArgs(ctx.options, []),
  );
  const rpc = new JsonRpc(process, { timeoutMs: 4000 });
  void rpc.pump();
  try {
    const { version, supported } = await initialize(rpc);
    if (!supported) return { status: "unsupported", version };
    const { account } = await rpc.request("account/read", {
      refreshToken: false,
    });
    const user = account as ObjectValue | null;
    if (user?.type !== "chatgpt") return { status: "signed-out", version };
    const plan =
      typeof user.planType === "string" &&
      /^[a-z0-9_-]{1,24}$/i.test(user.planType)
        ? user.planType
        : "";
    return {
      status: "ready",
      version,
      account: maskedEmail(user.email),
      plan,
      models: await readModels(rpc),
    };
  } finally {
    await rpc.close();
  }
}

export default defineActor({
  initialState: {},
  description: {
    actorType: "codex-catalog",
    description: "Available Codex text models and public account summary",
    messages: {
      "provider.options": message(["incoming"], "Read provider metadata", {
        type: "object",
        additionalProperties: false,
      }),
      "provider.options.result": message(["outgoing"], "Provider metadata"),
    },
  },
  async receive(request, ctx) {
    if (request.message.type !== "provider.options")
      throw Error("Unknown catalog request");
    // Provider errors can contain private paths or account information.
    const options = await discover(ctx).catch(() => ({
      status: "unavailable",
    }));
    await ctx.reply(request, "provider.options.result", options);
  },
});
