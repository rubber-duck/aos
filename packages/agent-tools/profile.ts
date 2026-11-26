import type { ObjectValue } from "@aos";

/** Model-visible tools; backend process privileges remain internal to the actor. */
export function selectTools(
  tools: ObjectValue[],
  profile: unknown,
): ObjectValue[] {
  if (profile === undefined || profile === "full") return tools;
  if (profile !== "language-only") throw new Error("Unknown tool profile");
  const helpers = new Set(["aos_discover", "aos_describe", "aos_read_stream"]);
  return tools.filter(
    (tool) =>
      helpers.has(tool.name as string) ||
      /^(rust|python|typescript)_/.test(tool.name as string),
  );
}
