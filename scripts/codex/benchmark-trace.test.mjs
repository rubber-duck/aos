import assert from "node:assert/strict";
import { test } from "node:test";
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
