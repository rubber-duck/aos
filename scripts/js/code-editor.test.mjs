import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { connect, host } from "./semantic-transport.mjs";

const main = `import { add } from "./add";

export function total(values: number[]): number {
  let sum = 0;
  for (const value of values) sum = add(sum, value);
  return sum;
}
`;
const add = `export function add(a: number, b: number): number {
  return a + b;
}
`;

/** Read the state as every reader does: from a cursor, until nothing is left. */
function follower(call, address) {
  const entries = {};
  let cursor,
    pieces = "";
  return {
    entries,
    async read() {
      for (;;) {
        const page = await call(address, "editor.read", {
          op: "state",
          ...(cursor && { after: cursor }),
        });
        assert.equal(page.status, "ok", page.error);
        if (page.reset)
          for (const key of Object.keys(entries)) delete entries[key];
        // An entry that is larger than a message comes in several.
        const { piece } = page;
        if (piece) {
          if (piece.at === 0) pieces = "";
          assert.equal(piece.at, pieces.length);
          pieces += piece.text;
          if (piece.end) page.entries[piece.key] = JSON.parse(pieces);
        }
        for (const [key, value] of Object.entries(page.entries))
          if (value === null) delete entries[key];
          else entries[key] = value;
        cursor = page.cursor;
        if (!page.more) return entries;
      }
    },
    /** Every change is announced by the state of the actor. This waits for one
     * that fits, however many come before it. */
    async until(fits, what) {
      const end = Date.now() + 60000;
      for (;;) {
        if (fits(await this.read())) return entries;
        assert.ok(
          Date.now() < end,
          `${what}: ${JSON.stringify(entries, null, 1)}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    keys: (prefix) =>
      Object.keys(entries).filter((key) => key.startsWith(prefix)),
  };
}

test("a user and an agent review and edit the same code", {
  timeout: 240000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aos-code-editor-"));
  const state = await mkdtemp(join(tmpdir(), "aos-code-editor-state-"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/main.ts"), main);
  await writeFile(join(root, "src/add.ts"), add);
  await writeFile(join(root, "readme.md"), "# Example\r\n\r\nText\r\n");
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true },
      include: ["src"],
    }),
  );
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "First");
  await writeFile(join(root, "src/new.ts"), "export const fresh = 1;\n");

  let runtime, agent, user;
  const editor = "/js/editor";
  const start = async () => {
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
    agent = await connect(runtime.endpoint);
    user = await connect(runtime.endpoint, { peer: "-user" });
    await agent.call("/js/_packages", "packages.spawn", {
      name: "@aos/code-editor",
      version: "^1.0.0",
      export: "./session",
      address: editor,
      options: {
        name: "Example",
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
        state: "/js/filesystem/_state",
        screen: "/tester-user/driver",
      },
    });
  };
  const ask = async (type, payload, status = "ok") => {
    const reply = await agent.call(editor, type, payload);
    assert.equal(reply.status, status, JSON.stringify(reply));
    return reply;
  };
  const act = async (payload, status = "ok") => {
    const reply = await user.call(editor, "editor.act", payload);
    assert.equal(reply.status, status, JSON.stringify(reply));
    return reply;
  };
  try {
    await start();
    let seen = follower(user.call, editor);
    await seen.until(
      (e) => e.project?.git && e.project.language.state === "ready",
      "the project",
    );

    await t.test("shows the project and what git knows of it", async () => {
      const { project } = seen.entries;
      assert.equal(project.branch, "main");
      assert.equal(project.base.ref, "HEAD");
      assert.deepEqual(seen.entries["change/src/new.ts"], {
        status: "untracked",
        added: 1,
        removed: 0,
      });
      const top = await ask("editor.read", { op: "tree" });
      assert.deepEqual(
        top.items.map(({ name, kind }) => [name, kind]),
        [
          ["src", "directory"],
          ["readme.md", "file"],
          ["tsconfig.json", "file"],
        ],
      );
      assert.equal(top.items[0].changed, 1);
      const src = await ask("editor.read", { op: "tree", directory: "src" });
      assert.deepEqual(
        src.items.map((i) => i.name),
        ["add.ts", "main.ts", "new.ts"],
      );
      const found = await ask("editor.read", { op: "files", query: "main" });
      assert.deepEqual(found.items, ["src/main.ts"]);
      const hits = await ask("editor.read", { op: "search", query: "add\\(" });
      assert.deepEqual(
        hits.items.map((h) => [h.file, h.line]),
        [
          ["src/add.ts", 1],
          ["src/main.ts", 5],
        ],
      );
    });

    await t.test("checks text that nobody has saved", async () => {
      await act({ op: "open", file: "src/main.ts" });
      const { text, version } = await user.call(editor, "editor.read", {
        op: "text",
        file: "src/main.ts",
      });
      assert.equal(text, main);
      const start = text.indexOf("let sum = 0");
      await act({
        op: "edit",
        file: "src/main.ts",
        version,
        edits: [{ start: start + 10, end: start + 11, text: '"none"' }],
      });
      await seen.until(
        (e) => e["file/src/main.ts"]?.problems.errors > 0,
        "the error",
      );
      const { items } = await ask("editor.read", {
        op: "problems",
        file: "src/main.ts",
      });
      assert.match(items[0].message, /not assignable/);
      assert.equal(await readFile(join(root, "src/main.ts"), "utf8"), main);
      const undone = await act({ op: "undo", file: "src/main.ts" });
      assert.equal(undone.version, version + 2);
      await seen.until((e) => {
        const file = e["file/src/main.ts"];
        return (
          file.problems.state === "checked" &&
          file.problems.errors === 0 &&
          !file.unsaved
        );
      }, "no error");
    });

    await t.test("goes to definitions, back and forward", async () => {
      const { items } = await ask("editor.read", {
        op: "definition",
        file: "src/main.ts",
        line: 5,
        column: 37,
      });
      assert.equal(items[0].file, "src/add.ts");
      assert.deepEqual(items[0].range.start, { line: 1, column: 17 });
      await act({
        op: "view",
        file: "src/main.ts",
        anchor: { line: 5, column: 37 },
        head: { line: 5, column: 40 },
        from: 1,
        to: 8,
      });
      await act({ op: "open", file: "src/add.ts", range: items[0].range });
      await seen.read();
      assert.equal(seen.entries.user.file, "src/add.ts");
      assert.equal(seen.entries.project.back, 1);
      assert.equal((await act({ op: "back" })).moved, true);
      await seen.read();
      assert.equal(seen.entries.user.file, "src/main.ts");
      assert.deepEqual(seen.entries.user.head, { line: 5, column: 40 });
      assert.equal((await act({ op: "forward" })).moved, true);
      const references = await ask("editor.read", {
        op: "references",
        file: "src/add.ts",
        line: 1,
        column: 17,
      });
      assert.deepEqual(
        new Set(references.items.map((i) => i.file)),
        new Set(["src/add.ts", "src/main.ts"]),
      );
      const outline = await ask("editor.read", {
        op: "outline",
        file: "src/main.ts",
      });
      assert.equal(outline.items[0].name, "total");
      const inspected = await ask("editor.read", {
        op: "inspect",
        file: "src/main.ts",
        line: 5,
        column: 37,
      });
      assert.match(inspected.documentation, /add\(a: number/);
      const symbols = await ask("editor.read", {
        op: "symbols",
        query: "total",
      });
      assert.equal(symbols.items[0].file, "src/main.ts");
    });

    await t.test(
      "an agent points at code, and its marks stay with it",
      async () => {
        const { marks } = await ask("editor.review", {
          op: "mark",
          areas: [{ file: "src/main.ts", from: 4, to: 6, note: "The loop" }],
        });
        await ask("editor.review", {
          op: "show",
          file: "src/main.ts",
          from: 4,
          to: 6,
          note: "Look here",
        });
        await seen.read();
        assert.equal(seen.entries.show.note, "Look here");
        assert.deepEqual(seen.entries[`mark/${marks[0]}`].range, {
          start: { line: 4, column: 3 },
          end: { line: 6, column: 14 },
        });
        const [presence] = seen.keys("agent/");
        assert.equal(seen.entries[presence].doing, "showing");
        const { version } = seen.entries["file/src/main.ts"];
        await act({
          op: "edit",
          file: "src/main.ts",
          version,
          edits: [{ start: 0, end: 0, text: "// One\n" }],
        });
        await seen.read();
        assert.equal(seen.entries[`mark/${marks[0]}`].range.start.line, 5);
        await act({ op: "undo", file: "src/main.ts" });
      },
    );

    await t.test("comments reach the agent that follows them", async () => {
      await ask("editor.read", {
        op: "follow",
        topics: ["comments", "decisions"],
      });
      const told = agent.waitForEvent(
        (e) => e.message?.type === "editor.event",
        { timeoutMs: 20000 },
      );
      const { comment } = await act({
        op: "comment",
        file: "src/main.ts",
        text: "Is this slow?",
        range: { start: { line: 5, column: 3 }, end: { line: 5, column: 20 } },
      });
      const { message } = await told;
      assert.match(
        message.payload.text,
        /src\/main\.ts:5 .*\n> for \(const value.*\n\nIs this slow\?/,
      );
      await ask("editor.review", { op: "reply", comment, text: "No" });
      await ask("editor.review", { op: "resolve", comment });
      await seen.read();
      assert.equal(seen.entries[`comment/${comment}`].resolved, true);
      assert.equal(seen.keys("comment/").length, 2);
    });

    await t.test(
      "a proposal is checked, shown as a difference and accepted",
      async () => {
        await ask(
          "editor.review",
          {
            op: "propose",
            title: "None",
            files: [
              {
                file: "src/main.ts",
                changes: [{ old: "not there", text: "" }],
              },
            ],
          },
          "stale",
        );
        const { proposal } = await ask("editor.review", {
          op: "propose",
          title: "Use reduce",
          files: [
            {
              file: "src/main.ts",
              changes: [
                {
                  old: "  let sum = 0;\n  for (const value of values) sum = add(sum, value);\n  return sum;",
                  text: "  return values.reduce(add, 0);",
                },
              ],
            },
            { file: "src/add.ts", changes: [{ old: "a + b", text: "b + a" }] },
          ],
        });
        await seen.until(
          (e) => e[`proposal/${proposal}`]?.checks.state === "checked",
          "the check",
        );
        assert.equal(seen.entries[`proposal/${proposal}`].checks.errors, 0);
        const diff = await user.call(editor, "editor.read", {
          op: "diff",
          proposal,
          file: "src/main.ts",
        });
        assert.deepEqual([diff.added, diff.removed], [1, 3]);
        const told = agent.waitForEvent(
          (e) =>
            e.message?.type === "editor.event" &&
            e.message.payload.topic === "decisions",
          { timeoutMs: 20000 },
        );
        await act({ op: "accept", proposal });
        assert.match(
          (await told).message.payload.text,
          /accepted your proposal/,
        );
        await seen.read();
        const { items } = await ask("editor.read", { op: "history" });
        assert.equal(items[0].what, "accepted");
        assert.match(JSON.stringify(items[0]), /Use reduce/);
        assert.equal(seen.entries["file/src/main.ts"].unsaved, true);
        assert.equal(await readFile(join(root, "src/main.ts"), "utf8"), main);
        await act({ op: "save", file: "src/main.ts" });
        await act({ op: "save", file: "src/add.ts" });
        assert.match(
          await readFile(join(root, "src/main.ts"), "utf8"),
          /reduce/,
        );
        await seen.until(
          (e) => e["change/src/main.ts"]?.status === "modified",
          "the change",
        );
        const change = await ask("editor.read", {
          op: "diff",
          file: "src/main.ts",
        });
        assert.deepEqual([change.added, change.removed], [1, 3]);
        const bad = await ask("editor.review", {
          op: "propose",
          title: "Wrong",
          files: [
            { file: "src/add.ts", changes: [{ old: "b + a", text: '"x"' }] },
          ],
        });
        await seen.until(
          (e) => e[`proposal/${bad.proposal}`]?.checks.state === "checked",
          "the second check",
        );
        assert.equal(seen.entries[`proposal/${bad.proposal}`].checks.errors, 1);
        await ask("editor.review", { op: "withdraw", proposal: bad.proposal });
      },
    );

    await t.test("both edit one text, and nobody loses anything", async () => {
      const { version, text } = await ask("editor.read", {
        op: "text",
        file: "src/add.ts",
      });
      await ask("editor.write", {
        op: "edit",
        file: "src/add.ts",
        version,
        changes: [{ from: 1, to: 0, text: "// Adds" }],
      });
      // The user typed before they saw it.
      await act({
        op: "edit",
        file: "src/add.ts",
        version,
        edits: [{ start: text.length, end: text.length, text: "// End\n" }],
      });
      const both = await ask("editor.read", { op: "text", file: "src/add.ts" });
      assert.equal(both.text, `// Adds\n${text}// End\n`);
      const { rounds } = await ask("editor.read", {
        op: "edits",
        file: "src/add.ts",
        after: version,
      });
      assert.deepEqual(
        rounds.map((r) => r.by.kind),
        ["agent", "user"],
      );
      await ask(
        "editor.write",
        {
          op: "edit",
          file: "src/add.ts",
          version,
          changes: [{ from: 1, to: 1, text: "x" }],
        },
        "stale",
      );
      await ask("editor.write", { op: "undo", file: "src/add.ts" });
      assert.equal(
        (await ask("editor.read", { op: "text", file: "src/add.ts" })).text,
        `${text}// End\n`,
      );
      await act({ op: "undo", file: "src/add.ts" });
    });

    await t.test("an edit without an answer is made once", async () => {
      const file = "src/add.ts";
      const { version, text } = await ask("editor.read", { op: "text", file });
      const edit = {
        op: "edit",
        file,
        version,
        screen: "one",
        round: 1,
        edits: [{ start: 0, end: 0, text: "// Once\n" }],
      };
      const first = await act(edit);
      assert.equal((await act(edit)).version, first.version);
      const now = await ask("editor.read", { op: "text", file });
      assert.equal(now.text, `// Once\n${text}`);
      await act({ op: "undo", file });
    });

    await t.test("another program's change is not overwritten", async () => {
      await act({ op: "open", file: "src/new.ts" });
      await seen.read();
      const { version } = seen.entries["file/src/new.ts"];
      await act({
        op: "edit",
        file: "src/new.ts",
        version,
        edits: [{ start: 0, end: 0, text: "// Mine\n" }],
      });
      await writeFile(join(root, "src/new.ts"), "export const fresh = 2;\n");
      await act({ op: "save", file: "src/new.ts" }, "conflict");
      await seen.read();
      assert.equal(seen.entries["file/src/new.ts"].conflict, true);
      await act({ op: "discard", file: "src/new.ts" });
      assert.equal(
        (await ask("editor.read", { op: "text", file: "src/new.ts" })).text,
        "export const fresh = 2;\n",
      );
      await writeFile(join(root, "src/new.ts"), "export const fresh = 3;\n");
      await ask("editor.read", { op: "refresh" });
      assert.equal(
        (await ask("editor.read", { op: "text", file: "src/new.ts" })).text,
        "export const fresh = 3;\n",
      );
    });

    await t.test("line endings of Windows survive an edit", async () => {
      const { text, version } = await ask("editor.read", {
        op: "text",
        file: "readme.md",
      });
      assert.equal(text, "# Example\n\nText\n");
      await ask("editor.write", {
        op: "edit",
        file: "readme.md",
        version,
        changes: [{ old: "Text", text: "More\ntext" }],
      });
      await ask("editor.write", { op: "save", file: "readme.md" });
      assert.equal(
        await readFile(join(root, "readme.md"), "utf8"),
        "# Example\r\n\r\nMore\r\ntext\r\n",
      );
    });

    await t.test("only reading a text is no news", async () => {
      const { cursor } = await ask("editor.read", { op: "state" });
      const { text } = await ask("editor.read", {
        op: "text",
        file: "tsconfig.json",
      });
      assert.match(text, /strict/);
      const news = await ask("editor.read", { op: "state", after: cursor });
      assert.ok(!("file/tsconfig.json" in news.entries));
      // Who opens it hears how far its news has to be to count.
      const opened = await act({ op: "open", file: "tsconfig.json" });
      const [run, at] = opened.cursor.split("/");
      const [same, before] = cursor.split("/");
      assert.equal(run, same);
      assert.ok(Number(at) > Number(before));
      await act({ op: "close", file: "tsconfig.json" });
      await act({ op: "open", file: "src/main.ts" });
    });

    await t.test("says why a file does not open", async () => {
      await writeFile(
        join(root, "picture.png"),
        Buffer.from([137, 80, 0, 255]),
      );
      await writeFile(join(root, "large.txt"), "x".repeat(2 ** 21 + 1));
      for (const [file, why] of [
        ["picture.png", /not a text file/],
        ["large.txt", /too large/],
      ])
        assert.match(
          (await ask("editor.read", { op: "text", file }, "error")).error,
          why,
        );
      await rm(join(root, "picture.png"));
      await rm(join(root, "large.txt"));
    });

    await t.test("compares with another revision", async () => {
      git("add", ".");
      git("commit", "-qm", "Second");
      const { changes } = await ask("editor.review", {
        op: "compare",
        ref: "HEAD~1",
      });
      assert.equal(changes, 4);
      await ask("editor.review", { op: "compare", ref: "nothing" }, "missing");
      const { items } = await ask("editor.read", { op: "history" });
      assert.ok(items.some((h) => h.what === "saved" && h.by.kind === "agent"));
    });

    await t.test("unsaved text and comments outlive the host", async () => {
      const { version } = await act({ op: "open", file: "src/add.ts" });
      await act({
        op: "edit",
        file: "src/add.ts",
        version,
        edits: [{ start: 0, end: 0, text: "// Later\n" }],
      });
      const { comment } = await act({
        op: "comment",
        file: "src/add.ts",
        text: "Keep",
        range: { start: { line: 2, column: 1 }, end: { line: 2, column: 10 } },
      });
      user.close();
      agent.close();
      await runtime.close();
      await start();
      seen = follower(user.call, editor);
      await seen.until((e) => e["file/src/add.ts"], "the draft");
      assert.equal(seen.entries["file/src/add.ts"].unsaved, true);
      assert.equal(seen.entries[`comment/${comment}`].range.start.line, 2);
      assert.equal(
        await readFile(join(root, "src/add.ts"), "utf8").then((s) =>
          s.startsWith("// Later"),
        ),
        false,
      );
    });
  } finally {
    user?.close?.();
    agent?.close?.();
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});

test("a folder without git has files, text, search and errors", {
  timeout: 120000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aos-code-plain-"));
  const state = await mkdtemp(join(tmpdir(), "aos-code-plain-state-"));
  let runtime, agent;
  t.after(async () => {
    agent?.close();
    await runtime?.close();
    for (const folder of [root, state])
      await rm(folder, { recursive: true, force: true });
  });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/main.ts"), main);
  await writeFile(join(root, "notes.md"), "# Notes\n");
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
  agent = await connect(runtime.endpoint);
  const editor = "/js/editor";
  await agent.call("/js/_packages", "packages.spawn", {
    name: "@aos/code-editor",
    version: "^1.0.0",
    export: "./session",
    address: editor,
    options: {
      processService: "/js/os/process",
      filesystem: "/js/filesystem",
    },
  });
  const ask = async (type, payload) => {
    const reply = await agent.call(editor, type, payload);
    assert.equal(reply.status, "ok", JSON.stringify(reply));
    return reply;
  };
  const seen = follower(agent.call, editor);
  await seen.until(
    (e) => e.project?.git === false && e.project.language.state === "ready",
    "the project",
  );
  assert.deepEqual(seen.keys("change/"), []);
  const { items } = await ask("editor.read", { op: "files" });
  assert.deepEqual(items, ["src/main.ts", "notes.md"]);
  const { items: found } = await ask("editor.read", {
    op: "search",
    query: "total",
  });
  assert.equal(found[0].file, "src/main.ts");
  const { items: problems } = await ask("editor.read", {
    op: "problems",
    file: "src/main.ts",
  });
  assert.match(problems[0].message, /Cannot find module/);
});

test("no text is lost, doubled or put in the wrong place", {
  timeout: 240000,
}, async (t) => {
  // The project is a part of a repository, and the rest is not for the editor.
  const repository = await mkdtemp(join(tmpdir(), "aos-code-safe-"));
  const state = await mkdtemp(join(tmpdir(), "aos-code-safe-state-"));
  const root = join(repository, "project");
  const at = (file) => join(root, file);
  const disk = (file) => readFile(at(file), "utf8");
  const lines = (count) =>
    Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("");
  await mkdir(root);
  await mkdir(join(repository, "secret"));
  await writeFile(join(repository, "secret/key.txt"), "token = 1\n");
  for (const file of ["a", "b", "c", "d", "e"])
    await writeFile(at(`${file}.txt`), lines(9));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
      { cwd: repository },
    );
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "First");
  const editor = "/js/editor";
  let runtime, agent, user;
  const start = async () => {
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
    agent = await connect(runtime.endpoint);
    user = await connect(runtime.endpoint, { peer: "-user" });
    await agent.call("/js/_packages", "packages.spawn", {
      name: "@aos/code-editor",
      version: "^1.0.0",
      export: "./session",
      address: editor,
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
        state: "/js/filesystem/_state",
        screen: "/tester-user/driver",
        typescript: false,
      },
    });
  };
  const stop = async () => {
    user?.close();
    agent?.close();
    await runtime?.close();
  };
  t.after(async () => {
    await stop();
    for (const folder of [repository, state])
      await rm(folder, { recursive: true, force: true });
  });
  const ask = async (type, payload, status = "ok") => {
    const reply = await agent.call(editor, type, payload);
    assert.equal(reply.status, status, JSON.stringify(reply).slice(0, 2000));
    return reply;
  };
  const act = async (payload, status = "ok") => {
    const reply = await user.call(editor, "editor.act", payload);
    assert.equal(reply.status, status, JSON.stringify(reply).slice(0, 2000));
    return reply;
  };
  const read = (file) => ask("editor.read", { op: "text", file });
  const insert = async (file, start, text, more = {}) => {
    const { version } = await act({ op: "open", file });
    const edits = [{ start, end: start, text }];
    return act({ op: "edit", file, version, edits, ...more });
  };
  await start();
  let seen = follower(user.call, editor);
  await seen.until((e) => e.project?.git, "the project");

  await t.test("a version names one text only", async () => {
    const change = (version) => ({
      op: "edit",
      file: "a.txt",
      version,
      changes: [{ from: 3, to: 3, text: "three" }],
    });
    const { version } = await read("a.txt");
    await writeFile(at("a.txt"), `new\nnewer\n${lines(9)}`);
    await ask("editor.write", change(version), "stale");
    await writeFile(at("a.txt"), lines(9));
    // Reading changes nothing, so what was read is still good.
    const again = await read("a.txt");
    await read("a.txt");
    await ask("editor.write", change(again.version));
    assert.match((await read("a.txt")).text, /^line 1\nline 2\nthree\n/);
    await ask("editor.write", { op: "discard", file: "a.txt" });
  });

  await t.test("requests for one file at the same time", async () => {
    for (let n = 0; n < 10; n++) {
      const reading = ask("editor.read", { op: "text", file: "b.txt" });
      const edit = ask("editor.write", {
        op: "edit",
        file: "b.txt",
        changes: [{ old: "line 5", text: `line 5 ${n}` }],
      });
      await Promise.all([reading, edit]);
      assert.match((await read("b.txt")).text, new RegExp(`line 5 ${n}\n`));
      await ask("editor.write", { op: "undo", file: "b.txt" });
    }
    const create = (text) =>
      agent.call(editor, "editor.write", { op: "create", file: "new", text });
    const made = await Promise.all([create("one"), create("two")]);
    assert.deepEqual(made.map((r) => r.status).sort(), ["ok", "refused"]);
    assert.equal((await read("new")).text, made[0].error ? "two" : "one");
    await ask("editor.write", { op: "discard", file: "new" });
  });

  await t.test("a comment stays with its code", async () => {
    const { comment } = await ask("editor.review", {
      op: "comment",
      file: "c.txt",
      from: 5,
      text: "This one",
    });
    const place = async () => {
      const { range, lost } = (await seen.read())[`comment/${comment}`];
      return lost ? "lost" : range.start.line;
    };
    const { version, text } = await act({ op: "open", file: "c.txt" }).then(
      () => read("c.txt"),
    );
    // Another program changes something before and behind it at once.
    const other = `top\n${text.replace("line 9", "last")}`;
    await writeFile(at("c.txt"), other);
    await ask("editor.read", { op: "refresh" });
    assert.equal(await place(), 6);
    const now = await read("c.txt");
    assert.ok(now.version > version);
    const start = other.indexOf("line 4"),
      end = other.indexOf("line 7");
    const cut = { op: "edit", file: "c.txt", version: now.version };
    await act({ ...cut, edits: [{ start, end, text: "" }] });
    assert.equal(await place(), "lost");
    await act({ op: "undo", file: "c.txt" });
    assert.equal(await place(), 6);
  });

  await t.test("a conflict shows the other text before one wins", async () => {
    await insert("d.txt", 0, "mine\n");
    await writeFile(at("d.txt"), `${lines(9)}theirs\n`);
    await act({ op: "save", file: "d.txt" }, "conflict");
    const diff = await ask("editor.read", {
      op: "diff",
      file: "d.txt",
      against: "disk",
    });
    assert.deepEqual(
      diff.rows.filter((r) => r.kind !== "same").map((r) => [r.kind, r.text]),
      [
        ["added", "mine"],
        ["gap", "3 lines"],
        ["removed", "theirs"],
      ],
    );
    // What came after that is not what the user decided about.
    await writeFile(at("d.txt"), "nobody has seen this\n");
    await act({ op: "keep", file: "d.txt" }, "conflict");
    assert.equal(await disk("d.txt"), "nobody has seen this\n");
    const { disk: hash } = (await seen.read())["file/d.txt"];
    await act({ op: "keep", file: "d.txt", disk: hash });
    assert.equal(await disk("d.txt"), `mine\n${lines(9)}`);
    // The same for a file that was gone, and is there again.
    await insert("d.txt", 0, "more\n");
    await rm(at("d.txt"));
    await act({ op: "save", file: "d.txt" }, "conflict");
    assert.equal((await seen.read())["file/d.txt"].disk, null);
    await writeFile(at("d.txt"), "it is back\n");
    await ask("editor.read", { op: "refresh" });
    await act({ op: "keep", file: "d.txt", disk: null }, "conflict");
    assert.equal(await disk("d.txt"), "it is back\n");
    await rm(at("d.txt"));
    await ask("editor.read", { op: "refresh" });
    await act({ op: "keep", file: "d.txt", disk: null });
    assert.equal(await disk("d.txt"), `more\nmine\n${lines(9)}`);
  });

  await t.test("an agent cannot throw away what the user wrote", async () => {
    await insert("d.txt", 0, "more\n");
    await ask("editor.write", { op: "discard", file: "d.txt" }, "refused");
    assert.match((await read("d.txt")).text, /^more\n/);
    await act({ op: "discard", file: "d.txt" });
  });

  await t.test("what is larger than a message arrives", async () => {
    await writeFile(at("long.txt"), lines(900));
    const { proposal } = await ask("editor.review", {
      op: "propose",
      title: "Many",
      files: [
        {
          file: "long.txt",
          version: (await read("long.txt")).version,
          changes: Array.from({ length: 800 }, (_, i) => ({
            from: i + 1,
            to: i + 1,
            text: `x${i}`,
          })),
        },
      ],
    });
    const entry = (await seen.read())[`proposal/${proposal}`];
    assert.equal(entry.files[0].changes.length, 800);
    // A reader that begins now gets it too, with everything behind it.
    const fresh = follower(agent.call, editor);
    assert.deepEqual(await fresh.read(), await seen.read());
    await act({ op: "accept", proposal });
    assert.match((await read("long.txt")).text, /^x0\nx1\n/);
    await act({ op: "discard", file: "long.txt" });

    const smile = "\u{1F600}".repeat(30000);
    await writeFile(at("wide.txt"), `a${smile}\n`);
    let text = "",
      next = 0;
    while (next !== undefined) {
      const page = await ask("editor.read", {
        op: "text",
        file: "wide.txt",
        at: next,
      });
      text += page.text;
      next = page.next;
    }
    assert.equal(text, `a${smile}\n`);
    const { rows } = await ask("editor.read", { op: "diff", file: "wide.txt" });
    assert.match(rows[0].text, /^a\u{1F600}+…$/u);
    await rm(at("wide.txt"));
    await rm(at("long.txt"));
  });

  await t.test("only the project, and nothing that git would run", async () => {
    for (const directory of ["..", "../secret", ":(top)secret", ":/"])
      await ask(
        "editor.read",
        { op: "search", query: "token", directory },
        "refused",
      );
    git("init", "-q", "project/inner");
    for (const file of ["inner/.git/config", "inner/.GIT/config"]) {
      await ask("editor.read", { op: "text", file }, "refused");
      const create = { op: "create", file: `${file}2`, text: "" };
      await ask("editor.write", create, "refused");
    }
    await ask("editor.review", { op: "compare", ref: "^HEAD" }, "missing");
  });

  await t.test("a stop in the middle of the work", async () => {
    const at_d = (await read("d.txt")).text.length;
    // A text that is too large to save is kept like any other.
    await writeFile(at("huge.txt"), "x".repeat(2 ** 21 - 100));
    await insert("huge.txt", 0, "y".repeat(200));
    assert.match(
      (await act({ op: "save", file: "huge.txt" }, "error")).error,
      /too large to save/,
    );
    const round = { screen: "one", round: 7 };
    const written = await insert("d.txt", at_d, "unsaved\n", round);
    await insert("a.txt", 0, "unsaved\n");
    const propose = async (file, line) => {
      const { version } = await read(file);
      const { proposal } = await ask("editor.review", {
        op: "propose",
        title: file,
        files: [
          { file, version, changes: [{ from: line, to: line, text: "new" }] },
        ],
      });
      return proposal;
    };
    const found = await propose("b.txt", 5),
      gone = await propose("e.txt", 5);
    await stop();
    await writeFile(at("a.txt"), `${lines(9)}pulled\n`);
    await writeFile(at("b.txt"), `header\n${lines(9)}`);
    await rm(at("e.txt"));
    await start();
    seen = follower(user.call, editor);
    await seen.until((e) => e.project?.git && e["file/a.txt"], "the texts");

    // The text on the disk is newer than what the unsaved one goes on from.
    assert.equal(seen.entries["file/a.txt"].conflict, true);
    await ask("editor.read", { op: "refresh" });
    await act({ op: "save", file: "a.txt" }, "conflict");
    assert.equal(await disk("a.txt"), `${lines(9)}pulled\n`);

    // A screen that got no answer asks again, and this counts once.
    const before = (await read("d.txt")).text;
    const again = await act({
      op: "edit",
      file: "d.txt",
      version: written.version - 1,
      edits: [{ start: at_d, end: at_d, text: "unsaved\n" }],
      ...round,
    });
    assert.equal(again.reset, true);
    assert.equal((await read("d.txt")).text, before);
    assert.equal(before.match(/unsaved/g).length, 1);
    // What was not there before the stop is refused, and not put anywhere.
    await act(
      {
        op: "edit",
        file: "d.txt",
        version: written.version,
        screen: "one",
        round: 8,
        edits: [{ start: 0, end: 0, text: "x" }],
      },
      "stale",
    );

    assert.equal(seen.entries["file/huge.txt"].unsaved, true);
    assert.equal(seen.entries["file/huge.txt"].length, 2 ** 21 + 100);

    await act({ op: "accept", proposal: found });
    assert.equal(
      (await read("b.txt")).text,
      `header\n${lines(9).replace("line 5", "new")}`,
    );
    assert.equal(seen.entries[`proposal/${gone}`].state, "outdated");
  });
});

/** Parts of the window as a module that runs here. */
async function bundled(folder, contents) {
  const outfile = join(folder, "window.mjs");
  await build({
    stdin: { contents, resolveDir: process.cwd() },
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    alias: {
      "@aos": "./packages/aos/index.ts",
      "@aos/code-editor": "./packages/code-editor/index.ts",
      "@aos/semantic-vocabulary": "./packages/semantic-vocabulary/index.ts",
      "@ipp/letters": "./packages/ipp/letters.ts",
    },
    logLevel: "error",
  });
  return import(pathToFileURL(outfile));
}

test("blocks fold in every language and stay with their code", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "aos-code-folds-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { Buffer, Folds, Wrap, press, whole } = await bundled(
    folder,
    `export { Buffer } from "./apps/ipp/editor/buffer.ts";
     export { press } from "./apps/ipp/editor/typing.ts";
     export { whole } from "./apps/ipp/editor/viewport.ts";
     export { Wrap } from "./apps/ipp/editor/wrap.ts";
     export { Folds } from "@aos/code-editor";`,
  );
  const blocks = (file, text) =>
    [...new Buffer(file, text, 1).blocks.values()]
      .sort((a, b) => a.from - b.from)
      .map(({ from, to, kind }) => `${from}-${to} ${kind}`);
  assert.deepEqual(
    blocks(
      "a.ts",
      `import { a } from "./a";
import {
  b,
} from "./b";

/**
 * Adds.
 */
export function add(
  one: number,
): number {
  if (one) {
    return 1;
  } else {
    return \`
no indent
\`;
  }
}
// One
// two
foo(\`
  text
\`, () => {
  body();
});
`,
    ),
    [
      "1-4 imports",
      "2-4 code",
      "6-8 comment",
      // A function folds with its parameters, or only from its last one on.
      "9-19 code",
      "11-19 code",
      "12-13 code",
      "14-18 code",
      "15-17 text",
      "20-21 comment",
      "22-26 text",
      "24-26 code",
    ],
  );
  assert.deepEqual(
    blocks(
      "a.py",
      'def f(\n    a,\n):\n    x = """\nzero\n"""\n    return x\n\n\ny = 1\n',
    ),
    ["1-7 code", "3-7 code", "4-6 text"],
  );
  assert.deepEqual(
    blocks("a.md", "# A\n\ntext\n\n## B\n\n```ts\na\n```\n\n# C\n\nend\n"),
    ["1-9 section", "5-9 section", "7-9 text", "11-13 section"],
  );
  assert.deepEqual(blocks("a.json", '{\n  "a": [\n    1\n  ]\n}\n'), [
    "1-5 code",
    "2-4 code",
  ]);
  // A pair of brackets is a block whatever the indentation says, and nothing
  // goes on past the end of what it is in.
  for (const [file, text, ...found] of [
    ["a.ts", "if (a) {\nb();\n\n} else {\nc('}');\n}\n", "1-2", "4-6"],
    ["a.ts", "for (const a of b\n  .c()) {\n  d();\n}\n", "1-4", "2-4"],
    ["a.cpp", "namespace a {\nclass B {\n  int c;\n};\n}\n", "1-5", "2-4"],
    [
      "a.go",
      "func f() {\n\tswitch a {\n\tcase 1:\n\t\tb()\n\tcase 2:\n\t\tc()\n\t}\n}\n",
      ...["1-8", "2-7", "3-4", "5-6"],
    ],
    ["a.c", "int f() {\n  a();\nend:\n  b();\n}\n", "1-5"],
    // What only goes on further in is no block where brackets make them.
    [
      "a.tsx",
      "const a =\n  b &&\n  c(\n    <p>\n      d\n    </p>,\n  );\n",
      ...["3-7", "4-6"],
    ],
    ["a.py", "if a:\n  b(\n    c)\n", "1-3", "2-3"],
    // With a bracket missing, only the pairs that the indentation confirms.
    ["a.c", "int f() {\n  a(;\nend:\n  b();\n}\n", "1-5"],
    ["a.ts", "a({\n  b(\n  }\nc {\n", "1-3"],
  ])
    assert.deepEqual(
      blocks(file, text),
      found.map((lines) => `${lines} code`),
      text,
    );

  // Whatever happens to a text: the lines, their colors and what is folded are
  // the same as in a text that was only just opened, and the caret is in view.
  let seed = 7;
  const random = (n) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const pieces = [
    "{\n",
    "}\n",
    "  a\n",
    "    b;\n",
    "\n",
    "`",
    "/*",
    "*/",
    "x",
    "// c\n",
    "import a\n",
    "(\n",
    ") {\n",
  ];
  const keys = [
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Backspace",
    "Delete",
    "Enter",
    "Tab",
    "End",
    "PageDown",
  ];
  for (let round = 0; round < 300; round++) {
    let text = "";
    for (let n = random(40); n; n--) text += pieces[random(pieces.length)];
    const buffer = new Buffer("a.ts", text, 1);
    for (let step = 0; step < 25; step++) {
      const what = random(6);
      const before = buffer.text;
      if (what === 0) buffer.foldAt(1 + random(buffer.lines.count));
      else if (what === 1) buffer.fold([...buffer.blocks.values()]);
      else if (what === 2) {
        const at = 1 + random(buffer.lines.count);
        buffer.unfold(at, at);
      } else if (what === 3) {
        const start = random(before.length + 1);
        const end = Math.min(before.length, start + random(12));
        const text = pieces[random(pieces.length)];
        // Somebody else writes.
        const edits = [{ start, end, text }];
        buffer.merge([{ version: buffer.version + 1, by: {}, edits }]);
      } else {
        const [shift, alt] = [!random(3), !random(4)];
        const key = keys[random(keys.length)];
        const hidden = buffer.folds.blocks.map(({ from, to }) =>
          before.slice(buffer.lines.start(from + 1), buffer.lines.end(to)),
        );
        const empty = buffer.start === buffer.end;
        press(
          buffer,
          { kind: "key", key, shift, alt },
          new Wrap(whole(buffer), 9, 5),
        );
        // No key deletes a letter that nobody sees.
        if (empty && !(shift && key === "Tab"))
          for (const block of hidden)
            assert.ok(buffer.text.includes(block), `${key} in ${before}`);
      }
      const { lines, folds } = buffer;
      const caret = folds.hides(lines.point(buffer.head).line);
      if (caret)
        assert.ok(
          buffer.start <= lines.start(caret.from) &&
            buffer.end >= lines.end(caret.to),
        );
      const fresh = new Buffer("a.ts", buffer.text, 1);
      for (let line = 1; line <= lines.count; line++)
        assert.deepEqual(buffer.tokens(line), fresh.tokens(line));
      assert.deepEqual([...buffer.blocks], [...fresh.blocks]);
      const shown = [];
      for (let line = 1; line <= lines.count; line++)
        if (!folds.blocks.some((b) => line > b.from && line <= b.to))
          shown.push(line);
      assert.equal(folds.shown, shown.length);
      shown.forEach((line, i) => {
        assert.equal(folds.index(line), i);
        assert.equal(folds.line(i), line);
        assert.equal(folds.next(line), shown[i + 1] ?? lines.count + 1);
        if (i) assert.equal(folds.previous(line), shown[i - 1]);
      });
    }
  }
  // A piece of a text begins and ends with its own lines, and a block that
  // goes on below it folds as far as it shows.
  const piece = new Folds(
    30,
    [
      { from: 2, to: 12, kind: "code" },
      { from: 13, to: 15, kind: "code" },
      { from: 18, to: 25, kind: "code" },
    ],
    10,
    20,
  );
  const lines = [10, 11, 12, 13, 16, 17, 18];
  assert.equal(piece.shown, lines.length);
  assert.deepEqual(
    lines.map((_, i) => piece.line(i)),
    lines,
  );
  assert.deepEqual(
    lines.map((line) => piece.index(line)),
    lines.map((_, i) => i),
  );
  assert.equal(piece.next(18), 21);

  // In a narrow window the sign of a fold has a row of its own. The caret goes
  // past it, down and up again.
  const narrow = new Buffer("a.ts", "if (abcde) {\n  b();\n}\nend\n", 1);
  const wrap = new Wrap(whole(narrow), 12, 5);
  assert.equal(wrap.rows(1), 1);
  narrow.fold([narrow.blocks.get(1)]);
  assert.equal(wrap.rows(1), 2);
  const at = () => narrow.lines.point(narrow.head).line;
  for (const [key, line] of [
    ["ArrowDown", 4],
    ["ArrowDown", 5],
    ["ArrowUp", 4],
    ["ArrowUp", 1],
  ]) {
    press(narrow, { kind: "key", key }, wrap);
    assert.equal(at(), line, key);
  }
});

/** What a window has of the session: its real model, without the drawing. The
 * link can lose an answer, or all that is sent. */
async function screen(t, folder) {
  const { Editor, typing } = await bundled(
    folder,
    `export { Editor } from "./apps/ipp/editor/model.ts";
     export * as typing from "./apps/ipp/editor/typing.ts";`,
  );
  let session, cursor, following;
  /** "answers" are lost after the session has done what was asked. */
  const link = { up: false, loses: undefined };
  const editor = new Editor(
    {
      options: { services: "services" },
      async call(_services, type, { action, data } = {}) {
        if (type === "app.invalidate") return {};
        if (!link.up) throw Error("No link");
        if (action === "editor.subscribe") {
          cursor = data.after;
          following ??= setInterval(news, 30);
          return {};
        }
        if (data.op === "edit" && link.loses === "requests") {
          link.up = false;
          throw Error("Lost on the way");
        }
        const answer = await session(action, data);
        if (data.op === "edit" && link.loses === "answers") {
          link.up = false;
          throw Error("Lost on the way back");
        }
        return answer;
      },
    },
    () => true,
  );
  t.after(() => clearInterval(following));
  let busy = false;
  // The host does this when the state of the session says that it is newer.
  async function news() {
    if (busy || !link.up) return;
    busy = true;
    try {
      for (let more = true; more && link.up; ) {
        const page = await session("editor.read", {
          op: "state",
          ...(cursor && { after: cursor }),
        });
        more = page.more === true;
        if (Object.keys(page.entries).length || page.piece || page.reset)
          await editor.event(page);
        cursor = page.cursor;
      }
    } catch {
      // The link is down, and the next one goes on from the cursor.
    } finally {
      busy = false;
    }
  }
  return {
    editor,
    link,
    type(text) {
      typing.type(editor.buffer, text);
      editor.wrote();
    },
    async join(ask, first = false) {
      session = ask;
      Object.assign(link, { up: true, loses: undefined });
      await (first
        ? editor.start()
        : editor.event({ resume: "editor.subscribe" }));
    },
  };
}

test("an arrow leads from a call to the name that it calls", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "aos-code-arrows-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { Board, Buffer, Editor, codeLetters, route } = await bundled(
    folder,
    `export { route } from "./apps/ipp/editor/arrows.ts";
     export { Board } from "./apps/ipp/editor/board.ts";
     export { Buffer } from "./apps/ipp/editor/buffer.ts";
     export { Editor } from "./apps/ipp/editor/model.ts";
     export { codeLetters } from "./apps/ipp/editor/viewport.ts";`,
  );
  const files = {
    "main.ts": `import { put as keep, last } from "./store";

/** Goes through all. */
export function run(all: string[]) {
  for (const one of all) {
    keep(one);
  }
  last(); keep(all.last());
}
`,
    "store.ts": `const all: string[] = [];

// To put something into it.
export function put(one: string) {
  all.push(one);
}
export function last() {
  return run(all);
}
`,
  };
  const editor = new Editor(
    { options: { services: "none" }, call: async () => ({}) },
    () => false,
  );
  for (const [file, text] of Object.entries(files))
    editor.buffers.set(file, new Buffer(file, text, 1));
  const section = (id, file, from, to, name, column, row) =>
    editor.entries.set(`section/${id}`, {
      ...{ file, from, to, name, column, row },
      ...{ kind: "function", by: { kind: "user" } },
    });
  /** The calls of a section, each as the words of its line and its target. */
  const calls = (id, ...all) => {
    const { file } = editor.entries.get(`section/${id}`);
    editor.entries.set(`calls/${id}`, {
      calls: all.map(([line, word, nth, name, to]) => {
        let at = -1;
        const text = files[file].split("\n")[line - 1];
        for (let n = 0; n < nth; n++) at = text.indexOf(word, at + 1);
        const [column, end] = [at + 1, at + 1 + word.length];
        return { ...{ line, column, end, name }, to };
      }),
    });
  };
  section("run", "main.ts", 3, 9, "run", 0, 0);
  section("put", "store.ts", 3, 6, "put", 1, 1);
  section("last", "store.ts", 7, 9, "last", 1, 12);
  const put = { file: "store.ts", line: 4, section: "put" },
    last = { file: "store.ts", line: 7, section: "last" };
  calls(
    "run",
    [6, "keep", 1, "put", put],
    [8, "last", 1, "last", last],
    [8, "keep", 1, "put", put],
    [8, "all.last", 1, "last", last],
  );
  calls("last", [
    ...[8, "run", 1, "run"],
    { file: "main.ts", line: 4, section: "run" },
  ]);
  editor.section = "run";
  const board = new Board(editor);
  const ink = new Proxy({}, { get: (_, name) => name });
  const region = { width: 26, height: 24, large: false, alone: false };
  const row = 16.5,
    { letter } = codeLetters(false);
  /** What is drawn, and where the words of a line are in units of the group. */
  const draw = () => {
    const { panes, links } = board.draw(ink, region);
    const pane = (id) => panes.find((p) => p.id === `section-${id}`);
    const parts = (id) =>
      pane(id).drawn.page.parts.filter((part) => /^lead/.test(part.key));
    return {
      parts,
      ways: new Map(links.map((link) => [link.id, link])),
      /** Just below a row, and the side of its panel. */
      at(id, index, side) {
        const { at, cells } = pane(id);
        const { shown } = board.drawn.get(id);
        const y = at.y + (shown.top + (index + 1) * row) / 60;
        return [at.x + (side === "right" ? cells : 0), y];
      },
      /** Below which columns there is a line, those of the name first. */
      below(id, index, thick) {
        const { shown } = board.drawn.get(id);
        const y = shown.top + (index + 1) * row;
        return parts(id)
          .filter((p) => Math.abs(p.y + p.height / 2 - y) < 0.1)
          .filter(({ height }) => height > 1.5 === thick)
          .map((p) => [p.x, p.x + p.width])
          .map((ends) => ends.map((x) => (x - shown.left) / letter))
          .map((ends) => ends.map((x) => Math.round(x * 10) / 10))
          .sort(([a], [b]) => a - b);
      },
    };
  };
  const near = (a, b) =>
    assert.ok(
      a.every((n, i) => Math.abs(n - b[i]) < 0.001),
      `${a} is not ${b}`,
    );

  // It begins below the name in the call, also if an import calls it another
  // one, and runs on below the rest of the line to the edge of its panel.
  let now = draw();
  const first = now.ways.get("run-put");
  near(first.path[0], now.at("run", 3, "right"));
  assert.deepEqual(now.below("run", 3, true), [[4, 8]]);
  const [[from, to]] = now.below("run", 3, false);
  assert.equal(from, 8);
  const { page, shown } = board.drawn.get("run");
  assert.ok(Math.abs(shown.left + to * letter - page.width) < 1);
  // It ends at the line that defines it, and not at the comment above that.
  near(first.path.at(-1), now.at("put", 1, "left"));
  assert.deepEqual(now.below("put", 1, true), [[16, 19]]);
  // Every call of a line has its name marked, without what stands in front of
  // that. The same thing has one arrow from there.
  assert.deepEqual(now.below("run", 5, true), [
    [2, 6],
    [10, 14],
    [19, 23],
  ]);
  assert.deepEqual([...now.ways.keys()].sort(), [
    "last-run",
    "run-last",
    "run-put",
    "run-put.1",
  ]);
  // One that leads back leaves on the left, and comes in on the right.
  const back = now.ways.get("last-run");
  near(back.path[0], now.at("last", 1, "left"));
  near(back.path.at(-1), now.at("run", 1, "right"));
  assert.deepEqual(now.below("last", 1, true), [[9, 12]]);
  assert.deepEqual(now.below("run", 1, true), [[16, 19]]);

  // What is typed in front of a name moves the line below it at once.
  const main = editor.buffers.get("main.ts");
  const start = main.lines.start(8);
  main.select(start);
  main.change([{ start, end: start, text: "  void 0; " }]);
  assert.deepEqual(draw().below("run", 5, true)[0], [12, 16]);
  main.change([{ start, end: start + 10, text: "" }]);
  // What a folded line hides begins at the words that stand for it.
  main.toggle(5);
  now = draw();
  near(now.ways.get("run-put").path[0], now.at("run", 2, "right"));
  const [[chip]] = now.below("run", 2, true);
  assert.equal(chip, "  for (const one of all) {".length + 0.5);
  main.toggle(5);

  // Two things that a line uses can be in one section, and are two arrows.
  section("both", "store.ts", 1, 9, "store.ts", 1, 30);
  const both = { ...put, section: "both" };
  calls(
    "run",
    [8, "last", 1, "last", { ...both, line: 7 }],
    [8, "keep", 1, "put", both],
  );
  now = draw();
  near(now.ways.get("run-both").path.at(-1), now.at("both", 6, "left"));
  near(now.ways.get("run-both.1").path.at(-1), now.at("both", 3, "left"));
  editor.entries.delete("section/both");

  // An agent says it of a whole line, or of the function if it names no line.
  editor.entries.delete("calls/run");
  editor.entries.delete("calls/last");
  const by = { kind: "agent", name: "Ada", address: "/ada" };
  const ends = { by, to: { section: "last", line: 7 } };
  editor.entries.set("link/1", { ...ends, from: { section: "run", line: 6 } });
  editor.entries.set("link/2", { ...ends, from: { section: "run", line: 3 } });
  now = draw();
  assert.deepEqual(now.below("run", 3, true), [[4, 14]]);
  assert.deepEqual(now.below("run", 1, true), [[16, 19]]);
  assert.ok(now.below("run", 3, false).length > 5, "dashes");
  assert.deepEqual(now.below("last", 0, true), [[16, 20]]);

  // A step that is too small for two bends is no step.
  const panels = [0, 1].map((column) => ({
    ...{ id: `${column}`, column, x: column * 5, y: 0, width: 4, height: 4 },
  }));
  const way = { id: "a", from: "0", to: "1", y: 1 };
  const path = (end) =>
    route(panels, [{ ...way, end }], (column) => column * 5).get("a");
  assert.deepEqual(path(1), [
    [4, 1],
    [5, 1],
  ]);
  assert.equal(path(1.05).length, 2);
  assert.equal(path(1.3).length, 4);
});

test("a window keeps its letters when an answer or the server is lost", {
  timeout: 240000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aos-code-link-"));
  const state = await mkdtemp(join(tmpdir(), "aos-code-link-state-"));
  const model = await mkdtemp(join(tmpdir(), "aos-code-link-model-"));
  const editor = "/js/editor";
  let runtime, user;
  const stop = async () => {
    user?.close();
    await runtime?.close();
  };
  t.after(async () => {
    await stop();
    for (const folder of [root, state, model])
      await rm(folder, { recursive: true, force: true });
  });
  const start = async () => {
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
    user = await connect(runtime.endpoint, { peer: "-user" });
    await user.call("/js/_packages", "packages.spawn", {
      name: "@aos/code-editor",
      version: "^1.0.0",
      export: "./session",
      address: editor,
      options: {
        processService: "/js/os/process",
        filesystem: "/js/filesystem",
        state: "/js/filesystem/_state",
        screen: "/tester-user/driver",
        typescript: false,
      },
    });
  };
  const ask = (action, data) => user.call(editor, action, data);
  const until = async (what, good) => {
    for (let n = 0; n < 200; n++) {
      if (await good()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(what);
  };
  await writeFile(join(root, "a.txt"), "one\ntwo\nthree\n");
  await start();
  const window = await screen(t, model);
  const text = async () => {
    let all = "";
    for (let at = 0; at !== undefined; ) {
      const page = await ask("editor.read", { op: "text", file: "a.txt", at });
      all += page.text;
      at = page.next;
    }
    return all;
  };
  /** The window and the session have the same text, and nothing is open. */
  const both = async (expected) => {
    await until(
      `${JSON.stringify(expected)}, not ${JSON.stringify(window.editor.buffer?.text)}`,
      async () =>
        window.editor.buffer?.text === expected &&
        window.editor.buffer.settled &&
        (await text()) === expected,
    );
  };
  await window.join(ask, true);
  await until("the first news", () => window.editor.loaded);
  await window.editor.open("a.txt");
  window.type("0");
  await both("0one\ntwo\nthree\n");

  // It asks again with the same number, also when the server is a new one.
  window.link.loses = "answers";
  window.type("1");
  await until("a lost answer", () => !window.link.up);
  window.type("2");
  await window.join(ask);
  await both("012one\ntwo\nthree\n");
  window.link.loses = "answers";
  window.type("3");
  await until("a second lost answer", () => !window.link.up);
  window.type("4");
  await stop();
  await start();
  await window.join(ask);
  await both("01234one\ntwo\nthree\n");

  // What the session never got finds its place in a text that went on.
  await ask("editor.act", { op: "save", file: "a.txt" });
  window.link.loses = "requests";
  window.type("5");
  await until("a lost request", () => !window.link.up);
  await stop();
  await writeFile(join(root, "a.txt"), "new\n01234one\ntwo\nthree\nlast\n");
  await start();
  await window.join(ask);
  await both("new\n012345one\ntwo\nthree\nlast\n");
  assert.equal(window.editor.notice, undefined);

  // One key can change more than a message carries, and so can one round.
  const large = "a line of some length for this\n".repeat(6000);
  window.editor.buffer.select(0, window.editor.buffer.text.length);
  window.type(large);
  await both(large);
});
