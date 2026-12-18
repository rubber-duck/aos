// Pinned to the installed, tested app-server contract; no user-global writes.
export const MODEL = "gpt-6.1-sol";
export const EFFORT = "high";
export const disabledFeatures = [
  "shell_tool",
  "apps",
  "plugins",
  "computer_use",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "image_generation",
  "view_image",
  "multi_agent",
  "multi_agent_v2",
  "goals",
  "sleep_tool",
  "workspace_dependencies",
  "tool_suggest",
  "skill_search",
  "memories",
  "realtime_conversation",
  "shell_snapshot",
  "remote_plugin",
  "request_permissions_tool",
];
export { actorTools as dynamicTools } from "@aos/agent-tools";

import { actorTools as dynamicTools } from "@aos/agent-tools";
export const allowedTools = new Set(dynamicTools.map((tool) => tool.name));
export function configArgs(
  disabledServers: string[],
  hookPath: string,
  realtime = false,
  effort = EFFORT,
) {
  for (const name of disabledServers)
    if (!/^[A-Za-z0-9_-]+$/.test(name))
      throw new Error(
        "Unsupported inherited MCP identifier; cannot safely disable it",
      );
  const quote = (value: string) => JSON.stringify(value);
  const hookCommand = `node '${hookPath.replaceAll("'", "'\\''")}'`;
  return [
    ...disabledFeatures
      .filter((name) => !realtime || name !== "realtime_conversation")
      .flatMap((name) => ["--disable", name]),
    ...(realtime ? ["--enable", "realtime_conversation"] : []),
    "--enable",
    "hooks",
    "-c",
    'web_search="disabled"',
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    `model_reasoning_effort=${quote(effort)}`,
    "-c",
    "analytics.enabled=false",
    ...disabledServers.flatMap((name) => [
      "-c",
      `mcp_servers.${name}.enabled=false`,
    ]),
    "-c",
    `hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command=${quote(hookCommand)},timeout=10}]}]`,
    ...[
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "PostToolUse",
      "PreCompact",
      "PostCompact",
      "Stop",
      "SubagentStart",
      "SubagentStop",
      "Interrupt",
      "PermissionRequest",
    ].flatMap((event) => ["-c", `hooks.${event}=[]`]),
  ];
}
export function verifyConfig(
  config: {
    features?: Record<string, boolean>;
    web_search?: string;
    mcp_servers?: Record<string, { enabled?: boolean }>;
  },
  realtime = false,
) {
  for (const name of disabledFeatures) {
    if (realtime && name === "realtime_conversation") continue;
    if (config.features?.[name] !== false)
      throw new Error(
        `Tool policy unavailable: features.${name} is not disabled`,
      );
  }
  if (config.web_search !== "disabled")
    throw new Error("Web search is not disabled");
  for (const [name, server] of Object.entries(config.mcp_servers ?? {})) {
    if (server.enabled !== false)
      throw new Error(`MCP server remains enabled: ${name}`);
  }
}
