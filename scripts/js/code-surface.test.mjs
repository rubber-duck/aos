import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect, host } from "./semantic-transport.mjs";

// The surface of the code editor without a screen: sections, what leads from
// one to another, and flows, on a real host with git and the language server.

const files = {
  "src/router.ts": `import { check } from "./auth";
import { Store } from "./store";

export type Message = { to: string; body: string };

const store = new Store();

/** Brings a message to its receiver. */
export function route(message: Message): boolean {
  if (!check(message.to)) return false;
  store.put(message);
  return deliver(message);
}

function deliver(message: Message): boolean {
  const known = store.get(message.to);
  return known.includes(message);
}

${Array.from({ length: 30 }, (_, i) => `export const code${i} = ${i};`).join("\n")}
`,
  "src/auth.ts": `const known = new Set(["ada", "ben"]);

export function check(name: string): boolean {
  return known.has(name);
}
${"\n// Room.".repeat(45)}
`,
  "src/store.ts": `import type { Message } from "./router";

export class Store {
  private readonly all: Message[] = [];

  put(message: Message): void {
    this.all.push(message);
    this.trim();
  }

  get(name: string): Message[] {
    return this.all.filter((message) => message.to === name);
  }

  private trim(): void {
    while (this.all.length > 100) this.all.shift();
  }
${"\n  // Room.".repeat(45)}
}

/** Has something inside with the name of a method. */
export function fill(store: Store, all: Message[]): void {
  const put = (message: Message) => store.put(message);
  all.forEach(put);
}
`,
  "src/start.ts": `import { route } from "./router";

const names = ["ada", "ben"];
names.forEach((to) => {
  route({ to, body: "Hello" });
});
route({ to: "ada", body: "And you" });
`,
};

/** Reads the state as every reader does. */
function follower(call, address) {
  const entries = {};
  let cursor;
  return {
    entries,
    all: (kind) =>
      Object.entries(entries)
        .filter(([key]) => key.startsWith(`${kind}/`))
        .map(([key, value]) => ({ id: key.slice(kind.length + 1), ...value })),
    async read() {
      for (;;) {
        const page = await call(address, "editor.read", {
          op: "state",
          ...(cursor && { after: cursor }),
        });
        assert.equal(page.status, "ok", page.error);
        if (page.reset)
          for (const key of Object.keys(entries)) delete entries[key];
        for (const [key, value] of Object.entries(page.entries))
          if (value === null) delete entries[key];
          else entries[key] = value;
        cursor = page.cursor;
        if (!page.more) return this;
      }
    },
    async until(fits, what) {
      const end = Date.now() + 60000;
      for (;;) {
        await this.read();
        const found = fits(this);
        if (found) return found;
        assert.ok(
          Date.now() < end,
          `${what}: ${JSON.stringify(entries, null, 1)}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  };
}

test("sections stay on their code and arrows say who found them", {
  timeout: 240000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aos-code-surface-"));
  const state = await mkdtemp(join(tmpdir(), "aos-code-surface-state-"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
      { cwd: root },
    );
  await mkdir(join(root, "src"));
  for (const [file, text] of Object.entries(files))
    await writeFile(join(root, file), text);
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true },
      include: ["src"],
    }),
  );
  await writeFile(join(root, "src/old.ts"), "export const old = 1;\n");
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "First");

  const editor = "/js/editor";
  let runtime, agent, user, seen;
  async function start() {
    runtime = await host([
      ...["js", "--root", root, "--state", state],
      ...["--mode", "serve", "--writable"],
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
    seen = follower(user.call, editor);
    await seen.until(
      ({ entries: { project } }) =>
        project?.git && project.language.state === "ready",
      "the project",
    );
  }
  async function stop() {
    agent?.close();
    user?.close();
    await runtime?.close();
  }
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
  const at = (line, column = 1) => ({
    start: { line, column },
    end: { line, column },
  });
  const named = (name) => seen.all("section").find((s) => s.name === name);
  try {
    await start();
    await t.test("a place opens as the function around it", async () => {
      const { user: place } = await act({
        ...{ op: "open", file: "src/router.ts", range: at(10) },
        surface: true,
      });
      const route = await seen.until(() => named("route"), "the function");
      assert.equal(place.section, route.id);
      // Its comment belongs to it.
      assert.deepEqual([route.from, route.to], [8, 13]);
      assert.equal(route.kind, "function");
    });

    await t.test("the language service says where it leads", async () => {
      const route = named("route");
      const { calls } = await seen.until(
        (s) => s.entries[`calls/${route.id}`],
        "the calls",
      );
      assert.deepEqual(
        calls.map(({ line, name, to }) => [line, name, to.file, to.line]),
        [
          [10, "check", "src/auth.ts", 3],
          [11, "put", "src/store.ts", 6],
          [12, "deliver", "src/router.ts", 15],
        ],
      );
      assert.ok(calls.every(({ to }) => !to.section));
      // One that opens stands on the right, at the height of the call.
      for (const { line, to } of calls)
        await act({
          ...{ op: "open", file: to.file, range: at(to.line) },
          surface: { from: { section: route.id, line } },
        });
      const shown = await seen.until(() => {
        const { calls } = seen.entries[`calls/${route.id}`];
        return calls.every(({ to }) => to.section) && calls;
      }, "sections for the calls");
      const all = shown.map(({ to }) => seen.entries[`section/${to.section}`]);
      assert.deepEqual(
        all.map((s) => [s.name, s.from, s.to, s.column]),
        [
          ["check", 3, 5, 1],
          ["Store.put", 6, 9, 1],
          ["deliver", 15, 18, 1],
        ],
      );
      // The line that defines it is level with the call.
      assert.equal(all[0].row, 2);
      // Nobody has to claim what the service has found.
      assert.deepEqual(seen.all("link"), []);
    });

    await t.test(
      "a place has one section, wherever it is asked for",
      async () => {
        const before = seen.all("section");
        const { user: place } = await act({
          ...{ op: "open", file: "src/store.ts", range: at(8) },
          surface: true,
        });
        assert.equal(place.section, named("Store.put").id);
        await seen.read();
        assert.deepEqual(seen.all("section"), before);
      },
    );

    await t.test("uses that are no calls have an arrow as well", async () => {
      const put = named("Store.put");
      const { items } = await ask("editor.read", {
        ...{ op: "references", file: "src/store.ts", line: 6, column: 3 },
      });
      const use = items.find(({ range }) => range.start.line === 11);
      assert.equal(use.file, "src/router.ts");
      // The one that calls is there, so nothing new comes.
      await act({
        ...{ op: "open", file: use.file, range: use.range },
        surface: { to: put.id },
      });
      await seen.read();
      assert.deepEqual(seen.all("link"), []);
      const type = (
        await ask("editor.read", {
          ...{ op: "definition", file: "src/router.ts", line: 9, column: 33 },
        })
      ).items[0];
      await act({
        ...{ op: "open", file: type.file, range: type.range },
        surface: { from: { section: named("route").id, line: 9 } },
      });
      await seen.read();
      const [link] = seen.all("link");
      assert.equal(link.by.kind, "language");
      assert.deepEqual(link.from, { section: named("route").id, line: 9 });
      assert.equal(seen.entries[`section/${link.to.section}`].name, "Message");
    });

    await t.test("sections and arrows stay on their code", async () => {
      const file = "src/router.ts";
      const { text, version } = await user.call(editor, "editor.read", {
        ...{ op: "text", file },
      });
      const { row, column, id } = named("route");
      const start = text.indexOf("  store.put");
      await act({
        ...{ op: "edit", file, version },
        edits: [
          { start: 0, end: 0, text: "// One\n// Two\n" },
          { start, end: start, text: "  // Keep it.\n" },
        ],
      });
      await seen.read();
      const route = seen.entries[`section/${id}`];
      assert.deepEqual([route.from, route.to], [10, 16]);
      assert.deepEqual([route.row, route.column], [row, column]);
      const { calls } = seen.entries[`calls/${id}`];
      assert.deepEqual(
        calls.map(({ line, name }) => [line, name]),
        [
          [12, "check"],
          [14, "put"],
          [15, "deliver"],
        ],
      );
      assert.ok(calls.every(({ to }) => to.section));
      const after = await act({ op: "undo", file });
      assert.ok(after.version > version);
      await seen.read();
      assert.equal(seen.entries[`section/${id}`].from, 8);
    });

    await t.test(
      "the next one of a list takes the place of the last",
      async () => {
        const count = seen.all("section").length;
        for (const line of [25, 26]) {
          await act({
            ...{ op: "open", file: "src/store.ts", range: at(line) },
            surface: { passing: true },
          });
          await seen.read();
          assert.equal(seen.all("section").length, count + 1);
        }
        const passing = seen.all("section").find((s) => s.passing);
        await act({ op: "pin", section: passing.id });
        await act({
          ...{ op: "open", file: "src/auth.ts", range: at(1) },
          surface: { passing: true },
        });
        await seen.read();
        assert.equal(seen.all("section").length, count + 2);
        assert.equal(seen.entries[`section/${passing.id}`].passing, undefined);
      },
    );

    await t.test("more and less of the text", async () => {
      const { id } = named("Store.put");
      const now = () => seen.entries[`section/${id}`];
      await act({ op: "widen", section: id });
      await seen.read();
      assert.deepEqual([now().name, now().from], ["Store", 3]);
      await act({ op: "widen", section: id });
      await seen.read();
      assert.deepEqual([now().kind, now().from], ["file", 1]);
      await act({ op: "fit", section: id, line: 11 });
      await seen.read();
      assert.deepEqual(
        [now().name, now().from, now().to],
        ["Store.get", 11, 13],
      );
    });

    await t.test("whoever closes one stays near it", async () => {
      const { id } = named("Store.get");
      await act({ op: "enter", section: id });
      const { user: place } = await act({ op: "shut", section: id });
      assert.ok(place.section && place.section !== id);
      await act({ op: "clear" });
      await seen.read();
      for (const kind of ["section", "calls", "link", "flow"])
        assert.deepEqual(seen.all(kind), []);
      assert.equal(seen.entries.user.file, null);
    });

    await t.test("code that is in no function leads on as well", async () => {
      await act({ op: "open", file: "src/start.ts", surface: true });
      const { id } = await seen.until(() => named("start.ts"), "the file");
      const { calls } = await seen.until(
        (s) => s.entries[`calls/${id}`],
        "the calls",
      );
      assert.deepEqual(
        calls.map(({ line, name, to }) => [line, name, to.file]),
        [
          [5, "route", "src/router.ts"],
          [7, "route", "src/router.ts"],
        ],
      );
      await act({ op: "clear" });
    });

    await t.test(
      "an agent lays out a flow, and claims what no call says",
      async () => {
        const laid = await ask("editor.review", {
          op: "flow",
          title: "The way of a message",
          sections: [
            {
              key: "in",
              file: "src/router.ts",
              symbol: "route",
              note: "First",
            },
            { key: "may", file: "src/auth.ts", symbol: "check" },
            { key: "put", file: "src/store.ts", symbol: "Store.put" },
            { key: "trim", file: "src/store.ts", from: 15, to: 17 },
          ],
          links: [
            {
              from: "put",
              to: "may",
              line: 7,
              note: "The names come from here",
            },
          ],
        });
        await seen.until(
          () => seen.entries[`calls/${laid.sections.put}`]?.calls[0].to.section,
          "the calls of the flow",
        );
        const own = (key) => seen.entries[`section/${laid.sections[key]}`];
        assert.deepEqual(
          ["in", "may", "put", "trim"].map((key) => [
            own(key).name,
            own(key).column,
          ]),
          [
            ["route", 0],
            ["check", 2],
            ["Store.put", 1],
            ["Store.trim", 2],
          ],
        );
        assert.equal(own("in").by.kind, "agent");
        const [flow] = seen.all("flow");
        assert.deepEqual(
          flow.sections,
          ["in", "may", "put", "trim"].map((key) => ({
            section: laid.sections[key],
            ...(key === "in" && { note: "First" }),
          })),
        );
        assert.equal(seen.entries.show.flow, flow.id);
        const [link] = seen.all("link");
        assert.equal(link.by.kind, "agent");
        assert.deepEqual(link.from, { section: laid.sections.put, line: 7 });
        // The next flow takes its place, and what is the same stays where it is.
        const next = await ask("editor.review", {
          op: "flow",
          title: "Only the store",
          sections: [
            { key: "a", file: "src/store.ts", symbol: "put" },
            { key: "b", file: "src/store.ts", symbol: "get" },
          ],
        });
        await seen.read();
        assert.equal(next.sections.a, laid.sections.put);
        assert.equal(seen.all("section").length, 2);
        assert.deepEqual(seen.all("link"), []);
        const [only] = seen.all("flow");
        assert.equal(only.title, "Only the store");
        await user.call(editor, "editor.act", {
          op: "seen",
          section: next.sections.a,
        });
        await ask(
          "editor.review",
          { op: "flow", title: "No", sections: [{ file: "src/none.ts" }] },
          "missing",
        );
        await ask(
          "editor.review",
          {
            ...{ op: "flow", title: "No" },
            sections: [{ file: "src/auth.ts" }],
            links: [{ from: "1", to: "somewhere" }],
          },
          "missing",
        );
        await seen.read();
        assert.equal(seen.all("section").length, 2);
      },
    );

    await t.test("what changed is laid out by who calls whom", async () => {
      const file = "src/router.ts";
      await act({ op: "open", file });
      const { text, version } = await user.call(editor, "editor.read", {
        ...{ op: "text", file },
      });
      const end = text.indexOf("  return deliver");
      const last = text.indexOf("  return known");
      await act({
        ...{ op: "edit", file, version },
        edits: [
          { start: end, end, text: "  store.get(message.to);\n" },
          { start: last, end: last, text: "  if (!known) return false;\n" },
        ],
      });
      // Neither of these can be a section.
      await rm(join(root, "src/old.ts"));
      await writeFile(join(root, "logo.bin"), Buffer.from([0, 255, 254, 0]));
      await user.call(editor, "editor.read", { op: "refresh" });
      const shown = seen.entries.show?.id;
      const asked = act({ op: "layout" });
      // Whoever asks again gets the same one.
      await Promise.all([asked, act({ op: "layout" })]);
      await seen.until(({ entries }) => entries.show?.id !== shown, "the flow");
      assert.equal(seen.all("laying").length, 0);
      const [flow, ...others] = seen.all("flow").filter((f) => f.of);
      assert.equal(others.length, 0);
      assert.match(flow.note, /^Without a section: /);
      assert.match(flow.note, /src\/old\.ts \(deleted\)/);
      assert.match(flow.note, /logo\.bin \(cannot be opened here\)/);
      const parts = flow.sections.map(
        (s) => seen.entries[`section/${s.section}`],
      );
      assert.deepEqual(
        parts.map((s) => [s.name, s.column]),
        [
          ["route", 0],
          ["deliver", 1],
        ],
      );
      // It leads there as an agent does, because the user goes on meanwhile.
      const { show } = seen.entries;
      assert.equal(show.flow, flow.id);
      assert.deepEqual(show.by, { kind: "user" });
      assert.equal(show.range.start.line, parts[0].from);
    });

    await t.test("all places of a proposal come together", async () => {
      const { proposal } = await ask("editor.review", {
        op: "propose",
        title: "Say who is known",
        files: [
          {
            file: "src/auth.ts",
            changes: [{ old: "function check(", text: "function isKnown(" }],
          },
          {
            file: "src/router.ts",
            changes: [
              { old: "{ check }", text: "{ isKnown }" },
              { old: "!check(", text: "!isKnown(" },
            ],
          },
        ],
      });
      await act({ op: "layout", proposal: "none" }, "missing");
      const laid = () =>
        seen.all("flow").find((f) => f.of?.proposal === proposal);
      await act({ op: "layout", proposal });
      await seen.until(laid, "the flow of the proposal");
      const flow = laid();
      assert.equal(flow.by.kind, "agent");
      const parts = flow.sections.map(
        (s) => seen.entries[`section/${s.section}`],
      );
      assert.deepEqual(
        parts.map((s) => s.file),
        ["src/auth.ts", "src/router.ts", "src/router.ts"],
      );
      assert.equal(parts[2].name, "route");
      // What changed has the same function, and keeps it.
      const changes = seen.all("flow").find((f) => f.of === "changes");
      const shared = flow.sections[2].section;
      assert.ok(changes.sections.some((s) => s.section === shared));
      // The user has read it. That holds until its text is another one.
      await act({ op: "seen", section: shared });
      await seen.read();
      assert.equal(seen.entries[`section/${shared}`].seen, true);
      await act({ op: "clear", flow: flow.id });
      await seen.read();
      assert.ok(seen.entries[`section/${shared}`]);
      assert.ok(!seen.all("flow").some((f) => f.id === flow.id));
      await act({ op: "layout", proposal });
      await seen.until(laid, "the flow again");
    });

    await t.test("the surface outlives the host", async () => {
      await seen.read();
      const sorted = () =>
        seen.all("section").sort((a, b) => a.id.localeCompare(b.id));
      const before = sorted();
      const flows = seen.all("flow");
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await stop();
      // Another program writes in front of it while nobody looks.
      await writeFile(
        join(root, "src/store.ts"),
        `// Before\n${files["src/store.ts"]}`,
      );
      await start();
      await seen.until((s) => s.all("section").length, "the sections");
      const shift = (s) => (s.file === "src/store.ts" ? 1 : 0);
      assert.deepEqual(
        sorted().map((s) => [s.id, s.from, s.to, s.column, s.row]),
        before.map((s) => [
          ...[s.id, s.from + shift(s), s.to + shift(s)],
          ...[s.column, s.row],
        ]),
      );
      assert.deepEqual(seen.all("flow"), flows);
      const route = named("route");
      await seen.until(
        () => seen.entries[`calls/${route.id}`],
        "the calls after the start",
      );
    });
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});
