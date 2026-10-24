// The app-server owns hook invocation. Fail closed on malformed hook input.
import { fileToolNames } from "../agent-tools/filesystem.mjs";
const allowed = new Set([
  "aos_discover",
  "aos_describe",
  "aos_send",
  "aos_read_stream",
  ...fileToolNames,
]);
let input = "";
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 1024 * 1024) process.exit(2);
}
try {
  const event = JSON.parse(input);
  const permitted = allowed.has(event.tool_name);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: permitted ? "allow" : "deny",
        permissionDecisionReason: permitted
          ? "AOS actor interface"
          : "Only AOS actor tools are permitted in this session",
      },
    }),
  );
} catch {
  process.stderr.write("Invalid tool policy input\n");
  process.exitCode = 2;
}
