import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { widthOf } from "../../packages/ipp/letters.ts";

const { outputFiles } = await build({
  stdin: {
    contents:
      'export { ChatModel } from "./model"; export { markdown } from "./markdown"; export { transcript } from "./transcript";',
    resolveDir: "apps/ipp/chat",
  },
  alias: { "@ipp/letters": "./packages/ipp/letters.ts" },
  bundle: true,
  format: "esm",
  write: false,
});
const { ChatModel, markdown, transcript } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

const text = (row) => row.runs.map((r) => r.text).join("");

test("Markdown styles survive wrapping, and unclosed output and input stay readable", () => {
  const lines = markdown(
    "# Summary\n**bold** and *italic* plus **_both_**\n`**literal**` ~~obsolete~~ [Docs](https://aos.test)\n\\*escape\\* app_chat_id **stream",
    40,
  );
  const runs = lines.flatMap((r) => r.runs);
  assert.equal(lines[0].kind, "heading");
  assert.ok(runs.find((r) => r.text === "bold").bold);
  assert.ok(runs.find((r) => r.text === "italic").italic);
  assert.ok(runs.find((r) => r.text === "both" && r.italic && r.bold));
  assert.ok(runs.find((r) => r.text === "**literal**").code);
  assert.ok(runs.find((r) => r.text === "obsolete").strike);
  assert.ok(runs.find((r) => r.text === "Docs").link);
  assert.equal(text(lines.at(-1)), "*escape* app_chat_id **stream");
  assert.equal(text(markdown("**raw input**", 40, true)[0]), "**raw input**");
  // A word without an end is broken between its characters.
  const long = markdown("**" + "🌤".repeat(90) + "**", 10);
  assert.ok(long.length > 1);
  assert.equal(long.map(text).join(""), "🌤".repeat(90));
  for (const row of long) {
    assert.match(text(row), /^(?:🌤)+$/u);
    assert.ok(widthOf(text(row), { size: 1 }) <= 10);
    assert.ok(row.runs[0].bold);
  }
});

test("tables wrap, align and preserve escaped pipes within the canvas", () => {
  const source =
    "| Key | Description | Count |\n| :-- | :--: | --: |\n| A | **long text** with \\| | 3 |\n| B | small | 123 |";
  const rows = markdown(source, 13);
  assert.equal(rows[0].kind, "header");
  assert.ok(rows.some((row) => row.kind === "table" && !row.end));
  assert.ok(rows.flatMap((r) => r.runs).some((r) => r.text.includes("|")));
  for (const row of rows) {
    assert.equal(row.tableWidth, 13);
    for (const run of row.runs) assert.ok(run.x + run.width <= 13);
    for (const run of row.runs.filter((r) => /^\d+$/.test(r.text)))
      assert.ok(Math.abs(run.x + run.width - 12.5) < 1e-9);
  }
});

test("code, list and quote blocks keep their boundaries", () => {
  const rows = markdown(
    "~~~ts\n  **x**\n~~~\n- a long message that wraps\n> text",
    7,
  );
  assert.equal(text(rows[0]), "  **x**");
  assert.equal(rows[0].kind, "code");
  assert.equal(rows[1].runs[0].text, "•");
  // What goes on stands below the words, not below the mark.
  assert.equal(rows[2].runs[0].x, rows[1].runs[1].x);
  assert.equal(rows.at(-1).kind, "quote");
});

test("large conversations paint only the visible rows and reflow at phone widths", () => {
  const messages = Array.from({ length: 64 }, (_, i) => [
    { prompt: "Prompt " + i },
    { text: "**Answer** " + i + " " + "word ".repeat(600) },
  ]).flat();
  const wide = transcript(messages, false);
  const phone = transcript(messages, true);
  assert.ok(phone.total > wide.total);
  const parts = [];
  const { hits } = wide.paint(parts, {}, 66, 0, 19);
  assert.deepEqual(hits, [
    { index: 0, y: 66, height: wide.step },
    { index: 1, y: 66 + wide.step * 2, height: wide.step * 17 },
  ]);
  assert.ok(parts.some((p) => p.bold && p.label === "Answer"));
  assert.ok(parts.every((p) => p.y < 66 + 19 * wide.step));
  assert.ok(parts.length < 30);
  messages[messages.length - 1] = { text: "Final" };
  assert.ok(transcript(messages, true).total < phone.total);
});

test("the speaker gutter moves above the text on phones and skips pending turns", () => {
  const messages = [
    { prompt: "Question" },
    { status: "accepted" },
    { text: "Answer" },
  ];
  for (const phone of [false, true]) {
    const { paint, step } = transcript(messages, phone, "Claude");
    const parts = [];
    const { hits } = paint(parts, {}, 84, 0, 20);
    const part = (label) => parts.find((p) => p.label === label);
    assert.deepEqual(
      hits.map((h) => h.index),
      [0, 2],
    );
    for (const [i, name, body] of [
      [0, "You", "Question"],
      [1, "Claude", "Answer"],
    ]) {
      assert.equal(part(name).y, hits[i].y);
      assert.equal(part(name).x, phone ? 26 : 50);
      assert.equal(part(body).x, phone ? 26 : 100);
      assert.equal(part(body).y, part(name).y + (phone ? step : 0));
      assert.equal(hits[i].height, step * (phone ? 2 : 1));
    }
  }
});

test("clipped messages return their visible height and tables only draw horizontal separators", () => {
  const messages = [
    {
      text: "First line\n\n| Stage | Before | Now |\n| --- | ---: | ---: |\n| Compile | 18s | 10s |\n| Bundle | 3s | 2s |\n\nLast line",
    },
  ];
  const { paint, step } = transcript(messages, false);
  const parts = [];
  const { hits } = paint(parts, { focus: [1, 0, 0] }, 60, 2, 5);
  assert.deepEqual(hits, [{ index: 0, y: 60, height: 5 * step }]);
  assert.ok(parts.some((p) => p.label === "Codex" && p.y === 60));
  const table = parts.filter((p) => p.x >= 100 && p.width);
  assert.ok(table.every((p) => p.width > p.height && p.x + p.width <= 460));
  assert.equal(table.filter((p) => p.height <= 1).length, 3);
  assert.deepEqual(table[0].color, [1, 0, 0]);
});

test("timestamp reveal keeps a clipped message in place and ignores stale requests", () => {
  for (const phone of [false, true]) {
    const { paint } = transcript(
      [{ text: "A long line of words ".repeat(120), timestamp: 123 }],
      phone,
    );
    const metadata = {
      index: 0,
      time: 123,
      date: "17 Dec 2026",
      clock: "13:40:23",
    };
    const parts = [],
      hovered = [],
      stale = [];
    const [normal] = paint(parts, {}, 90, 6, 8).hits;
    const [active] = paint(hovered, {}, 90, 6, 8, metadata).hits;
    paint(stale, {}, 90, 6, 8, { ...metadata, time: 122 });
    assert.deepEqual(stale, parts);
    assert.deepEqual(active, { ...normal, inline: true });
    const stamp = hovered.find((p) => p.label?.includes(metadata.clock));
    assert.ok(
      stamp && stamp.y >= active.y && stamp.y < active.y + active.height,
    );
    assert.deepEqual(
      hovered.filter((p) => p !== stamp),
      parts,
    );
    assert.ok(parts.some((p) => p.label === "Codex" && p.y === 90));
  }
});

test("steps fold into the one that matters, and open to the rest with their reasons", () => {
  const tools = [
    {
      name: "aos_read_skill",
      kind: "read",
      text: "Read the skill aos-build-actor",
      status: "completed",
      elapsedMs: 1620,
    },
    {
      name: "aos_send",
      kind: "ask",
      text: "Asked Packages to publish a package",
      status: "failed",
      reason: "No access",
      elapsedMs: 4,
    },
    { name: "list", status: "running" },
  ];
  const messages = [{ status: "completed", text: "Done", tools }];
  const closed = transcript(messages, false);
  const expanded = transcript(messages, false, "Codex", new Set([0]));
  assert.equal(expanded.total - closed.total, 3);
  const compact = [],
    parts = [],
    scrolled = [];
  const labels = (parts) => parts.map((p) => p.label).filter(Boolean);
  const before = closed.paint(compact, {}, 80, 0, 10);
  assert.ok(before.hits[0].tools);
  assert.deepEqual(labels(compact), [
    "Codex",
    "1 failed",
    "3 steps",
    "Asked Packages to publish a package",
    "Done",
  ]);
  const after = expanded.paint(parts, {}, 80, 0, 10);
  // The list opens in its own gap. What follows it moves by the same height.
  const [shut] = before.folds,
    [open] = after.folds;
  assert.deepEqual(open, { ...shut, open: true, height: 3 * expanded.step });
  const at = (parts, label) => parts.find((p) => p.label === label).y;
  assert.equal(at(parts, "Done") - at(compact, "Done"), open.height);
  const steps = [
    "Read the skill aos-build-actor",
    "Asked Packages to publish a package",
    // An older agent sends no words, only the name of the tool.
    "Used list",
  ];
  for (const step of steps)
    assert.ok(
      at(parts, step) >= open.y && at(parts, step) < open.y + open.height,
      step,
    );
  assert.equal(parts.find((p) => p.turns).turns, open.id);
  // Time shows where it was long enough to notice, and a reason beside a step
  // that failed.
  assert.ok(labels(parts).includes("1.6 s"));
  assert.equal(at(parts, "No access"), at(parts, steps[1]));
  assert.ok(!labels(parts).some((label) => /\bms\b|[KM]iB|bytes/.test(label)));
  assert.equal(expanded.paint(scrolled, {}, 80, 2, 1).hits[0].tools, undefined);
  assert.ok(labels(scrolled).includes(steps[1]));
  assert.ok(!labels(scrolled).some((l) => l === steps[0] || l === steps[2]));
  // A page that is about to move also has the rows that come into view.
  const spare = [];
  const { hits } = expanded.paint(spare, {}, 80, 2, 1, undefined, {
    above: 2,
    below: 4,
  });
  assert.equal(hits[0].tools, undefined);
  for (const label of [...steps, "Done"])
    assert.ok(labels(spare).includes(label), label);
});

test("a turn names its current step at its end, and equal or similar steps share a line", () => {
  const read = (path) => ({
    kind: "read",
    text: "Read " + path,
    status: "completed",
  });
  const ask = {
    kind: "ask",
    text: "Asked Importer to check",
    name: "aos_send",
  };
  const running = { ...ask, text: "Asked Importer to run", status: "running" };
  const tools = [
    read("a.rs"),
    read("b.rs"),
    read("c.rs"),
    { ...ask, status: "completed" },
    { ...ask, status: "completed" },
    running,
  ];
  const labels = (message, live, expanded = new Set([0])) => {
    const parts = [];
    const { paint, total } = transcript(
      [message],
      false,
      "Codex",
      expanded,
      live,
    );
    const { now } = paint(parts, {}, 0, 0, 30);
    return { now, total, all: parts.map((p) => p.label).filter(Boolean) };
  };
  const live = labels({ status: "streaming", tools }, "Asked Importer to run");
  // The step that runs has its own line and is not in the list as well.
  assert.deepEqual(live.all, [
    "Codex",
    "5 steps",
    "Read a.rs, b.rs, c.rs",
    "×2",
    "Asked Importer to check",
    "Asked Importer to run",
  ]);
  assert.ok(live.now > 0);
  // The only step needs nothing to open.
  const one = labels({ status: "completed", text: "Hi", tools: [ask] }, "");
  assert.equal(one.now, undefined);
  assert.deepEqual(one.all, ["Codex", "Asked Importer to check", "Hi"]);
  // A stop is no failure, and says what stays only if something was done.
  const stopped = (tools) =>
    labels({ status: "stopped", text: "Half", tools }, "").all.at(-1);
  assert.equal(stopped([]), "Stopped by you.");
  assert.equal(stopped([read("a.rs")]), "Stopped by you.");
  assert.equal(
    stopped([{ ...ask, status: "stopped" }]),
    "Stopped by you. What it already did stays done.",
  );
});

test("a twelve-session stack keeps its own order, dismissal, reading position and attention", () => {
  const provider = { id: "builder", label: "Builder" };
  const chats = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    provider: provider.id,
    address: "/server/builder/" + i,
    title: "Build " + i,
    model: "default",
    effort: "default",
    status: "ready",
    count: 0,
  }));
  const state = new ChatModel([provider], chats);
  const ids = () => state.stack.map((c) => c.id);
  const original = ids();
  const open = (i, beside = false) =>
    state.result({ status: "history", chat: chats[i], messages: [], beside });
  open(6);
  state.first = 63;
  state.stackPosition = 4;
  const draft = state.binding(state.active);
  open(10, true);
  assert.equal(state.binding(state.active), draft);
  assert.equal(state.first, 63);
  assert.ok(!ids().includes("10"));
  state.stackPosition = 2;
  state.press("return");
  assert.deepEqual(ids(), original);
  assert.equal(state.stackPosition, 4);
  state.result({ status: "listed", chats: chats.slice().reverse() });
  assert.deepEqual(ids(), original);
  state.result({ status: "completed", address: chats[9].address });
  state.result({ status: "failed", address: chats[4].address });
  assert.deepEqual([...state.unread], ["9", "4"]);
  assert.equal(state.binding(state.active), draft);
  open(9);
  assert.deepEqual([...state.unread], ["4"]);
  assert.deepEqual(ids(), original);
  state.press("first");
  assert.equal(ids()[0], "9");
  const next = state.press("close");
  assert.equal(next.action, "open");
  assert.ok(!ids().includes("9"));
  state.result({ status: "listed", chats });
  assert.ok(!ids().includes("9"));
  assert.equal(state.chats.length, 12);
  state.query = "build 11";
  assert.deepEqual(
    state.matches.map((c) => c.id),
    ["11"],
  );
  open(6);
  assert.equal(state.first, 63);
  assert.ok(!state.prompt({ address: chats[9].address, prompt: "wrong chat" }));
});

test("the floor of Chat has the light of what waits only for that, and a turn that broke off is a failure", () => {
  const provider = { id: "builder", label: "Builder" };
  const looks = (chat) => {
    const state = new ChatModel(
      [provider],
      [{ id: "1", provider: "builder", address: "/server/builder/1", ...chat }],
    );
    state.active = state.chats[0];
    return [state.floor, state.seen];
  };
  // The user knew of it before the page was loaded again.
  for (const status of ["failed", "unavailable", "interrupted", "unknown"])
    assert.deepEqual(looks({ status }), ["error", true], status);
  assert.deepEqual(looks({ status: "stopped", held: true }), [null, true]);
  assert.deepEqual(looks({ status: "completed", held: true }), [
    "attention",
    true,
  ]);
  const state = new ChatModel(
    [provider],
    [
      {
        ...{ id: "1", provider: "builder", address: "/server/builder/1" },
        status: "streaming",
      },
    ],
  );
  state.active = state.chats[0];
  state.result({ status: "failed", address: "/server/builder/1" });
  assert.deepEqual([state.floor, state.seen], ["error", false]);
});

test("provider history drops stale searches and keeps reuse, destination and prompts scoped to a provider", () => {
  const providers = ["one", "two"].map((id) => ({
    id,
    label: id,
    discover: false,
    persistent: true,
  }));
  const state = new ChatModel(providers, []);
  assert.equal(state.press("library"), null);
  state.canExplore = true;
  const earlier = state.press("library");
  const latest = state.press("libraryAgent:two");
  state.result({
    ...earlier,
    status: "library",
    items: [{ id: "unexpected" }],
    total: 1,
  });
  assert.equal(state.libraryLoading, true);
  assert.deepEqual(state.library, []);
  state.result({
    ...latest,
    status: "library",
    items: [{ id: "test", original: false }],
    total: 28,
  });
  assert.equal(state.libraryLoading, false);
  assert.equal(state.press("select:test"), null);
  assert.equal(state.press("original"), null);
  assert.equal(state.view, "resume");
  assert.equal(state.press("copy").provider, "two");
  state.press("destination");
  state.press("saved");
  const page = state.press("older");
  assert.equal(page.offset, 24);
  const search = state.browse(0, "query");
  state.result({ ...page, status: "library", items: [], total: 28 });
  assert.equal(state.libraryLoading, true);
  state.result({
    ...search,
    status: "library",
    items: [{ id: "shared", original: true }],
    total: 1,
  });
  state.press("select:shared");
  const linked = {
    id: "linked",
    source: "shared",
    mode: "original",
    provider: "two",
    address: "/server/two/linked",
    count: 1,
    status: "ready",
  };
  state.chats = [
    { ...linked, id: "other", provider: "one", address: "/server/one/other" },
    linked,
  ];
  assert.deepEqual(state.press("original"), {
    action: "open",
    address: linked.address,
  });
  state.result({ status: "history", chat: linked, messages: [] });
  assert.equal(
    state.prompt({ address: linked.address, prompt: "Confirmed" }).writeTo,
    "shared",
  );
});

test("a waiting message that is gone keeps what was typed and can go out again", () => {
  const address = "/server/codex/a";
  const chat = {
    id: "a",
    provider: "codex",
    address,
    title: "A",
    status: "streaming",
    request: "local-1:2:3",
    stop: true,
    count: 1,
  };
  const state = new ChatModel([{ id: "codex", label: "Codex" }], [chat]);
  const item = { id: "0123456789abcdef", text: "First" };
  state.result({ status: "history", chat, messages: [], queue: [item] });
  // The command for a stop names the turn, so it cannot end the next one.
  assert.ok(state.stoppable);
  const steered = (type, outcome, more = {}) =>
    state.result({ status: "steered", type, address, outcome, ...more });
  assert.equal(state.press("edit:" + item.id).type, "chat.queue.open");
  steered("chat.queue.open", "editing", { id: item.id, prompt: "First" });
  assert.deepEqual(state.editing, { id: item.id, prompt: "First" });
  const save = state.save("First, better");
  assert.equal(save.type, "chat.queue.change");
  steered("chat.queue.change", "gone", { id: item.id, prompt: save.prompt });
  assert.equal(state.editing.gone, true);
  state.result({ status: "streaming", address, chat, queue: [] });
  assert.deepEqual(
    state.waiting.map(({ id }) => id),
    [item.id],
  );
  // While a turn runs it waits as a new message. Refused, it stays.
  assert.equal(
    state.prompt({ address, prompt: "First, better" }).action,
    "queue",
  );
  steered("chat.send", "busy");
  assert.ok(state.editing && state.notice);
  steered("chat.send", "queued");
  assert.equal(state.editing, undefined);
  assert.deepEqual(state.waiting, []);
});
