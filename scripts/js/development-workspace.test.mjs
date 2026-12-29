import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  access,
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
import { createInterface } from "node:readline";
import { test } from "node:test";

const rust = "crates/widget/src/lib.rs";
const typescript = "packages/widget/index.ts";
const shader = "crates/widget/src/draw.frag";
const source = (n) =>
  `pub fn value() -> u32 { ${n} }\npub fn read() -> u32 { value() }\n`;

async function put(dir, path, text) {
  const full = join(dir, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, text);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "aos-dev-chat-"));
  const [aos, ipp, native, browser] = ["aos", "ipp", "native", "browser"].map(
    (p) => join(root, p),
  );
  const scratch = await mkdtemp(join(root, "private-"));
  for (const [project, dir, n] of [
    ["aos", aos, 12],
    ["ipp", ipp, 34],
  ]) {
    await put(dir, "AGENTS.md", `# ${project} guidance\n`);
    await put(dir, "docs/design.md", `# ${project} design\n`);
    await put(
      dir,
      "Cargo.toml",
      '[workspace]\nmembers=["crates/widget"]\nresolver="3"\n',
    );
    await put(
      dir,
      "crates/widget/Cargo.toml",
      '[package]\nname="widget"\nversion="0.1.0"\nedition="2024"\n',
    );
    await put(dir, rust, source(n));
    await put(dir, shader, `// ${project} draw\n`);
    await put(
      dir,
      typescript,
      `export function value(): number { return ${n}; }\n`,
    );
    await put(dir, "packages/widget/package.json", '{"name":"widget"}');
  }
  await put(
    native,
    "source.json",
    JSON.stringify({ revision: "a".repeat(40), modified: true }),
  );
  await put(
    native,
    "authoring.json",
    JSON.stringify({
      origins: {
        "@ipp@1.2.3": {
          repository: "aos",
          commit: "b".repeat(40),
          modified: false,
        },
      },
    }),
  );
  await put(
    browser,
    "ipp/build-identity.json",
    JSON.stringify({ source: { revision: "c".repeat(40) } }),
  );
  const child = spawn(
    process.execPath,
    ["scripts/self-dev/chat.mjs", aos, ipp, native, browser],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, TMPDIR: scratch, AOS_DEVELOPMENT_TMPDIR: scratch },
    },
  );
  const stopped = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  t.after(async () => {
    try {
      child.stdin.end();
      assert.deepEqual(await stopped, [0, null]);
      await assert.rejects(access(scratch), { code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  async function call(op, params = {}) {
    child.stdin.write(`${JSON.stringify({ project: "aos", op, ...params })}\n`);
    const { value, done } = await lines.next();
    assert.ok(!done, "worker stopped before replying");
    assert.ok(Buffer.byteLength(value) < 12 * 1024, "bounded JSON");
    assert.ok(!value.includes(root), "no absolute checkout paths in replies");
    return JSON.parse(value);
  }
  return { aos, ipp, root, call };
}

test("development worker scopes source browsing to the selected project, with served identities separate from checkout state", async (t) => {
  const { aos, ipp, root, call } = await fixture(t);
  const git = (...args) =>
    execFileSync("git", ["-C", aos, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "--", "AGENTS.md", "docs", "packages", "Cargo.toml", "crates");
  git(
    "-c",
    "user.name=AOS",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "Add fixture",
  );
  assert.deepEqual(await call("info"), {
    project: "aos",
    op: "info",
    checkoutRevision: git("rev-parse", "HEAD"),
    dirty: false,
    servedSource: "AOS checkout at packaging",
    servedRevision: "a".repeat(40),
    servedModified: true,
  });
  assert.deepEqual(await call("info", { project: "ipp" }), {
    project: "ipp",
    op: "info",
    checkoutRevision: null,
    dirty: null,
    servedSource: "browser renderer",
    servedRevision: "c".repeat(40),
    servedModified: null,
  });
  await put(aos, "docs/notes.md", "More notes\n");
  assert.equal((await call("info")).dirty, true);
  git("config", "filter.example.clean", "false");
  assert.equal((await call("info")).dirty, null);
  const rootList = await call("list");
  assert.ok(
    rootList.entries.some(
      (e) => e.path === "packages" && e.kind === "directory",
    ),
  );
  assert.deepEqual(
    (await call("list", { path: "crates/widget/src" })).entries,
    [shader, rust].map((path) => ({ path, kind: "file" })),
  );
  assert.deepEqual((await call("list", { query: "DESIGN" })).entries, [
    { path: "docs/design.md", kind: "file" },
  ]);
  for (const [path, language] of [
    ["AGENTS.md", "markdown"],
    ["Cargo.toml", "manifest"],
    ["packages/widget/package.json", "manifest"],
    [rust, "rust"],
    [typescript, "typescript"],
    [shader, "shader"],
  ]) {
    const file = await call("read", { path, project: "ipp" });
    assert.equal(file.language, language);
    assert.equal(file.source, await readFile(join(ipp, path), "utf8"));
  }
  const secret = "do-not-index-this-text";
  for (const path of [
    "work/state.ts",
    "scripts/self-dev/key.mjs",
    "packages/secret.ts",
    "packages/hidden/.env",
    "packages/node_modules/fake.ts",
    "crates/private/file.rs",
  ])
    await put(aos, path, secret);
  await symlink(ipp, join(aos, "packages/linked"));
  await symlink(join(ipp, rust), join(aos, "packages/external.ts"));
  await put(root, "private.ts", secret);
  await link(join(root, "private.ts"), join(aos, "packages/hard.ts"));
  for (const path of [
    join(ipp, rust),
    `../ipp/${rust}`,
    ".git/config",
    "packages/linked/AGENTS.md",
    "packages/external.ts",
    "packages/hard.ts",
    "packages/secret.ts",
    "work/state.ts",
    "scripts/self-dev/key.mjs",
    "packages/hidden/.env",
    "packages/node_modules/fake.ts",
    "crates/private/file.rs",
  ])
    assert.ok((await call("read", { path })).error, path);
  for (const query of [secret, "ipp guidance", "34"])
    assert.deepEqual((await call("search", { query })).matches, []);
  for (const op of [
    "apply",
    "preview",
    "write",
    "execute",
    "workspace/executeCommand",
    "release.activate",
  ])
    assert.ok((await call(op, { path: rust, code: "changed" })).error);
  assert.ok((await call("read", { project: "__proto__", path: rust })).error);
  assert.ok((await call("search", { query: "" })).error);
  assert.equal(await readFile(join(aos, rust), "utf8"), source(12));
});

test("development worker pages records and UTF-8 bytes within the wire budget and refuses stale reads", async (t) => {
  const { call, aos } = await fixture(t);
  const path = "docs/ranges.md";
  const text = `🌐${'"'.repeat(9000)}\n${"😊 literal+.\n".repeat(122)}`;
  await put(aos, path, text);
  let offset = 0,
    actual = "",
    revision;
  do {
    const page = await call("read", { path, offset, limit: 8192, revision });
    assert.ok(page.source.length && page.source.isWellFormed());
    actual += page.source;
    offset = page.nextOffset;
    revision = page.revision;
    if (offset !== null) assert.equal(offset, Buffer.byteLength(actual));
  } while (offset !== null);
  assert.equal(actual, text);
  assert.equal(revision, createHash("sha256").update(text).digest("hex"));
  assert.ok((await call("read", { path, offset: 1 })).error);
  assert.ok((await call("read", { path, offset: -1 })).error);
  assert.ok((await call("read", { path, limit: 0 })).error);
  assert.ok((await call("read", { path, limit: 3 })).error);
  let results = [];
  offset = 0;
  do {
    const page = await call("search", {
      path: "docs",
      query: "literal+.",
      offset,
      limit: 17,
    });
    assert.ok(page.matches.length <= 17);
    results = results.concat(page.matches);
    offset = page.nextOffset;
    if (offset !== null) assert.equal(offset, results.length);
  } while (offset !== null);
  assert.equal(results.length, 122);
  assert.ok(
    results.every(
      (m, i) => m.path === path && m.column === 4 && m.line === i + 2,
    ),
  );
  await put(aos, path, "different\n");
  assert.match((await call("read", { path, revision })).error, /Stale/);
});

test("development worker queries real sandboxed language sessions, keeping both Rust projects distinct and read only", {
  timeout: 120000,
}, async (t) => {
  const { aos, ipp, call } = await fixture(t);
  for (const [project, dir, n] of [
    ["aos", aos, 12],
    ["ipp", ipp, 34],
  ]) {
    const file = { project, path: rust };
    const outline = await call("outline", file);
    assert.ok(!outline.error, outline.error);
    const value = outline.symbols.find((s) => s.name === "value");
    assert.equal(value.line, 1);
    assert.equal(value.editable, undefined);
    const point = {
      ...file,
      line: value.line,
      column: value.column,
      revision: outline.revision,
    };
    const inspect = await call("inspect", point);
    assert.equal(inspect.name, "value");
    assert.equal(
      inspect.revision,
      createHash("sha256").update(source(n)).digest("hex"),
    );
    assert.equal(inspect.source, source(n).split("\n")[0]);
    assert.ok(!("selection" in inspect) && !("editable" in inspect));
    const definition = await call("definition", point);
    assert.deepEqual(definition.locations[0], {
      path: rust,
      line: 1,
      column: value.column,
    });
    const refs = await call("references", point);
    assert.ok(refs.locations.some((l) => l.line === 2 && l.path === rust));
    assert.deepEqual((await call("diagnostics", file)).diagnostics, []);
    assert.equal(await readFile(join(dir, rust), "utf8"), source(n));
  }
  const point = { path: typescript, line: 1, column: 17 };
  const file = await call("inspect", point);
  assert.equal(file.name, "value");
  assert.equal(file.source, "export function value(): number { return 12; }");
  await put(
    aos,
    typescript,
    "export function value(): number { return 'wrong'; }\n",
  );
  assert.match(
    (await call("inspect", { ...point, revision: file.revision })).error,
    /Stale/,
  );
  const reply = await call("diagnostics", { path: typescript });
  assert.ok(
    reply.diagnostics.some((d) => d.severity === "error" && d.line === 1),
  );
});
