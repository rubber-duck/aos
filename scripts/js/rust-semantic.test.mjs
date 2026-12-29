import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { connect, host } from "./semantic-transport.mjs";

// Compile only the Rust factory, its SDK and the OS clients in this host.
const rustPackages = [
  "@python",
  "@typescript",
  "@ipp",
  "@aos/voice",
  "@aos/agy",
  "@aos/muse",
  "@aos/codex",
  "@aos/claude",
  "@aos/agent-runtime",
  "@aos/agent-tools",
  "@aos/counter",
].flatMap((n) => ["--exclude-package", n]);

const source = `pub trait Answer { fn answer(&self) -> u32; }
pub struct Thing;
impl Answer for Thing { fn answer(&self) -> u32 { 42 } }
/// Add one to a number.
pub fn add_one(value: u32) -> u32 { value + 1 }
pub fn caller() -> u32 { add_one(41) }
macro_rules! answer { () => { 42u32 }; }
pub fn expanded() -> u32 { answer!() }
pub fn broken() -> u32 { "wrong" }
#[path = "café file.rs"] pub mod other;
pub fn unicode() -> usize { "α🙂".len() + 1 }
pub fn exported() -> u32 { 11 }
`;
test("Rust semantic actor through the host transport: navigation, edits, freshness, raw access and observation", {
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-rust-semantic-")),
    state = await mkdtemp(join(tmpdir(), "aos-rust-state-"));
  let runtime,
    client,
    address,
    passed = false;
  try {
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "Cargo.toml"),
      '[package]\nname="semantic_fixture"\nversion="0.1.0"\nedition="2024"\n[workspace]\nmembers=["consumer"]\n',
    );
    await writeFile(
      join(root, "rust-toolchain.toml"),
      '[toolchain]\nchannel="1.98.1"\n',
    );
    await writeFile(join(root, "src/lib.rs"), source);

    await writeFile(
      join(root, "src/café file.rs"),
      "pub fn extra() -> u32 { crate::add_one(1) }\n",
    );
    // More than 128 indexed modules. A rename must also reach a caller in
    // another crate without opening all the unrelated files.
    await mkdir(join(root, "consumer/src"), { recursive: true });
    await writeFile(
      join(root, "consumer/Cargo.toml"),
      '[package]\nname="consumer"\nversion="0.1.0"\nedition="2024"\n[dependencies]\nsemantic_fixture={path=".."}\n',
    );
    const modules = Array.from({ length: 130 }, (_, i) => `extra${i}`);
    const consumer =
      modules.map((name) => `mod ${name};\n`).join("") +
      "pub fn consume() -> u32 { semantic_fixture::exported() }\n";
    await writeFile(join(root, "consumer/src/lib.rs"), consumer);
    for (const name of modules)
      await writeFile(join(root, `consumer/src/${name}.rs`), "// module\n");
    const large = "// source text αβ\n".repeat(2000);
    await writeFile(join(root, "consumer/src/extra1.rs"), large);
    const big = Array.from(
      { length: 1200 },
      (_, i) => `pub fn f${i}(value:u32) -> u32 { value + ${i} }\n`,
    ).join("");
    await writeFile(join(root, "consumer/src/extra0.rs"), big);
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      state,
      "--mode",
      "serve",
      ...rustPackages,
      "--writable",
    ]);
    client = await connect(runtime.endpoint);
    const { call, stream } = client;
    await call("/js/_packages", "packages.spawn", {
      name: "@rust",
      version: "^1.0.0",
      address: "/js/rust",
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
      },
    });
    const opened = await call("/js/rust", "project.open", {
      name: "fixture",
      project: ".",
    });
    address = opened.address;
    assert.equal(address, "/remote/rust/fixture");
    // A cold server cannot grant an edit ticket for an invalid replacement.
    const early = await call(address, "replace-function", {
      file: "src/lib.rs",
      line: 5,
      column: 9,
      part: "body",
      code: '{ "not a u32" }',
    });
    assert.ok(
      ["incomplete", "rejected"].includes(early.status),
      JSON.stringify(early),
    );
    assert.equal(early.edit, null);
    assert.equal(early.applied, false);
    const describe = await call("/js/_registry", "registry.describe", {
      address: address.replace(/^\/remote/, "/js"),
    });
    assert.equal(describe.description.actorType, "rust-project");
    for (const message of [
      "find-symbol",
      "inspect-symbol",
      "find-references",
      "find-implementations",
      "expand-macro",
      "select-node",
      "replace-function",
      "replace-expression",
      "apply-edit",
      "lsp.request",
    ])
      assert.ok(describe.description.messages[message]);
    for (const signal of ["activity", "state"])
      await call(address, "_observe." + signal);
    let result;
    for (let n = 0; n < 100; n++) {
      result = await call(address, "find-symbol", { query: "add_one" });
      if (result.items?.length && result.analysis.quiescent) break;
      assert.ok(n < 99, JSON.stringify(result));
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(
      result.items.some((x) => x.name === "add_one"),
      JSON.stringify(result),
    );
    const symbol = result.items.find((x) => x.name === "add_one").symbol;
    const cross = await call(address, "rename", {
      file: "src/lib.rs",
      line: 12,
      column: 9,
      newName: "public_value",
    });
    assert.equal(cross.status, "ok", JSON.stringify(cross));
    const crossEdit = JSON.parse(await stream(cross.stream));
    assert.equal(crossEdit.files.length, 2);
    const caller = crossEdit.files.find(
      (f) => f.file === "consumer/src/lib.rs",
    );
    assert.equal(
      caller.expectedSha256,
      createHash("sha256").update(consumer).digest("hex"),
    );
    assert.equal(caller.edits[0].text, "public_value");
    assert.equal((await call(address, "get-state")).state.documents, 1);
    const scoped = await call(address, "find-symbol", {
      file: "src/lib.rs",
      query: "ADD_ONE",
      includeSource: true,
    });
    assert.ok(
      scoped.items.some(
        (x) => x.name === "add_one" && x.file === "src/lib.rs" && x.source.text,
      ),
    );
    const rejected = await call(address, "find-symbol", { query: "" });
    assert.equal(rejected.status, "error");
    assert.match(rejected.error, /non-empty query or an exact file/);
    const hover = await call(address, "inspect-symbol", {
      symbol,
      includeSource: true,
    });
    assert.match(hover.documentation, /Add one|u32/);
    const refs = await call(address, "find-references", {
      symbol,
      includeSource: true,
    });
    assert.ok(
      refs.items.some(
        (x) => x.file === "src/lib.rs" && x.range.start.line === 6,
      ),
      JSON.stringify(refs),
    );
    const calls = await call(address, "find-calls", { symbol });
    assert.ok(
      calls.items.some((x) => x.name === "caller"),
      JSON.stringify(calls),
    );
    const implementations = await call(address, "find-implementations", {
      file: "src/lib.rs",
      line: 1,
      column: 11,
    });
    assert.ok(implementations.items.length, JSON.stringify(implementations));
    const macro = await call(address, "expand-macro", {
      file: "src/lib.rs",
      line: 8,
      column: 29,
    });
    assert.match(macro.expansion, /42/);
    let outline = await call(address, "outline", {
      file: "src/lib.rs",
      limit: 2,
    });
    assert.equal(outline.items.length, 2);
    assert.ok(outline.nextCursor);
    const firstCursor = outline.nextCursor;
    const second = await call(address, "outline", {
      cursor: outline.nextCursor,
      limit: 2,
    });
    assert.equal(second.items.length, 2);
    const diag = await call(address, "diagnostics", { file: "src/lib.rs" });
    assert.ok(["ok", "incomplete"].includes(diag.status), JSON.stringify(diag));
    assert.ok(
      diag.items.some((x) => /mismatch|expected.*u32/i.test(x.message)),
      JSON.stringify(diag),
    );
    const actions = await call(address, "code-actions", {
      file: "src/lib.rs",
      line: 2,
      column: 12,
    });
    assert.ok(actions.items.length, JSON.stringify(actions));
    let preparedAction;
    for (const action of actions.items) {
      const preview = await call(address, "code-actions", {
        action: action.action,
      });
      if (preview.stream) {
        preparedAction = JSON.parse(await stream(preview.stream));
        break;
      }
    }
    assert.equal(preparedAction?.applied, false, JSON.stringify(actions));
    const rename = await call(address, "rename", {
      symbol,
      newName: "increment",
    });
    assert.equal(rename.applied, false, JSON.stringify(rename));
    const edit = JSON.parse(await stream(rename.stream));
    assert.equal(edit.files[0].expectedSha256.length, 64);
    assert.ok(edit.files.some((f) => f.edits.length >= 2));
    assert.equal(edit.files.length, 2);
    assert.ok(edit.files.some((f) => f.file === "src/café file.rs"));
    assert.equal(await readFile(join(root, "src/lib.rs"), "utf8"), source);
    const missing = await call(address, "find-symbol", {
      query: "absolutely_no_such_symbol_qxg",
    });
    assert.equal(missing.status, "empty");
    const invalid = await call(address, "outline", { file: "../outside.rs" });
    assert.equal(invalid.status, "error");
    const raw = await call(address, "lsp.request", {
      method: "rust-analyzer/viewFileText",
      params: { uri: `${opened.rootUri.replace(/\/$/, "")}/src/lib.rs` },
    });
    assert.equal(raw.result, source);
    const rawLarge = await call(address, "lsp.request", {
      method: "rust-analyzer/viewFileText",
      files: ["consumer/src/extra1.rs"],
      params: {
        uri: `${opened.rootUri.replace(/\/$/, "")}/consumer/src/extra1.rs`,
      },
    });
    assert.ok(rawLarge.stream);
    assert.equal(JSON.parse(await stream(rawLarge.stream)), large);
    const unknown = await call(address, "lsp.request", {
      method: "aos/unknown",
    });
    assert.equal(unknown.status, "unsupported");
    await writeFile(join(root, "src/lib.rs"), `// changed\n${source}`);
    if (actions.items.length)
      assert.equal(
        (
          await call(address, "code-actions", {
            action: actions.items[0].action,
          })
        ).status,
        "stale",
      );
    assert.equal(
      (await call(address, "inspect-symbol", { symbol })).status,
      "stale",
    );
    assert.equal(
      (await call(address, "outline", { cursor: firstCursor })).status,
      "stale",
    );
    outline = await call(address, "outline", { file: "src/lib.rs" });
    assert.ok(
      outline.items.some(
        (x) => x.name === "add_one" && x.selection.start.line === 6,
      ),
      JSON.stringify(outline),
    );
    const selected = await call(address, "select-node", {
      file: "src/lib.rs",
      line: 6,
      column: source.split("\n")[4].indexOf("value + 1") + 1,
    });
    const node = selected.items.find((n) => n.kind === "BIN_EXPR");
    assert.ok(node, JSON.stringify(selected));
    const invalidSyntax = await call(address, "replace-expression", {
      node: node.node,
      code: "value +",
    });
    assert.equal(
      invalidSyntax.status,
      "rejected",
      JSON.stringify(invalidSyntax),
    );
    assert.equal(invalidSyntax.edit, null);
    const invalidType = await call(address, "replace-expression", {
      node: node.node,
      code: '"not a u32"',
    });
    assert.equal(invalidType.status, "rejected", JSON.stringify(invalidType));
    assert.ok(invalidType.validation.introducedErrorCount > 0);
    // A failed overlay must not poison the next semantic query or touch disk.
    const unchanged = await call(address, "lsp.request", {
      method: "rust-analyzer/viewFileText",
      params: { uri: `${opened.rootUri}src/lib.rs` },
    });
    assert.equal(
      unchanged.result,
      await readFile(join(root, "src/lib.rs"), "utf8"),
    );
    const replacement = await call(address, "replace-expression", {
      node: node.node,
      code: "value + 2",
    });
    assert.equal(
      replacement.validation.passed,
      true,
      JSON.stringify(replacement),
    );
    assert.equal(replacement.applied, false);
    assert.match(
      await readFile(join(root, "src/lib.rs"), "utf8"),
      /value \+ 1/,
    );
    const applied = await call(address, "apply-edit", {
      edit: replacement.edit,
    });
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.match(
      await readFile(join(root, "src/lib.rs"), "utf8"),
      /value \+ 2/,
    );
    assert.equal(
      (
        await call(address, "replace-expression", {
          node: node.node,
          code: "value",
        })
      ).status,
      "stale",
    );
    assert.equal(
      (await call(address, "apply-edit", { edit: replacement.edit })).status,
      "stale",
    );
    const refreshed = await call(address, "outline", { file: "src/lib.rs" });
    const functionSymbol = refreshed.items.find(
      (x) => x.name === "add_one",
    ).symbol;
    const body = await call(address, "replace-function", {
      symbol: functionSymbol,
      part: "body",
      code: "{ value + 3 }",
    });
    assert.equal(body.validation.passed, true, JSON.stringify(body));
    const full = await call(address, "replace-function", {
      symbol: functionSymbol,
      code: "/// Updated docs.\npub fn add_one(value: u32) -> u32 { value + 4 }",
    });
    assert.equal(full.validation.passed, true, JSON.stringify(full));
    const sameError = await call(address, "replace-function", {
      symbol: refreshed.items.find((x) => x.name === "broken").symbol,
      code: 'pub fn broken() -> u32 { let another: u32 = "wrong"; 0 }',
    });
    assert.equal(sameError.status, "rejected", JSON.stringify(sameError));
    // Applying a full item must replace its attached documentation as well.
    assert.equal(
      (await call(address, "apply-edit", { edit: full.edit })).applied,
      true,
    );
    let updatedOutline = await call(address, "outline", { file: "src/lib.rs" });
    const nextBody = await call(address, "replace-function", {
      symbol: updatedOutline.items.find((x) => x.name === "add_one").symbol,
      part: "body",
      code: "\n  { value + 5 }\n",
    });
    assert.equal(nextBody.validation.passed, true, JSON.stringify(nextBody));
    assert.equal(
      (await call(address, "apply-edit", { edit: nextBody.edit })).applied,
      true,
    );
    const updatedText = await readFile(join(root, "src/lib.rs"), "utf8");
    assert.match(updatedText, /Updated docs/);
    assert.doesNotMatch(updatedText, /Add one to a number/);
    assert.match(updatedText, /value \+ 5/);
    const unicodeLine = updatedText
      .split("\n")
      .findIndex((line) => line.includes("pub fn unicode"));
    const unicodeSelection = await call(address, "select-node", {
      file: "src/lib.rs",
      line: unicodeLine + 1,
      column: updatedText.split("\n")[unicodeLine].indexOf("+ 1") + 3,
    });
    const unicodeNode = unicodeSelection.items.find(
      (n) => n.kind === "BIN_EXPR",
    );
    assert.equal(unicodeNode.source, '"α🙂".len() + 1');
    const unicodeEdit = await call(address, "replace-expression", {
      node: unicodeNode.node,
      code: '"α🙂".len() + 2',
    });
    assert.equal(
      unicodeEdit.validation.passed,
      true,
      JSON.stringify(unicodeEdit),
    );
    assert.equal(
      (await call(address, "apply-edit", { edit: unicodeEdit.edit })).applied,
      true,
    );
    assert.match(
      await readFile(join(root, "src/lib.rs"), "utf8"),
      /"α🙂"\.len\(\) \+ 2/,
    );
    updatedOutline = await call(address, "outline", { file: "src/lib.rs" });
    const concurrent = await call(address, "replace-function", {
      symbol: updatedOutline.items.find((x) => x.name === "add_one").symbol,
      part: "body",
      code: "{ value + 6 }",
    });
    assert.equal(
      concurrent.validation.passed,
      true,
      JSON.stringify(concurrent),
    );
    const current = await readFile(join(root, "src/lib.rs"), "utf8");
    await writeFile(join(root, "src/lib.rs"), `${current}// concurrent edit\n`);
    assert.equal(
      (await call(address, "apply-edit", { edit: concurrent.edit })).status,
      "stale",
    );
    assert.equal(
      await readFile(join(root, "src/lib.rs"), "utf8"),
      `${current}// concurrent edit\n`,
    );
    assert.ok(client.events.some((x) => x.message.type === "state-changed"));
    assert.ok(
      client.events.some((x) => x.message.payload?.phase === "code.completed"),
    );
    const largeFile = "consumer/src/extra0.rs";
    const last = { file: largeFile, line: 1200, column: 36 };
    const syntax = await call(address, "select-node", last);
    assert.ok(
      syntax.items?.some((n) => n.source === "value + 1199"),
      JSON.stringify(syntax),
    );
    const bigPreview = await call(address, "replace-function", {
      ...last,
      part: "body",
      code: "{value + 1200}",
    });
    assert.ok(bigPreview.validation?.passed, JSON.stringify(bigPreview));
    const afterPreview = await call(address, "lsp.request", {
      method: "rust-analyzer/viewFileText",
      params: { uri: `${opened.rootUri.replace(/\/$/, "")}/${largeFile}` },
    });
    assert.equal(JSON.parse(await stream(afterPreview.stream)), big);
    const bad = "src/invalid.rs";
    for (const ending of ["\r\n", "\r"]) {
      await writeFile(join(root, bad), `fn main() {}${ending}`);
      assert.match(
        (await call(address, "outline", { file: bad })).error,
        /LF line endings/,
      );
    }
    await writeFile(join(root, bad), "fn main() {}\n");
    assert.equal(
      (await call(address, "outline", { file: bad })).items[0].name,
      "main",
    );
    await rm(join(root, bad));
    const windows = await call(address, "replace-function", {
      symbol,
      part: "body",
      code: "{\r\nvalue + 1\r\n}",
    });
    assert.match(windows.error, /LF line endings/);
    const afterDelete = await call(address, "outline", { file: "src/lib.rs" });
    assert.ok(
      afterDelete.items.some((item) => item.name === "add_one"),
      JSON.stringify(afterDelete),
    );
    const synced = await call(address, "sync", {
      files: modules.map((name) => `consumer/src/${name}.rs`),
    });
    assert.ok(synced.documents >= modules.length, JSON.stringify(synced));
    const closed = await call(address, "project.close");
    address = null;
    assert.equal(closed.forced, false);
    // The same editing API must preserve the default read-only mount boundary.
    client.close();
    await runtime.close();
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      state,
      "--mode",
      "serve",
      ...rustPackages,
    ]);
    client = await connect(runtime.endpoint);
    await client.call("/js/_packages", "packages.spawn", {
      name: "@rust",
      version: "^1.0.0",
      address: "/js/rust",
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
      },
    });
    const readOnly = await client.call("/js/rust", "project.open", {
      name: "readonly",
      project: ".",
    });
    address = readOnly.address;
    // This is a fresh rust-analyzer process. As with the writable session,
    // wait for workspace loading before testing semantic edit validation.
    for (let n = 0; n < 100; n++) {
      const ready = await client.call(address, "find-symbol", {
        query: "add_one",
      });
      if (ready.items?.length && ready.analysis.quiescent) break;
      assert.ok(n < 99, JSON.stringify(ready));
      await new Promise((r) => setTimeout(r, 100));
    }
    const readOnlyOutline = await client.call(address, "outline", {
      file: "src/lib.rs",
    });
    const readOnlyPreview = await client.call(address, "replace-function", {
      symbol: readOnlyOutline.items.find((x) => x.name === "add_one").symbol,
      part: "body",
      code: "{ value + 7 }",
    });
    assert.equal(
      readOnlyPreview.validation.passed,
      true,
      JSON.stringify(readOnlyPreview),
    );
    const readOnlyApply = await client.call(address, "apply-edit", {
      edit: readOnlyPreview.edit,
    });
    assert.equal(readOnlyApply.status, "error", JSON.stringify(readOnlyApply));
    assert.match(readOnlyApply.error, /read-only/);
    assert.equal(
      await readFile(join(root, "src/lib.rs"), "utf8"),
      `${current}// concurrent edit\n`,
    );
    passed = true;
  } finally {
    if (address && client)
      await client.call(address, "project.close").catch(() => {});
    client?.close();
    await runtime?.close();
    if (passed) {
      await rm(root, { recursive: true, force: true });
      await rm(state, { recursive: true, force: true });
    } else console.error(`Failure evidence retained: ${root}, ${state}`);
  }
});

test("Rust streams a single oversized declaration and retires sessions with their opener", {
  timeout: 180000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "aos-rust-session-"));
  const root = join(dir, "root");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(
    join(root, "Cargo.toml"),
    '[package]\nname="large_function"\nversion="0.1.0"\nedition="2024"\n',
  );
  await writeFile(
    join(root, "rust-toolchain.toml"),
    await readFile("rust-toolchain.toml"),
  );
  const file = "src/lib.rs";
  const expression = 'value + "α🙂".len()';
  const big = [
    "pub fn oversized(value: usize) -> usize {",
    ...Array(2700).fill("    let _ = 1u32;"),
    `    ${expression}`,
    "}",
    "",
  ].join("\n");
  await writeFile(join(root, file), big);
  const runtime = await host([
    "js",
    "--root",
    root,
    "--state",
    join(dir, "state"),
    "--mode",
    "serve",
    "--writable",
    ...rustPackages,
  ]);
  let client = await connect(runtime.endpoint);
  t.after(async () => {
    client.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const factory = "/js/rust";
  const { call, stream } = client;
  await call("/js/_packages", "packages.spawn", {
    name: "@rust",
    version: "^1.0.2",
    address: factory,
    options: { processService: "/js/os/process", filesystem: "/js/filesystem" },
  });
  const opened = await call(factory, "project.open", { name: "session" });
  const address = opened.address;
  await call(address, "_observe.state");
  for (;;) {
    const since = client.events.length;
    const { state } = await call(address, "get-state");
    if (state.analysis.quiescent) break;
    await client.waitForEvent(
      (event) => event.message.type === "state-changed",
      { since, timeoutMs: 15000 },
    );
  }
  const uri = opened.rootUri.replace(/\/$/, "") + "/" + file;
  const raw = await call(address, "lsp.request", {
    method: "rust-analyzer/viewSyntaxTree",
    files: [file],
    params: { textDocument: { uri } },
  });
  assert.ok(raw.stream, JSON.stringify(raw));
  const result = await stream(raw.stream);
  assert.ok(
    Buffer.byteLength(result) > 2 * 1024 * 1024,
    `syntax reply was ${Buffer.byteLength(result)} bytes`,
  );
  assert.equal(JSON.parse(JSON.parse(result)).kind, "SOURCE_FILE");
  const selection = await call(address, "select-node", {
    file,
    line: 2702,
    column: 5,
    kind: "BIN_EXPR",
  });
  assert.equal(
    selection.items?.[0]?.source,
    expression,
    JSON.stringify(selection),
  );
  const preview = await call(address, "replace-expression", {
    node: selection.items[0].node,
    code: "value + 1",
  });
  assert.ok(preview.edit, JSON.stringify(preview));
  const applied = await call(address, "apply-edit", { edit: preview.edit });
  assert.equal(applied.applied, true, JSON.stringify(applied));
  assert.equal(
    await readFile(join(root, file), "utf8"),
    big.replace(expression, "value + 1"),
  );
  assert.equal(
    (await call(address, "outline", { file })).items[0].name,
    "oversized",
  );

  const listed = async () =>
    (await client.call("/js/_registry", "registry.list")).actors;
  const sessions = async () =>
    (await listed()).filter((a) =>
      /\/rust\/session($|\/)|\/os\/process\/p\d+($|\/)/.test(a.address),
    );
  const old = await sessions();
  assert.ok(old.some((a) => a.address.endsWith("/rust/session")));
  assert.ok(old.some((a) => a.address.includes("/os/process/p")));
  client.close();
  client = await connect(runtime.endpoint);
  // Subscribe to each old identity, including process actors. Some
  // resources may already be gone by the time the new connection is ready.
  async function waitForRemoval(previous) {
    await Promise.all(
      previous.map(async (target) => {
        const since = client.events.length;
        const snapshot = await client.call(
          "/js/_registry",
          "registry.lifetime.subscribe",
          { target },
        );
        assert.deepEqual(snapshot.target, target);
        if (snapshot.status === "retired") return;
        assert.equal(snapshot.status, "registered");
        await client.waitForEvent(
          (event) =>
            event.from.address === "/remote/_registry" &&
            event.message.type === "registry.lifetime.changed" &&
            event.message.payload.subscription === snapshot.subscription &&
            event.message.payload.target.id === target.id &&
            event.message.payload.status === "retired",
          { since, timeoutMs: 10000 },
        );
      }),
    );
  }
  await waitForRemoval(old);

  // The second opener is local. It exits without sending project.close
  // while another session and the driver's control connection stay live.
  const packages = "/js/_packages";
  const opener = "/js/opener";
  const name = "@test/session-opener";
  await client.call(packages, "packages.publish", {
    package: {
      manifest: {
        manifestVersion: 1,
        name,
        version: "1.0.0",
        description: "Local Rust session opener",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^2.0.0" },
      },
      modules: {
        "./index.ts": `import { defineActor, message } from "@aos";
export default defineActor({
  description: {
    actorType: "session-opener",
    description: "Own one session until shutdown",
    messages: {
      open: message(["incoming"], "Open a local Rust session"),
      leave: message(["incoming"], "Retire this actor"),
      done: message(["outgoing"], "Result"),
    },
  },
  initialState: {},
  async receive(request, ctx) {
    if (request.message.type === "open") {
      const opened = await ctx.call("/js/rust", "project.open", { name: "session", mode: "raw" });
      await ctx.reply(request, "done", opened);
    } else {
      await ctx.reply(request, "done", {});
      await ctx.stop();
    }
  },
});`,
      },
    },
  });
  await client.call(packages, "packages.spawn", {
    name,
    version: "1.0.0",
    address: opener,
  });
  const local = await client.call(opener, "open");
  assert.equal(local.address, `${factory}/session`);
  const localRefs = await sessions();
  assert.ok(localRefs.some((a) => a.address.includes("/os/process/p")));
  await assert.rejects(client.call(address, "project.close"), /opener|denied/i);
  const other = await client.call(factory, "project.open", { name: "other" });
  await client.call(opener, "leave");
  await waitForRemoval(localRefs);
  assert.equal(
    (await client.call(other.address, "project.close")).forced,
    false,
  );
  const next = await client.call(factory, "project.open", { name: "session" });
  assert.equal(next.address, address);
  const live = await sessions();
  assert.ok(live.every((a) => !old.some((prev) => prev.id === a.id)));
  assert.equal(
    (await client.call(next.address, "project.close")).forced,
    false,
  );
});

test("Rust reports work in progress, carries a lasting warning and refuses a project that did not load", {
  timeout: 180000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "aos-rust-status-"));
  const root = join(dir, "root");
  const text =
    "pub fn target(n: u32) -> u32 { n }\npub fn caller() -> u32 { target(1) }\n";
  const manifest = (name) =>
    `[package]\nname="${name}"\nversion="0.1.0"\nedition="2024"\n`;
  for (const [file, content] of Object.entries({
    "rust-toolchain.toml": await readFile("rust-toolchain.toml"),
    // The build script holds loading open until the test lets it fail.
    "warned/Cargo.toml": manifest("warned"),
    "warned/build.rs":
      'fn main() {\n  while !std::path::Path::new("go").exists() { std::thread::sleep(std::time::Duration::from_millis(50)); }\n  panic!("this script never works");\n}\n',
    "warned/src/lib.rs": text,
    "partial/Cargo.toml": `${manifest("partial")}[dependencies]\nabsent={path="../absent"}\n`,
    "partial/src/lib.rs": `${text}pub mod windows;\n`,
    "partial/src/windows.rs":
      "pub fn unreadable() -> u32 { crate::target(2) }\r\n",
    "broken/Cargo.toml": `${manifest("broken")}[dependencies\n`,
    "broken/src/lib.rs": text,
  })) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), content);
  }
  const runtime = await host([
    "js",
    "--root",
    root,
    "--state",
    join(dir, "state"),
    "--mode",
    "serve",
    "--writable",
    ...rustPackages,
  ]);
  const client = await connect(runtime.endpoint);
  t.after(async () => {
    client.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { call, stream } = client;
  await call("/js/_packages", "packages.spawn", {
    name: "@rust",
    version: "^1.0.0",
    address: "/js/rust",
    options: { processService: "/js/os/process", filesystem: "/js/filesystem" },
  });
  const open = async (project) => {
    const { address } = await call("/js/rust", "project.open", {
      name: project,
      project,
    });
    await call(address, "_observe.state");
    return address;
  };
  const settled = async (address) => {
    for (;;) {
      const since = client.events.length;
      const { state } = await call(address, "get-state");
      if (state.analysis.quiescent) return state.analysis;
      await client.waitForEvent(
        (event) => event.message.type === "state-changed",
        { since, timeoutMs: 45000 },
      );
    }
  };
  const target = { file: "src/lib.rs", line: 1, column: 8 };
  const requests = [
    ["find-references", target],
    ["rename", { ...target, newName: "renamed" }],
    ["code-actions", target],
    ["replace-function", { ...target, part: "body", code: "{ n + 1 }" }],
  ];

  const warned = await open("warned");
  for (const [operation, args] of requests) {
    const early = await call(warned, operation, args);
    assert.equal(early.status, "incomplete", JSON.stringify(early));
    assert.equal(early.analysis.quiescent, false);
    assert.match(early.reason, /still loading or indexing/);
    assert.equal(early.edit, null);
  }
  await writeFile(join(root, "warned/go"), "");
  const full = await settled(warned);
  assert.equal(full.health, "warning", JSON.stringify(full));
  const replies = {};
  for (const [operation, args] of requests) {
    const reply = await call(warned, operation, args);
    replies[operation] = reply;
    assert.equal(reply.status, "ok", JSON.stringify(reply));
    assert.equal(reply.analysis.health, "warning");
    assert.match(reply.analysis.message, /^[^\n]*build scripts[^\n]*$/);
    assert.match(reply.analysis.note, /can hide code/);
  }
  assert.equal(replies["find-references"].items.length, 1);
  assert.equal(
    JSON.parse(await stream(replies.rename.stream)).files[0].edits.length,
    2,
  );
  const applied = await call(warned, "apply-edit", {
    edit: replies["replace-function"].edit,
  });
  assert.equal(applied.applied, true, JSON.stringify(applied));

  // The server loads this project without its missing dependency.
  const partial = await open("partial");
  const missing = await settled(partial);
  assert.equal(missing.health, "warning", JSON.stringify(missing));
  assert.match(missing.message, /Failed to read Cargo metadata/);
  const references = await call(partial, "find-references", target);
  assert.equal(references.status, "ok", JSON.stringify(references));
  assert.match(references.analysis.note, /can hide code/);
  // A file that cannot be read is named and does not block the others.
  assert.deepEqual(references.items.map((item) => item.file).sort(), [
    "src/lib.rs",
    "src/windows.rs",
  ]);
  const unreadable = references.items.find((item) => item.error);
  assert.equal(unreadable.file, "src/windows.rs");
  assert.match(unreadable.error, /LF line endings/);
  const rename = await call(partial, "rename", {
    ...target,
    newName: "renamed",
  });
  assert.equal(rename.status, "incomplete", JSON.stringify(rename));
  assert.deepEqual(
    rename.files.map((item) => item.file),
    ["src/lib.rs"],
  );
  assert.deepEqual(
    rename.skipped.map(({ file, edits }) => ({ file, edits })),
    [{ file: "src/windows.rs", edits: 1 }],
  );

  const broken = await open("broken");
  const failure = await settled(broken);
  assert.equal(failure.health, "error", JSON.stringify(failure));
  for (const [operation, args] of requests) {
    const refused = await call(broken, operation, args);
    assert.equal(refused.status, "error", JSON.stringify(refused));
    assert.match(refused.error, /did not load the project/);
    assert.ok(refused.error.includes(failure.message.slice(0, 200)));
    assert.equal(refused.edit, null);
  }
  // Reading one file needs no project.
  assert.equal(
    (await call(broken, "outline", { file: "src/lib.rs" })).items.length,
    2,
  );
});
