// The surface of the code editor: sections of code in the World with arrows
// between them, and the panel of the Shell that leads through them, with screens
// in real browsers and an agent in a real conversation.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agent, desk, editor, pause, project, until } from "./editor-desk.mjs";
import { startAppServer } from "./ipp-app-server.mjs";
import { picture } from "./picture.mjs";

// More lines than a section shows at once, so that a function is one.
const room = (n) => `\n${"// Room.\n".repeat(n)}`;
const files = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: "ES2022" },
    include: ["src"],
  }),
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
${room(40)}`,
  "src/auth.ts": `const known = new Set(["ada", "ben"]);

export function check(name: string): boolean {
  return known.has(name);
}
${room(45)}`,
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
`,
  "src/main.ts": `import { route } from "./router";
${room(45)}
export function main(names: string[]): number {
  return names.filter((to) => route({ to, body: "Hello" })).length;
}
`,
};
const changed = {
  "src/auth.ts": files["src/auth.ts"].replace(
    "  return known.has(name);",
    "  return known.has(name.toLowerCase());",
  ),
};

async function begin(t) {
  const own = await project(t, files, changed);
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: own.root,
  });
  t.after(() => server.close());
  const user = await desk(t, server);
  await until(
    "the language service",
    () => user.entries(),
    (now) => now.project?.language.state === "ready",
  );
  return { ...own, server, user };
}
const actions = async (user) =>
  (await user.scene()).controls.map(({ action }) => action);
/** Where one section stands from another. The group itself can move. */
async function apart(user, from, to) {
  const [b, a] = [await user.place(to), await user.place(from)];
  return { x: b.x - a.x, y: b.y - a.y };
}
const state = async (user) => (await user.call(editor, "get-state")).state;

test("a user follows the code from section to section", {
  timeout: 400000,
}, async (t) => {
  const { user, read } = await begin(t);
  const { page } = user;

  // The list of what there is belongs to the Shell. The World has only code.
  await user.press("surface:on");
  await until(
    "the surface",
    () => state(user),
    (now) => now.surface,
  );
  const lists = ["review", "files", "problems", "results", "history"];
  await until(
    "one panel with every list",
    () => actions(user),
    (now) => lists.every((side) => now.includes(`side:${side}`)),
  );
  const { controls } = await user.scene();
  for (const { action, overlay } of controls)
    if (/^(?:side|file|folder|surface|navigator)\b/.test(action))
      assert.ok(overlay, `${action} is in the World`);

  // A place opens as the function around it, in a panel that fits it.
  const { id: route, ...own } = await user.go("router.ts:10", "route");
  assert.deepEqual([own.from, own.to], [7, 12]);
  const whole = await user.control(`section:${route}`);
  assert.ok(whole.height < 200, `${whole.height}`);
  await until(
    "the keyboard in it",
    () => state(user),
    (now) => now.typing,
  );

  // A line that calls something leads there. What was open stays in its place.
  await user.press(`door:${route}:10`);
  const { id: put } = await user.in("Store.put");
  const beside = await apart(user, route, put);
  assert.ok(beside.x > whole.width, "on the right of it");
  // The line that defines it is level with the call, three lines down.
  const scale = whole.height / whole.select.height;
  assert.ok(Math.abs(beside.y - 3 * 16.5 * scale) < 2, `${beside.y}`);
  // One that the group still slides into view is not whole yet.
  const stays = () =>
    until(
      "both where they were",
      () => apart(user, route, put),
      ({ x, y }) => Math.abs(x - beside.x) + Math.abs(y - beside.y) < 4,
    );
  await until(
    "a door that is open",
    () => user.words(),
    (text) => text.includes("Go to put · src/store.ts:6"),
  );
  // Its arrow begins below the name in the call and runs on to the edge. In the
  // other panel it goes on from there to the name that this line defines.
  const light = async (id, row, column) => {
    const { x, y } = await user.control(`section:${id}`);
    const at = [51.6 + column * 6.21, (row + 1) * 16.5].map((n) => n * scale);
    const [left, top] = [Math.round(x + at[0]), Math.round(y + at[1])];
    const pixel = await picture(page);
    return Math.max(...[-1, 0, 1].map((n) => pixel(left, top + n)[1]));
  };
  await until(
    "an arrow from the call",
    () => light(route, 3, 9.5),
    (green) => green > 120,
  );
  assert.ok((await light(route, 3, 24)) > 100, "below the rest of the line");
  assert.ok((await light(route, 3, 4)) < 80, "nothing in front of the call");
  assert.ok((await light(put, 0, 3.5)) > 120, "below what it defines");
  assert.ok((await light(put, 0, 8)) < 80, "nothing behind the name");
  await user.press(`enter:${route}`);
  await user.press(`door:${route}:9`);
  const { id: check } = await user.in("check");
  await user.place(check);
  await stays();
  await user.shot("surface-calls");

  // Every section shows what folds in it, not only the one with the caret. It
  // folds where it is, also in another file, and the panel fits what is left.
  const signs = [
    [route, 8],
    [put, 6],
    [check, 3],
  ].map(([id, line]) => `fold:section:${id}:${line}`);
  await until(
    "what folds in every section",
    () => actions(user),
    (now) => signs.every((sign) => now.includes(sign)),
  );
  const tall = async () => (await user.control(`section:${put}`)).height;
  const open = await tall();
  await user.press(signs[1]);
  await until("a folded method", tall, (now) => now < open - 20);
  await user.shot("surface-folded");
  assert.equal((await state(user)).section, check);
  await user.press(signs[1]);
  await until("the open method", tall, (now) => Math.abs(now - open) < 2);
  await stays();

  // A press in the code goes on in that section, and the keys go there.
  await user.click(put, 7);
  await user.in("Store.put");
  await until(
    "the keyboard",
    () => state(user),
    (now) => now.typing,
  );
  await page.keyboard.press("End");
  await page.keyboard.type(" // last");
  await until(
    "what was typed",
    () => user.text("src/store.ts"),
    (text) => text.includes("this.all.push(message); // last\n"),
  );
  // A new line makes the panel larger. What is above stays.
  const { height } = await user.control(`section:${put}`);
  await page.keyboard.press("Enter");
  await page.keyboard.type("// more");
  await until(
    "a larger section",
    () => user.sections(),
    (now) => now.find((s) => s.id === put).to === 10,
  );
  await until(
    "a larger panel",
    () => user.control(`section:${put}`),
    (now) => now.height > height + 10,
  );
  await stays();
  // The caret does not leave its section.
  for (let n = 0; n < 6; n++) await page.keyboard.press("ArrowDown");
  const last = (at) => /^src\/store\.ts 10:/.test(at);
  await until("the caret in the last line", user.at, last);
  await pause(300);
  assert.ok(last(await user.at()), await user.at());
  assert.equal(await read("src/store.ts"), files["src/store.ts"]);

  // A comment on the line, as in the text of a file.
  await user.press("compose");
  await user.tell("Why here?");
  await until(
    "the comment",
    () => user.entries(),
    (now) =>
      Object.entries(now).some(
        ([key, { text, file }]) =>
          key.startsWith("comment/") &&
          text === "Why here?" &&
          file === "src/store.ts",
      ),
  );

  // Its uses open one after the other on the left of it, in the same place.
  await user.press(`enter:${route}`);
  await user.in("route");
  await user.press(`callers:${route}`);
  await user.press("result:1");
  const { id: main, column } = await user.in("main");
  assert.equal(column, -1);
  await user.place(main);
  await user.shot("surface-callers");

  // All of them as cards, and back to the code of one.
  await user.press("overview");
  await until(
    "no code",
    () => actions(user),
    (now) =>
      [route, put, check, main].every(
        (id) => now.includes(`enter:${id}`) && !now.includes(`section:${id}`),
      ),
  );
  await user.place(main);
  await user.shot("surface-overview");
  await user.press(new RegExp(`^enter:${check}$`));
  await user.in("check");
  await until(
    "its code",
    () => actions(user),
    (now) => now.includes(`section:${check}`),
  );

  // Whoever closes one stays near it, and the others stay in their places.
  await user.press(`shut:${check}`);
  await until(
    "a closed section",
    () => user.sections(),
    (now) => now.every(({ id }) => id !== check),
  );
  await stays();

  assert.deepEqual(user.failures, []);
});

test("the list in the Shell leads through the code and what it calls", {
  timeout: 300000,
}, async (t) => {
  const { root, user } = await begin(t);
  const { page } = user;
  /** What a press in the list can do. */
  const rows = async () =>
    (await user.scene()).controls
      .filter(({ overlay, application }) => overlay && application === editor)
      .map(({ action }) => action);
  await user.press("surface:on");
  const { id: route } = await user.go("router.ts:10", "route");

  // An open section stands below its file, and the file unfolds to the rest.
  await until("its row", rows, (now) => now.includes(`enter:${route}`));
  await user.press("outline:src/router.ts");
  const other = "symbol:14:10:src/router.ts";
  await until("a function that is not open", rows, (now) =>
    now.includes(other),
  );
  await user.shot("surface-list");

  // Below it is what the section calls, and a press opens that beside it.
  const calls = await until("its calls", rows, (now) =>
    ["3:src/auth.ts", "6:src/store.ts", "14:src/router.ts"].every((to) =>
      now.includes(`call:${route}:${to}`),
    ),
  );
  assert.equal(
    calls.filter((action) => action.startsWith("call:")).length,
    3,
    "every function once",
  );
  await user.press(`call:${route}:6:src/store.ts`);
  const { id: put } = await user.in("Store.put");
  const { x } = await apart(user, route, put);
  assert.ok(x > 100, "on the right of it");
  const links = Object.values(await user.entries()).filter(
    (entry) => entry?.from?.section === route,
  );
  assert.deepEqual(links, [], "a call needs no arrow of its own");
  // What leads here is the way back.
  const words = await until(
    "the graph in words",
    () => user.words(),
    (text) => /section with the user "Store\.put"/.test(text),
  );
  assert.match(words, /open section "route" · detail src\/router\.ts:7/);

  // The pointer on a row lights up its section in the World.
  const tools = async () => (await actions(user)).includes(`shut:${route}`);
  assert.equal(await tools(), false);
  const { y, ...row } = await user.control(`enter:${route}`);
  await page.mouse.move(row.x + 60, y + row.height / 2);
  await until("the section of that row", tools);
  await user.press(`enter:${route}`);
  await user.in("route");

  // The first choice of something that is not open opens it.
  await user.press(other);
  await user.in("deliver");

  // The World has all of the screen while the list is closed.
  const wide = async () => (await user.find("board")).width;
  const before = await wide();
  await page.keyboard.press("Control+b");
  await until("a closed list", rows, (now) => !now.includes("side:files"));
  await until("more room", wide, (now) => now > before + 100);
  await user.shot("surface-list-closed");
  await user.press("navigator");
  await until("the list", rows, (now) => now.includes("side:files"));
  await until("the same room as before", wide, (now) => now === before);

  // Closing it does not end a search.
  const searches = async () =>
    (await user.scene()).controls.some(({ editor }) => editor?.key === "find");
  await page.keyboard.press("Control+k");
  await until("the search", searches);
  await page.keyboard.press("Control+b");
  await until("a closed list", rows, (now) => !now.includes("side:files"));
  assert.ok(await searches(), "still the search");
  await page.keyboard.press("Control+b");
  await until("the list", rows, (now) => now.includes("side:files"));
  await page.keyboard.press("Escape");

  // Who comes to the window first and works in it then finds the code beside
  // the list, and not below it.
  const left = async () => (await user.find("board")).x;
  const beside = await left();
  await page.mouse.click(650, 40);
  await until("no window in front", rows, (now) => !now.length);
  await page.keyboard.press("1");
  await until("the window in the middle", left, (now) => now < beside - 100);
  await user.press(new RegExp(`^section:${route}$`));
  await until("the list again", rows, (now) => now.includes("side:files"));
  await until("the code beside it", left, (now) => now === beside);

  // A file that is gone has no functions to open. Its old text shows alone.
  await rm(join(root, "src/main.ts"));
  await user.press("refresh");
  await user.press("listing:changed");
  await user.press("changes:src/main.ts");
  await until(
    "the text that is gone",
    () => state(user),
    ({ view, surface }) => view === "changes" && !surface,
  );
  await until(
    "its row",
    () => user.words(),
    (text) => /file "main\.ts" · deleted.*\[selected/.test(text),
  );
  await user.shot("surface-gone");
  assert.deepEqual(user.failures, []);
});

test("an agent lays out a flow and the user decides on a proposal", {
  timeout: 400000,
}, async (t) => {
  const { user } = await begin(t);
  const codex = await agent(user);
  for (const role of ["editor-reviewer", "screen-reader", "screen-highlighter"])
    await codex.role(role);

  // Its flow brings the surface along, because the user does nothing else.
  const flow = await codex.ask("review", {
    op: "flow",
    title: "A message on its way",
    sections: [
      {
        key: "route",
        file: "src/router.ts",
        symbol: "route",
        note: "All begins here",
      },
      { key: "check", file: "src/auth.ts", symbol: "check" },
      {
        key: "put",
        file: "src/store.ts",
        symbol: "Store.put",
        note: "Kept until read",
      },
      { key: "get", file: "src/store.ts", symbol: "Store.get" },
      { key: "main", file: "src/main.ts", symbol: "main" },
      { key: "deliver", file: "src/router.ts", symbol: "deliver" },
    ],
    links: [{ from: "put", to: "get", note: "through the list" }],
  });
  assert.equal(flow.status, "ok", JSON.stringify(flow));
  const { route, put } = flow.sections;
  await until(
    "the surface",
    () => state(user),
    (now) => now.surface,
  );
  await user.in("route");
  const words = await until(
    "its flow in words",
    () => user.words(),
    (text) => text.includes("A message on its way"),
  );
  assert.match(words, /0 of 6 read/);
  // It says why a section is there, and what no service has found.
  assert.match(words, /section of code "route, .* All begins here"/);
  const links = Object.entries(await user.entries()).filter(([key]) =>
    key.startsWith("link/"),
  );
  assert.deepEqual(
    links.map(([, { by, note }]) => [by.kind, note]),
    [["agent", "through the list"]],
  );
  await user.shot("surface-flow");

  // Whoever goes on has read the last one.
  await user.press("step:next");
  await user.in("check");
  await until(
    "one that is read",
    () => user.words(),
    (text) => text.includes("1 of 6 read"),
  );
  assert.equal((await user.entries())[`section/${route}`].seen, true);
  await user.press("overview");
  await user.press("step:next");
  await user.in("Store.put");
  // The overview stays while the user goes through the flow.
  assert.ok(!(await actions(user)).includes(`section:${put}`));
  await user.shot("surface-flow-overview");
  await user.press(new RegExp(`^enter:${put}$`));
  await until(
    "its code",
    () => actions(user),
    (now) => now.includes(`section:${put}`),
  );

  // The agent points at a line of a section, as at any other thing.
  const { text } = await until(
    "the section in what the agent reads",
    () => codex.shell("read"),
    ({ text }) => /line of code "8 this\.trim/.test(text),
  );
  const [, line] = /^\s*(\d+) line of code "8 this\.trim/m.exec(text);
  await codex.shell("focus", { elements: [Number(line)], note: "Too late" });
  const { senses } = await until(
    "a frame",
    user.scene,
    ({ senses }) => senses.pointing.things.length,
  );
  assert.equal(senses.pointing.things[0].id, line);
  await user.shot("surface-pointing");

  // A line of the list in the Shell can have its frame too.
  const list = (await codex.shell("read")).text;
  const [, step] = /^\s*(\d+) section to read "Store\.get/m.exec(list);
  await codex.shell("focus", { elements: [Number(step)], note: "Then this" });
  await until(
    "a frame in the list",
    async () => {
      const { overlay } = await user.scene();
      return overlay.parts.filter(
        ({ group, x, w }) => group === "mark:all" && x < 60 && w > 200,
      );
    },
    (lines) => lines.length >= 2,
  );
  await user.shot("surface-pointing-list");

  // A proposal comes as the sections that it would change.
  const { proposal } = await codex.ask("review", {
    op: "propose",
    title: "Keep fewer",
    files: [
      {
        file: "src/store.ts",
        changes: [{ old: "length > 100", text: "length > 10" }],
      },
      {
        file: "src/router.ts",
        changes: [
          {
            old: "  return deliver(message);",
            text: "  const done = deliver(message);\n  return done;",
          },
        ],
      },
    ],
  });
  await user.press(`proposal:${proposal}`);
  await user.in("Store.trim");
  await until(
    "a comparison",
    () => state(user),
    (now) => now.view === "changes",
  );
  await user.shot("surface-proposal");
  await user.press(`accept:${proposal}:0:src/store.ts`);
  await until(
    "the change",
    () => user.text("src/store.ts"),
    (now) => now.includes("length > 10)"),
  );
  await user.press(`reject:${proposal}:0:src/router.ts`);
  await until(
    "a decided proposal",
    () => user.entries(),
    (now) => now[`proposal/${proposal}`].state !== "open",
  );
  await until(
    "the text again",
    () => state(user),
    (now) => now.view === "code",
  );

  assert.deepEqual(user.failures, []);
});

test("a review of many files stays in reach", {
  timeout: 300000,
}, async (t) => {
  // Every file calls the next one, in rows of six.
  const many = Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => {
      const next = i % 6 < 5 && `part${i + 1}`;
      return [
        `src/part${i}.ts`,
        `${next ? `import { ${next} } from "./${next}";\n\n` : ""}export function part${i}(n: number): number {
  return ${next ? `n > 0 ? ${next}(n - 1) : 0` : "n"};
}
`,
      ];
    }),
  );
  const own = await project(t, files, { ...changed, ...many });
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: own.root,
  });
  t.after(() => server.close());
  const user = await desk(t, server, { width: 1920, height: 1080 });
  const refused = [];
  user.page.on("console", (message) => {
    if (/queue full|did not answer|Could not go on/.test(message.text()))
      refused.push(message.text());
  });
  // The state is longer than one answer.
  const entries = async () => {
    const all = {};
    for (let after; ; ) {
      const page = await user.read("state", { ...(after && { after }) });
      Object.assign(all, page.entries);
      after = page.cursor;
      if (!page.more) return all;
    }
  };
  await until(
    "the language service",
    entries,
    (now) => now.project?.language.state === "ready",
  );
  // This leads from the view of one file to the sections.
  await user.press("side:review");
  await user.press("layout");
  const laid = await until(
    "the flow",
    entries,
    (now) => now.user.section && !now["laying/changes"],
    900,
  );
  const flow = Object.entries(laid).find(([key]) => key.startsWith("flow/"));
  assert.equal(flow[1].sections.length, 61);
  const columns = flow[1].sections.map(
    ({ section }) => laid[`section/${section}`].column,
  );
  assert.equal(Math.max(...columns), 5);
  // The way on stands above the list, which is longer than the panel.
  await user.press("step:next");
  await user.press("overview");
  const twice = (all) =>
    all.filter(
      (action, i) => action.startsWith("enter:") && all.indexOf(action) !== i,
    );
  const cards = await until(
    "the cards",
    () => actions(user),
    (now) => twice(now).length > 25,
  );
  await user.shot("surface-many");
  const [last] = twice(cards).slice(-1);
  const id = last.slice(6);
  await user.press(last);
  await until(
    "its code",
    () => actions(user),
    (now) => now.includes(`section:${id}`),
  );
  // What the Shell reads out can end before the last line.
  await until(
    "its text",
    () => user.words(),
    (text) => /added line "\+ (?:import|export) /.test(text),
  );
  assert.deepEqual(refused, []);
  assert.deepEqual(user.failures, []);
});

for (const [form, screen] of Object.entries({
  "a narrow window": { width: 760, height: 700 },
  "a phone": {
    ...{ width: 390, height: 844, hasTouch: true, isMobile: true },
    deviceScaleFactor: 2,
  },
}))
  test(`${form} shows the code, and the list over it`, {
    timeout: 240000,
  }, async (t) => {
    const own = await project(t, files, changed);
    const server = await startAppServer(undefined, {
      chatFixture: true,
      project: own.root,
    });
    t.after(() => server.close());
    const user = await desk(t, server, screen);
    await until(
      "the language service",
      () => user.entries(),
      (now) => now.project?.language.state === "ready",
    );
    // The list lies over the World. What the user chooses there closes it.
    const listed = async () => (await state(user)).list;
    await until("the list, since nothing is open", listed);
    await user.press("surface:on");
    await user.press("navigator");
    // The changes since the last commit, laid out.
    await user.press("side:review");
    await user.press("layout");
    const { id: check } = await user.in("check");
    await until("only the code", listed, (now) => !now);
    await user.control(`section:${check}`);
    await user.shot(`surface-${screen.width}-changes`);
    await user.press("navigator");
    await until("the list again", listed);
    await user.press("side:files");
    await user.shot(`surface-${screen.width}-list`);
    await user.press("navigator");
    await until("the code again", listed, (now) => !now);
    assert.deepEqual(user.failures, []);
  });
