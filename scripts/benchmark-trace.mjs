// Exact model-visible tool results, not the full files consumed internally by LSP.
export function summarizeTrace(events) {
  const requests = new Map(
    events.filter((e) => e.type === "tool_request").map((e) => [e.callId, e]),
  );
  const results = events.filter((e) => e.type === "tool_result");
  const lines = new Map();
  let returnedLines = 0;
  function add(file, line) {
    if (!lines.has(file)) lines.set(file, new Set());
    lines.get(file).add(line);
    returnedLines++;
  }
  function read(value) {
    if (!value?.entry || !value.text) return;
    const count = value.lines ?? value.text.split("\n").length;
    for (let i = 0; i < count; i++) add(value.entry, value.offset + i);
  }
  for (const event of results) {
    const tool = requests.get(event.callId)?.tool;
    const value = event.result;
    if (tool === "read_file") read(value);
    if (tool === "read_files")
      for (const result of value.results ?? []) read(result);
    if (tool === "lsp_query")
      for (const item of value.items ?? []) read(item.source);
    if (tool === "grep_files")
      for (const line of (value.text ?? "").split("\n")) {
        const match = /^(.*):(\d+):/.exec(line);
        if (match) add(match[1], Number(match[2]));
      }
  }
  const uniqueLines = [...lines.values()].reduce((n, set) => n + set.size, 0);
  const durations = results
    .map((e) => e.elapsedMs)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  return {
    modelVisibleResultBytes: results.reduce((n, e) => n + e.resultBytes, 0),
    resultBytesByTool: Object.fromEntries(
      [...new Set([...requests.values()].map((e) => e.tool))]
        .sort()
        .map((tool) => [
          tool,
          results
            .filter((e) => requests.get(e.callId)?.tool === tool)
            .reduce((n, e) => n + e.resultBytes, 0),
        ]),
    ),
    toolLatencyMs: {
      sum: durations.reduce((a, b) => a + b, 0),
      median: durations.length
        ? durations[Math.floor(durations.length / 2)]
        : null,
      max: durations.at(-1) ?? null,
    },
    modelVisibleFiles: [...lines.keys()].sort(),
    modelVisibleUniqueLines: uniqueLines,
    modelVisibleReturnedLines: returnedLines,
    repeatedSourceLines: returnedLines - uniqueLines,
    linesByFile: Object.fromEntries(
      [...lines]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([file, seen]) => [file, [...seen].sort((a, b) => a - b)]),
    ),
    traceToolErrors: results.filter((e) => !e.success).length,
    providerUsageUpdates: events.filter((e) => e.type === "usage").length,
    inferenceRounds: null,
  };
}
