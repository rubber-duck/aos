import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { authority } from "../self-dev/authority.mjs";
import { discover } from "../self-dev/config.mjs";
import { verifyGitSource } from "../self-dev/source-text.mjs";
import { createWorkspace } from "../self-dev/workspace.mjs";

async function put(root, path, text) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

async function setup(t, selectedSdk) {
  const temp = await mkdtemp(join(tmpdir(), "aos-editor-test-"));
  const workspace = join(temp, "aos"),
    ippRoot = join(temp, "ipp");
  for (const [name, root] of Object.entries({ aos: workspace, ipp: ippRoot })) {
    await put(
      root,
      "docs/architecture.md",
      `# ${name} design\n\nWidget details\n`,
    );
    await put(root, "docs/architecture/window.md", "# Window\n");
    await put(
      root,
      "packages/widget/src/value.ts",
      `export function value(): number { return 12; }\n`,
    );
    await put(
      root,
      "packages/widget/src/index.ts",
      `import {value} from "./value";\nexport function read() { return value(); }\n`,
    );
    await put(
      root,
      "packages/widget/src/demo.mjs",
      "export const title = 'widget';\n",
    );
    await put(
      root,
      "tsconfig.json",
      JSON.stringify({ compilerOptions: { allowJs: true, strict: true } }),
    );
    await put(
      root,
      "Cargo.toml",
      '[workspace]\nmembers=["crates/widget"]\nresolver="3"\n',
    );
    await put(
      root,
      "crates/widget/Cargo.toml",
      '[package]\nname="widget"\nversion="0.1.0"\nedition="2024"\n',
    );
    await put(
      root,
      "crates/widget/src/lib.rs",
      `pub fn value() -> u32 { 12 }\npub fn read() -> u32 { value() }\n`,
    );
  }
  const config = await discover({ workspace, ippRoot });
  const editor = await createWorkspace(config, selectedSdk);
  const policy = await authority();
  t.after(async () => {
    await policy.close();
    await editor.close();
    await rm(temp, { recursive: true, force: true });
  });
  return {
    temp,
    workspace,
    ippRoot,
    ...editor,
    call: editor.call.bind(null, policy.operator),
  };
}

test("architecture documents are searchable, scoped to a project and read only", async (t) => {
  const { call, workspace, temp } = await setup(t);
  const path = "docs/architecture.md";
  for (const project of ["aos", "ipp"]) {
    assert.deepEqual(
      await call("list", { project, scope: "docs", query: "widget" }),
      { files: [path], total: 1 },
    );
    const result = await call("read", { project, path });
    assert.equal(result.language, "markdown");
    assert.ok(result.source.startsWith(`# ${project} design`));
    await assert.rejects(
      call("inspect", { project, path, line: 1, column: 1 }),
      /read-only/,
    );
  }
  const secret = join(temp, "secret.ts");
  await writeFile(secret, "secret");
  await symlink(secret, join(workspace, "packages/external.ts"));
  await symlink(temp, join(workspace, "packages/linked"));
  await link(secret, join(workspace, "packages/hard.ts"));
  const project = "aos";
  for (const entry of [
    "work/state.ts",
    ".git/config.ts",
    "packages/target/file.ts",
    "packages/.private.ts",
    "packages/node_modules/tool.ts",
    "packages/private/file.ts",
    "runtime/secrets/database.ts",
    "docs/secret.ts",
    "scripts/self-dev/cli.mjs",
    "packages/widget/src/.env",
    "scripts/ipp-sdk.mjs",
    "apps/ipp/compile.mjs",
  ]) {
    await put(workspace, entry, "excluded");
    await assert.rejects(call("read", { project, path: entry }));
  }
  for (const entry of [
    secret,
    "../secret.ts",
    "packages/../../secret.ts",
    "packages/linked/secret.ts",
    "packages/external.ts",
    "packages/hard.ts",
    "packages\\file.ts",
  ])
    await assert.rejects(call("read", { project, path: entry }));
  const listed = await call("list", { project, scope: "code" });
  assert.deepEqual(listed.files, [
    "crates/widget/src/lib.rs",
    "packages/widget/src/demo.mjs",
    "packages/widget/src/index.ts",
    "packages/widget/src/value.ts",
  ]);
  await assert.rejects(call("list", { project: "other", scope: "docs" }));
  await assert.rejects(call("workspace/executeCommand", { project, path }));
  await assert.rejects(call("write", { project, path }));
  assert.equal(await readFile(secret, "utf8"), "secret");
});

for (const [project, language, path] of [
  ["aos", "typescript", "packages/widget/src/value.ts"],
  ["ipp", "rust", "crates/widget/src/lib.rs"],
]) {
  test(`${project} ${language} uses real language diagnostics and checked, single-use symbol edits`, async (t) => {
    const { workspace, ippRoot, call, close } = await setup(t);
    const root = project === "ipp" ? ippRoot : workspace;
    const file = join(root, path);
    const params = { project, path };
    const { source, revision } = await call("read", params);
    await writeFile(file, source.replaceAll("\n", "\r\n"));
    await assert.rejects(call("read", params), /LF line endings/);
    await writeFile(file, source);
    const outline = await call("outline", params);
    const target = outline.symbols.find((s) => s.name === "value");
    assert.ok(target.editable);
    const point = { ...params, line: target.line, column: target.column };
    const expected = { path, line: target.line, column: target.column };
    const def = await call("definition", point);
    assert.deepEqual(def.locations[0], expected);
    const refs = await call("references", point);
    assert.ok(refs.locations.some((l) => l.line === 2));
    assert.deepEqual((await call("diagnostics", params)).diagnostics, []);
    const inspection = await call("inspect", { ...point, revision });
    const selection = inspection.selection;
    const changed = inspection.source.replace("12", "34");
    assert.equal(inspection.revision, revision);
    await assert.rejects(
      call("preview", { project, selection, code: `${changed}\r\n` }),
      /LF line endings/,
    );
    for (const code of [changed.replace("34", "("), changed + changed]) {
      const rejected = await call("preview", { project, selection, code });
      assert.ok(rejected.diagnostics.some((d) => d.severity === "error"));
      assert.equal(rejected.edit, undefined);
    }
    if (language === "typescript") {
      const bad = await call("preview", {
        project,
        selection,
        code: changed.replace("34", "'wrong type'"),
      });
      assert.match(bad.diagnostics[0].message, /not assignable/);
      assert.equal(bad.edit, undefined);
    }
    const preview = await call("preview", {
      project,
      selection,
      code: changed,
    });
    assert.deepEqual(preview.diagnostics, []);
    assert.equal(preview.after, changed);
    assert.equal(preview.before, inspection.source);
    assert.equal(await readFile(file, "utf8"), source);
    await assert.rejects(
      call("apply", {
        project: project === "aos" ? "ipp" : "aos",
        edit: preview.edit,
      }),
    );
    await writeFile(file, `${source}// external change\n`);
    await assert.rejects(
      call("apply", { project, edit: preview.edit }),
      /Stale/,
    );
    await assert.rejects(
      call("preview", { project, selection, code: changed }),
      /Stale/,
    );
    await assert.rejects(call("inspect", { ...point, revision }), /Stale/);
    const next = await call("inspect", point);
    const { edit } = await call("preview", {
      project,
      selection: next.selection,
      code: changed,
    });
    const result = await call("apply", { project, edit });
    assert.equal(result.path, path);
    assert.equal(result.revision, (await call("read", params)).revision);
    assert.equal(
      await readFile(file, "utf8"),
      `${source.replace("12", "34")}// external change\n`,
    );
    assert.equal((await call("inspect", point)).source, changed);
    await assert.rejects(call("apply", { project, edit }), /unknown/);
    await close();
    await assert.rejects(call("read", params), /closed/);
  });
}

test("IPP JavaScript replacement covers one declaration and retains neighboring source", async (t) => {
  const { call, ippRoot } = await setup(t);
  const project = "ipp",
    path = "packages/widget/src/demo.mjs";
  const original =
    "/* 🍎 */ export const title = 'widget';\nconst untouched = 1;\n";
  await writeFile(join(ippRoot, path), original);
  const { symbols } = await call("outline", { project, path });
  const { source, selection } = await call("inspect", {
    project,
    path,
    line: symbols[0].line,
    column: symbols[0].column,
  });
  assert.equal(source, "export const title = 'widget';");
  const { edit } = await call("preview", {
    project,
    selection,
    code: source.replace("widget", "other"),
  });
  await call("apply", { project, edit });
  assert.equal(
    await readFile(join(ippRoot, path), "utf8"),
    original.replace("widget", "other"),
  );
});

test("AOS package exports resolve to local source without changing project configuration", async (t) => {
  const { call, workspace } = await setup(t);
  await rm(join(workspace, "tsconfig.json"));
  await put(
    workspace,
    "packages/widget/package.json",
    JSON.stringify({
      manifestVersion: 1,
      name: "@widget",
      exports: { ".": "./src/value.ts" },
    }),
  );
  const project = "aos",
    path = "apps/ipp/screen/screen.ts";
  const code =
    'import { value } from "@widget";\nexport const amount = value();\n';
  await put(workspace, path, code);
  const defs = await call("definition", { project, path, line: 2, column: 23 });
  assert.equal(defs.locations[0].path, "packages/widget/src/value.ts");
  assert.deepEqual(
    (await call("diagnostics", { project, path })).diagnostics,
    [],
  );
  await assert.rejects(readFile(join(workspace, "tsconfig.json")), {
    code: "ENOENT",
  });
});

test("AOS language service follows the activated IPP SDK without installing generated files", async (t) => {
  let sdk;
  const { workspace, call } = await setup(t, () => sdk);
  await rm(join(workspace, "tsconfig.json"));
  const file = { project: "aos", path: "apps/ipp/world/sdk.ts" };
  await put(
    workspace,
    file.path,
    'import { version } from "@ipp/sdk";\nexport const word: string = version;\n',
  );
  const binding = (version, source) => ({
    manifest: { version },
    modules: { "./index.ts": source },
  });
  sdk = binding("1", "export const version = 123;");
  assert.ok(
    (await call("diagnostics", file)).diagnostics.some(
      (d) => d.severity === "error",
    ),
  );
  sdk = binding("2", 'export const version = "two";');
  assert.deepEqual((await call("diagnostics", file)).diagnostics, []);
  await assert.rejects(readFile(join(workspace, ".ipp-sdk/index.ts")), {
    code: "ENOENT",
  });
  await assert.rejects(
    call("read", { project: "aos", path: ".ipp-sdk/index.ts" }),
  );
});

test("Rust type edits keep a declaration boundary", async (t) => {
  const { workspace, call } = await setup(t);
  const params = {
    project: "aos",
    path: "crates/widget/src/lib.rs",
    line: 1,
    column: 12,
  };
  await put(workspace, params.path, "pub struct Item { pub x: u32 }\n");
  const { selection } = await call("inspect", params);
  assert.ok(selection);
  const preview = (code) =>
    call("preview", { project: "aos", selection, code });
  assert.equal(
    (await preview("pub struct Item; pub struct Other;")).edit,
    undefined,
  );
  const { edit } = await preview("pub struct Item { pub x: u64 }");
  assert.ok(edit);
  await call("apply", { project: "aos", edit });
  assert.match((await call("read", params)).source, /u64/);
});

test("Git project intake checks the selected tree and leaves binary files and dirty sources intact", async (t) => {
  const { workspace, ippRoot } = await setup(t);
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-C",
        ippRoot,
        "-c",
        "core.autocrlf=false",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  git("init", "-q");
  const path = "crates/widget/src/other file.rs";
  const binary = Buffer.from([0, 13, 10, 255]);
  await put(ippRoot, "asset.bin", binary);
  await put(ippRoot, path, "// unix\n");
  git("add", ".");
  git("commit", "-qm", "Clean");
  const clean = git("rev-parse", "HEAD");
  for (const ending of ["\r\n", "\r"]) {
    await put(ippRoot, path, `// invalid${ending}`);
    git("commit", "-qam", "Invalid");
    await put(ippRoot, path, "// pending\n");
    await assert.rejects(
      createWorkspace({ workspace, ippRoot }),
      /other file.rs.*LF line endings/,
    );
    assert.equal(
      await verifyGitSource(ippRoot, clean),
      git("rev-parse", `${clean}^{tree}`),
    );
    assert.equal(await readFile(join(ippRoot, path), "utf8"), "// pending\n");
    assert.deepEqual(await readFile(join(ippRoot, "asset.bin")), binary);
  }
});
