import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { host, connect } from "./semantic-transport.mjs";

test("TypeScript workspace discovery, bounded search, module creation and restart", {
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-ts-workspace-"));
  const state = await mkdtemp(join(tmpdir(), "aos-ts-state-"));
  let runtime,
    client,
    passed = false;
  try {
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true },
        include: ["**/*.ts"],
      }),
    );
    await writeFile(join(root, "AGENTS.md"), "Project instructions fixture.\n");
    await writeFile(
      join(root, "main.ts"),
      "export function answer(): number { return 42; }\n",
    );
    await writeFile(
      join(root, "many.ts"),
      Array.from(
        { length: 450 },
        (_, i) => `export const Button${i} = ${i};`,
      ).join("\n"),
    );
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      state,
      "--mode",
      "serve",
      "--writable",
    ]);
    client = await connect(runtime.endpoint);
    await client.call("/js/_packages", "packages.spawn", {
      name: "@typescript",
      version: "^1.0.0",
      address: "/js/typescript",
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
      },
    });
    const { address } = await client.call("/js/typescript", "project.open", {
      name: "workspace",
      project: ".",
    });
    const call = async (type, args = {}) => {
      let r = await client.call(address, type, args);
      if (
        r.stream &&
        Object.keys(r).every((k) =>
          ["stream", "status", "analysis"].includes(k),
        )
      )
        r = JSON.parse(await client.stream(r.stream));
      return r;
    };
    const files = await call("project-files");
    assert.deepEqual(
      files.items.map((i) => i.file),
      ["main.ts", "many.ts"],
    );
    const info = await call("project-info");
    assert.ok(
      info.context.some(
        (i) => i.file === "AGENTS.md" && i.text.includes("fixture"),
      ),
    );
    // No prior outline/sync is needed to initialize the workspace.
    const symbols = await call("find-symbol", { query: "Button", limit: 10 });
    assert.equal(symbols.analysis.health, "ok", JSON.stringify(symbols));
    assert.equal(symbols.status, "incomplete");
    assert.equal(symbols.items.length, 10);
    assert.ok(symbols.nextCursor);
    assert.equal(
      (await call("find-symbol", { query: "answer" })).items.length,
      1,
    );
    const bad = await call("create-module", {
      file: "child/bad.ts",
      code: 'export const n: number = "wrong";',
    });
    assert.equal(bad.status, "rejected", JSON.stringify(bad));
    const preview = await call("create-module", {
      file: "child/helper.ts",
      code: "export function twice(value: number): number { return value * 2; }\n",
    });
    assert.equal(preview.status, "ok", JSON.stringify(preview));
    await assert.rejects(access(join(root, "child/helper.ts")));
    const applied = await call("apply-edit", { edit: preview.edit });
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.match(
      await readFile(join(root, "child/helper.ts"), "utf8"),
      /return value \* 2/,
    );
    assert.equal(
      (
        await call("create-module", {
          file: "child/helper.ts",
          code: "export const x = 1;",
        })
      ).status,
      "stale",
    );
    const insert = await call("insert-declaration", {
      file: "main.ts",
      at: "start",
      code: 'import { twice } from "./child/helper";\nexport const doubled = twice(21);',
    });
    assert.equal(insert.status, "ok", JSON.stringify(insert));
    assert.equal(
      (await call("apply-edit", { edit: insert.edit })).applied,
      true,
    );
    const pending = await call("create-module", {
      file: "raced.ts",
      code: "export const n = 1;",
    });
    await writeFile(join(root, "raced.ts"), "// external writer\n");
    assert.equal(
      (await call("apply-edit", { edit: pending.edit })).status,
      "stale",
    );
    assert.equal(
      await readFile(join(root, "raced.ts"), "utf8"),
      "// external writer\n",
    );
    assert.equal(
      (
        await call("create-module", {
          file: "../escape.ts",
          code: "export {};",
        })
      ).status,
      "error",
    );
    assert.equal(
      (await call("create-module", { file: "secret.json", code: "export {};" }))
        .status,
      "error",
    );
    assert.equal((await call("restart-project")).restarted, true);
    const after = await call("find-symbol", { query: "twice" });
    assert.equal(after.analysis.health, "ok", JSON.stringify(after));
    assert.ok(after.items.some((item) => item.name === "twice"));
    const restartedPreview = await call("create-module", {
      file: "after-restart.ts",
      code: "export const afterRestart = 1;",
    });
    assert.notEqual(restartedPreview.edit, preview.edit);
    assert.equal(
      (await call("apply-edit", { edit: preview.edit })).status,
      "stale",
    );
    await assert.rejects(access(join(root, "after-restart.ts")));
    assert.equal(
      (await call("apply-edit", { edit: pending.edit })).status,
      "stale",
    );
    // Generated modules can have multi-megabyte document-symbol responses.
    // Named searches must be bounded before transport, including name lookup.
    await writeFile(
      join(root, "generated.ts"),
      Array.from(
        { length: 7000 },
        (_, i) => `export const generated${i} = ${i};`,
      ).join("\n") +
        "\nexport function generatedNeedle(): number { return 42; }\n",
    );
    const generated = await call("find-symbol", {
      file: "generated.ts",
      query: "generatedNeedle",
      includeSource: true,
    });
    assert.equal(generated.status, "ok", JSON.stringify(generated));
    assert.equal(generated.items.length, 1);
    assert.match(
      (await call("inspect-symbol", { symbol: generated.items[0].symbol }))
        .documentation,
      /generatedNeedle/,
    );
    assert.equal(
      (await call("find-symbol", { query: "answer" })).analysis.health,
      "ok",
    );
    await call("project.close");
    passed = true;
  } finally {
    client?.close();
    await runtime?.close();
    if (passed) {
      await rm(root, { recursive: true, force: true });
      await rm(state, { recursive: true, force: true });
    } else
      console.error(`TypeScript workspace failure retained: ${root} ${state}`);
  }
});
