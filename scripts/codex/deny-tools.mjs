// The app-server owns hook invocation. Fail closed on malformed hook input.
import { fileToolNames } from "../agent-tools/filesystem.mjs";

const allowed = new Set([
  "aos_delegate",
  "aos_work_status",
  "aos_work_history",
  "aos_reply_to_work",
  "aos_update_work",
  "aos_list_skills",
  "aos_read_skill",
  "aos_list_roles",
  "aos_request_role",
  "aos_role_status",
  "aos_discover",
  "aos_describe",
  "aos_send",
  "aos_read_stream",
  "aos_read_pipe",
  "aos_write_pipe",
  "aos_upload_text",
  "aos_publish_text",
  "aos_view_image",
  "aos_receive",
  "aos_accept_messages",
  "process_start",
  "process_poll",
  "process_write",
  "process_stop",
  "lsp_query",
  "rust_expand_macro",
  ...fileToolNames,
  "typescript_list_modules",
  "typescript_read_module",
  "typescript_emit_module",
  "typescript_edit_declaration",
  "typescript_ensure_import",
  "typescript_preview_edit",
  ...["rust", "python", "typescript"].flatMap((language) =>
    [
      "project_files",
      "project_info",
      "restart_project",
      "create_module",
      "insert_declaration",
      "outline",
      "find_symbol",
      "inspect_symbol",
      "find_definition",
      "find_references",
      "find_implementations",
      "find_calls",
      "diagnostics",
      "rename",
      "code_actions",
      "select_node",
      "replace_function",
      "replace_expression",
      "apply_edit",
      "sync",
    ].map((operation) => `${language}_${operation}`),
  ),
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
