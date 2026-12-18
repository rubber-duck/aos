import type { ObjectValue } from "@aos";
import type { JsonRpc } from "@aos/process";
import { configArgs } from "./policy";

export function launchArgs(
  options: ObjectValue,
  disabled: string[],
  effort?: string,
) {
  return options.fixture
    ? []
    : configArgs(
        disabled,
        (options.hookPath ?? "/opt/aos/scripts/codex/deny-tools.mjs") as string,
        false,
        effort,
      );
}

export async function initialize(rpc: JsonRpc) {
  const info = await rpc.request("initialize", {
    clientInfo: { name: "aos_actor", version: "1.0" },
    capabilities: { experimentalApi: true },
  });
  const version = /\/(\d+\.\d+\.\d+) /.exec(String(info.userAgent))?.[1];
  if (!version) throw Error("Missing Codex version");
  const supported = ["0.162.1", "0.172.0", "0.177.1"].includes(version);
  if (supported) await rpc.process.write({ method: "initialized" });
  return { version, supported };
}

export type Model = {
  id: string;
  efforts: string[];
  defaultEffort: string;
  isDefault: boolean;
};

// Only carry fields used to configure text sessions over the AOS link.
// Query all pages, with explicit bounds on provider input and response size.
export async function readModels(rpc: JsonRpc) {
  const models = new Map<string, Model>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc.request("model/list", {
      limit: 50,
      includeHidden: false,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(page.data)) throw Error("Invalid Codex catalog");
    for (const entry of page.data as ObjectValue[]) {
      const id = entry.model;
      if (
        entry.hidden ||
        typeof id !== "string" ||
        !/^[a-zA-Z0-9_.-]{1,64}$/.test(id) ||
        !Array.isArray(entry.supportedReasoningEfforts)
      )
        continue;
      const efforts = Array.from(
        new Set(
          (entry.supportedReasoningEfforts as ObjectValue[])
            .map((v) => v.reasoningEffort)
            .filter(
              (v): v is string =>
                typeof v === "string" && /^[a-z0-9_-]{1,24}$/.test(v),
            ),
        ),
      );
      if (!efforts.length || efforts.length > 16) continue;
      const preferred = entry.defaultReasoningEffort;
      models.set(id, {
        id,
        efforts,
        defaultEffort:
          typeof preferred === "string" && efforts.includes(preferred)
            ? preferred
            : efforts[0],
        isDefault: entry.isDefault === true,
      });
      if (models.size > 80) throw Error("Codex catalog too large");
    }
    const next = page.nextCursor;
    if (!next) break;
    if (typeof next !== "string" || seen.has(next) || seen.size >= 15)
      throw Error("Invalid Codex catalog cursor");
    seen.add(next);
    cursor = next;
  } while (cursor);
  if (!models.size) throw Error("No usable Codex models");
  return [...models.values()];
}
