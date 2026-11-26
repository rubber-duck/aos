import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
async function scenario(mode, root = process.cwd()) {
  const state = await mkdtemp(join(tmpdir(), `aos-js-${mode}-`));
  const result = await exec(
    "target/debug/aos-native",
    ["js", "--root", root, "--state", state, "--mode", mode],
    { timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
  );
  return JSON.parse(
    result.stdout.split("\n").find((line) => line.includes('"event":"result"')),
  ).result;
}
test("actor handles sustained messages then chooses a restart with saved state", {
  timeout: 120000,
}, async () => {
  const result = await scenario("packages");
  assert.equal(result.messages, 1100);
  assert.equal(result.restored.count, result.first.count + 1);
  assert.deepEqual(result.generated, {
    pinned: { value: 1, reads: 1 },
    upgraded: { value: 2, reads: 2 },
  });
});
test("JS LSP factory drives real rust-analyzer through a separate process actor", {
  timeout: 120000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-js-rust-"));
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "Cargo.toml"),
    '[package]\nname="js_lsp_fixture"\nversion="0.1.0"\nedition="2024"\n',
  );
  await writeFile(join(root, "src/lib.rs"), "pub fn answer() -> u32 { 42 }\n");
  await writeFile(
    join(root, "rust-toolchain.toml"),
    '[toolchain]\nchannel="1.98.1"\n',
  );
  const result = await scenario("lsp", root);
  assert.equal(result.initialized, true);
  assert.equal(result.closed.forced, false);
});
test("JS LSP carries large Unicode frames in both directions", {
  timeout: 120000,
}, async () => {
  const result = await scenario("lsp-fixture");
  assert.equal(result.closed.forced, false);
});
for (const fileTools of [false, true])
  test(`JS Codex two-process fixture (${fileTools ? "file tools" : "discovery"})`, {
    timeout: 120000,
  }, async () => {
    const output = await mkdtemp(join(tmpdir(), "aos-js-codex-"));
    await exec(
      "node",
      [
        "scripts/js-demo.mjs",
        "--fixture",
        "--output",
        output,
        ...(fileTools ? ["--file-tools"] : []),
      ],
      { timeout: 115000, maxBuffer: 4 * 1024 * 1024 },
    );
    const report = JSON.parse(
      await readFile(join(output, "report.json"), "utf8"),
    );
    assert.equal(report.result.status, "completed");
    assert.match(report.result.text, /nested\/review.rs/);
    assert.ok(report.observations > 10);
    const log = await readFile(join(output, "javascript.log"), "utf8");
    assert.match(log, /codex.tool-request/);
    assert.match(log, /state-changed/);
    assert.match(log, /codex.output/);
  });

test("JS Codex reports provider exit and closes its process session", {
  timeout: 120000,
}, async () => {
  const result = await scenario("fixture-failure");
  assert.equal(result.status, "failed");
  assert.match(result.error, /Process (exited|stdout closed)/);
});
