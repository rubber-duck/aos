// The code editor in the World: one session on the server, screens in real
// browsers and an agent in a real conversation, all in the same project.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { operatorChange } from "./ipp-access.mjs";
import { startAppServer } from "./ipp-app-server.mjs";
import { launchBrowser } from "./launch-browser.mjs";

const editor = "/apps/editor",
  session = "/server/session";
const files = {
  ".gitignore": "node_modules\n",
  "package.json": '{ "name": "orbit", "type": "module" }\n',
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, target: "ES2022", module: "ESNext" },
    include: ["src"],
  }),
  "src/job.ts": `export type Job = { id: string; work: () => Promise<void> };

export async function run({ id, work }: Job): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    console.warn(\`Job \${id} failed\`, error);
    return false;
  }
}
`,
  "src/queue.ts": `import { type Job, run } from "./job";

/** Runs jobs one after the other. */
export class Queue {
  private readonly waiting: Job[] = [];
  private busy = false;

  add(job: Job): void {
    this.waiting.push(job);
    if (!this.busy) this.next();
  }

  private async next(): Promise<void> {
    const job = this.waiting.shift();
    if (!job) return;
    this.busy = true;
    await run(job);
    this.busy = false;
    this.next();
  }
}
`,
  "src/main.ts": `import { Queue } from "./queue";

const queue = new Queue();
queue.add({ id: "hello", work: async () => {} });
`,
};
const changed = files["src/queue.ts"].replace(
  "    await run(job);\n",
  '    const done: string = await run(job);\n    if (!done) console.error("Gave up on", job.id);\n',
);

/** A small repository with one commit and one change since. */
async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "aos-editor-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file, text) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  };
  for (const [file, text] of Object.entries(files)) await put(file, text);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "Begin");
  await put("src/queue.ts", changed);
  return { root, put, read: (file) => readFile(join(root, file), "utf8") };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Ask again until the answer is good. It fails with the last one. */
async function until(what, ask, good = Boolean) {
  let last;
  for (let n = 0; n < 600; n++) {
    last = await ask();
    if (good(last)) return last;
    await pause(100);
  }
  assert.fail(`${what}: ${JSON.stringify(last)}`.slice(0, 3000));
}

async function desk(
  t,
  server,
  { width = 1240, height = 760, as, ...more } = {},
) {
  const browser = as?.browser ?? (await launchBrowser());
  if (!as)
    t.after(async () => {
      await self.shot(`editor-end-${width}`).catch(() => {});
      await browser.close();
    });
  const context =
    as?.context ??
    (await browser.newContext({
      viewport: { width, height },
      permissions: ["clipboard-read", "clipboard-write"],
      ...more,
    }));
  const page = await context.newPage();
  const failures = [];
  page.on("pageerror", (error) => failures.push(String(error)));
  await page.addInitScript(() =>
    document.addEventListener(
      "presented",
      ({ detail }) => {
        window.frame = detail;
      },
      true,
    ),
  );
  // The controller of the test tab, only inside of its worker.
  await page.route("**/runtime/browser/host.mjs", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: `${await response.text()}
        const create = BrowserHost.create;
        BrowserHost.create = async (...args) => {
          globalThis.testHost = await create(...args);
          return globalThis.testHost;
        };`,
    });
  });
  await page.goto(`${server.url}#editor`);
  if (!as) {
    await page.fill("input", server.code);
    await page.click("button[type=submit]");
  }
  await page.waitForFunction(() => window.frame);
  const worker = () =>
    page.workers().find((w) => w.url().endsWith("/aos-worker.mjs"));
  const call = (to, type, payload = {}) =>
    worker().evaluate(
      ([to, type, payload]) => globalThis.testHost.call(to, type, payload),
      [to, type, payload],
    );
  const scene = () => page.evaluate(() => window.frame?.scene);
  const read = (op, more = {}) => call(session, "editor.read", { op, ...more });
  const self = {
    browser,
    context,
    page,
    failures,
    worker,
    call,
    scene,
    read,
    entries: async () => (await read("state")).entries,
    text: async (file) => (await read("text", { file })).text,
    /** Where the user is, as every agent sees it. */
    async at() {
      const { user } = await self.entries();
      const place = ({ line, column }) => `${line}:${column}`;
      return `${user.file} ${place(user.anchor)}-${place(user.head)}`;
    },
    /** A control that stays where it is, because panels still move. */
    async control(action) {
      for (let last; ; ) {
        const now = await self.find(action);
        const place = JSON.stringify([now.x, now.y, now.width, now.height]);
        if (place === last) return now;
        last = place;
        await pause(150);
      }
    },
    find: (action) =>
      until(`the control ${action}`, async () => {
        const { controls } = await scene();
        return controls.findLast((c) =>
          typeof action === "string"
            ? c.action === action
            : action.test(c.action),
        );
      }),
    async press(action) {
      const { x, y, width, height } = await self.control(action);
      await page.mouse.click(x + width / 2, y + height / 2);
    },
    /** The point of a character. The text begins with this line. */
    async point(line, column, top = 1) {
      const c = await self.control("text");
      // A row and a letter of the large form, see `codePane`.
      const unit = c.width / c.select.width;
      return [
        c.x + (12 + 3 * 6.21 + 21 + (column - 0.9) * 6.21) * unit,
        c.y + ((line - top + 0.5) * 16.5 * c.height) / c.select.height,
      ];
    },
    async click(line, column, options) {
      await page.mouse.click(...(await self.point(line, column)), options);
    },
    /** Go to a place by its name, and wait until the text has the keyboard. */
    async go(place, where = place) {
      const here = async () => (await call(editor, "get-state")).state;
      await page.keyboard.press("Control+k");
      await until("the line", here, ({ typing }) => !typing);
      await page.waitForFunction(
        () => document.activeElement?.dataset.ippNativeText !== undefined,
      );
      await page.keyboard.type(place);
      await page.keyboard.press("Enter");
      const [file, line] = where.split(":");
      await until(
        place,
        async () => [(await self.entries()).user, await here()],
        ([user, now]) =>
          now.file?.endsWith(file) &&
          user.file === now.file &&
          (!line || user.head.line === Number(line)),
      );
      await until(`the text at ${place}`, here, ({ typing }) => typing);
    },
    async shot(name) {
      const folder = process.env.AOS_TEST_SHOTS;
      if (folder) await page.screenshot({ path: join(folder, `${name}.png`) });
    },
  };
  await until("the editor", async () => {
    const now = await scene();
    return (
      now && !now.opening && now.areas.some(({ owner }) => owner === editor)
    );
  });
  return self;
}

/** A screen, and what of a text it shows. */
async function reader(t) {
  const files = await project(t);
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: files.root,
  });
  t.after(() => server.close());
  const user = await desk(t, server);
  /** The lines of code on the screen, with what is said about them. */
  const lines = async () => {
    const { text } = await user.call("/local/shell", "shell.read");
    return [...text.matchAll(/^\s*\d+ line of code "(\d+)([^\n]*)/gm)].map(
      ([, line, more]) => ({ line: Number(line), more }),
    );
  };
  const here = async () => (await user.entries()).user;
  return {
    ...files,
    user,
    lines,
    here,
    numbers: async () => (await lines()).map(({ line }) => line),
    folded: (what, good) => until(what, here, good),
  };
}

test("blocks of code fold, and nothing in them is forgotten", {
  timeout: 240000,
}, async (t) => {
  const { user, lines, here, numbers, folded } = await reader(t);
  const { page } = user;
  await user.go("queue.ts:9");

  // A press on the sign beside a line folds its block, and the caret leaves it.
  await user.press("fold:text:8");
  await folded("a folded method", ({ folded: [first] }) => first?.from === 9);
  assert.deepEqual((await here()).folded, [{ from: 9, to: 11 }]);
  assert.match(await user.at(), /^src\/queue\.ts 8:/);
  assert.deepEqual((await numbers()).slice(6, 10), [7, 8, 12, 13]);

  // The keyboard stays in the text. Going down and to the right passes over
  // what is folded, and typing goes on behind it.
  await page.keyboard.press("ArrowDown");
  await folded("the line behind it", ({ head }) => head.line === 12);
  await page.keyboard.press("ArrowLeft");
  await folded("the end of its line", ({ head }) => head.line === 8);
  await page.keyboard.press("ArrowRight");
  await folded("the line behind again", ({ head }) => head.line === 12);
  // What is hidden is shown before anything of it is deleted.
  await page.keyboard.press("Backspace");
  await folded("an open method", (now) => !now.folded.length);
  assert.equal(await user.text("src/queue.ts"), changed);

  // The keys fold the block around the caret, and then the one around that.
  await user.go("queue.ts:18");
  await page.keyboard.press("Control+Shift+BracketLeft");
  await folded(
    "a method with an error",
    ({ folded: [first] }) => first?.from === 14,
  );
  const header = (await lines()).find(({ line }) => line === 13);
  assert.match(header.more, /folded up to line 21 · Error in line 17: Type 'b/);
  await user.shot("editor-folded");
  await page.keyboard.press("Control+Shift+BracketLeft");
  await folded("a folded class", ({ folded: [first] }) => first?.from === 5);
  // The method in it stays folded.
  await page.keyboard.press("Control+Shift+BracketRight");
  await folded("an open class", ({ folded: [first] }) => first?.from === 14);
  // The next error is in there, so it opens.
  await page.keyboard.press("F8");
  await folded(
    "an open method",
    ({ head, folded }) => head.line === 17 && !folded.length,
  );

  // A folded block moves, is copied and is commented on as a whole.
  await page.keyboard.press("Control+Shift+BracketLeft");
  await folded("the method again", ({ folded: [first] }) => first?.from === 14);
  await user.press("fold:text:8");
  await folded("both methods", ({ folded }) => folded.length === 2);
  const own = changed.split("\n");
  await page.keyboard.press("Alt+ArrowUp");
  await page.keyboard.press("Alt+ArrowUp");
  const [add, next] = [own.slice(7, 11), own.slice(12, 21)];
  const carried = [...own.slice(0, 7), ...next, ...add, "", ...own.slice(21)];
  await until(
    "a method above the other",
    () => user.text("src/queue.ts"),
    (text) => text === carried.join("\n"),
  );
  await folded(
    "both still folded",
    (now) =>
      JSON.stringify(now.folded) ===
      JSON.stringify([
        { from: 9, to: 16 },
        { from: 18, to: 20 },
      ]),
  );
  await page.keyboard.press("Control+c");
  await until(
    "a copied method",
    () => page.evaluate(() => navigator.clipboard.readText()),
    (text) => text === `${next.join("\n")}\n`,
  );
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await until(
    "the text as it was",
    () => user.text("src/queue.ts"),
    (text) => text === changed,
  );

  assert.deepEqual(user.failures, []);
});

test("all blocks of a long file fold at once", {
  timeout: 240000,
}, async (t) => {
  const { user, put, read, numbers, folded } = await reader(t);
  const { page } = user;
  const long = Array.from(
    { length: 200 },
    (_, i) => `export function f${i}() {\n  return [\n    ${i},\n  ];\n}\n`,
  ).join("\n");
  await put("src/long.ts", long);
  await user.press("refresh");
  await user.go("long.ts:1");
  await user.press("foldall");
  await until("folded functions", numbers, (now) => now[2] === 7);
  await user.shot("editor-foldall");
  const [x, y] = await user.point(4, 10);
  await page.mouse.move(x, y);
  for (let n = 0; n < 6; n++) await page.mouse.wheel(0, 100);
  const [first, second] = await until(
    "functions further down",
    numbers,
    ([first]) => first > 30,
  );
  assert.ok(second - first === 5 || second - first === 1, `${first} ${second}`);
  // A place in a folded block opens only that one.
  await user.go("long.ts:603");
  const open = [595, 600, 601, 602, 603, 604, 605, 606, 607, 612];
  await until("one open function", numbers, (now) =>
    now.join().includes(open.join()),
  );
  await user.press("unfoldall");
  await folded("everything open", (now) => !now.folded.length);
  assert.equal(await read("src/long.ts"), long);
  assert.deepEqual(user.failures, []);
});

test("a window can show little more than its text", {
  timeout: 240000,
}, async (t) => {
  const { user, here, numbers } = await reader(t);
  const { page } = user;
  const window = async () => (await user.call(editor, "get-state")).state;
  const actions = async () =>
    (await user.scene()).controls.map(({ action }) => action);
  const around = /^(tab|close|side|listing|folder|file|back|refresh)\b/;
  await user.go("queue.ts:17");
  const wide = await until(
    "the text with its tools, and the files",
    actions,
    (now) => now.includes("tab:src/queue.ts") && now.includes("side:problems"),
  );
  assert.ok(wide.filter((action) => around.test(action)).length > 8);
  await user.shot("editor-tools");
  const { width: before } = await user.control("text");

  // The text, its name and nothing else. The keyboard stays in the text.
  await user.press("bare");
  await until(
    "only the text",
    actions,
    (now) => now.includes("text") && !now.some((action) => around.test(action)),
  );
  assert.equal((await window()).typing, true);
  // It takes the room that the list had.
  const { width: after } = await user.control("text");
  assert.ok(after > before + 50, `${before} ${after}`);
  await user.shot("editor-bare");
  assert.equal((await numbers()).length, 23);
  await page.keyboard.press("End");
  await page.keyboard.type(" // ok");
  await until(
    "what was typed",
    () => user.text("src/queue.ts"),
    (text) => /run\(job\); \/\/ ok$/m.test(text),
  );
  // Several results need a list, so that comes instead of the text.
  await user.click(17, 11);
  await page.keyboard.press("Shift+F12");
  await until("a list of uses", window, ({ list, bare }) => list && bare);
  await user.press("result:0");
  await until("the text again", window, (now) => !now.list);
  await until("a use of it", here, ({ head }) => [17, 18].includes(head.line));

  await page.keyboard.press("Control+.");
  await until("the files again", actions, (now) =>
    now.includes("side:problems"),
  );
  await until("the window", window, ({ bare }) => !bare);
  assert.deepEqual(user.failures, []);
});

/** An agent in a conversation. Its model does what the prompt says. */
async function agent(desk) {
  const provider = "/server/codex";
  const { models } = await desk.call(provider, "chat.options");
  const { id: model, defaultEffort: effort } =
    models.find((m) => m.isDefault) ?? models[0];
  const made = await desk.call(provider, "chat.create", { model, effort });
  const address = `${provider}/${made.chat.id}`;
  const history = () => desk.call(address, "chat.history");
  const idle = () =>
    until(
      "the end of a turn",
      history,
      ({ chat, queue }) =>
        ["ready", "completed"].includes(chat.status) && !queue.length,
    );
  async function turn(prompt) {
    const before = (await idle()).messages.length;
    await desk.call(address, "chat.send", {
      prompt: `chat-fixture: ${prompt}`,
    });
    const { messages } = await until(prompt, history, ({ chat, messages }) => {
      assert.notEqual(chat.status, "failed", JSON.stringify(messages.at(-1)));
      return (
        chat.status === "completed" &&
        messages.length > before &&
        messages.at(-1).text?.startsWith("Codex received ")
      );
    });
    return JSON.parse(messages.at(-1).text.slice("Codex received ".length));
  }
  return {
    address,
    history,
    idle,
    role: async (name) =>
      operatorChange(desk, "/server", {
        op: "approve",
        id: (await turn(`request role ${name}`)).id,
      }),
    async ask(type, payload) {
      const answer = await turn(
        `send /local/editor editor.${type} ${JSON.stringify(payload)}`,
      );
      return answer;
    },
    shell: (type, payload = {}) =>
      turn(`shell shell.${type} ${JSON.stringify(payload)}`),
  };
}

test("a user reads, writes and checks a project in the World", {
  timeout: 400000,
}, async (t) => {
  const { root, put, read } = await project(t);
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: root,
  });
  t.after(() => server.close());
  const user = await desk(t, server);
  const { page } = user;

  // The tree unfolds, and what changed since the last commit says so.
  await user.press("folder:src");
  await user.control("file:src/queue.ts");
  const { entries } = await user.read("state");
  assert.equal(entries["change/src/queue.ts"].status, "modified");
  await user.press("file:src/queue.ts");
  await until(
    "an error in the text",
    () => user.entries(),
    (now) => now["file/src/queue.ts"]?.problems.errors === 1,
  );
  assert.equal(await user.at(), "src/queue.ts 1:1-1:1");

  // The pointer finds the characters: a caret, a word, a line and a stretch.
  await user.click(9, 10);
  await until("a caret", user.at, (at) => at === "src/queue.ts 9:10-9:10");
  await pause(600);
  await user.click(9, 12, { clickCount: 2 });
  await until("a word", user.at, (at) => at === "src/queue.ts 9:10-9:17");
  await pause(600);
  await page.mouse.move(...(await user.point(5, 3)));
  await page.mouse.down();
  await page.mouse.move(...(await user.point(5, 30)), { steps: 5 });
  await page.mouse.move(...(await user.point(6, 10)), { steps: 5 });
  await page.mouse.up();
  await until("a stretch", user.at, (at) => at === "src/queue.ts 5:3-6:10");
  await page.keyboard.press("Control+c");
  await until(
    "what was copied",
    () => page.evaluate(() => navigator.clipboard.readText()),
    (text) => text === "private readonly waiting: Job[] = [];\n  private",
  );

  // Fast typing arrives in order, and the text that is not saved is checked.
  await user.click(9, 1);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("const size: string = this.waiting.length;");
  const written = changed.replace(
    "push(job);\n",
    "push(job);\n    const size: string = this.waiting.length;\n",
  );
  await until(
    "the typed line",
    () => user.text("src/queue.ts"),
    (text) => text === written,
  );
  await until(
    "a second error",
    () => user.entries(),
    (now) => now["file/src/queue.ts"].problems.errors === 2,
  );
  assert.equal(await read("src/queue.ts"), changed);
  await user.shot("editor-errors");

  // Paste, undo and redo are single steps. Then it goes to the disk.
  await page.keyboard.press("Control+v");
  await until(
    "a pasted text",
    () => user.text("src/queue.ts"),
    (text) => text.includes("length;private readonly"),
  );
  await page.keyboard.press("Control+z");
  await until(
    "an undone paste",
    () => user.text("src/queue.ts"),
    (text) => text === written,
  );
  await page.keyboard.press("Control+Shift+z");
  await until(
    "a paste that is back",
    () => user.text("src/queue.ts"),
    (text) => text.includes("length;private readonly"),
  );
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+s");
  await until(
    "the file on the disk",
    () => read("src/queue.ts"),
    (text) => text === written,
  );

  // The way from a call to what it calls, everybody who does, and back.
  await user.go("main.ts:4");
  for (let n = 0; n < 7; n++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("F12");
  await until("a definition", user.at, (at) => at === "src/queue.ts 8:3-8:6");
  await page.keyboard.press("Shift+F12");
  await user.control("result:1");
  await user.press("back");
  await until("the way back", user.at, (at) => at === "src/main.ts 4:8-4:8");
  await user.go("@run", "job.ts:3");
  assert.match(await user.at(), /^src\/job\.ts 3:/);

  // The comparison has both sides. A line that is pressed is one in the text.
  await user.go("queue.ts:18");
  await user.press("view:changes");
  await until(
    "the comparison",
    () => user.entries(),
    (now) => now.user.view === "changes",
  );
  await pause(500);
  await user.shot("editor-changes");
  await user.press("view:code");

  // A revision that does not exist changes nothing, and its name can be put
  // right in the line.
  await user.press("side:files");
  await user.press("listing:changed");
  await user.press("compare");
  await page.waitForFunction(
    () => document.activeElement?.dataset.ippNativeText !== undefined,
  );
  await page.keyboard.type("HEAX");
  await page.keyboard.press("Enter");
  await until("why it cannot be compared", async () => {
    const { text } = await user.call("/local/shell", "shell.read");
    return text.includes("git does not know HEAX");
  });
  assert.equal(
    await page.evaluate(() => document.activeElement?.value),
    "HEAX",
  );
  await page.keyboard.press("Backspace");
  await page.keyboard.type("D");
  await page.keyboard.press("Enter");
  await until("the line for comments", async () => {
    const { controls } = await user.scene();
    return controls.some(({ editor }) => editor?.key.startsWith("comment"));
  });
  assert.equal((await user.entries()).project.base.ref, "HEAD");
  await user.press("listing:files");

  // Enter in an empty line goes on to the text.
  const { typing } = (await user.call(editor, "get-state")).state;
  assert.equal(typing, false);
  await user.press("compose");
  await page.waitForFunction(
    () => document.activeElement?.dataset.ippNativeText !== undefined,
  );
  await page.keyboard.press("Enter");
  await until("the text behind the line", async () => {
    return (await user.call(editor, "get-state")).state.typing;
  });

  // Another program changes a file that has a text here.
  await user.go("job.ts:1");
  await page.keyboard.type("// mine\n");
  await until(
    "my text",
    () => user.text("src/job.ts"),
    (text) => text.startsWith("// mine\n"),
  );
  await put("src/job.ts", `// theirs\n${files["src/job.ts"]}`);
  await user.press("refresh");
  await user.press("keep");
  await until(
    "my text for their file",
    () => user.entries(),
    (now) => !now["file/src/job.ts"].conflict,
  );
  await until(
    "my text on the disk",
    () => read("src/job.ts"),
    (text) => text.startsWith("// mine\n"),
  );

  // One key can change more than a message carries.
  const large = Array.from(
    { length: 5000 },
    (_, i) => `export const value${i} = "${i}";\n`,
  ).join("");
  await put("src/large.ts", large);
  await user.press("refresh");
  await user.go("large.ts:2");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Control+s");
  await until(
    "a large change on the disk",
    async () =>
      (await read("src/large.ts")) === large.replace(/^(?=.)/gm, "  "),
  );
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+s");
  await until(
    "a large change taken back",
    async () => (await read("src/large.ts")) === large,
  );

  // A second screen has the same text and the same place, and both write.
  const other = await desk(t, server, { as: user });
  await user.page.bringToFront();
  await user.go("main.ts:1");
  await page.keyboard.type("// one ");
  await other.page.bringToFront();
  await other.go("main.ts:4");
  await other.page.keyboard.type("// two ");
  await until(
    "both texts",
    () => other.text("src/main.ts"),
    (text) => text.startsWith("// one import") && text.includes("\n// two q"),
  );
  assert.deepEqual([user.failures, other.failures], [[], []]);
});

test("an agent and the user review the same code", {
  timeout: 400000,
}, async (t) => {
  const { root, read } = await project(t);
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: root,
  });
  t.after(() => server.close());
  const user = await desk(t, server);
  const { page } = user;
  await user.go("queue.ts:17");
  const codex = await agent(user);
  // Nothing without a permission of the operator.
  await codex.role("editor-reader");
  const seen = await codex.ask("read", { op: "state" });
  assert.equal(seen.entries.user.file, "src/queue.ts");
  assert.equal(seen.entries.user.head.line, 17);
  assert.equal(seen.entries.user.view, "code");
  await codex.role("editor-reviewer");
  await codex.ask("read", { op: "follow", topics: ["comments", "decisions"] });

  // What it says about the code stands beside the code, with its name.
  const note = "run() gives a boolean";
  await codex.ask("review", {
    op: "mark",
    areas: [{ file: "src/queue.ts", from: 17, to: 18, note }],
  });
  await codex.ask("review", {
    op: "comment",
    file: "src/queue.ts",
    from: 20,
    text: "Nobody waits for this.",
  });

  // The screen says the same in words, and each line can have the focus.
  await codex.role("screen-reader");
  await codex.role("screen-highlighter");
  const { text } = await until(
    "the comment on the screen",
    () => codex.shell("read"),
    ({ text }) => text.includes("Nobody waits for this."),
  );
  const number = (label) => {
    const [, n] = new RegExp(`^\\s*(\\d+) ${label}`, "m").exec(text) ?? [];
    assert.ok(n, `${label} in ${text}`);
    return Number(n);
  };
  assert.match(text, /marked code "run\(\) gives a boolean"/);
  assert.match(text, /commented code "Nobody waits for this\."/);
  assert.match(text, /file "queue\.ts" · modified/);
  const lines = [
    number('line of code "17 const done'),
    number('line of code "18 if'),
  ];
  await codex.shell("focus", { elements: lines, note: "Look here" });
  const { senses } = await until(
    "one frame around both lines",
    user.scene,
    ({ senses }) => senses.pointing.things.length,
  );
  assert.equal(senses.pointing.things.length, 1);
  assert.equal(senses.pointing.things[0].id, lines.join(" "));
  await pause(800);
  await user.shot("editor-focus");

  // A proposal changes nothing until the user takes it, or a part of it.
  const { proposal } = await codex.ask("review", {
    op: "propose",
    title: "Say what it is",
    files: [
      {
        file: "src/queue.ts",
        changes: [
          { old: "done: string", text: "done: boolean" },
          {
            old: "    this.next();\n  }\n}",
            text: "    void this.next();\n  }\n}",
          },
        ],
      },
    ],
  });
  assert.equal(await user.text("src/queue.ts"), changed);
  await user.press("side:review");
  await user.press(`proposal:${proposal}`);
  await pause(500);
  await user.shot("editor-proposal");
  await user.press(`accept:${proposal}:0:src/queue.ts`);
  await until(
    "the accepted part",
    () => user.text("src/queue.ts"),
    (now) => now === changed.replace("done: string", "done: boolean"),
  );
  await user.press(new RegExp(`^reject:${proposal}:1:`));
  await until(
    "a decided proposal",
    () => user.entries(),
    (now) => now[`proposal/${proposal}`].state !== "open",
  );
  await until("the decision in the conversation", async () => {
    const { messages } = await codex.history();
    return messages.some(({ prompt }) =>
      /The user \w+ your proposal/.test(prompt ?? ""),
    );
  });

  // An answer to a comment reaches the agent as a prompt with its place.
  await until(
    "a proposal without its buttons",
    user.scene,
    ({ controls }) => !controls.some((c) => c.action.startsWith("reject:")),
  );
  await user.shot("editor-decided");
  await user.press(/^reply:/);
  await page.waitForFunction(
    () => document.activeElement?.dataset.ippNativeText !== undefined,
  );
  await page.keyboard.type("Then fix it.");
  await page.keyboard.press("Enter");
  await until("the answer in the conversation", async () => {
    const { messages } = await codex.history();
    return messages.some(
      ({ prompt }) =>
        /src\/queue\.ts:20/.test(prompt ?? "") &&
        prompt.includes("Then fix it."),
    );
  });
  await codex.idle();

  // Writing is a permission of its own. The user sees it and can undo it.
  await codex.role("editor-writer");
  await codex.ask("write", {
    op: "edit",
    file: "src/queue.ts",
    changes: [{ old: "Runs jobs", text: "Runs all jobs" }],
  });
  await until(
    "the edit of the agent",
    () => user.text("src/queue.ts"),
    (now) => now.includes("Runs all jobs"),
  );
  assert.equal(await read("src/queue.ts"), changed);

  // It takes the user somewhere, but not while they write.
  const show = (from) =>
    codex.ask("review", { op: "show", file: "src/job.ts", from, note: "Here" });
  await show(3);
  await until("the shown place", user.at, (at) =>
    at.startsWith("src/job.ts 3"),
  );
  await user.shot("editor-shown");
  // It can fold everything else, and knows which lines the user does not see.
  await codex.ask("review", {
    op: "show",
    file: "src/queue.ts",
    from: 17,
    to: 18,
    alone: true,
  });
  await until("only this method", user.at, (at) =>
    at.startsWith("src/queue.ts 17"),
  );
  const { entries } = await until(
    "what is folded",
    () => codex.ask("read", { op: "state" }),
    ({ entries }) => entries.user.folded.length,
  );
  assert.deepEqual(entries.user.folded, [{ from: 9, to: 11 }]);
  const typing = (async () => {
    await user.go("main.ts:1");
    for (let n = 0; n < 40; n++) {
      await page.keyboard.type("/");
      await pause(100);
    }
  })();
  await until(
    "a user who writes",
    () => user.text("src/main.ts"),
    (now) => now.startsWith("///"),
  );
  await show(5);
  assert.match(await user.at(), /^src\/main\.ts/);
  await typing;
  await until(
    "all that they wrote",
    () => user.text("src/main.ts"),
    (now) => now.startsWith("/".repeat(40)),
  );
  await user.press("go");
  await until("the offered place", user.at, (at) =>
    at.startsWith("src/job.ts 5"),
  );
  const { items } = await codex.ask("read", { op: "history" });
  const did = items.map(({ by, what }) => `${by.name ?? by.kind} ${what}`);
  for (const what of [
    "Codex marked",
    "Codex commented",
    "Codex proposed",
    "user accepted",
    "user rejected",
    "user commented",
    "Codex edited",
    "Codex showed",
    "user edited",
  ])
    assert.ok(did.includes(what), `${what} in ${did}`);
  assert.deepEqual(user.failures, []);
});

test("a phone shows the text, and the files over it", {
  timeout: 240000,
}, async (t) => {
  const { root } = await project(t);
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: root,
  });
  t.after(() => server.close());
  const user = await desk(t, server, { width: 390, height: 800 });
  const listed = async () => (await user.call(editor, "get-state")).state.list;
  // Nothing is open yet, so the list is. It goes away with the first choice.
  await until("the files", listed);
  await user.press("folder:src");
  await user.shot("editor-phone-files");
  await user.press("file:src/queue.ts");
  await user.control("text");
  await until("only the text", listed, (now) => !now);
  await until(
    "an error in the text",
    () => user.entries(),
    (now) => now["file/src/queue.ts"]?.problems.errors === 1,
  );
  await user.shot("editor-phone");
  // What a folded method hides fits beside its line here too.
  await user.press("fold:text:13");
  await until(
    "a folded method",
    () => user.entries(),
    ({ user }) => user.folded[0]?.from === 14,
  );
  await user.shot("editor-phone-folded");
  await user.press("navigator");
  await user.press("side:problems");
  await user.press("problem:0");
  await until("the place of the error", user.at, (at) =>
    at.startsWith("src/queue.ts 17:"),
  );
  await user.control("text");
  assert.deepEqual(user.failures, []);
});
