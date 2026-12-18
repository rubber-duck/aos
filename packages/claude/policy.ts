import type { ObjectValue } from "@aos";

export const MODEL = "claude-opus-5-5";
export const EFFORT = "high";
export const SERVER = "aos";
export const PREFIX = "mcp__aos__";

export function argumentsFor(
  instructions: string,
  names: Set<string>,
  effort = EFFORT,
  resume?: string,
): string[] {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...(resume ? ["--resume", resume] : []),
    "--model",
    MODEL,
    "--effort",
    effort,
    "--permission-mode",
    "bypassPermissions",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({
      mcpServers: {
        [SERVER]: {
          type: "stdio",
          command: "/usr/bin/node",
          args: ["/opt/aos-agent/mcp.mjs"],
        },
      },
    }),
    "--settings",
    JSON.stringify({
      env: { AOS_CLAUDE_TOOLS: JSON.stringify([...names, "EndConversation"]) },
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: "/usr/bin/node /opt/aos-agent/claude-tool-guard.mjs",
              },
            ],
          },
        ],
      },
    }),
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-chrome",
    "--system-prompt",
    instructions,
  ];
}

export function verifyAuthStatus(status: ObjectValue): ObjectValue {
  if (
    status.loggedIn !== true ||
    status.authMethod !== "claude.ai" ||
    status.apiProvider !== "firstParty" ||
    typeof status.subscriptionType !== "string" ||
    !status.subscriptionType
  )
    throw new Error(
      "Claude subscription sign-in required; run claude auth login. API-key fallback is disabled.",
    );
  return { type: "subscription", subscriptionType: status.subscriptionType };
}

export function verifySession(frame: ObjectValue, names: Set<string>): void {
  if (frame.model !== MODEL)
    throw new Error(`Unexpected Claude model: ${frame.model}`);
  if (frame.permissionMode !== "bypassPermissions")
    throw new Error("Claude session permission mode changed");
  if (!Array.isArray(frame.tools))
    throw new Error("Claude omitted its effective tool list");
  for (const name of frame.tools as string[])
    if (name !== "EndConversation" && !names.has(name))
      throw new Error(`Unexpected non-AOS tool: ${name}`);
  for (const name of names)
    if (!(frame.tools as string[]).includes(name))
      throw new Error(`Claude did not register ${name}`);
  const servers = (frame.mcp_servers ?? []) as ObjectValue[];
  if (
    servers.length !== 1 ||
    servers[0].name !== SERVER ||
    servers[0].status !== "connected"
  )
    throw new Error("Claude must connect only to the AOS tool bridge");
}
