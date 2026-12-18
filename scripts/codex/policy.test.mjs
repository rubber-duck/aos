import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { editorDescription } from "../../runtime/typescript-editor/protocol.mjs";
import { configArgs, disabledFeatures, verifyConfig } from "./policy.mjs";

test("explicit inherited server disables and effective policy verification", () => {
  const args = configArgs(["sample-server"], "/tmp/aos hook.mjs");
  assert(args.includes("mcp_servers.sample-server.enabled=false"));
  assert.throws(() => configArgs(["server.with.dot"], "/tmp/hook"));
  const config = {
    features: Object.fromEntries(disabledFeatures.map((name) => [name, false])),
    web_search: "disabled",
    mcp_servers: { example: { enabled: false } },
  };
  verifyConfig(config);
  config.mcp_servers.example.enabled = true;
  assert.throws(() => verifyConfig(config), /remains enabled/);
  config.mcp_servers.example.enabled = false;
  config.features.shell_tool = true;
  assert.throws(() => verifyConfig(config), /shell_tool/);
});
test("tool policy permits only named AOS calls and rejects malformed input", () => {
  const hook = fileURLToPath(new URL("./deny-tools.mjs", import.meta.url));
  for (const name of [
    "aos_send",
    "aos_update_work",
    "aos_list_skills",
    "aos_read_skill",
    "aos_list_roles",
    "aos_request_role",
    "aos_role_status",
    "read_file",
    "edit_file",
    "process_start",
    "process_poll",
    "aos_view_image",
    "aos_accept_messages",
    "apply_patch",
    "Bash",
    "spawn_agent",
    "mcp__example__read",
  ]) {
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_name: name }),
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.equal(
      JSON.parse(result.stdout).hookSpecificOutput.permissionDecision,
      [
        "aos_send",
        "aos_update_work",
        "aos_list_skills",
        "aos_read_skill",
        "aos_list_roles",
        "aos_request_role",
        "aos_role_status",
        "read_file",
        "edit_file",
        "process_start",
        "process_poll",
        "aos_view_image",
        "aos_accept_messages",
      ].includes(name)
        ? "allow"
        : "deny",
    );
  }
  assert.equal(spawnSync(process.execPath, [hook], { input: "{" }).status, 2);
});

test("the live hook permits all model-facing TypeScript module editor operations", () => {
  const hook = fileURLToPath(new URL("./deny-tools.mjs", import.meta.url));
  for (const operation of Object.keys(editorDescription.messages).filter(
    (name) => !name.startsWith("project."),
  )) {
    const name = "typescript_" + operation.replaceAll("-", "_");
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_name: name }),
      encoding: "utf8",
    });
    assert.equal(
      JSON.parse(result.stdout).hookSpecificOutput.permissionDecision,
      "allow",
      name,
    );
  }
});

test("stopping during provider initialization exits the owned harness", async () => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const server = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [server, "--fixture"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  child.stdout.resume();
  child.stderr.resume();
  try {
    child.stdin.end(`${JSON.stringify({ type: "stop" })}\n`);
    const [code, signal] = await exited;
    assert.equal(signal, null);
    assert.equal(code, 0);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
});
