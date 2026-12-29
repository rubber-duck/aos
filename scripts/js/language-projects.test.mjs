import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect, host } from "./semantic-transport.mjs";

const fixtures = [
  {
    language: "python",
    file: "main.py",
    helper: "other.py",
    server: "pyright",
    config: [
      "pyrightconfig.json",
      { typeCheckingMode: "basic", include: ["."] },
    ],
    text: "def add_one(value: int) -> int:\n    return value + 1\n\ndef caller() -> int:\n    return add_one(41)\n",
    other: "from main import add_one\nanswer = add_one(1)\n",
    target: { line: 1, column: 5 },
    expression: { line: 2, column: 18 },
    body: ":\n    return value + 2",
    bad: ':\n    return "wrong"',
    syntax: ":\n    return (",
    item: "def add_one(value: int) -> int:\n    return value + 4",
    kind: "BinaryExpression",
    comment: "# concurrent edit\n",
  },
  {
    language: "typescript",
    file: "main.ts",
    helper: "other.ts",
    server: "typescript-language-server",
    config: [
      "tsconfig.json",
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          jsx: "preserve",
          target: "ES2020",
        },
        include: ["*.ts", "*.tsx"],
      },
    ],
    text: "export function add_one(value: number): number { return value + 1; }\nexport function caller(): number { return add_one(41); }\n",
    other:
      'import { add_one } from "./main";\nexport const answer = add_one(1);\n',
    target: { line: 1, column: 17 },
    expression: { line: 1, column: 63 },
    body: "{ return value + 2; }",
    bad: '{ return "wrong"; }',
    syntax: "{ return ( }",
    item: "export function add_one(value: number): number { return value + 4; }",
    kind: "BinaryExpression",
    comment: "// concurrent edit\n",
  },
];

for (const f of fixtures)
  test(`${f.language} project actors: real navigation, validated edits, raw access and observation`, {
    timeout: 180000,
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), `aos-${f.language}-`));
    const state = await mkdtemp(join(tmpdir(), "aos-language-state-"));
    const project = "nested/project";
    const directory = join(root, project);
    let runtime,
      client,
      address,
      passed = false;
    const start = async (writable) => {
      runtime = await host([
        "js",
        "--root",
        root,
        "--state",
        state,
        "--mode",
        "serve",
        ...(writable ? ["--writable"] : []),
      ]);
      client = await connect(runtime.endpoint);
      await client.call("/js/_packages", "packages.spawn", {
        name: `@${f.language}`,
        version: "^1.0.0",
        address: `/js/${f.language}`,
        options: {
          processService: "/js/os/process",
          filesystem: "/js/filesystem",
        },
      });
      const opened = await client.call(`/js/${f.language}`, "project.open", {
        name: "fixture",
        project,
      });
      address = opened.address;
      assert.equal(address, `/remote/${f.language}/fixture`);
      return opened;
    };
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, f.file), f.text);
      // The server can read this file, but the first line exceeds the
      // filesystem's read-lines limit. The project cannot get its hash.
      const longComment = f.comment.trimEnd().padEnd(32769);
      await writeFile(
        join(directory, f.helper),
        `${longComment}\n${f.other}add_one(2)\n`,
      );
      await writeFile(
        join(directory, f.config[0]),
        JSON.stringify(f.config[1]),
      );
      const opened = await start(true);
      const { call, stream } = client;
      await writeFile(join(directory, f.file), f.text.replaceAll("\n", "\r\n"));
      assert.match(
        (await call(address, "outline", { file: f.file })).error,
        /LF line endings/,
      );
      await writeFile(join(directory, f.file), f.text);
      assert.match(
        (
          await call(address, "replace-function", {
            file: f.file,
            ...f.target,
            code: `${f.item}\r`,
          })
        ).error,
        /LF line endings/,
      );
      const description = await call("/js/_registry", "registry.describe", {
        address: address.replace("/remote/", "/js/"),
      });
      assert.equal(description.description.actorType, `${f.language}-project`);
      for (const type of [
        "outline",
        "inspect-symbol",
        "find-definition",
        "find-references",
        "find-calls",
        "diagnostics",
        "rename",
        "code-actions",
        "select-node",
        "replace-function",
        "replace-expression",
        "apply-edit",
        "lsp.request",
        "lsp.notify",
      ])
        assert.ok(description.description.messages[type], type);
      assert.equal(description.description.messages["expand-macro"], undefined);
      for (const signal of ["activity", "state"])
        await call(address, "_observe." + signal);
      const outline = await call(address, "outline", {
        file: f.file,
        includeSource: true,
        limit: 1,
      });
      assert.equal(outline.status, "ok", JSON.stringify(outline));
      assert.equal(outline.items[0].name, "add_one");
      const symbol = outline.items[0].symbol;
      assert.ok(outline.nextCursor);
      assert.ok(
        (
          await call(address, "outline", { cursor: outline.nextCursor })
        ).items.some((x) => x.name === "caller"),
      );
      const hover = await call(address, "inspect-symbol", {
        symbol,
        includeSource: true,
      });
      assert.match(hover.documentation, /add_one/);
      const symbols = await call(address, "find-symbol", { query: "add_one" });
      const scoped = await call(address, "find-symbol", {
        file: f.file,
        query: "ADD_ONE",
        includeSource: true,
      });
      assert.ok(
        scoped.items.some(
          (x) => x.name === "add_one" && x.file === f.file && x.source.text,
        ),
      );
      const symbolQueryRejected = await call(address, "find-symbol", {
        query: "",
      });
      assert.equal(symbolQueryRejected.status, "error");
      assert.match(
        symbolQueryRejected.error,
        /non-empty query or an exact file/,
      );
      assert.ok(
        symbols.items.some((x) => x.name === "add_one"),
        JSON.stringify(symbols),
      );
      assert.match(
        (
          await call(address, "inspect-symbol", {
            symbol: symbols.items.find((x) => x.name === "add_one").symbol,
          })
        ).documentation,
        /add_one/,
      );
      const definitions = await call(address, "find-definition", {
        file: f.file,
        line: f.language === "python" ? 5 : 2,
        column: f.language === "python" ? 13 : 43,
      });
      assert.ok(
        definitions.items.some(
          (x) => x.file === f.file && x.range.start.line === 1,
        ),
        JSON.stringify(definitions),
      );
      const first = await call(address, "find-references", {
        symbol,
        limit: 1,
      });
      assert.ok(first.nextCursor, JSON.stringify(first));
      // A replacement file must not give an old reference a new symbol handle.
      await writeFile(join(directory, f.helper), f.other);
      const rest = await call(address, "find-references", {
        cursor: first.nextCursor,
        includeSource: true,
      });
      const unverified = rest.items.filter((item) => item.file === f.helper);
      assert.ok(unverified.length, JSON.stringify(rest));
      for (const item of unverified) {
        assert.match(item.error, /single line exceeds/);
        assert.ok(item.range.start.line);
        assert.equal(item.symbol, undefined);
        assert.equal(item.sha256, undefined);
        assert.equal(item.source, undefined);
      }
      assert.ok(
        [...first.items, ...rest.items].some(
          (item) => item.file === f.file && item.symbol,
        ),
      );
      const calls = await call(address, "find-calls", {
        symbol,
        direction: "incoming",
      });
      assert.ok(
        calls.items?.some((x) => x.name === "caller"),
        JSON.stringify(calls),
      );
      const diagnostics = await call(address, "diagnostics", { file: f.file });
      assert.equal(diagnostics.status, "empty", JSON.stringify(diagnostics));
      assert.equal(
        (await call(address, "diagnostics")).coverage,
        "opened-files-only",
      );
      const renamed = await call(address, "rename", {
        symbol,
        newName: "increment",
      });
      assert.equal(renamed.applied, false, JSON.stringify(renamed));
      assert.match(renamed.stream.name, /^\/remote\//);
      const edits = JSON.parse(await stream(renamed.stream));
      assert.equal(edits.format, "aos.text-edits/1");
      assert.equal(edits.coordinates, "one-based-utf16");
      assert.ok(edits.files.some((x) => x.file === f.helper));
      assert.ok(edits.files.every((x) => x.expectedSha256.length === 64));
      assert.equal(await readFile(join(directory, f.file), "utf8"), f.text);
      const actions = await call(address, "code-actions", { symbol });
      assert.ok(
        ["ok", "empty"].includes(actions.status),
        JSON.stringify(actions),
      );
      assert.equal(
        (
          await call(address, "lsp.request", {
            method: "aos/not-a-real-method",
          })
        ).status,
        "unsupported",
      );
      assert.equal(
        (await call(address, "lsp.notify", { method: "textDocument/didClose" }))
          .status,
        "error",
      );
      const raw = await call(address, "lsp.request", {
        method: "textDocument/hover",
        params: {
          textDocument: { uri: `${opened.rootUri}${f.file}` },
          position: { line: 0, character: f.target.column - 1 },
        },
      });
      assert.ok(raw.result.contents, JSON.stringify(raw));
      assert.equal(
        (await call(address, "outline", { file: "../escape" })).status,
        "error",
      );
      // Language-specific syntax, Unicode offsets and useful server behavior.
      if (f.language === "python") {
        const file = "café.py";
        const text =
          'class Example:\n    @staticmethod\n    async def decorated(value: int) -> int:\n        """α🙂"""\n        return value + 1\n';
        await writeFile(join(directory, file), text);
        const nodes = await call(address, "select-node", {
          file,
          line: 5,
          column: 22,
        });
        assert.equal(
          nodes.items.find((x) => x.kind === "BinaryExpression").source,
          "value + 1",
        );
        const preview = await call(address, "replace-function", {
          file,
          line: 3,
          column: 15,
          code: "@staticmethod\n    async def decorated(value: int) -> int:\n        return value + 2",
        });
        assert.equal(preview.validation.passed, true, JSON.stringify(preview));
        assert.match(preview.before, /^@staticmethod/);
        assert.equal(
          (await call(address, "apply-edit", { edit: preview.edit })).applied,
          true,
        );
        assert.match(
          await readFile(join(directory, file), "utf8"),
          / {4}@staticmethod\n {4}async def decorated/,
        );
        const body = await call(address, "replace-function", {
          file,
          line: 3,
          column: 15,
          part: "body",
          code: ":\n        return value + 3",
        });
        assert.equal(body.validation.passed, true, JSON.stringify(body));
        const escapedBody = await call(address, "replace-function", {
          file,
          line: 3,
          column: 15,
          part: "body",
          code: ":\n        return value\noutside = 42",
        });
        assert.equal(
          escapedBody.status,
          "rejected",
          JSON.stringify(escapedBody),
        );
        assert.equal(escapedBody.validation.shapeValid, false);
      } else {
        const file = "café.tsx";
        const text =
          'declare global { namespace JSX { interface IntrinsicElements { div: { children?: unknown }; span: { children?: unknown }; } } }\nexport function View() { return <div>{"α🙂"}</div>; }\nexport interface Greeter { greet(): string; }\nexport class Friendly implements Greeter { greet() { return "hello"; } }\n';
        await writeFile(join(directory, file), text);
        const outline = await call(address, "outline", { file });
        const trait = outline.items.find((x) => x.name === "Greeter");
        const implementations = await call(address, "find-implementations", {
          symbol: trait.symbol,
        });
        assert.ok(
          implementations.items?.length > 0,
          JSON.stringify(implementations),
        );
        const nodes = await call(address, "select-node", {
          file,
          line: 2,
          column: text.split("\n")[1].indexOf("</div>") + 1,
        });
        const node = nodes.items.find((x) => x.kind === "JsxElement");
        assert.equal(node.source, '<div>{"α🙂"}</div>');
        const preview = await call(address, "replace-expression", {
          node: node.node,
          code: '<span>{"β🙂"}</span>',
        });
        assert.equal(preview.validation.passed, true, JSON.stringify(preview));
        assert.equal(
          (await call(address, "apply-edit", { edit: preview.edit })).applied,
          true,
        );
        assert.match(
          await readFile(join(directory, file), "utf8"),
          /<span>\{"β🙂"\}<\/span>/,
        );
        const method = await call(address, "replace-function", {
          file,
          line: 4,
          column: 49,
          part: "body",
          code: '{ return "welcome"; }',
        });
        assert.equal(method.validation.passed, true, JSON.stringify(method));
      }
      if (f.language === "python")
        assert.equal(
          (await call(address, "find-implementations", { symbol })).status,
          "unsupported",
        );

      const selected = await call(address, "select-node", {
        file: f.file,
        ...f.expression,
      });
      const node = selected.items.find((x) => x.kind === f.kind);
      assert.equal(node.source, "value + 1");
      const preview = await call(address, "replace-expression", {
        node: node.node,
        code: "value + 3",
      });
      assert.equal(preview.validation.passed, true, JSON.stringify(preview));
      assert.equal(preview.validation.checker, f.server);
      assert.equal(await readFile(join(directory, f.file), "utf8"), f.text);
      const bad = await call(address, "replace-function", {
        symbol,
        part: "body",
        code: f.bad,
      });
      assert.equal(bad.status, "rejected", JSON.stringify(bad));
      assert.ok(bad.validation.introducedErrorCount > 0);
      const syntax = await call(address, "replace-function", {
        symbol,
        part: "body",
        code: f.syntax,
      });
      assert.equal(syntax.status, "rejected", JSON.stringify(syntax));
      assert.equal(
        (await call(address, "diagnostics", { file: f.file })).status,
        "empty",
        "Preview must restore the original document",
      );
      const applied = await call(address, "apply-edit", { edit: preview.edit });
      assert.equal(applied.applied, true, JSON.stringify(applied));
      assert.match(
        await readFile(join(directory, f.file), "utf8"),
        /value \+ 3/,
      );
      assert.equal(
        (await call(address, "apply-edit", { edit: preview.edit })).status,
        "stale",
      );
      assert.equal(
        (await call(address, "inspect-symbol", { symbol })).status,
        "stale",
      );
      assert.equal(
        (
          await call(address, "replace-expression", {
            node: node.node,
            code: "value + 9",
          })
        ).status,
        "stale",
      );
      const whole = await call(address, "replace-function", {
        file: f.file,
        ...f.target,
        code: f.item,
      });
      assert.equal(whole.validation.passed, true, JSON.stringify(whole));
      assert.equal(
        (await call(address, "apply-edit", { edit: whole.edit })).applied,
        true,
      );
      const concurrent = await call(address, "replace-function", {
        file: f.file,
        ...f.target,
        part: "body",
        code: f.body,
      });
      assert.equal(
        concurrent.validation.passed,
        true,
        JSON.stringify(concurrent),
      );
      const content = `${await readFile(join(directory, f.file), "utf8")}${f.comment}`;
      await writeFile(join(directory, f.file), content);
      assert.equal(
        (await call(address, "apply-edit", { edit: concurrent.edit })).status,
        "stale",
      );
      assert.equal(await readFile(join(directory, f.file), "utf8"), content);
      assert.ok(client.events.some((x) => x.message.type === "state-changed"));
      assert.ok(
        client.events.some(
          (x) => x.message.payload?.phase === "code.completed",
        ),
      );
      assert.ok(
        client.events.some(
          (x) => x.message.payload?.phase === "code.edit-applied",
        ),
      );
      const closed = await call(address, "project.close");
      address = null;
      assert.equal(closed.forced, false);

      // The transparent mode remains the same full protocol on both packages.
      const rawProject = await call(`/js/${f.language}`, "project.open", {
        name: "raw",
        project,
        mode: "raw",
      });
      address = rawProject.address;
      await call(address, "lsp.send", {
        message: {
          jsonrpc: "2.0",
          id: "initialize",
          method: "initialize",
          params: {
            processId: null,
            rootUri: rawProject.rootUri,
            capabilities: {},
          },
        },
      });
      let initialized;
      for (let n = 0; n < 200; n++) {
        const event = client.events.find(
          (x) =>
            x.message.type === "lsp.message" &&
            (x.message.payload.message?.id === "initialize" ||
              x.message.payload.stream),
        );
        if (event) {
          initialized = event.message.payload.stream
            ? JSON.parse(await stream(event.message.payload.stream))
            : event.message.payload.message;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(initialized?.result.capabilities, JSON.stringify(initialized));
      await call(address, "lsp.send", {
        message: { jsonrpc: "2.0", method: "initialized", params: {} },
      });
      assert.equal((await call(address, "project.close")).forced, false);
      address = null;

      client.close();
      await runtime.close();
      await start(false);
      const readonly = await client.call(address, "replace-function", {
        file: f.file,
        ...f.target,
        part: "body",
        code: f.body,
      });
      assert.equal(readonly.validation.passed, true, JSON.stringify(readonly));
      const rejected = await client.call(address, "apply-edit", {
        edit: readonly.edit,
      });
      assert.equal(rejected.status, "error", JSON.stringify(rejected));
      assert.match(rejected.error, /read-only/);
      assert.equal(await readFile(join(directory, f.file), "utf8"), content);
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

test("File-scoped TypeScript search stays usable beside a large workspace symbol set", {
  timeout: 120000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-symbol-scope-"));
  const state = await mkdtemp(join(tmpdir(), "aos-symbol-state-"));
  let runtime, client;
  try {
    await writeFile(join(root, "tsconfig.json"), '{"include":["*.ts"]}');
    await writeFile(
      join(root, "main.ts"),
      "export function wanted() { return 42; }\n",
    );
    await writeFile(
      join(root, "bulk.ts"),
      Array.from(
        { length: 20000 },
        (_, i) => `export const unrelated_symbol_${i} = ${i};`,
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
      name: "scope",
      project: ".",
    });
    const result = await client.call(address, "find-symbol", {
      file: "main.ts",
      query: "",
      includeSource: true,
    });
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.deepEqual(
      result.items.map((x) => x.name),
      ["wanted"],
    );
    assert.equal(result.items[0].file, "main.ts");
    const subsequent = await client.call(address, "inspect-symbol", {
      symbol: result.items[0].symbol,
    });
    assert.equal(subsequent.status, "ok", JSON.stringify(subsequent));
    assert.match(subsequent.documentation, /wanted/);
    await client.call(address, "project.close");
  } finally {
    client?.close();
    if (runtime) await runtime.close();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});

// A generated project in which far more files use one function than a session
// used to open, beside files that no edit can include.
const large = [
  {
    language: "typescript",
    name: "with one configuration",
    main: "main.ts",
    configs: {
      "tsconfig.json": '{"compilerOptions":{"strict":true},"include":["**/*"]}',
    },
  },
  { language: "typescript", name: "without configuration", main: "main.ts" },
  {
    language: "typescript",
    name: "with sibling and broken configurations",
    main: "core/main.ts",
    configs: {
      "core/tsconfig.json": "{}",
      "users/tsconfig.json": "{}",
      "broken/tsconfig.json": '{"extends":"./missing.json","include":',
    },
  },
  { language: "python", name: "", main: "main.py" },
];
for (const { language, name, main, configs = {} } of large)
  test(`${language} edits reach every file of a large project ${name}`.trim(), {
    timeout: 180000,
  }, async (t) => {
    const python = language === "python";
    const suffix = python ? "py" : "ts";
    const dir = await mkdtemp(join(tmpdir(), "aos-large-"));
    const root = join(dir, "root");
    const write = async (file, text) => {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), text);
    };
    const from = main.includes("/") ? "../core/main" : "../main";
    const use = (i) =>
      python
        ? `from main import shared_value\n\nresult_${i} = shared_value(${i})\n`
        : `import { shared_value } from "${from}";\nexport const result_${i} = shared_value(${i});\n`;
    for (const [file, text] of Object.entries(configs)) await write(file, text);
    await write(
      main,
      python
        ? "def shared_value(n: int) -> int:\n    return n\n"
        : "export function shared_value(n: number): number { return n; }\n",
    );
    const users = Array.from(
      { length: 300 },
      (_, i) => `users/user_${i}.${suffix}`,
    );
    for (const [i, file] of users.entries()) await write(file, use(i));
    if (configs["broken/tsconfig.json"]) {
      users.push("broken/user.ts");
      await write("broken/user.ts", use(300));
    }
    for (let i = 0; i < 50; i++)
      await write(`users/other_${i}.${suffix}`, `other_${i} = ${i}\n`);
    const unreadable = [
      `users/huge.${suffix}`,
      `users/latin.${suffix}`,
      `users/windows.${suffix}`,
    ];
    await write(unreadable[0], use(0) + "\n".repeat(1024 * 1024));
    await write(unreadable[1], Buffer.from(`${use(0)}# \xe9\n`, "latin1"));
    await write(unreadable[2], use(0).replaceAll("\n", "\r\n"));
    // An administrator can read every file.
    if (process.getuid() !== 0) {
      unreadable.push(`users/locked.${suffix}`);
      await write(unreadable[3], use(0));
      await chmod(join(root, unreadable[3]), 0);
    }
    const runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      join(dir, "state"),
      "--mode",
      "serve",
    ]);
    const client = await connect(runtime.endpoint);
    t.after(async () => {
      client.close();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    });
    await client.call("/js/_packages", "packages.spawn", {
      name: `@${language}`,
      version: "^1.0.0",
      address: `/js/${language}`,
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
      },
    });
    const { address } = await client.call(`/js/${language}`, "project.open", {
      name: "large",
    });
    const call = async (type, args = {}) => {
      const reply = await client.call(address, type, args);
      return reply.stream && !reply.files
        ? JSON.parse(await client.stream(reply.stream))
        : reply;
    };
    const target = { file: main, line: 1, column: python ? 5 : 17 };
    // The server has only just started. It must not answer from what it has
    // noticed so far.
    const renamed = await call("rename", { ...target, newName: "renamed" });
    assert.equal(renamed.status, "incomplete", JSON.stringify(renamed));
    assert.deepEqual(
      renamed.skipped.map((item) => item.file).sort(),
      [...unreadable].sort(),
    );
    for (const item of renamed.skipped) assert.ok(item.error);
    const edit = JSON.parse(await client.stream(renamed.stream));
    assert.deepEqual(
      edit.files.map((item) => item.file).sort(),
      [main, ...users].sort(),
    );
    assert.deepEqual(edit.skipped, renamed.skipped);
    for (const item of edit.files) {
      const text = await readFile(join(root, item.file), "utf8");
      assert.equal(
        item.expectedSha256,
        createHash("sha256").update(text).digest("hex"),
      );
      const lines = text.split("\n");
      for (const { range, text } of [...item.edits].reverse()) {
        const line = lines[range.start.line - 1];
        lines[range.start.line - 1] =
          line.slice(0, range.start.column - 1) +
          text +
          line.slice(range.end.column - 1);
      }
      assert.doesNotMatch(lines.join("\n"), /shared_value/);
    }
    // The session keeps only its own document open and sees later changes.
    assert.equal((await client.call(address, "get-state")).state.documents, 1);
    if (name === "with one configuration") {
      const found = new Map();
      let page = await call("find-references", { ...target, limit: 100 });
      const first = page;
      for (;;) {
        assert.equal(page.status, "ok", JSON.stringify(page));
        for (const item of page.items) found.set(item.file, item);
        if (!page.nextCursor) break;
        page = await call("find-references", { cursor: page.nextCursor });
      }
      for (const file of users) assert.ok(found.get(file).symbol, file);
      const windows = found.get(unreadable[2]);
      assert.match(windows.error, /LF line endings/);
      assert.equal(windows.symbol, undefined);
      assert.ok(windows.range.start.line);
      assert.ok(first.items.length < found.size);
    }
    await rm(join(root, users[0]));
    await write(users[1], `\n${use(1)}`);
    await write(`users/added.${suffix}`, use(301));
    for (const file of unreadable) await rm(join(root, file), { force: true });
    const again = await call("rename", { ...target, newName: "renamed" });
    assert.equal(again.status, "ok", JSON.stringify(again));
    const changed = JSON.parse(await client.stream(again.stream));
    assert.deepEqual(
      changed.files.map((item) => item.file).sort(),
      [main, ...users.slice(1), `users/added.${suffix}`].sort(),
    );
    assert.equal(
      changed.files.find((item) => item.file === users[1]).edits[0].range.start
        .line,
      2,
    );
    if (!python) {
      await write("users/needs.ts", "export const value = shared_value(1);\n");
      const menu = await call("code-actions", {
        file: "users/needs.ts",
        line: 1,
        column: 22,
      });
      const add = menu.items.find((item) => /^Add import/.test(item.title));
      assert.ok(add, JSON.stringify(menu));
      // The server wraps this fix in a command, which the caller must run.
      const fix = await call("code-actions", { action: add.action });
      assert.equal(fix.status, "unsupported", JSON.stringify(fix));
      assert.ok(
        fix.command.arguments[0].action.changes[0].textChanges[0].newText.includes(
          `from "${from}"`,
        ),
      );
    }
    const actions = await call("code-actions", target);
    assert.ok(
      ["ok", "empty"].includes(actions.status),
      JSON.stringify(actions),
    );
  });
