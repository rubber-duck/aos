// Short-lived metadata actors. No session, user prompt or model tools.
import { defineActor, message, type Context, type ObjectValue } from "@aos";

export type Model = {
  id: string;
  efforts: string[];
  defaultEffort: string;
  isDefault: boolean;
};
/** Names from a provider become arguments and settings of its next session. */
export const isModel = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id);
export const isEffort = (name: unknown): name is string =>
  typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,23}$/.test(name);

/** Leaves the model and its effort to the provider. The host passes neither. */
const providerDefault: Model = {
  id: "default",
  efforts: ["default"],
  defaultEffort: "default",
  isDefault: true,
};
/**
 * The models of a provider that also works without choosing one. If it cannot
 * list them, its default stays available and `listed` is false.
 */
export async function withDefault(list: Promise<Model[]>) {
  const models = await list.catch(() => []);
  if (models.length > 80) throw Error("Provider catalog too large");
  return {
    status: "ready",
    listed: models.length > 0,
    models: [
      providerDefault,
      ...models.map((model) => ({ ...model, isDefault: false })),
    ],
  };
}

export function catalogActor(
  provider: string,
  description: string,
  discover: (ctx: Context) => Promise<ObjectValue>,
) {
  return defineActor({
    initialState: {},
    description: {
      actorType: provider + "-catalog",
      description,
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
}
