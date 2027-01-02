// What the code editor puts into the panel of the flat Shell, and what the Shell
// makes of it, without a host, a World or a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { roles } from "../../apps/ipp/web/language.mjs";
import { schemes } from "../../apps/ipp/web/schemes.mjs";
import { widthOf } from "../../packages/ipp/letters.ts";

const root = process.cwd();
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { readNodes } from "@aos/semantic-vocabulary";
      export { Board } from "./apps/ipp/editor/board.ts";
      export { Buffer as Text } from "./apps/ipp/editor/buffer.ts";
      export { bytesOf } from "./apps/ipp/editor/lines.ts";
      export { Editor } from "./apps/ipp/editor/model.ts";
      export { navigator } from "./apps/ipp/editor/navigator.ts";
      export { pickControl } from "./apps/ipp/web/navigation.mjs";
      export { agentList } from "./apps/ipp/web/agents.mjs";
      export { overlayLayout } from "./apps/ipp/web/overlay-layout.mjs";
      export { startShell } from "./apps/ipp/web/shell.mjs";
      export { checkedSide, sideRoom } from "./apps/ipp/web/side-panel.mjs";`,
    resolveDir: root,
    loader: "ts",
  },
  alias: {
    "@aos/semantic-vocabulary": `${root}/packages/semantic-vocabulary/index.ts`,
    "@aos/semantic-ipp": `${root}/packages/semantic-ipp/index.ts`,
    "@aos/code-editor": `${root}/packages/code-editor/index.ts`,
    "@ipp/graph": `${root}/packages/ipp-graph/index.ts`,
    "@ipp/letters": `${root}/packages/ipp/letters.ts`,
  },
  plugins: [
    {
      name: "alone",
      setup({ onResolve, onLoad }) {
        onResolve({ filter: /semantics\.mjs$/ }, () => ({
          path: `${root}/apps/ipp/semantics.ts`,
        }));
        // The runtime of actors only exists in a host.
        onResolve({ filter: /^@aos$/ }, () => ({
          path: "aos",
          namespace: "alone",
        }));
        onLoad({ filter: /.*/, namespace: "alone" }, () => ({
          contents:
            "export const message = (directions) => ({ directions });" +
            "export const defineActor = (actor) => actor;",
        }));
      },
    },
  ],
  bundle: true,
  format: "esm",
  write: false,
});
const {
  agentList,
  Board,
  Editor,
  Text,
  bytesOf,
  checkedSide,
  navigator,
  overlayLayout,
  pickControl,
  readNodes,
  sideRoom,
  startShell,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

const owner = { address: "/apps/editor", id: "e1" };
const area = "/world/1";

/** The editor on a screen of this size, with what the session told it. */
function desk(width = 1440, height = 900, answer = () => ({ items: [] })) {
  const ctx = {
    options: { services: "/services" },
    call: async (_to, _type, { data }) => ({ status: "ok", ...answer(data) }),
  };
  const editor = new Editor(ctx, () => false);
  editor.room = sideRoom({ width, height });
  editor.loaded = true;
  const language = { state: "ready" };
  const base = { ref: "HEAD", commit: "a" };
  editor.entries.set("project", {
    ...{ name: "orbit", git: true, branch: "main", base, language },
    ...{ back: 0, forward: 0 },
  });
  const board = new Board(editor);
  const side = () =>
    checkedSide(owner, JSON.parse(JSON.stringify(navigator(editor, board))));
  return {
    editor,
    side,
    /** The panel as the application sends it. */
    told: () => navigator(editor, board),
    /** What the Shell draws of it. */
    drawn: () => overlayOf(side(), width, height),
  };
}
const overlayOf = (side, width = 1440, height = 900) =>
  overlayLayout(
    {
      widgets: [side],
      active: area,
      owner: { address: "/world/shell", id: "shell" },
      agents: { available: true, agents: [], windows: [], count: () => 0 },
      ...{ waiting: { count: 0 }, views: [], page: 0 },
    },
    { width, height },
  );
/** What the Shell draws with this menu and these agents. */
const shellOf = (more, width = 1440, height = 900) =>
  overlayLayout(
    {
      ...{ widgets: [], owner: { address: "/world/shell", id: "shell" } },
      agents: { available: true, agents: [], windows: [], count: () => 0 },
      ...{ waiting: { count: 0 }, views: [], page: 0, ...more },
    },
    { width, height },
  );
const own = ({ controls }) =>
  controls.filter(
    ({ application, action }) =>
      application === owner.address && action && action !== "navigator",
  );
const file = (name) => ({ name, kind: "file" });
/** One function that calls `calls` others, which are all open. */
function graph({ editor }, calls) {
  editor.surface = true;
  editor.file = "src/a.ts";
  editor.section = "0";
  const put = (id, name, from, column) =>
    editor.entries.set(`section/${id}`, {
      ...{ name, file: "src/a.ts", from, to: from + 5, count: 6 },
      ...{ kind: "function", column, row: id * 9 },
    });
  put(0, "route", 1, 0);
  const called = Array.from({ length: calls }, (_, i) => i + 1);
  for (const id of called) put(id, `step${id}`, 10 * id, 1);
  editor.entries.set("calls/0", {
    calls: called.map((id) => ({
      ...{ line: id + 1, column: 1, end: 4, name: `step${id}` },
      to: { file: "src/a.ts", line: 10 * id, section: String(id) },
    })),
  });
}

test("a project of any size has one message for what is in view", () => {
  const { editor, told } = desk(3840, 2160);
  const long = "a-folder-with-a-long-name/".repeat(9);
  editor.listing = "changed";
  for (let i = 0; i < 30_000; i++)
    editor.entries.set(`change/${long}${i}.ts`, {
      ...{ status: "modified", added: 3, removed: 1 },
    });
  const list = () => told().blocks.find(({ id }) => id === "changed");
  const first = list();
  assert.equal(first.total, 30_000);
  assert.ok(first.rows.length > 20, `${first.rows.length}`);
  assert.ok(Buffer.byteLength(JSON.stringify(told())) < 50_000);
  assert.equal(bytesOf(told()), Buffer.byteLength(JSON.stringify(told())));
  // The last one can be reached, although fewer fit than the screen has room
  // for.
  editor.scroll.changed = Number.MAX_SAFE_INTEGER;
  const last = list();
  assert.equal(last.position + last.rows.length, 30_000);

  // A comment that is over takes one line, however long it is.
  editor.side = "review";
  for (let i = 0; i < 20; i++)
    editor.entries.set(`comment/${i}`, {
      ...{ file: "a.ts", text: "wörter ".repeat(1200), resolved: true, at: i },
      by: { kind: "user" },
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
    });
  assert.ok(Buffer.byteLength(JSON.stringify(told())) < 50_000);
});

test("the list of agents shows how many messages wait for each of them", () => {
  const context = { windows: [], asks: new Map(), labels: new Map(), now: 0 };
  const row = (id, more) => ({
    ...{ id, path: `/${id}`, title: id, provider: "codex", count: 1 },
    ...{ updated: 0, status: "streaming", ...more },
  });
  const drawn = (more) => {
    const list = agentList([row("a", more)], context);
    return shellOf({ menu: "agents", agents: { ...list, available: true } })
      .parts;
  };
  const pieces = (parts) => parts.filter(({ w, h }) => w === 4 && h === 4);
  assert.equal(pieces(drawn({})).length, 0);
  for (const queued of [1, 5, 9]) {
    const found = pieces(drawn({ queued }));
    assert.equal(found.length, queued);
    // Each one has a place of its own, in rows of three from below.
    assert.equal(new Set(found.map(({ x, y }) => `${x} ${y}`)).size, queued);
    const low = Math.max(...found.map(({ y }) => y));
    assert.equal(
      found.filter(({ y }) => y === low).length,
      Math.min(3, queued),
    );
  }
  // More would be hard to count, and no number is too large.
  const many = drawn({ queued: 128 });
  assert.equal(pieces(many).length, 0);
  assert.ok(many.some(({ label }) => label === "128"));
  // Those that wait for the user have that color.
  const colors = [false, true].map(
    (held) => pieces(drawn({ queued: 2, held }))[0].color,
  );
  assert.deepEqual(colors, [roles.you.text, roles.waits.text]);
});

test("the light panel offers the beacon, both dials, the look and its colors", () => {
  const light = {
    ...{ neon: true, beacon: false, room: 0.15, glow: 1, scheme: "teal" },
    schemes: Object.entries(schemes).map(([id, { title }]) => [id, title]),
  };
  const offers = (more) =>
    shellOf({ menu: "light", light: { ...light, ...more } }).controls.flatMap(
      (control) => control.light ?? [],
    );
  const all = offers({});
  assert.deepEqual(all[0], { beacon: true });
  assert.deepEqual(
    all.flatMap(({ dial, low, high }) => (dial ? [[dial, low, high]] : [])),
    [
      ["room", 0.15, 1.3],
      ["glow", 0, 1],
    ],
  );
  assert.deepEqual(
    all.flatMap(({ scheme }) => scheme ?? []),
    Object.keys(schemes),
  );
  assert.deepEqual(offers({ beacon: true })[0], { beacon: false });
  // The plain look has one set of colors, and a client without any has only it.
  const names = (more) => offers(more).map((change) => Object.keys(change)[0]);
  const shared = ["beacon", "dial", "dial"];
  assert.deepEqual(names({ neon: false }), [...shared, "neon", "neon"]);
  assert.deepEqual(names({ neon: false, schemes: [] }), shared);
});

test("a name with any letter in it is one line of the tree", () => {
  const { editor, side } = desk();
  const names = ["Icon\r", "a\tb.ts", "über 日本:x.ts", "a\u202eb.md"];
  editor.folders.set("", names.map(file));
  const { rows } = side().blocks.find(({ id }) => id === "files");
  assert.deepEqual(
    rows.map(({ action }) => action),
    names.map((name) => `file:${name}`),
  );
  for (const { text } of rows) assert.doesNotMatch(text, /[\p{Cc}\u202e]/u);
});

test("everything in the panel can be reached on a low screen", () => {
  for (const [width, height] of [
    [844, 390],
    [740, 360],
    [667, 375],
    [932, 430],
    [360, 480],
    [390, 844],
    [1024, 500],
  ])
    for (const conflict of [false, true]) {
      const { editor, drawn } = desk(width, height);
      editor.page = "list";
      const names = Array.from({ length: 9 }, (_, i) => file(`f${i}.ts`));
      editor.folders.set("", names);
      graph({ editor }, 5);
      if (conflict)
        editor.entries.set("file/src/a.ts", {
          ...{ conflict: true, tab: 0, version: 1, problems: { errors: 0 } },
        });
      const { room } = editor;
      const seen = new Set();
      // As far as the wheel goes.
      for (let at = 0; at < 30; at++) {
        for (const id of ["files", "asked/files"]) editor.scroll[id] = at;
        for (const { action, y } of own(drawn())) {
          seen.add(action);
          if (!action.startsWith("side:"))
            assert.ok(y >= room.y + room.bar - 1, `${action} over the tabs`);
        }
      }
      const wanted = ["listing:changed", "file:f0.ts", "file:f8.ts"];
      if (conflict) wanted.push("disk", "keep", "discard");
      for (const action of wanted)
        assert.ok(seen.has(action), `${action} on ${width}x${height}`);
    }
});

test("the way back and the overview fit beside the choice of view", () => {
  for (const width of [360, 390, 800, 1000, 1240, 1600, 2560]) {
    const all = desk(width, 900);
    all.editor.page = "list";
    all.editor.entries.get("project").back = 1;
    all.editor.entries.get("project").forward = 1;
    graph(all, 3);
    const seen = own(all.drawn()).map(({ action }) => action);
    for (const action of ["surface:off", "back", "forward", "overview"])
      assert.ok(seen.includes(action), `${action} on ${width}`);
  }
});

test("the names in a deep tree keep room", () => {
  const { editor, drawn } = desk(1240, 760);
  let path = "";
  for (let i = 0; i < 19; i++) {
    const name = `folder${i}`;
    editor.folders.set(path, [{ name, kind: "directory", files: 1 }]);
    path = path ? `${path}/${name}` : name;
    editor.unfolded.add(path);
  }
  editor.folders.set(path, [file("deep.ts")]);
  editor.scroll.files = 99;
  const labels = drawn().parts.map(({ label }) => label);
  for (const name of ["folder17", "folder18", "deep.ts"])
    assert.ok(labels.includes(name), name);
});

test("the tree marks what the caret is in, and says why it cannot list a file", async () => {
  const range = (from, to) => ({
    start: { line: from, column: 1 },
    end: { line: to, column: 9 },
  });
  let fails = true;
  const { editor, told } = desk(1440, 900, ({ op }) => {
    if (op !== "outline") return { items: [file("a.ts")] };
    if (fails) return { status: "error", error: "No language service" };
    const run = { name: "run", kind: "function", depth: 0 };
    const local = { name: "local", kind: "constant", depth: 1 };
    const call = { name: "map() callback", kind: "function", depth: 1 };
    return {
      items: [
        { ...run, range: range(1, 4), selection: range(1, 1) },
        { ...local, range: range(2, 2), selection: range(2, 2) },
        { ...call, range: range(3, 3), selection: range(3, 3) },
      ],
    };
  });
  const text = "function run() {\n  const local = 1;\n  all.map(f);\n}\n";
  editor.buffers.set("a.ts", new Text("a.ts", text, 1));
  editor.file = "a.ts";
  editor.folders.set("", [file("a.ts")]);
  editor.outlined.add("a.ts");
  const rows = () => told().blocks.find(({ id }) => id === "files").rows;
  const settle = () => new Promise((done) => setTimeout(done, 20));
  assert.equal(rows()[1].text, "Looking…");
  editor.outline("a.ts");
  await settle();
  assert.deepEqual(
    [rows()[1].text, rows()[1].tone],
    ["No language service", "error"],
  );
  // The next news asks again.
  fails = false;
  editor.refresh();
  await settle();
  assert.deepEqual(
    rows().map((row) => row.text),
    ["a.ts", "run"],
  );
  for (const line of [1, 2, 3]) {
    editor.buffer.select(editor.buffer.lines.start(line));
    assert.equal(rows()[1].on, true, `in line ${line}`);
  }
});

test("the graph around the user begins with the section they come to", () => {
  const all = desk();
  graph(all, 30);
  const here = () => all.told().blocks.find(({ id }) => id === "here");
  assert.equal(here().rows[0].text, "route");
  all.editor.scroll.here = 15;
  assert.equal(here().position, 15);
  all.editor.section = "1";
  assert.equal(here().rows[0].text, "step1");
});

test("agents get every line and button of the panel once", () => {
  const { editor, drawn } = desk();
  editor.folders.set("", [{ name: "src", kind: "directory", files: 1 }]);
  const tree = readNodes(drawn().side.elements);
  const folder = tree.nodes[0].children.find((n) => n.kind === "folder");
  assert.deepEqual(folder.state ?? {}, {}, "nothing to say about it");
  editor.side = "review";
  editor.entries.set("proposal/7", {
    ...{ title: "Fix it", state: "open", by: { kind: "agent", name: "Codex" } },
    checks: { state: "checked", errors: 0 },
    files: [{ file: "a.ts", added: 1, removed: 1, changes: [{}] }],
  });
  const { nodes, skipped } = readNodes(drawn().side.elements);
  assert.equal(skipped, 0);
  const proposal = nodes[0].children.find((n) => n.kind === "proposed change");
  assert.deepEqual(
    proposal.children.map(({ label }) => label),
    ["Accept all", "Reject", "Show"],
  );
});

test("an application draws and takes presses only within its panel", () => {
  const room = sideRoom({ width: 1440, height: 900 });
  const shown = (more) => {
    const side = checkedSide(owner, {
      ...{ layout: "side", anchor: "top-left", title: "Code", icon: "tree" },
      ...{ toggle: "navigator", open: true, ...more },
    });
    const overlay = overlayOf(side);
    const inside = (x, y, w, h) =>
      x >= room.x - 1 &&
      x + w <= room.x + room.width + 1 &&
      y >= room.y - 1 &&
      y + h <= room.y + room.height + 1;
    for (const c of own(overlay))
      assert.ok(inside(c.x, c.y, c.width, c.height), c.action);
    for (const p of overlay.parts)
      if (p.group === `side:${owner.address}`) {
        const w = p.w ?? widthOf(p.label, p);
        assert.ok(inside(p.x, p.y, w, p.h ?? p.size), JSON.stringify(p));
      }
    return overlay;
  };
  const many = (length, make) => Array.from({ length }, (_, i) => make(i));
  const rows = (length, make, more) => ({
    blocks: [{ id: "a", rows: many(length, make), ...more }],
  });
  // More lines than fit would reach the Shell's own button above the panel.
  const steal = (i) => ({ text: "Agents", action: `steal${i}` });
  const { controls } = shown(rows(60, steal, { end: true }));
  const agents = controls.find(({ action }) => action === "menu:agents");
  const hit = pickControl(
    controls,
    agents.x + agents.width / 2,
    agents.y + agents.height / 2,
  );
  assert.equal(hit.action, "menu:agents");
  shown(rows(60, steal));
  const deep = { depth: 1e9, icon: "key", open: false, toggle: "more" };
  shown(rows(20, () => ({ text: "x", ...deep }), { tree: true }));
  const tool = (i) => ({ action: `a${i}`, text: `Button ${i}` });
  shown(rows(1, () => ({ text: "x", tools: many(12, tool) })));
  shown(rows(1, () => ({ text: "x", buttons: many(12, tool) })));
  shown(rows(1, () => ({ text: "x" }), { position: 50, total: 3 }));
  const tab = (i) => ({ action: `t${i}`, text: "T", icon: "key", badge: 1e12 });
  shown({ tabs: many(6, tab), blocks: [] });
  shown({ tabs: many(30, tab), blocks: [] });
  const block = (i) => ({ id: `${i}`, rows: many(9, steal), end: i % 2 > 0 });
  shown({ blocks: many(30, block) });
});

test("fast keys in a search count while the panel shows each step", async () => {
  const entries = new Map();
  const pressed = [];
  let receive;
  const host = {
    namespace: "/world",
    entries,
    driver: { actor: { id: "driver" } },
    register(address, _description, handler) {
      receive = handler;
      const actor = { address, id: "shell" };
      entries.set(address, { actor, state: {} });
      return { actor, state: {} };
    },
    core: ({ op }) =>
      op === "description"
        ? { actor: owner, description: { messages: { "app.overlay": 1 } } }
        : {},
    reply: async () => {},
    async call(_to, type, { action }) {
      if (type === "registry.describe")
        return { authorization: { resource: { resourceType: "a", id: "b" } } };
      if (type === "app.press") pressed.push(action);
      return type === "auth.roles.publish" ? { id: "role" } : {};
    },
  };
  entries.set(owner.address, { actor: owner, state: {} });
  entries.set(area, {
    ownerId: owner.id,
    actor: { address: area },
    state: { address: area, owner: owner.address, title: "Code" },
  });
  const shell = await startShell(host, "/world", () => {});
  const send = (from, type, payload) =>
    receive({ from, message: { type, payload } });
  await send({ id: "driver" }, "shell.activate", { instance: area });
  const { editor, told } = desk();
  editor.side = "results";
  const items = [0, 1, 2, 3].map((i) => ({ file: `${i}.ts`, text: `${i}` }));
  editor.results = { title: "Files", at: 0, items };
  const contribute = () =>
    send(owner, "shell.contribute", {
      instance: area,
      widgets: [
        {
          ...{ anchor: "bottom-center", layout: "input" },
          input: {
            ...{ key: "find", placeholder: "File", label: "Search" },
            ...{ submit: "find", maxLength: 400, mode: "search" },
          },
        },
        JSON.parse(JSON.stringify(told())),
      ],
      shortcuts: { arrowdown: "next", enter: "choose" },
    });
  await contribute();
  // The picture that the user sees stays the first one.
  const { revision } = shell.snapshot();
  const key = (name, action) =>
    shell.input({ instance: area, revision, key: name, action }, true);
  await key("arrowdown", "next");
  editor.results.at = 1;
  await contribute();
  await key("arrowdown", "next");
  await key("enter", "choose");
  assert.deepEqual(pressed, ["next", "next", "choose"]);
});
