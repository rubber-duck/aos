import type { Context, ObjectValue } from "@aos";
import {
  catalogActor,
  isEffort,
  isModel,
  type Model,
  withDefault,
} from "@aos/agent-runtime/catalog";
import { FramedProcess, JsonRpc } from "@aos/process";
import { initialize } from "./protocol";

export function readModels(entries: ObjectValue[]): Model[] {
  return entries.flatMap(({ modelId: id, variants, ...entry }) => {
    if (!isModel(id)) return [];
    // An older or custom model may not say which efforts it has.
    const known = Array.isArray(variants) ? variants.filter(isEffort) : [];
    const efforts = known.length ? known.slice(0, 16) : ["default"];
    const preferred = entry.defaultReasoningEffort;
    return {
      id,
      efforts,
      defaultEffort:
        isEffort(preferred) && efforts.includes(preferred)
          ? preferred
          : efforts[0],
      isDefault: false,
    };
  });
}

async function list(ctx: Context) {
  const process = await FramedProcess.open(
    ctx,
    String(ctx.options.processService),
    "muse",
  );
  const rpc = new JsonRpc(process, { version: "2.0", timeoutMs: 4000 });
  void rpc.pump();
  try {
    await initialize(rpc);
    const { models } = await rpc.request("model/list");
    if (!Array.isArray(models)) throw Error("Invalid Muse catalog");
    return readModels(models as ObjectValue[]);
  } finally {
    await rpc.close();
  }
}

export default catalogActor("muse", "Available Muse models", (ctx) =>
  withDefault(list(ctx)),
);
