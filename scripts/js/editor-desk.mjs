// A screen with the code editor in a real browser, an agent in a conversation and
// a project for both, for tests of the surface. ipp-editor.test.mjs has the same
// for its panels.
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
import { operatorChange } from "./ipp-access.mjs";
import { launchBrowser } from "./launch-browser.mjs";

export const editor = "/apps/editor",
  session = "/server/session";

/** A repository with one commit of `files`, and `changed` since. */
export async function project(t, files, changed = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "aos-surface-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file, text) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  };
  for (const [file, text] of Object.entries(files)) await put(file, text);
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { cwd: root, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
    );
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "Begin");
  for (const [file, text] of Object.entries(changed)) await put(file, text);
  return { root, put, read: (file) => readFile(join(root, file), "utf8") };
}

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Ask again until the answer is good. It fails with the last one. */
export async function until(what, ask, good = Boolean) {
  let last;
  for (let n = 0; n < 600; n++) {
    last = await ask();
    if (good(last)) return last;
    await pause(100);
  }
  assert.fail(`${what}: ${JSON.stringify(last)}`.slice(0, 3000));
}

export async function desk(
  t,
  server,
  { width = 1240, height = 760, as, ...more } = {},
) {
  const browser = as?.browser ?? (await launchBrowser());
  if (!as)
    t.after(async () => {
      await self.shot(`surface-end-${width}`).catch(() => {});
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
    async control(action, own) {
      for (let last; ; ) {
        const now = await self.find(action, own);
        const place = JSON.stringify([now.x, now.y, now.width, now.height]);
        if (place === last) return now;
        last = place;
        await pause(150);
      }
    },
    /** `own` finds only what stands in the World, and not in the Shell. */
    find: (action, own = false) =>
      until(`the control ${action}`, async () => {
        const { controls } = await scene();
        return controls.findLast(
          (c) =>
            !(own && c.overlay) &&
            (typeof action === "string"
              ? c.action === action
              : action.test(c.action)),
        );
      }),
    async press(action) {
      const { x, y, width, height } = await self.control(action);
      await page.mouse.click(x + width / 2, y + height / 2);
    },
    /** Write something in the input line, once the text has let go. */
    async tell(text) {
      const state = async () => (await call(editor, "get-state")).state;
      await until("the line", state, ({ typing }) => !typing);
      await page.waitForFunction(
        () => document.activeElement?.dataset.ippNativeText !== undefined,
      );
      await page.keyboard.type(text);
      await page.keyboard.press("Enter");
    },
    /** Go to a place by its name. */
    async go(place, section) {
      await page.keyboard.press("Control+k");
      await self.tell(place);
      return self.in(section);
    },
    /** Wait until the user is in a section with this name. */
    in: (name) =>
      until(
        `the user in ${name}`,
        async () => {
          const all = await self.entries();
          const id = all.user.section;
          return { id, ...all[`section/${id}`] };
        },
        (now) => now.name === name,
      ),
    /** What the Shell says about the screen, in words. */
    words: async () => (await call("/local/shell", "shell.read")).text,
    sections: async () =>
      Object.entries(await self.entries())
        .filter(([key]) => key.startsWith("section/"))
        .map(([key, value]) => ({ id: key.slice(8), ...value })),
    /** Where a section stands on the screen, once it rests there. */
    async place(id) {
      const { x, y } = await self.control(`enter:${id}`, true);
      return { x: Math.round(x), y: Math.round(y) };
    },
    /** Press on a line of a section, none of whose lines goes on in a row. */
    async click(id, line, options) {
      const { from } = (await self.entries())[`section/${id}`];
      const c = await self.control(`section:${id}`);
      const y = ((line - from + 0.5) * 16.5 * c.height) / c.select.height;
      await page.mouse.click(c.x + c.width * 0.3, c.y + y, options);
    },
    async shot(name) {
      const folder = process.env.AOS_TEST_SHOTS;
      if (!folder) return;
      // Panels and the camera are still on their way.
      await pause(1200);
      await page.screenshot({ path: join(folder, `${name}.png`) });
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

/** An agent in a conversation. Its model does what the prompt says. */
export async function agent(desk) {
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
