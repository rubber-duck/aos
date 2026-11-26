import assert from "node:assert/strict";
import { test } from "node:test";
import { editorTraceMetrics } from "../benchmarks/typescript-editor-trace.mjs";
import { summarizeTrace } from "../benchmark-trace.mjs";
test("trace counts shown ranges, repeated snippets and UTF-8 response bytes", () => {
  const trace = [];
  for (const [callId, tool, result] of [
    [
      "a",
      "read_files",
      {
        results: [
          { entry: "x.rs", offset: 2, lines: 2, text: "2: 日本語\n3: x" },
        ],
      },
    ],
    [
      "b",
      "lsp_query",
      {
        items: [
          {
            source: { entry: "x.rs", offset: 3, lines: 2, text: "3: x\n4: y" },
          },
        ],
      },
    ],
    ["c", "grep_files", { text: "x.rs:4:y\ny.rs:1:z\n" }],
  ]) {
    trace.push(
      { type: "tool_request", callId, tool },
      {
        type: "tool_result",
        callId,
        result,
        resultBytes: Buffer.byteLength(JSON.stringify(result)),
        success: true,
        elapsedMs: 10,
      },
    );
  }
  const result = summarizeTrace(trace);
  assert.equal(result.modelVisibleUniqueLines, 4);
  assert.equal(result.repeatedSourceLines, 2);
  assert.deepEqual(result.linesByFile, { "x.rs": [2, 3, 4], "y.rs": [1] });
  assert.equal(result.toolLatencyMs.sum, 30);
  assert.equal(result.inferenceRounds, null);
});

test("editor trace separates alias bindings, successful nested reuses, source text and emit replies", () => {
  const longName = "adapters/storage/quote-record.ts";
  const trace = [];
  function call(tool, args, status = "ok", resultBytes = 0) {
    const callId = String(trace.length);
    trace.push(
      { kind: "tool_request", callId, tool, arguments: args },
      {
        kind: "tool_result",
        callId,
        tool,
        success: true,
        result: { status },
        resultBytes,
      },
    );
  }
  call("typescript_read_module", { module: longName, as: "$rec" });
  call("typescript_preview_edit", {
    edits: [
      {
        module: "$rec",
        code: 'const token = "$rec";',
        imports: [{ from: "$rec" }],
      },
      { module: "index.ts", from: "$rec" },
    ],
  });
  call("typescript_read_module", { module: "$rec" }, "stale");
  call("typescript_emit_module", { module: "$rec" }, "ok", 123);
  const metrics = editorTraceMetrics(trace);
  assert.equal(metrics.aliasBindings, 1);
  assert.equal(metrics.aliasReuses, 4);
  assert.equal(metrics.aliasReuseCalls, 2);
  assert.equal(metrics.emitCalls, 1);
  assert.equal(metrics.emitBytes, 123);
  assert.equal(
    metrics.netAliasRequestBytesSaved,
    4 * (longName.length - "$rec".length) - ',"as":"$rec"'.length,
  );
});
