// Measure tool-argument references. TypeScript source strings (including imports)
// and the alias introduced by "as" are never counted as reuses.
export function editorTraceMetrics(trace) {
  const aliases = new Map();
  const results = new Map(
    trace.filter((e) => e.kind === "tool_result").map((e) => [e.callId, e]),
  );
  let aliasBindings = 0,
    aliasReuses = 0,
    aliasReuseCalls = 0,
    emitCalls = 0,
    emitBytes = 0;
  let bytesShortened = 0,
    bindingBytes = 0;
  for (const event of trace) {
    if (event.kind !== "tool_request" || !event.tool.startsWith("typescript_"))
      continue;
    const result = results.get(event.callId);
    if (event.tool === "typescript_emit_module") {
      emitCalls++;
      emitBytes += result?.resultBytes ?? 0;
    }
    if (
      !result?.success ||
      ["error", "rejected", "stale", "ambiguous"].includes(
        result.result?.status,
      )
    )
      continue;
    let used = false;
    const reuse = (name) => {
      const original = aliases.get(name);
      if (!original) return;
      used = true;
      aliasReuses++;
      bytesShortened += Buffer.byteLength(original) - Buffer.byteLength(name);
    };
    for (const step of event.arguments.edits ?? [event.arguments]) {
      reuse(step.module);
      if (step.as && step.module) {
        aliases.set(step.as, aliases.get(step.module) ?? step.module);
        aliasBindings++;
        bindingBytes += Buffer.byteLength(',"as":' + JSON.stringify(step.as));
      }
      reuse(step.from);
      for (const imp of step.imports ?? []) reuse(imp.from);
    }
    if (used) aliasReuseCalls++;
  }
  return {
    aliasBindings,
    distinctAliases: aliases.size,
    aliasReuses,
    aliasReuseCalls,
    netAliasRequestBytesSaved: bytesShortened - bindingBytes,
    emitCalls,
    emitBytes,
  };
}
