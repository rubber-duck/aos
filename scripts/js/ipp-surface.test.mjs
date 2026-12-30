// The surface of the code editor in the World: one panel that leads through a
// review, sections of code beside it and arrows between them, with screens in
// real browsers and an agent in a real conversation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, desk, editor, pause, project, until } from "./editor-desk.mjs";
import { startAppServer } from "./ipp-app-server.mjs";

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

  // One panel stands for all of those around the text.
  await user.press("surface");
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
  assert.ok(Math.abs(beside.y) < 80, "at the height of the line");
  const stays = async () => {
    const { x, y } = await apart(user, route, put);
    const moved = Math.abs(x - beside.x) + Math.abs(y - beside.y);
    assert.ok(moved < 4, JSON.stringify([beside, { x, y }]));
  };
  await until(
    "a door that is open",
    () => user.words(),
    (text) => text.includes("Go to put · src/store.ts:6"),
  );
  await user.press(`enter:${route}`);
  await user.press(`door:${route}:9`);
  const { id: check } = await user.in("check");
  await user.place(check);
  await stays();
  await user.shot("surface-calls");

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
  await user.press("surface");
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
  test(`${form} shows one after the other`, { timeout: 240000 }, async (t) => {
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
    await user.press("page:files");
    await user.press("surface");
    // The changes since the last commit, laid out.
    await user.press("layout");
    const { id: check } = await user.in("check");
    const visible = async (id) =>
      (await actions(user)).includes(`section:${id}`);
    await until("the code", () => visible(check));
    await user.shot(`surface-${screen.width}-changes`);
    // The guide is one press away, and leads back.
    await user.press("page:files");
    await until(
      "the guide",
      () => actions(user),
      (now) => now.includes("side:files"),
    );
    assert.equal(await visible(check), false);
    await user.shot(`surface-${screen.width}-guide`);
    await user.press("page:code");
    await until("the code again", () => visible(check));
    assert.deepEqual(user.failures, []);
  });
