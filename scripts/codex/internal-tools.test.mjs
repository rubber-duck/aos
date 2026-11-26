import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const code = ts.transpileModule(
  readFileSync(
    new URL("../../packages/codex/internal-tools.ts", import.meta.url),
    "utf8",
  ),
  { compilerOptions: { module: ts.ModuleKind.ESNext } },
).outputText;
const { internalDiscovery } = await import(
  `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);
test("Native helper exception is limited to empty coordinator catalogs", () => {
  const base = {
    type: "mcpToolCall",
    server: "codex",
    tool: "list_mcp_resources",
    arguments: {},
    status: "completed",
    result: { content: [{ type: "text", text: '{"resources":[]}' }] },
  };
  assert.equal(internalDiscovery(base, true), true);
  assert.equal(
    internalDiscovery(
      {
        ...base,
        tool: "list_mcp_resource_templates",
        result: {
          content: [{ type: "text", text: '{"resourceTemplates":[]}' }],
        },
      },
      true,
    ),
    true,
  );
  for (const patch of [
    { server: "external" },
    { tool: "read_mcp_resource" },
    { type: "commandExecution" },
    { arguments: { server: "external" } },
    { error: { message: "failed" } },
    {
      result: {
        content: [
          { type: "text", text: '{"resources":[{"uri":"file:///secret"}]}' },
        ],
      },
    },
    {
      result: {
        content: [{ type: "text", text: '{"resources":[],"extra":true}' }],
      },
    },
    { result: { content: [{ type: "text", text: "not JSON" }] } },
    { result: { ...base.result, structuredContent: { secret: true } } },
    { result: { ...base.result, _meta: { secret: true } } },
  ])
    assert.equal(
      internalDiscovery({ ...base, ...patch }, true),
      false,
      JSON.stringify(patch),
    );
});
