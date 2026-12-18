import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents:
      'export { ChatModel } from "./model"; export { markdown } from "./markdown"; export { transcript } from "./transcript";',
    resolveDir: "apps/ipp/chat",
  },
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
  const long = markdown("**" + "🌤".repeat(90) + "**", 10);
  assert.equal(long.length, 9);
  for (const row of long) {
    assert.equal(text(row), "🌤".repeat(10));
    assert.ok(row.runs[0].bold);
  }
});

test("tables wrap, align and preserve escaped pipes within the canvas", () => {
  const source =
    "| Key | Description | Count |\n| :-- | :--: | --: |\n| A | **long text** with \\| | 3 |\n| B | small | 123 |";
  const rows = markdown(source, 27);
  assert.equal(rows[0].kind, "header");
  assert.ok(rows.some((row) => row.kind === "table" && !row.end));
  assert.ok(rows.flatMap((r) => r.runs).some((r) => r.text.includes("|")));
  for (const row of rows) {
    assert.equal(row.tableWidth, 27);
    for (const run of row.runs) assert.ok(run.x + run.width <= 27);
    for (const run of row.runs.filter((r) => /^\d+$/.test(r.text)))
      assert.equal(run.x + run.width, 26);
  }
});

test("code, list and quote blocks keep their boundaries", () => {
  const rows = markdown(
    "~~~ts\n  **x**\n~~~\n- a long message that wraps\n> text",
    14,
  );
  assert.equal(text(rows[0]), "  **x**");
  assert.equal(rows[0].kind, "code");
  assert.equal(rows[1].runs[0].text, "•");
  assert.equal(rows[2].runs[0].x, 2);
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
  const hits = wide.paint(parts, {}, 66, 0, 19);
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
    const hits = paint(parts, {}, 84, 0, 20);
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
      assert.equal(part(name).x, phone ? 26 : 66);
      assert.equal(part(body).x, phone ? 26 : 134);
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
  const hits = paint(parts, { focus: [1, 0, 0] }, 60, 2, 5);
  assert.deepEqual(hits, [{ index: 0, y: 60, height: 5 * step }]);
  assert.ok(parts.some((p) => p.label === "Codex" && p.y === 60));
  const table = parts.filter((p) => p.x >= 134 && p.width);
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
    const [normal] = paint(parts, {}, 90, 6, 8);
    const [active] = paint(hovered, {}, 90, 6, 8, metadata);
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

test("tool disclosures show public timing, errors and partial activity on visible rows", () => {
  const tools = [
    { name: "read", status: "completed", elapsedMs: 1620, resultBytes: 2048 },
    { name: "search", status: "failed", elapsedMs: 0 },
    { name: "list", status: "running" },
  ];
  const messages = [{ status: "streaming", text: "Working", tools }];
  const closed = transcript(messages, false);
  const expanded = transcript(messages, false, "Codex", 0);
  assert.equal(expanded.total - closed.total, 6);
  const compact = [],
    parts = [],
    scrolled = [];
  assert.ok(closed.paint(compact, {}, 80, 0, 10)[0].tools);
  assert.ok(compact.some((p) => p.label === "3 tool calls"));
  assert.ok(!compact.some((p) => p.label === "search"));
  expanded.paint(parts, {}, 80, 0, 10);
  const labels = parts.map((p) => p.label).filter(Boolean);
  for (const name of [
    "read",
    "search",
    "Failed",
    "0 ms",
    "list",
    "Awaiting result",
    "Working",
  ])
    assert.ok(labels.includes(name), name);
  assert.ok(
    labels.some(
      (label) => label.includes("1.6 s") && label.includes("2.0 KiB"),
    ),
  );
  assert.equal(expanded.paint(scrolled, {}, 80, 4, 2)[0].tools, undefined);
  assert.ok(scrolled.some((p) => p.label === "search"));
  assert.ok(!scrolled.some((p) => p.label === "list" || p.label === "read"));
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
