import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { connect, host } from "./semantic-transport.mjs";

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
      '[package]\nname="semantic_fixture"\nversion="0.1.0"\nedition="2024"\n',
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
    for (const suffix of ["_state-changes", "_events"])
      await call(`${address}/${suffix}`, "subscribe");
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
    const large = "// source text αβ\n".repeat(2000);
    await writeFile(join(root, "src/large.rs"), large);
    const rawLarge = await call(address, "lsp.request", {
      method: "rust-analyzer/viewFileText",
      files: ["src/large.rs"],
      params: { uri: `${opened.rootUri.replace(/\/$/, "")}/src/large.rs` },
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
