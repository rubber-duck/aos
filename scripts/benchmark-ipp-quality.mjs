import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
const execute = promisify(execFile);
const [rootArg, outputArg] = process.argv.slice(2);
if (!rootArg || !outputArg)
  throw new Error("Usage: benchmark-ipp-quality.mjs WORKTREE OUTPUT");
const root = resolve(rootArg),
  output = resolve(outputArg),
  host = "/home/dev/ipp";
await mkdir(output, { recursive: true });
const results = [];
async function check(name, run) {
  try {
    const data = await run();
    results.push({ name, passed: true, data: data ?? null });
  } catch (error) {
    results.push({ name, passed: false, error: String(error) });
  }
  await writeFile(
    join(output, "quality.json"),
    JSON.stringify(results, null, 2),
  );
}
async function command(name, program, args, cwd = root) {
  try {
    const result = await execute(program, args, {
      cwd,
      timeout: 180000,
      maxBuffer: 16 * 1024 * 1024,
    });
    await writeFile(join(output, `${name}.log`), result.stdout + result.stderr);
    return result.stdout;
  } catch (error) {
    await writeFile(
      join(output, `${name}.log`),
      (error.stdout ?? "") + (error.stderr ?? ""),
    );
    throw new Error(`${program} failed (${error.code}); see ${name}.log`);
  }
}
await check("typecheck", () =>
  command("typecheck", "node", ["node_modules/typescript/bin/tsc", "--noEmit"]),
);
await check("repository", () =>
  command("repository", "python3", ["tools/check_repo.py"]),
);
await check("whitespace", () =>
  command("whitespace", "git", ["diff", "--check"]),
);
await check("format", () => command("format", "npm", ["run", "format:check"]));
const name = `aos-${root.split("/").at(-1)}`;
const cli = async (label, args) => {
  const text = await command(
    label,
    "node",
    ["tools/shared-host/shared-host.mjs", ...args, "--json"],
    host,
  );
  return text.trim().startsWith("{") ? JSON.parse(text) : { text };
};
const call = (label, operation, ...args) =>
  cli(label, ["session", operation, name, ...args]);
const state = async (label) => (await call(label, "inspect")).report.state;
const expected = (value, done, filter = "all") => {
  assert.equal(value.filter, filter);
  assert.equal(value.total, 3);
  assert.equal(value.completed, done.length);
  assert.deepEqual(value.items.map((i) => i.id).sort(), [
    "build",
    "plan",
    "verify",
  ]);
  assert.deepEqual(
    value.items
      .filter((i) => i.done)
      .map((i) => i.id)
      .sort(),
    [...done].sort(),
  );
};
let started = false;
await check("native-mount", async () => {
  const result = await cli("native-start", [
    "gallery",
    "checklist",
    "--name",
    name,
    "--module",
    join(root, "examples/demos/scene-registry.ts"),
    "--width",
    "960",
    "--height",
    "640",
  ]);
  started = true;
  return result;
});
if (started) {
  try {
    await check("initial", async () => expected(await state("initial"), []));
    await check("initial-frame", () =>
      call("initial-frame", "capture", "--out", join(output, "initial")),
    );
    await check("toggle", async () => {
      await call("toggle-plan", "action", "toggle", '"plan"');
      expected(await state("after-toggle"), ["plan"]);
    });
    await check("filter-done", async () => {
      await call("filter-done", "action", "filter", '"done"');
      expected(await state("after-done"), ["plan"], "done");
    });
    await check("done-frame", () =>
      call("done-frame", "capture", "--out", join(output, "done")),
    );
    await check("filter-open", async () => {
      await call("filter-open", "action", "filter", '"open"');
      expected(await state("after-open"), ["plan"], "open");
    });
    await check("open-frame", () =>
      call("open-frame", "capture", "--out", join(output, "open")),
    );
    await check("invalid-toggle", async () => {
      const before = await state("before-invalid-toggle");
      await assert.rejects(
        call("invalid-toggle", "action", "toggle", '"unknown"'),
      );
      assert.deepEqual(await state("after-invalid-toggle"), before);
    });
    await check("invalid-filter", async () => {
      const before = await state("before-invalid-filter");
      await assert.rejects(
        call("invalid-filter", "action", "filter", '"unknown"'),
      );
      assert.deepEqual(await state("after-invalid-filter"), before);
    });
    await check("reset", async () => {
      await call("reset", "action", "reset");
      expected(await state("after-reset"), []);
    });
    await check("all-completed", async () => {
      for (const id of ["plan", "build", "verify"])
        await call(`complete-${id}`, "action", "toggle", JSON.stringify(id));
      expected(await state("all-completed"), ["plan", "build", "verify"]);
    });
    await check("empty-filter", async () => {
      await call("empty-filter", "action", "filter", '"open"');
      return call("empty-frame", "capture", "--out", join(output, "empty"));
    });
    await check("appearance", async () => {
      await call(
        "appearance",
        "options",
        '{"skin":"glass","font":"noto-sans"}',
      );
      return call(
        "appearance-frame",
        "capture",
        "--out",
        join(output, "appearance"),
      );
    });
    await check("display-reset-view", async () => {
      // The existing Display menu dispatches this same application action.
      await call("reset-view", "action", "resetCamera");
      const result = await call("after-reset-view", "inspect");
      assert.equal(result.report.application.error, undefined);
    });
    await check("navigate-away-and-back", async () => {
      await call("navigate-away", "options", '{"scene":"shapes"}');
      await call("navigate-back", "options", '{"scene":"checklist"}');
      const result = await call("after-navigation", "inspect");
      assert.equal(result.report.application.error, undefined);
      assert.equal(result.report.application.pendingCleanup.length, 0);
      return result.report.state;
    });
  } finally {
    await check("cleanup", () => call("stop", "stop"));
  }
}
console.log(
  JSON.stringify({
    root,
    results: results.map(({ name, passed }) => ({ name, passed })),
  }),
);
