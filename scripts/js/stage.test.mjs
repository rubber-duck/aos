import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from "./packages/stage/index.ts";
      export * from "./packages/stage/draw.ts";
      export { graphElement } from "@aos/semantic-ipp";
      export { parseMermaid } from "@ipp/graph";
      export { StageView } from "./apps/ipp/stages/view.ts";
      export { startStages } from "./apps/ipp/web/stages.mjs";`,
    resolveDir: process.cwd(),
  },
  // The Shell's modules import a bundle that only exists in a build.
  plugins: [
    {
      name: "semantics",
      setup({ onResolve }) {
        onResolve({ filter: /semantics\.mjs$/ }, () => ({
          path: `${process.cwd()}/apps/ipp/semantics.ts`,
        }));
      },
    },
  ],
  alias: {
    "@aos/stage": "./packages/stage",
    "@aos": "./packages/aos/index.ts",
    "@ipp/area": "./packages/ipp/area.ts",
    "@ipp/window": "./packages/ipp/window.ts",
    "@ipp/shell": "./packages/ipp/shell.ts",
    "@aos/semantic-vocabulary": "./packages/semantic-vocabulary/index.ts",
    "@aos/semantic-ipp": "./packages/semantic-ipp/index.ts",
    "@ipp/graph": "./packages/ipp-graph/index.ts",
  },
  bundle: true,
  format: "esm",
  write: false,
});
const {
  graphElement,
  graphOf,
  messageParts,
  nextInput,
  parseMermaid,
  pressed,
  sends,
  StageTree,
  StageView,
  stageContent,
  stageNodes,
  startStages,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

/** A Stage as a screen receives it: elements by ID, each naming its group. */
function stage(elements) {
  const tree = new StageTree();
  const set = { stage: { type: "stage", title: "Test", order: 0 } };
  elements.forEach(({ id, ...e }, order) => {
    set[id] = { order, ...e };
  });
  tree.apply({ whole: true, set });
  return tree;
}
const ids = (elements) => elements.map((e) => e.id);

test("a reader follows changes, removals and moves in order", () => {
  const tree = stage([
    { id: "a", type: "group", label: "A" },
    { id: "b", type: "group", label: "B" },
    { id: "x", type: "item", label: "X", in: "a" },
    { id: "y", type: "item", label: "Y", in: "a" },
  ]);
  assert.deepEqual(ids(tree.children("a")), ["x", "y"]);
  tree.apply({
    set: { x: { type: "item", label: "X", in: "b", order: 9 } },
    remove: ["y"],
  });
  assert.deepEqual(ids(tree.children("a")), []);
  assert.deepEqual(ids(tree.children("b")), ["x"]);
  assert.deepEqual([...tree.above("x")], ["b", "stage"]);
  // A changed element arrives in full, so a field that is gone is gone.
  tree.apply({ set: { x: { type: "item", in: "b", order: 9 } } });
  assert.equal(tree.get("x").label, undefined);
  tree.apply({ whole: true, set: { stage: { type: "stage", order: 0 } } });
  assert.equal(tree.size, 1);
});

test("one choice answers at once, and anything more gets one Send", () => {
  const choice = { id: "c", type: "choice", options: ["One", "Two"] };
  const input = { id: "i", type: "input", label: "Note" };
  const button = { id: "go", type: "button", label: "Go" };
  for (const [elements, expected] of [
    [[choice], false],
    [[{ ...choice, multiple: true }], true],
    [[input], true],
    [[choice, input], true],
    [[choice, input, button], false],
    [[{ id: "t", type: "text", label: "Hello" }], false],
  ]) {
    const tree = stage(elements);
    assert.equal(sends(tree), expected);
    const last = stageContent(tree).content.at(-1);
    assert.equal(last.id === "stage:send", expected);
  }
  const tree = stage([choice, { ...input, value: "x" }, { ...input, id: "j" }]);
  assert.equal(nextInput(tree), "j");
  assert.equal(nextInput(tree, "j"), undefined);
});

test("a press on what is drawn names the element and the value", () => {
  const tree = stage([
    { id: "one", type: "choice", options: ["Red", "Blue"] },
    {
      id: "many",
      type: "choice",
      options: ["Red", "Blue", "Green"],
      multiple: true,
      selected: ["Green", "Red"],
    },
    { id: "rows", type: "table", columns: ["Name"], select: true },
    { id: "r1", type: "item", in: "rows", cells: ["First"] },
    { id: "map", type: "graph" },
    { id: "map/db", type: "item", label: "db", in: "map" },
  ]);
  const act = (action) => pressed(tree, action)?.act;
  assert.deepEqual(act("pick:one:1"), {
    id: "one",
    event: "choose",
    value: "Blue",
  });
  // Several are sent in the order of the options, not of the presses.
  assert.deepEqual(act("pick:many:1").value, ["Red", "Blue", "Green"]);
  assert.deepEqual(act("pick:many:0").value, ["Green"]);
  assert.deepEqual(act("row:rows:r1").value, "r1");
  assert.deepEqual(act("open:map/db"), { id: "map/db", event: "open" });
  // What is gone by now means nothing.
  for (const action of ["pick:one:7", "pick:gone:0", "row:gone:1", "what:one"])
    assert.equal(pressed(tree, action), undefined);
});

test("a graph is drawn from its elements and keeps what still holds", () => {
  const tree = stage([
    {
      id: "map",
      type: "graph",
      label: "Map",
      direction: "LR",
      layout: { layers: [{ id: "l", label: "L", nodes: ["gone"] }] },
    },
    {
      id: "map/web",
      type: "item",
      label: "Web",
      in: "map",
      status: "slow",
      attention: true,
      to: ["map/db", { id: "map/gone" }],
    },
    { id: "map/data", type: "group", label: "Data", in: "map" },
    {
      id: "map/db",
      type: "item",
      label: "events-db",
      in: "map/data",
      shape: "cylinder",
      selected: true,
    },
  ]);
  const { graph, attention, selected, elements } = graphOf(
    tree,
    tree.get("map"),
  );
  assert.deepEqual(ids(graph.nodes), ["web", "db"]);
  assert.equal(graph.nodes[0].label, "Web · slow");
  assert.equal(graph.nodes[1].group, "data");
  assert.deepEqual(graph.edges, [{ source: "web", target: "db" }]);
  assert.equal(graph.layout, undefined);
  assert.deepEqual([attention, selected], [["web"], "db"]);
  assert.equal(elements.get("db"), "map/db");
  // It stands beside the panel, or is a list where it has no room.
  assert.deepEqual(ids(stageContent(tree).graphs), ["map"]);
  const [list] = stageContent(tree, { flat: () => true }).content;
  assert.deepEqual(ids(list.children), ["map/web", "map/data"]);
  assert.equal(list.children[0].detail, "to events-db, map/gone");
});

test("every node of a graph has a name of its own", () => {
  // One was written with the graph, and two were moved into it.
  const tree = stage([
    { id: "map", type: "graph", label: "Map" },
    { id: "map/db", type: "item", label: "One", in: "map" },
    { id: "db", type: "item", label: "Two", in: "map", to: ["map/db"] },
    {
      id: "map/db-2",
      type: "item",
      label: "Three",
      in: "map",
      to: [{ id: "db", label: "rows", target: "nowhere" }],
    },
  ]);
  const { graph, elements } = graphOf(tree, tree.get("map"));
  assert.equal(new Set(ids(graph.nodes)).size, 3);
  assert.deepEqual([...elements.values()], ["map/db", "db", "map/db-2"]);
  const ends = graph.edges.map((e) => [e.source, e.target].map(named));
  function named(id) {
    return elements.get(id);
  }
  assert.deepEqual(ends, [
    ["db", "map/db"],
    ["map/db-2", "db"],
  ]);
  const drawn = graphElement({ id: "map", label: "Map", graph });
  assert.equal(drawn.view.blocks.length, 3);
});

test("a Stage node keeps its style and binding through the semantic drawing", () => {
  const nodes = [
    ["Peer", "You + actors", "round", "medium"],
    ["Inbox", "Inbox", "cylinder", "medium"],
    ["Policy", "Priority", "diamond", "large", "high"],
    ["Context", "Context", "box", "small", "low"],
    ["Model", "LLM", "circle", "large", "high"],
    ["Dispatch", "Dispatch", "box", "small"],
  ];
  const layers = [
    { id: "front", members: ["Peer", "Inbox", "Policy"] },
    { id: "back", members: ["Dispatch", "Model", "Context"] },
  ];
  const layout = {
    layers,
    rows: [["back"], ["front"]],
    spacing: 1.7,
    links: "all",
  };
  const tree = stage([
    { id: "flow", type: "graph", label: "Actor", layout },
    ...nodes.map(([id, label, shape, size, emphasis], i) => ({
      id: `flow/${id}`,
      type: "item",
      in: "flow",
      label,
      shape,
      size,
      emphasis,
      to: [`flow/${nodes[(i + 1) % nodes.length][0]}`],
    })),
  ]);
  const { graph, elements } = graphOf(tree, tree.get("flow"));
  const [semantic] = stageNodes(tree);
  assert.match(semantic.source, /@emphasis high: Policy, Model/);
  assert.match(semantic.source, /@size small: Context, Dispatch/);
  for (const size of [
    [14, 6.5, 8],
    [20, 9, 11],
  ]) {
    const { view, pressed } = graphElement({
      id: "flow",
      label: "Actor",
      graph,
      size,
    });
    assert.equal(view.links.length, 6);
    assert.equal(new Set(view.blocks.map((b) => b.shape)).size, 5);
    const block = (id) => view.blocks.find((b) => b.id === id);
    const label = (text) => view.labels.find((l) => l.text === text);
    assert.equal(block("Policy").emphasis, "high");
    assert.equal(block("Context").emphasis, "low");
    assert.equal(label("Context").tone, "neutral");
    assert.ok(block("Policy").size[1] > block("Peer").size[1]);
    assert.ok(block("Peer").size[1] > block("Context").size[1]);
    assert.ok(label("Priority").size > label("You + actors").size);
    assert.ok(label("You + actors").size > label("Context").size);
    const policy = view.volumes.find((v) => v.nodeId === "Policy");
    assert.equal(elements.get(pressed(policy)), "flow/Policy");
    assert.equal(policy.shape, "hexagon");
    assert.ok(
      policy.size[1] > view.volumes.find((v) => v.nodeId === "Context").size[1],
    );
  }
});

test("graphs whose IDs look alike keep apart, and a link of an unknown kind is a plain line", () => {
  const ids = ["v1.0", "v1_0", "v1-0", "v1/0", "前", "後", "v1_2e_0"];
  const tree = stage(
    ids.flatMap((id) => [
      { id, type: "graph", label: id },
      {
        id: `${id}/a`,
        type: "item",
        label: "A",
        in: id,
        to: [{ id: `${id}/b`, arrow: "back", label: null }],
      },
      { id: `${id}/b`, type: "item", label: "B", in: id },
    ]),
  );
  const views = ids.map((id) => {
    const { graph } = graphOf(tree, tree.get(id));
    assert.equal(graph.edges[0].arrow, "none");
    const size = [14, 6.5, 8];
    return graphElement({ id, label: id, graph, size }).view;
  });
  assert.equal(new Set(views.map((v) => v.id)).size, ids.length);
  const [first, second] = views;
  assert.notEqual(first.volumes[0].action, second.volumes[0].action);
  // The text view looks for the nodes under the same name.
  assert.deepEqual(
    stageNodes(tree).map((node) => node.view),
    views.map((v) => v.id),
  );
});

test("a list is split into messages by its bytes, in any script", () => {
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  for (const text of ["The parser. ", "Парсер. ", "パーサー。", "🧭 ", '"\\']) {
    const items = Array.from({ length: 12 }, () => text.repeat(1000));
    const parts = messageParts(items);
    assert.deepEqual(parts.flat(), items);
    for (const part of parts)
      assert.ok(bytes(part) < 50_000 || part.length === 1, bytes(part));
  }
  assert.deepEqual(messageParts([]), [[]]);
});

/** The Stages of the Shell, fed as the server does it. */
async function shellStages() {
  let receive;
  const host = {
    namespace: "/local",
    register(_, __, handler) {
      receive = handler;
      return { actor: { id: "stages" } };
    },
    core: () => ({}),
    call: async () => ({}),
  };
  const link = {
    alias: "/server",
    session: {},
    follow() {},
    call: async () => ({}),
  };
  const stages = await startStages(host, link, () => {}, {
    requests: () => [],
    nameOf: (address) => address,
    review() {},
  });
  const feed = (name, set, more = {}) =>
    receive({
      from: { address: "/server/session" },
      message: {
        payload: {
          stage: {
            address: name,
            agent: "/local/codex",
            revision: 1,
            created: 1,
            waiting: false,
          },
          whole: true,
          set: { stage: { type: "stage", title: name }, ...set },
          ...more,
        },
      },
    });
  const nowhere = () => undefined;
  const cards = () =>
    stages.cards({ width: 960, height: 680 }, { controls: [] }, nowhere);
  return { stages, feed, cards, news: () => stages.news("drawer", nowhere) };
}

test("a long Stage reaches the application that draws it in any script", async () => {
  const { feed, news } = await shellStages();
  for (const text of [
    "The parser. ",
    "Парсер. ",
    "パーサーは位置を保持します。",
  ]) {
    const label = text.repeat(6000 / text.length);
    const set = Object.fromEntries(
      Array.from({ length: 6 }, (_, order) => [
        `p${order}`,
        { type: "text", label, order },
      ]),
    );
    await feed(text, set);
    const messages = news();
    const seen = Object.assign({}, ...messages.map((m) => m.payload.set));
    assert.deepEqual(Object.keys(seen), ["stage", ...Object.keys(set)]);
    assert.deepEqual(
      messages.map((m) => [!!m.payload.whole, m.payload.more]),
      messages.map((_, i) => [!i, i < messages.length - 1]),
    );
    // A host refuses a control message of more than 64 KiB.
    for (const { payload } of messages)
      assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 60_000);
  }
});

test("a new grid gets the full Stage including listeners and live table versions", async () => {
  const { feed, news } = await shellStages();
  const address = "Jobs";
  const ids = Array.from({ length: 270 }, (_, i) => `i${i}-${"x".repeat(220)}`);
  const heard = ids.map((id) => ({ id, on: ["open"] }));
  const fresh = Object.fromEntries(ids.map((id, i) => [id, i]));
  const slice = (from, to) => ({
    address,
    heard: heard.slice(from, to),
    fresh: Object.fromEntries(Object.entries(fresh).slice(from, to)),
  });
  for (let i = 0; i < ids.length; i += 45) {
    const set = Object.fromEntries(
      ids
        .slice(i, i + 45)
        .map((id, order) => [
          id,
          { type: "item", order: i + order, label: "Job" },
        ]),
    );
    await feed(address, set, {
      stage: { ...slice(i, i + 45), revision: 1 },
      more: i + 45 < ids.length,
      whole: !i,
    });
    if (i + 45 < ids.length) assert.deepEqual(news(), []);
  }
  const parts = news();
  const view = new StageView(address);
  for (const { payload } of parts) {
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    assert.ok(bytes < 60_000, bytes);
    view.apply(payload);
  }
  assert.equal(view.tree.size, ids.length + 1);
  assert.deepEqual(view.head.heard, heard);
  assert.deepEqual(view.head.fresh, fresh);
});

test("a late table reply cannot replace the rows of a newer query on the same page", () => {
  const view = new StageView("jobs");
  const ask = (revision) => {
    view.apply({
      stage: { revision, fresh: { jobs: revision }, heard: [] },
      set: {
        jobs: {
          type: "table",
          source: { actor: "/jobs", query: { revision } },
        },
      },
    });
    view.rowsOf("jobs");
    return view.wanted()[0];
  };
  const old = ask(1);
  const current = ask(2);
  view.fill({ ...current, rows: [{ id: "new", cells: ["new"] }] });
  view.fill({ ...old, rows: [{ id: "old", cells: ["old"] }] });
  assert.equal(view.rowsOf("jobs").rows[0].id, "new");
  assert.deepEqual(view.wanted(), []);
});

test("a Stage that cannot be drawn says so on a card of the Shell until it changes", async () => {
  const { stages, feed, cards, news } = await shellStages();
  const note = { note: { type: "text", label: "All is well" } };
  await feed("good", note);
  await feed("bad", note);
  news();
  const words = () => cards().parts.map((p) => p.label ?? "");
  const drawn = (stage) => ({ stage, address: `/world/${stage}` });
  stages.drew({
    surfaces: [drawn("good"), drawn("bad")],
    failed: [{ stage: "bad", text: "Error: A block has no place" }],
  });
  assert.ok(words().includes("This could not be drawn."));
  assert.ok(words().includes("A block has no place"));
  // It is the frame of the Shell, with nothing that the agent wrote on it.
  assert.ok(!words().includes("All is well"));
  assert.deepEqual([...new Set(cards().controls.map((c) => c.stage))], ["bad"]);
  assert.ok(stages.at("/world/bad").failed && !stages.at("/world/good").failed);
  // An assistant reads it once: on its floor, or as a card without one.
  const read = () => cards().list.map((c) => [c.address, c.failed]);
  assert.deepEqual(read(), []);
  // It is tried again with its next change, not all the time.
  assert.equal(stages.busy, false);
  await feed("bad", note, { whole: false });
  assert.equal(news().length, 1);
  assert.deepEqual(words(), []);

  // Without the application no Stage has a drawing, and the next change sends
  // everything again to a new one.
  stages.lost(Error("Out of memory"));
  assert.equal(stages.busy, false);
  assert.equal(words().filter((w) => w === "good" || w === "bad").length, 2);
  assert.deepEqual(read().sort(), [
    ["bad", true],
    ["good", true],
  ]);
  await feed("good", {}, { whole: false });
  assert.ok(stages.busy);
  const [{ payload }, ...rest] = news();
  assert.ok(payload.whole && payload.set.note && !rest.length);
});

test("elements can be opened only where somebody listens", () => {
  const tree = stage([
    { id: "stores", type: "group" },
    { id: "a", type: "item", label: "a", in: "stores" },
    { id: "b", type: "item", label: "b" },
  ]);
  const heard = [{ id: "stores", on: ["open"] }];
  const [group, b] = stageContent(tree, { heard }).content;
  assert.equal(group.children[0].action, "open:a");
  assert.equal(b.action, undefined);
  const all = [{ id: "stage", on: ["open"] }];
  assert.equal(stageContent(tree, { heard: all }).content[1].action, "open:b");
});

test("an element from a newer version still shows its label", () => {
  const tree = stage([{ id: "n", type: "hologram", label: "Later" }]);
  const [shown] = stageContent(tree).content;
  assert.deepEqual([shown.type, shown.label], ["item", "Later"]);
  assert.ok(parseMermaid("flowchart LR\n a --> b").nodes.length === 2);
});
