import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "../benchmark-file-tools.mjs";

test("benchmark uses final cumulative usage, counts failed calls, and leaves missing timing unknown", () => {
  const event = (payload) => ({ message: { payload } });
  const report = {
    model: "gpt-6.1-sol",
    effort: "high",
    final: { "/review/codex": { state: { bytesRead: 42 } } },
    reviews: [{ status: "completed" }],
    events: [
      event({ phase: "codex.tool-requested", data: { tool: "aos_discover" } }),
      event({
        phase: "codex.tool-requested",
        data: { tool: "aos_read_stream" },
      }),
      event({ phase: "codex.tool-result", data: { success: false } }),
      event({
        phase: "codex.usage",
        data: {
          usage: {
            total: {
              inputTokens: 100,
              cachedInputTokens: 50,
              outputTokens: 10,
              totalTokens: 110,
            },
          },
        },
      }),
      event({
        phase: "codex.usage",
        data: {
          usage: {
            total: {
              inputTokens: 300,
              cachedInputTokens: 200,
              outputTokens: 20,
              totalTokens: 320,
            },
          },
        },
      }),
    ],
  };
  const r = summarize(report);
  assert.equal(r.modelCalls, 2);
  assert.equal(r.toolFailures, 1);
  assert.equal(r.providerTokens.totalTokens, 320);
  assert.equal(r.uncachedInputTokens, 100);
  assert.equal(r.reviewWallMs, null);
  assert.equal(r.scenarioWallMs, null);
});
