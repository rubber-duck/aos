import type { Context, ObjectValue } from "@aos";
import {
  catalogActor,
  isModel,
  type Model,
  withDefault,
} from "@aos/agent-runtime/catalog";
import { FramedProcess } from "@aos/process";
import { splitModel, tiers } from "./model";

declare function setTimeout(callback: () => void, delay: number): number;
declare function clearTimeout(timer: number): void;

/** One line per model: its ID, a tab and its label. */
export function readModels(text: string): Model[] {
  const models = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const id = line.split("\t")[0].trim();
    if (!isModel(id)) continue;
    const { model, effort } = splitModel(id);
    models.set(model, [...(models.get(model) ?? []), effort]);
  }
  return [...models].map(([id, found]) => {
    const efforts = ["default", ...tiers].filter((e) => found.includes(e));
    return {
      id,
      efforts,
      defaultEffort: efforts.includes("high") ? "high" : efforts[0],
      isDefault: false,
    };
  });
}

async function list(ctx: Context) {
  const process = await FramedProcess.open(
    ctx,
    String(ctx.options.processService),
    "agy-models",
  );
  let timer: number | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error("Antigravity is too slow")), 9000);
  });
  const read = async () => {
    for (;;) {
      const { frame, closed } = await process.read();
      if (closed) throw Error("Antigravity listed no models");
      const { event, result } = frame as ObjectValue;
      if (event !== "result") continue;
      const { status, response } = result as ObjectValue;
      if (status !== "SUCCESS" || typeof response !== "string")
        throw Error("Antigravity could not list its models");
      return readModels(response);
    }
  };
  try {
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer as number);
    // A tool that hangs may also take long to end. Nobody waits for that.
    void process.close().catch(() => {});
  }
}

export default catalogActor("agy", "Available Antigravity models", (ctx) =>
  withDefault(list(ctx)),
);
