import type { ObjectValue } from "@aos";

/** Native coordinator metadata only; never an external MCP call or resource read. */
export function internalDiscovery(
  item: ObjectValue,
  completed: boolean,
): boolean {
  const key =
    item.tool === "list_mcp_resources"
      ? "resources"
      : item.tool === "list_mcp_resource_templates"
        ? "resourceTemplates"
        : null;
  if (item.type !== "mcpToolCall" || item.server !== "codex" || !key)
    return false;
  const args = item.arguments;
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Object.keys(args).length
  )
    return false;
  if (!completed) return true;
  const result = item.result as ObjectValue | null;
  if (
    item.status !== "completed" ||
    item.error ||
    !result ||
    result.structuredContent ||
    result._meta
  )
    return false;
  const content = result.content as ObjectValue[];
  if (
    !Array.isArray(content) ||
    content.length !== 1 ||
    content[0].type !== "text"
  )
    return false;
  try {
    const value = JSON.parse(String(content[0].text));
    return (
      value &&
      Object.keys(value).length === 1 &&
      Array.isArray(value[key]) &&
      value[key].length === 0
    );
  } catch {
    return false;
  }
}
