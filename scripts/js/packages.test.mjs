import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const finder = resolve("scripts/packages.mjs");

// Run the finder in a layout with two repositories, as a build does.
async function layout(t) {
  const root = await mkdtemp(join(tmpdir(), "aos-packages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const add = async (directory, name, dependencies, fields) => {
    const path = join(root, directory);
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, "package.json"),
      JSON.stringify({
        manifestVersion: 1,
        name,
        version: "1.0.0",
        exports: { ".": "./index.ts" },
        dependencies: Object.fromEntries(dependencies.map((d) => [d, "1.0.0"])),
        ...fields,
      }),
    );
    await writeFile(join(path, "index.ts"), "export {};\n");
  };
  await mkdir(join(root, "aos"));
  const run = async (code) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as packages from ${JSON.stringify(finder)};
         const print = (value) => console.log(JSON.stringify(value));
         try { ${code} } catch (error) { print({ error: error.message }); }`,
      ],
      {
        cwd: join(root, "aos"),
        env: { ...process.env, IPP_ROOT: join(root, "ipp") },
      },
    );
    return JSON.parse(stdout);
  };
  // The check as `npm run check` runs it. Returns the versions it names.
  const check = () =>
    promisify(execFile)(process.execPath, [finder], {
      cwd: join(root, "aos"),
      env: { ...process.env, IPP_ROOT: join(root, "ipp") },
    }).then(
      () => [],
      ({ stderr }) => stderr.match(/^@\S+(?= has other source)/gm) ?? stderr,
    );
  const git = (repository, ...args) =>
    promisify(execFile)("git", ["-C", join(root, repository), ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).then(({ stdout }) => stdout.trim());
  const save = async (repository) => {
    await git(repository, "add", "-A");
    await git(repository, "commit", "-qm", "Change");
    return git(repository, "rev-parse", "HEAD");
  };
  return { root, add, run, check, git, save };
}

const names = (roots, provided = "[]") =>
  `print((await packages.withDependencies(${JSON.stringify(roots)}, ${provided})).map((p) => p.manifest.name));`;

test("an application gets its packages from both repositories, dependencies first", async (t) => {
  const { root, add, run } = await layout(t);
  await add("aos/packages/aos", "@aos", []);
  await add("aos/applications/chat", "@app/chat", ["@ipp", "@ipp/sdk", "@aos"]);
  await add("ipp/integrations/aos/ipp", "@ipp", ["@aos"]);
  await add("ipp/integrations/aos/unused", "@ipp/unused", []);
  assert.deepEqual(
    await run(
      names(["@app/chat"], `[{ manifest: { name: "@ipp/sdk" }, modules: {} }]`),
    ),
    ["@aos", "@ipp", "@ipp/sdk", "@app/chat"],
  );
  assert.deepEqual(await run(`print(await packages.packageAliases("@ipp"));`), {
    "@aos": join(root, "aos/packages/aos/index.ts"),
    "@ipp": join(root, "ipp/integrations/aos/ipp/index.ts"),
  });
});

test("a package belongs to one repository and has to exist", async (t) => {
  const { add, run } = await layout(t);
  await add("aos/packages/graph", "@ipp/graph", ["@ipp/missing"]);
  assert.match((await run(names(["@ipp/graph"]))).error, /No package @ipp\/m/);
  // An npm package can use the same name.
  await add("ipp/integrations/aos/npm", "@ipp/graph", [], {
    manifestVersion: undefined,
  });
  assert.match((await run(names(["@ipp/graph"]))).error, /No package @ipp\/m/);
  await add("ipp/integrations/aos/graph", "@ipp/graph", []);
  assert.match((await run(names(["@ipp/graph"]))).error, /graph is in both/);
});

test("a dependency cycle is refused", async (t) => {
  const { add, run } = await layout(t);
  await add("aos/packages/a", "@test/a", ["@test/b"]);
  await add("aos/packages/b", "@test/b", ["@test/a"]);
  assert.match((await run(names(["@test/a"]))).error, /cycle at @test\/a/);
});

test("source that main already has under a version needs a new one", async (t) => {
  const { root, add, check, git, save } = await layout(t);
  const graph = "ipp/integrations/aos/graph";
  const source = (path, text) => writeFile(join(root, path), text);
  await add("aos/packages/aos", "@aos", []);
  await add(graph, "@ipp/graph", []);
  for (const repository of ["aos", "ipp"]) {
    await git(repository, "init", "-qb", "main");
    await save(repository);
  }
  assert.deepEqual(await check(), []);

  // The layout of the manifest and files outside the package do not count.
  const manifest = JSON.parse(
    await readFile(join(root, graph, "package.json"), "utf8"),
  );
  const { name, ...rest } = manifest;
  await source(
    `${graph}/package.json`,
    JSON.stringify({ ...rest, name }, null, 4),
  );
  await source(`${graph}/README.md`, "Graphs");
  assert.deepEqual(await check(), []);

  await source(`${graph}/index.ts`, "export const x = 1;\n");
  assert.deepEqual(await check(), ["@ipp/graph@1.0.0"]);
  // Committing it does not make it right.
  await save("ipp");
  assert.deepEqual(await check(), ["@ipp/graph@1.0.0"]);
  await add(graph, "@ipp/graph", [], { version: "1.1.0" });
  assert.deepEqual(await check(), []);

  // A version that is not on main yet can still change.
  await git("ipp", "checkout", "-qb", "work");
  await save("ipp");
  await source(`${graph}/index.ts`, "export const x = 2;\n");
  await source(`${graph}/new.ts`, "export {};\n");
  assert.deepEqual(await check(), []);
  await save("ipp");
  await git("ipp", "checkout", "-q", "main");
  await git("ipp", "merge", "-q", "--no-ff", "-m", "Merge", "work");
  assert.deepEqual(await check(), []);
  await rm(join(root, graph, "new.ts"));
  assert.deepEqual(await check(), ["@ipp/graph@1.1.0"]);
});

test("a bundle names the commit of its source and marks uncommitted changes", async (t) => {
  const { root, add, run, git, save } = await layout(t);
  await add("aos/packages/aos", "@aos", []);
  await add("ipp/integrations/aos/graph", "@ipp/graph", []);
  const origins =
    'print([await packages.origin("@aos"), await packages.origin("@ipp/graph")]);';
  assert.deepEqual(await run(origins), [null, null]);
  await git("aos", "init", "-qb", "main");
  await git("ipp", "init", "-qb", "main");
  const aos = {
    repository: "aos",
    commit: await save("aos"),
    modified: false,
  };
  const ipp = {
    repository: "ipp",
    commit: await save("ipp"),
    modified: false,
  };
  assert.deepEqual(await run(origins), [aos, ipp]);
  await writeFile(join(root, "aos/packages/aos/new.ts"), "export {};\n");
  await writeFile(join(root, "ipp/README.md"), "Not part of a package");
  assert.deepEqual(await run(origins), [{ ...aos, modified: true }, ipp]);
});
