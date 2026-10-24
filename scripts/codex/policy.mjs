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
const object = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const text = { type: "string" };
export const dynamicTools = [
  {
    type: "function",
    name: "aos_discover",
    description:
      "Discover AOS hosts when host is omitted; when host is supplied, list its actors from that host's registry. Host names are literal absolute prefixes such as /source.",
    inputSchema: object({ host: text }),
  },
  {
    type: "function",
    name: "aos_describe",
    description:
      "Read the host-owned description of an actor: purpose, accepted and emitted message types, and JSON payload schemas. This does not wait for the actor's inbox.",
    inputSchema: object({ address: text }, ["address"]),
  },
  {
    type: "function",
    name: "aos_send",
    description:
      "Send a JSON message to an actor. Set expectReply true to await one correlated response from an exact address. False only enqueues and supports host-scoped wildcard destinations. Use descriptions to discover operations and their payloads.",
    inputSchema: object(
      {
        to: text,
        type: text,
        payload: { type: "object" },
        expectReply: { type: "boolean" },
      },
      ["to", "type", "payload", "expectReply"],
    ),
  },
  {
    type: "function",
    name: "aos_read_stream",
    description:
      "Resolve and consume a named finite byte stream through the AOS stream service. Returns bounded UTF-8 text with line numbers and byte count. Streams are single use. Does not read any local path directly.",
    inputSchema: object({ name: text }, ["name"]),
  },
];
export const allowedTools = new Set(dynamicTools.map((tool) => tool.name));
export function configArgs(disabledServers, hookPath) {
  for (const name of disabledServers)
    if (!/^[A-Za-z0-9_-]+$/.test(name))
      throw new Error(
        "Unsupported inherited MCP identifier; cannot safely disable it",
      );
  const quote = (value) => JSON.stringify(value);
  const hookCommand = `node '${hookPath.replaceAll("'", "'\\''")}'`;
  return [
    ...disabledFeatures.flatMap((name) => ["--disable", name]),
    "--enable",
    "hooks",
    "-c",
    'web_search="disabled"',
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    `model_reasoning_effort=${quote(EFFORT)}`,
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
export function verifyConfig(config) {
  for (const name of disabledFeatures) {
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
