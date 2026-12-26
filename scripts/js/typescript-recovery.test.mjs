import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connect, host } from "./semantic-transport.mjs";

test("An oversized native LSP response can be recovered by restarting the project", {
  timeout: 90000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-ts-recovery-"));
  const state = await mkdtemp(join(tmpdir(), "aos-ts-recovery-state-"));
  let runtime, client;
  try {
    await writeFile(join(root, "main.ts"), "export const value = 1;\n");
    const program = fileURLToPath(
      new URL("./fixtures/oversized-lsp.mjs", import.meta.url),
    );
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      state,
      "--mode",
      "serve",
      "--process-profile",
      `oversized=${program}`,
    ]);
    client = await connect(runtime.endpoint);
    await client.call("/js/_packages", "packages.spawn", {
      name: "@typescript",
      version: "^1.0.0",
      address: "/js/typescript",
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
        profile: "oversized",
      },
    });
    const { address } = await client.call("/js/typescript", "project.open", {
      name: "fixture",
    });
    const first = await client.call(address, "lsp.request", {
      method: "fixture.oversize",
    });
    assert.equal(first.status, "error");
    assert.equal(first.analysis.health, "failed");
    assert.match(first.error, /frame exceeds 2 MiB/);
    await writeFile(join(root, "fail-init"), "fixture");
    const failedRestart = await client.call(address, "restart-project");
    assert.equal(failedRestart.status, "error");
    assert.equal(failedRestart.analysis.health, "failed");
    assert.match(failedRestart.error, /position encoding/);
    await rm(join(root, "fail-init"));
    const restarted = await client.call(address, "restart-project");
    assert.equal(restarted.restarted, true, JSON.stringify(restarted));
    const next = await client.call(address, "lsp.request", {
      method: "fixture.echo",
    });
    assert.equal(next.analysis.health, "ok");
    assert.deepEqual(next.result, { alive: true });
    await client.call(address, "project.close");
  } finally {
    client?.close();
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});
