// Claude Code invokes this documented PreToolUse command inside its sandbox.
let input = "";
for await (const chunk of process.stdin) input += chunk;
let allowed = false;
try {
  const event = JSON.parse(input);
  const names = JSON.parse(process.env.AOS_CLAUDE_TOOLS ?? "[]");
  allowed =
    event.hook_event_name === "PreToolUse" &&
    typeof event.tool_name === "string" &&
    Array.isArray(names) &&
    names.includes(event.tool_name);
} catch {
  // A malformed event or missing configuration cannot authorize a tool.
}
if (!allowed) {
  console.error("Tool outside the AOS allowlist");
  process.exitCode = 2;
}
