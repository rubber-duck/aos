// Hold Astra's chosen operations fixed and measure the direct byte effect of
// aliases on both requests and replies, independently of the provider cache.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createNativeEditor } from "../../runtime/typescript-editor/native.mjs";

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
export async function replayAliasBytes(dir, modules, trace) {
  const catalog = JSON.parse(
    await readFile(join(dir, "state/packages/catalog.json"), "utf8"),
  );
  const build = Object.values(catalog.builds).find(
    (b) => b.platform === "native" && b.package === "@bench/shipping",
  );
  assert.ok(build, "Missing measured native build");
  const libs = JSON.parse(
    await readFile(
      new URL("../../work/browser/tsgo/libraries.json", import.meta.url),
      "utf8",
    ),
  );
  const aliases = new Map(),
    results = new Map(
      trace.filter((e) => e.kind === "tool_result").map((e) => [e.callId, e]),
    );
  // AOS serializes the initial JSON object in key order before the actor starts.
  const initial = Object.fromEntries(
    Object.keys(modules)
      .sort()
      .map((key) => [key, modules[key]]),
  );
  const compact = createNativeEditor(build, initial, libs);
  let expanded;
  try {
    expanded = createNativeEditor(build, initial, libs);
    for (const editor of [compact, expanded])
      editor.call("replay", "project.open", { project: build.package });
    let requestBytesSaved = 0,
      replyBytesSaved = 0;
    for (const e of trace) {
      if (e.kind !== "tool_request" || !e.tool.startsWith("typescript_"))
        continue;
      const recorded = results.get(e.callId);
      if (!recorded?.success) continue; // No successful tool reply to verify.
      const method = e.tool.slice("typescript_".length).replaceAll("_", "-");
      const actual = compact.call("replay", method, e.arguments);
      assert.deepEqual(
        JSON.parse(JSON.stringify(actual)),
        recorded.result,
        method,
      );
      const args = structuredClone(e.arguments);
      for (const step of args.edits ?? [args]) {
        if (aliases.has(step.module)) step.module = aliases.get(step.module);
        if (step.as) {
          aliases.set(step.as, step.module);
          delete step.as;
        }
        if (aliases.has(step.from)) step.from = aliases.get(step.from);
        for (const imp of step.imports ?? [])
          if (aliases.has(imp.from)) imp.from = aliases.get(imp.from);
      }
      const full = expanded.call("replay", method, args);
      assert.equal(full.status, actual.status, method);
      requestBytesSaved += bytes(args) - bytes(e.arguments);
      replyBytesSaved += bytes(full) - bytes(actual);
    }
    assert.deepEqual(expanded.modules, compact.modules);
    const snapshot = JSON.parse(
      await readFile(join(dir, "sources.json"), "utf8"),
    );
    assert.deepEqual(Object.fromEntries(compact.modules), snapshot);
    return { requestBytesSaved, replyBytesSaved };
  } finally {
    expanded?.close();
    compact.close();
  }
}
