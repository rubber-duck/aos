import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runSession } from "./benchmark-session.mjs";

for (const [provider, model] of [
  ["codex", "gpt-6.1-sol"],
  ["codex", "gpt-6-astra"],
  ["claude", "claude-opus-5-5"],
])
  test(`Language-only ${model}: semantic edits work without filesystem permission`, {
    timeout: 180000,
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), "aos-language-only-"));
    const output = await mkdtemp(join(tmpdir(), "aos-language-evidence-"));
    let passed = false;
    try {
      await writeFile(
        join(root, "main.ts"),
        "export function answer(): number { return 42; }\n",
      );
      await writeFile(
        join(root, "tsconfig.json"),
        '{"compilerOptions":{"strict":true},"include":["*.ts"]}',
      );
      const report = await runSession({
        root,
        output,
        provider,
        model,
        profile: "language-only",
        roleScoped: true,
        fixture: true,
        writable: true,
        prompt: "language-only-fixture",
      });
      assert.equal(
        report.status,
        "completed",
        JSON.stringify({ error: report.error, trace: report.trace.slice(-6) }),
      );
      assert.equal(report.config.model, model);
      assert.equal(report.config.toolProfile, "language-only");
      assert.equal(
        report.metrics.nativeHelperCalls ?? 0,
        provider === "codex" ? 2 : 0,
      );
      assert.equal(
        report.metrics.allToolCalls,
        report.metrics.toolCalls + (provider === "codex" ? 2 : 0),
      );
      assert.ok(
        report.config.tools.every((t) =>
          /^(typescript_|aos_discover$|aos_describe$|aos_read_stream$|aos_update_work$)/.test(
            t.name,
          ),
        ),
      );
      assert.match(
        report.authorization.backendProcessAuthority,
        /Private adapter/,
      );
      for (const checks of [
        report.authorization.restrictedAccess,
        report.authorization.finalRestrictedAccess,
      ]) {
        assert.ok(Object.keys(checks).length > 10);
        for (const value of Object.values(checks))
          assert.equal(value.status, "denied");
      }
      assert.match(await readFile(join(root, "main.ts"), "utf8"), /return 43/);
      assert.match(
        await readFile(join(root, "created.ts"), "utf8"),
        /created = 7/,
      );
      if (provider === "claude") {
        assert.equal(
          report.trace.filter((t) => t.kind === "model_usage").length,
          1,
        );
        assert.equal(report.provider.observedModelSteps, 1);
        assert.equal(report.metrics.tokens.totalTokens, 6);
      }
      passed = true;
    } finally {
      await rm(root, { recursive: true, force: true });
      if (passed) await rm(output, { recursive: true, force: true });
      else console.error(`Retained language-only failure: ${output}`);
    }
  });
