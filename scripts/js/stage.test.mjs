import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from "./packages/stage/index.ts";
      export * from "./packages/stage/draw.ts";
      export { graphElement } from "@aos/semantic-ipp";
      export { parseMermaid } from "@ipp/graph";`,
    resolveDir: process.cwd(),
  },
  alias: {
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
  nextInput,
  parseMermaid,
  pressed,
  sends,
  StageTree,
  stageContent,
  stageNodes,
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
