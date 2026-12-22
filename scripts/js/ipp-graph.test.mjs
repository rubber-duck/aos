import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { boxProjection } from "../../apps/ipp/web/projection.mjs";
import { pickControl } from "../../apps/ipp/web/navigation.mjs";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents:
      'export {formatMermaid, parseMermaid, inferDepthLayers, arrange, spatialView, graphCenter, graphView, createGraphScene} from "@ipp/graph"; export {sample} from "./scripts/js/fixtures/graphs/sample";',
    resolveDir: process.cwd(),
  },
  alias: {
    "@ipp/graph": "./packages/ipp-graph/index.ts",
  },
  bundle: true,
  format: "esm",
  write: false,
});
const {
  formatMermaid,
  parseMermaid,
  inferDepthLayers,
  arrange,
  graphView,
  sample,
  graphCenter,
  spatialView,
  createGraphScene,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

const frame = { id: "board", size: [22, 10, 16] };
const center = graphCenter(frame);

test("direct graph data has defaults and each view owns its placement and node IDs", () => {
  const graph = {
    nodes: [{ id: "worker:1" }, { id: "jobs" }],
    edges: [{ source: "jobs", target: "worker:1" }],
  };
  const before = structuredClone(graph);
  const { nodes, paths } = arrange(graph);
  assert.equal(nodes[0].label, "worker:1");
  assert.equal(paths[0].arrow, "forward");
  const options = { id: "east", origin: [8, 2, 1], size: [7, 5, 4] };
  const a = graphView(graph, options);
  const west = graphView(graph, { ...options, id: "west", origin: [0, 0, 0] });
  const reordered = graphView(
    { ...graph, nodes: [...graph.nodes].reverse() },
    options,
  );
  assert.deepEqual(graph, before);
  for (const [i, v] of a.volumes.entries()) {
    assert.equal(v.nodeId, graph.nodes[i].id);
    assert.equal(
      v.action,
      reordered.volumes.find((r) => r.nodeId === v.nodeId).action,
    );
    assert.notEqual(v.action, west.volumes[i].action);
    for (const [k, value] of v.at.entries()) {
      const local = value - options.origin[k];
      assert.ok(Math.abs(local - west.volumes[i].at[k]) < 1e-8);
      assert.ok(
        local >= v.size[k] / 2 && local <= options.size[k] - v.size[k] / 2,
      );
    }
  }
  assert.deepEqual(graphView({ nodes: [] }, options).volumes, []);
});

test("graph scenes publish picks only after a successful render and retire removed views", async (t) => {
  // Exercise the package boundary with a failing renderer. The real IPP host
  // and pointer path are exercised in ipp-app.test.mjs.
  let reject = false;
  const previous = globalThis.ippGrid;
  t.after(() => {
    if (previous === undefined) delete globalThis.ippGrid;
    else globalThis.ippGrid = previous;
  });
  globalThis.ippGrid = {
    createSpatialScene() {
      return {
        async render() {
          if (reject) throw Error("Render failed");
        },
        async close() {},
      };
    },
  };
  const scene = await createGraphScene(
    { createAsset: async () => ({ source: "fixture" }) },
    { encodeShaderDefinition: () => new Uint8Array() },
    {},
  );
  const data = { nodes: [{ id: "worker" }] };
  const a = graphView(data, frame);
  const b = graphView(data, { ...frame, id: "other" });
  await scene.render("font", [a, b]);
  const first = a.volumes[0],
    second = b.volumes[0];
  assert.equal(scene.pick(first.action)?.viewId, a.id);
  assert.equal(scene.pick(second.action)?.viewId, b.id);
  assert.equal(scene.pick("compare"), undefined);
  await assert.rejects(scene.render("font", [a, a]), /Duplicate graph view/);
  reject = true;
  await assert.rejects(scene.render("font", [a]), /Render failed/);
  assert.equal(scene.pick(second.action)?.viewId, b.id);
  reject = false;
  await scene.render("font", [b]);
  assert.equal(scene.pick(first.action), undefined);
  assert.equal(scene.pick(second.action)?.viewId, b.id);
  await scene.close();
  assert.equal(scene.volumes.length, 0);
});

test("direct graph inputs reject ambiguous identity, invalid ancestry, links and placement", () => {
  const a = { id: "a" };
  assert.throws(() => arrange({ nodes: [a, a] }), /duplicate/);
  assert.throws(() => arrange({ nodes: [a], groups: [a] }), /duplicate/);
  assert.throws(
    () => arrange({ nodes: [{ ...a, group: "missing" }] }),
    /Unknown node group/,
  );
  assert.throws(
    () =>
      arrange({
        nodes: [a],
        groups: [
          { id: "b", group: "c" },
          { id: "c", group: "b" },
        ],
      }),
    /Cyclic/,
  );
  assert.throws(
    () => arrange({ nodes: [a], edges: [{ source: "a", target: "missing" }] }),
    /endpoint/,
  );
  assert.throws(
    () => graphView({ nodes: [a] }, { id: "x:y", size: [1, 2, 3] }),
    /view ID/,
  );
  assert.throws(
    () => graphView({ nodes: [a] }, { id: "test", size: [1, NaN, 3] }),
    /bounds/,
  );
});

test("Mermaid preserves labels, explicit node shapes, branches and line errors", () => {
  const graph = parseMermaid(
    [
      "```mermaid",
      'graph TD; A["A; B"] -->|Go| B{Ready?} & C[(Store)]',
      "B -- Yes --> D((Done))",
      "C -.-> D:::ok",
      "classDef ok fill:red",
      "```",
    ].join("\n"),
  );
  assert.deepEqual(
    graph.nodes.map((n) => [n.label, n.kind]),
    [
      ["A; B", "box"],
      ["Ready?", "diamond"],
      ["Store", "cylinder"],
      ["Done", "circle"],
    ],
  );
  assert.deepEqual(
    graph.edges.map((e) => e.label),
    ["Go", "Go", "Yes", ""],
  );
  assert.ok(graph.edges[3].dotted);
  assert.equal(graph.warnings, 2);
  assert.throws(() => parseMermaid("sequenceDiagram\nA->>B: Hello"), /Line 1/);
  assert.throws(
    () => parseMermaid("graph TB\nA --> B\nC["),
    /Line 3 Unclosed label/,
  );
  assert.throws(
    () => parseMermaid("graph TB\nsubgraph services\nA"),
    /needs end/,
  );
});

test("large Mermaid and direct graphs keep every group, node, link and hit target", () => {
  const count = 40;
  const source = ["graph LR"];
  for (let i = 0; i < count; i++) {
    source.push(
      `subgraph group${i}`,
      `a${i}[Ingress endpoint ${i}] & b${i}[Secondary endpoint ${i}] --> c${i}[Worker pool ${i}] & d${i}[Storage pool ${i}]`,
      "end",
    );
    if (i) source.push(`c${i - 1} --> a${i}`);
  }
  const graph = parseMermaid(source.join("\n"));
  assert.equal(graph.nodes.length, count * 4);
  assert.equal(graph.edges.length, count * 5 - 1);
  assert.equal(graph.groups.length, count);
  const { nodes, groups, edges } = graph;
  const direct = { nodes, groups, edges };
  const layout = arrange(direct);
  assert.equal(layout.boxes.length, groups.length);
  assert.equal(layout.paths.length, edges.length);
  const { volumes } = graphView(direct, frame);
  assert.deepEqual(
    new Set(volumes.map((v) => v.nodeId)),
    new Set(nodes.map((n) => n.id)),
  );
  assert.equal(
    parseMermaid("graph LR\n" + "%% comment\n".repeat(1024) + "A --> B").edges
      .length,
    1,
  );
});

test("Flowchart axes reverse, flat mode unfolds groups and cycles terminate", () => {
  for (const [direction, axis, sign] of [
    ["LR", 0, 1],
    ["RL", 0, -1],
    ["TB", 2, 1],
    ["BT", 2, -1],
  ]) {
    const graph = parseMermaid(`flowchart ${direction}\nA-->B-->C`);
    const [a, b, c] = arrange(graph, true).nodes;
    const flat = arrange(graph, false).nodes;
    assert.equal(Math.sign(flat[2].at[axis] - flat[0].at[axis]), sign);
    assert.deepEqual([a.at[2], b.at[2], c.at[2]], [0, 0, 0]);
    const vertical = axis === 2;
    const k = vertical ? 1 : 0;
    assert.equal(Math.sign(c.at[k] - a.at[k]), vertical ? -sign : sign);
    assert.ok(arrange(graph, false).nodes.every((n) => n.at[1] === 0));
  }
  const graph = parseMermaid(sample);
  const scene = arrange(graph, true);
  assert.deepEqual(
    scene.trays.map((box) => box.label),
    ["Ingress", "Compute Cluster", "Ungrouped", "Storage"],
  );
  const flat = arrange(graph, false);
  assert.equal(flat.boxes.length, 0);
  assert.ok(flat.paths.every((route) => route.path.every((p) => p[1] === 0)));
  assert.equal(new Set(flat.nodes.map((n) => n.at[1])).size, 1);
  assert.equal(
    new Set(flat.nodes.map((n) => n.at.join(","))).size,
    flat.nodes.length,
  );
  assert.deepEqual(arrange(graph, true), scene);
  const cycle = arrange(
    parseMermaid("graph LR; A-->B-->C-->A; B-->B; C-->D"),
    true,
  );
  assert.deepEqual(
    cycle.nodes.map((n) => n.row),
    [0, 0, 0, 1],
  );
  assert.equal(cycle.paths.length, 5);
  assert.ok(
    cycle.paths.every(
      (p) => p.path.length >= 2 && p.path.flat().every(Number.isFinite),
    ),
  );
});

test("IPP geometry keeps mesh batches finite and within 16-bit index bounds", () => {
  const source =
    "graph TD\n" +
    Array.from({ length: 60 }, (_, i) => `n${i}`).join("-->") +
    "; n59 -.-> n59;" +
    "n0 -.->|skip| n59;".repeat(60);
  const { meshes, labels } = graphView(parseMermaid(source), frame);
  assert.equal(labels.length, 120);
  assert.ok(meshes.length > 1);
  for (const bytes of meshes) {
    const view = new DataView(bytes.buffer);
    assert.equal(view.getUint32(0), 0x4950504d);
    const vertices = view.getUint32(8, true),
      indices = view.getUint32(12, true);
    assert.ok(vertices <= 65535);
    assert.equal(bytes.length, 16 + vertices * 24 + indices * 2);
    assert.ok(
      new Float32Array(bytes.buffer, 16, vertices * 6).every(Number.isFinite),
    );
    assert.ok(
      new Uint16Array(bytes.buffer, 16 + vertices * 24).every(
        (n) => n < vertices,
      ),
    );
  }
});

// The glass shader reads the highlight flag from the local X channel.
function highlightedVertices(view, form) {
  let total = 0;
  for (const mesh of view.glassMeshes) {
    if (mesh.form !== form) continue;
    const bytes = new DataView(mesh.data.buffer);
    const count = bytes.getUint32(8, true);
    for (let i = 0; i < count; i++) {
      const x = bytes.getFloat32(16 + i * 24 + 12, true);
      assert.ok((0 <= x && x <= 0.25) || (0.75 <= x && x <= 1));
      if (x >= 0.75) total++;
    }
  }
  return total;
}

test("Moving focus between hubs and plaques keeps the same panes in each mesh", async () => {
  const graph = parseMermaid(
    await readFile("scripts/js/fixtures/graphs/aos.mmd", "utf8"),
  );
  const idle = graphView(graph, frame);
  const batchLayout = (view) =>
    view.glassMeshes.map(({ form, index, data }) => {
      const count = new DataView(data.buffer).getUint32(8, true);
      const vertices = new Float32Array(data.buffer, 16, 6 * count);
      // Compare every vertex in draw order, excluding its color.
      return [form, index, vertices.filter((_, i) => i % 6 < 3)];
    });
  const expected = batchLayout(idle);
  for (const [focus, form] of [
    ["web", "hub"],
    ["worker", "plaque"],
    ["agent", "hub"],
    ["", ""],
  ]) {
    const view = graphView(graph, { ...frame, focus });
    assert.deepEqual(batchLayout(view), expected, focus);
    for (const kind of ["hub", "plaque"])
      assert.equal(
        highlightedVertices(view, kind) > 0,
        form === kind,
        focus + " " + kind,
      );
  }
});

test("A compound graph keeps stages on trays with distinct sockets", () => {
  const graph = parseMermaid(
    "graph LR; X-->A; subgraph g[Build]; A-->B-->C; end; C-->D[(Data)]-->E[(Backup)]; C-->E",
  );
  const { nodes, trays, paths } = arrange(graph, true);
  const lookup = (id) => nodes.find((n) => n.id === id);
  const box = trays.find((b) => b.label === "Build");
  for (const name of ["A", "B", "C"]) {
    const node = lookup(name);
    assert.ok(
      node.at.every((x, k) =>
        k === 1
          ? x - node.size[k] / 2 >= box.at[k] + box.size[k] / 2
          : Math.abs(x - box.at[k]) + node.size[k] / 2 <= box.size[k] / 2,
      ),
    );
  }
  assert.ok(
    lookup("A").at[1] > lookup("B").at[1] &&
      lookup("B").at[1] > lookup("C").at[1],
  );
  assert.equal(lookup("A").at[2], lookup("B").at[2]);
  assert.equal(lookup("C").at[2], lookup("B").at[2]);
  assert.ok(lookup("X").at[2] > lookup("B").at[2]);
  assert.ok(lookup("C").at[2] > lookup("D").at[2]);
  const d = lookup("D"),
    e = lookup("E");
  assert.equal(d.at[0], e.at[0]);
  assert.equal(d.at[2], e.at[2]);
  assert.ok(d.at[1] - e.at[1] > d.size[1]);
  const outgoing = paths.filter((p) => p.source === "C");
  assert.notDeepEqual(outgoing[0].path[0], outgoing[1].path[0]);
  for (const { path } of paths)
    for (const [i, p] of path.entries())
      if (i)
        assert.equal(
          p.filter((x, k) => Math.abs(x - path[i - 1][k]) > 0.0001).length,
          1,
        );
  const focused = graphView(graph, { ...frame, focus: "C" });
  assert.equal(focused.volumes.length, nodes.length);
  assert.ok(focused.glassMeshes.some((m) => m.form === "deck"));
  assert.ok(highlightedVertices(focused, "plaque") > 0);
  assert.ok(focused.labels.some((l) => l.text === "Build"));
});

test("Stacks leave node centers visible in the opening view for each direction", () => {
  const project = boxProjection(1440, 900, [
    ...center,
    spatialView.yaw,
    spatialView.pitch,
    14,
  ]);
  for (const dir of ["LR", "RL", "TD", "BT"]) {
    const graph = parseMermaid(
      sample.replace("flowchart LR", "flowchart " + dir),
    );
    const controls = graphView(graph, frame).volumes.map(
      ({ at, size, shape, action }) => {
        const bounds = project(at, size);
        bounds.volume.shape = shape;
        return { ...bounds, action };
      },
    );
    for (const c of controls) {
      const hit = pickControl(controls, c.x + c.width / 2, c.y + c.height / 2);
      assert.equal(hit?.action, c.action, dir + " " + c.action);
    }
  }
});

test("A camera ray picks the closest solid, including caps and sloping edges", () => {
  const project = boxProjection(800, 600, [0, 0, 0, 0, 90, 12]);
  const near = project([0, 2, 0], [2, 2, 2]);
  const far = project([0, -2, 0], [2, 2, 2]);
  const controls = [near, far];
  assert.equal(pickControl(controls, 400, 300), near);
  near.volume.shape = "cylinder";
  assert.equal(pickControl(controls, 440, 340), far);
  assert.equal(pickControl(controls, 440, 300), near);
  near.volume.shape = "lozenge";
  assert.equal(pickControl(controls, 430, 330), far);
  assert.equal(pickControl(controls, 411, 330), near);
  const front = boxProjection(800, 600, [0, 0, 0, 0, 6, 12]);
  const diamond = front([0, 0, 0], [2, 2, 2]);
  diamond.volume.shape = "diamond";
  assert.equal(pickControl([diamond], 440, 340), undefined);
  assert.equal(pickControl([diamond], 400, 340), diamond);
  const overlay = { x: 390, y: 290, width: 20, height: 20 };
  assert.equal(pickControl([near, overlay], 400, 300), overlay);
});

test("Structural depth splits branches and joins, keeping serial steps and loops together", () => {
  const graph = parseMermaid(
    "graph LR; A-->B; B-->C & D; C-->E-->C; E & D-->F; F-->G",
  );
  const plan = inferDepthLayers(graph);
  assert.deepEqual(
    plan.map((l) => l.nodeIds),
    [
      ["A", "B"],
      ["C", "D", "E"],
      ["F", "G"],
    ],
  );
  const { nodes } = arrange(graph);
  const z = (id) => nodes.find((n) => n.id === id).at[2];
  assert.ok(z("A") > z("D") && z("D") > z("F"));
  for (const { nodeIds } of plan) assert.equal(new Set(nodeIds.map(z)).size, 1);
  for (const source of [
    "A-->B-->C-->A",
    "A-->B; A-->B; B---C",
    "A<-->B; C---D",
    "A-->B-->C; D-->E-->F",
    "A-->B-->C; A-->C",
  ]) {
    const scene = arrange(parseMermaid("graph LR; " + source));
    assert.equal(scene.layers.length, 1, source);
    assert.ok(
      scene.nodes.every((n) => n.at[2] === 0),
      source,
    );
  }
});

test("Mermaid group ancestry, dependency order and positions survive source reordering", () => {
  const front = "subgraph z[Clients]; subgraph inner; C & B; end; end";
  const back = "subgraph a[Stores]; D[(Store)]; end";
  const graph = parseMermaid(
    ["flowchart LR", front, back, "C & B --> D"].join("\n"),
  );
  const other = parseMermaid(
    [
      "flowchart LR",
      "B --> D; C --> D",
      back,
      front.replace("C & B", "B & C"),
    ].join("\n"),
  );
  const scene = arrange(graph);
  assert.deepEqual(scene.layers, [
    { id: "z", label: "Clients", nodeIds: ["B", "C"] },
    { id: "a", label: "Stores", nodeIds: ["D"] },
  ]);
  assert.deepEqual(scene.layers, inferDepthLayers(other));
  const places = (g) =>
    Object.fromEntries(arrange(g).nodes.map((n) => [n.id, n.at]));
  assert.deepEqual(places(graph), places(other));
  const spaced = arrange(graph, true, { spacing: 2 });
  for (const [i, n] of scene.nodes.entries()) {
    const [x, y, z] = n.at;
    assert.deepEqual(spaced.nodes[i].at, [x, y, z * 2]);
  }
});

test("Explicit plans work for filtered views and slices remove absent routes and hit targets", () => {
  const graph = parseMermaid("flowchart LR; A-->B-->C; C-->A");
  const layers = [
    { id: "near", label: "Clients", nodeIds: ["A", "B", "absent"] },
    { id: "far", label: "Data", nodeIds: ["C"] },
  ];
  const depth = { layers, slice: "near" };
  const prepared = graphView(graph, { ...frame, depth });
  assert.deepEqual(
    prepared.volumes.map((v) => v.action),
    ["graph:board:A", "graph:board:B"],
  );
  assert.deepEqual(prepared.layers[0].nodeIds, ["A", "B"]);
  assert.equal(prepared.layers.length, 2);
  assert.equal(arrange(graph, true, depth).paths.length, 1);
  assert.equal(arrange(graph, false, depth).paths.length, 1);
  for (const invalid of [
    { spacing: Infinity },
    { spacing: 0 },
    { slice: "missing" },
    { layers: layers.slice(1) },
    { layers: [...layers, layers[0]] },
    { layers: [...layers, { id: "other", label: "Other", nodeIds: ["A"] }] },
  ]) {
    assert.throws(() => arrange(graph, true, invalid), /depth|layer/);
  }
});

function assertOrthogonal({ path }) {
  assert.ok(path.length >= 2);
  assert.ok(path.flat().every(Number.isFinite));
  let last;
  for (let i = 1; i < path.length; i++) {
    const axes = [0, 1, 2].filter((k) => path[i][k] !== path[i - 1][k]);
    assert.equal(axes.length, 1, JSON.stringify(path));
    assert.notEqual(axes[0], last, JSON.stringify(path));
    last = axes[0];
  }
}

function assertSharedSurface({ boxes, trays }) {
  for (const tray of trays) {
    const bottom = tray.at[1] - tray.size[1] / 2;
    const supports = boxes.filter(
      (deck) =>
        Math.abs(bottom - (deck.at[1] + deck.size[1] / 2)) < 1e-8 &&
        [0, 2].every(
          (k) =>
            Math.abs(tray.at[k] - deck.at[k]) + tray.size[k] / 2 <=
            deck.size[k] / 2 + 1e-8,
        ),
    );
    assert.equal(supports.length, 1, tray.label);
  }
}

test("Nested Mermaid modules share one surface even with three rows of unequal height", () => {
  const graph = parseMermaid(
    [
      "flowchart TD",
      "subgraph parent",
      ...Array.from({ length: 7 }, (_, i) => [
        "subgraph section" + i,
        Array.from({ length: i + 1 }, (_, j) => "step" + i + "_" + j).join(
          "-->",
        ),
        "end",
      ]).flat(),
      "end",
    ].join("\n"),
  );
  const layout = arrange(graph);
  assert.equal(layout.boxes.length, 1);
  assert.equal(layout.trays.length, 7);
  assert.equal(new Set(layout.trays.map((t) => t.at[2])).size, 3);
  assertSharedSurface(layout);
  for (const tray of layout.trays) {
    const members = layout.nodes.filter((n) => n.group === tray.label);
    assert.ok(members.length);
    const base = Math.min(...members.map((n) => n.at[1] - n.size[1] / 2));
    const gap = base - (tray.at[1] + tray.size[1] / 2);
    assert.ok(gap >= -1e-8 && gap < 0.15, tray.label);
  }
});

test("Unmodified AoS Mermaid infers platforms and aggregates only actual connections", async () => {
  const source = await readFile("scripts/js/fixtures/graphs/aos.mmd", "utf8");
  assert.ok(source.length <= 8192);
  const graph = parseMermaid(source);
  const { nodes, paths, layers, boxes, trays, bundles } = arrange(graph);
  assert.equal(nodes.length, 96);
  assert.equal(paths.length, 199);
  assert.equal(trays.length, 18);
  assertSharedSurface({ boxes, trays });
  assertSharedSurface(arrange(graph, true, { spacing: 1.65 }));
  assert.equal(layers.length, 8);
  assert.equal(boxes.length, layers.length);
  assert.deepEqual(
    trays.map((t) => t.label).sort(),
    graph.groups.map((g) => g.label).sort(),
  );
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const owner = new Map(
    layers.flatMap((l) => l.nodeIds.map((id) => [id, l.id])),
  );
  assert.deepEqual(
    nodes
      .filter((n) => n.hub)
      .map((n) => n.id)
      .sort(),
    ["agent", "native", "proc", "web"],
  );
  for (const id of ["codex", "agy", "claude", "muse"]) {
    assert.equal(owner.get(id), owner.get("agent"));
    assert.equal(byId.get(id).at[2], byId.get("codex").at[2]);
  }
  assert.ok(byId.get("agent").at[2] > byId.get("codex").at[2]);
  assert.ok(byId.get("web").at[2] < byId.get("native").at[2]);
  assert.ok(byId.get("native").at[2] < byId.get("proc").at[2]);
  const slice = arrange(graph, true, { slice: owner.get("agent") });
  assert.equal(slice.bundles.length, 0);
  assertSharedSurface(slice);
  const local = (items, id) => items.find((n) => n.id === id);
  const relative = (items, id) =>
    local(items, id).at.map((v, k) => v - local(items, "agent").at[k]);
  assert.ok(local(slice.nodes, "agent").hub);
  for (const n of slice.nodes) {
    const previous = relative(nodes, n.id);
    assert.ok(
      relative(slice.nodes, n.id).every(
        (v, k) => Math.abs(v - previous[k]) < 1e-8,
      ),
    );
  }
  const pairs = new Map();
  for (const [i, e] of graph.edges.entries()) {
    const pair = [owner.get(e.source), owner.get(e.target)].sort();
    if (pair[0] === pair[1]) continue;
    const key = pair.join("/");
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key).push(i);
  }
  assert.equal(bundles.length, 21);
  const decks = new Map(layers.map((l, i) => [l.id, boxes[i]]));
  for (const b of bundles) {
    const key = b.source + "/" + b.target;
    assert.deepEqual(b.links, pairs.get(key));
    pairs.delete(key);
    const a = decks.get(b.source),
      c = decks.get(b.target);
    for (const [end, deck] of [
      [b.path[0], a],
      [b.path.at(-1), c],
    ]) {
      assert.equal(end[1], deck.at[1]);
      assert.ok(
        [0, 2].some(
          (k) =>
            Math.abs(Math.abs(end[k] - deck.at[k]) - deck.size[k] / 2) < 1e-8,
        ),
      );
    }
    for (const [, y] of b.path)
      assert.ok(
        y >= Math.min(a.at[1], c.at[1]) && y <= Math.max(a.at[1], c.at[1]),
      );
  }
  assert.equal(pairs.size, 0);
  for (const route of [...paths, ...bundles]) assertOrthogonal(route);
  const reversed = arrange({
    ...graph,
    nodes: [...graph.nodes].reverse(),
    groups: [...graph.groups].reverse(),
    edges: [...graph.edges].reverse(),
  });
  assert.deepEqual(reversed.layers, layers);
  assert.deepEqual(reversed.nodes.reverse(), nodes);
  assert.deepEqual(
    reversed.bundles.map((b) => b.path),
    bundles.map((b) => b.path),
  );

  const view = graphView(graph, { ...frame, focus: "agent" });
  assert.ok(view.bundled);
  const materials = new Set(view.glassMeshes.map((m) => m.form));
  for (const form of ["deck", "tray", "plaque", "heading", "hub"])
    assert.ok(materials.has(form), form);
  const incident = graph.edges.filter(
    (e) => e.source === "agent" || e.target === "agent",
  );
  assert.deepEqual(
    view.connections.map((e) => e.label),
    incident.map((e) => e.label),
  );
  const inspect = graphView(graph, { ...frame, focus: "agent", connection: 1 });
  assert.equal(inspect.bundled, false);
  assert.deepEqual(inspect.volumes, view.volumes);
  assert.ok(inspect.connections.length > 1);
  assert.throws(
    () =>
      graphView(graph, {
        ...frame,
        focus: "agent",
        connection: incident.length,
      }),
    /connection/,
  );
  const project = boxProjection(1600, 960, [
    ...center,
    spatialView.yaw,
    spatialView.pitch,
    16,
  ]);
  const controls = view.volumes.map(({ at, size, shape, action }) => {
    const bounds = project(at, size);
    bounds.volume.shape = shape;
    return { ...bounds, action };
  });
  assert.equal(controls.length, 96);
  for (const c of controls)
    assert.equal(
      pickControl(controls, c.x + c.width / 2, c.y + c.height / 2)?.action,
      c.action,
    );
});

test("The sparse example keeps link detail and every orientation uses right angles", () => {
  for (const dir of ["TD", "BT", "LR", "RL"]) {
    const graph = parseMermaid(
      sample.replace("flowchart LR", "flowchart " + dir),
    );
    const { paths, bundles } = arrange(graph);
    for (const route of [...paths, ...bundles]) assertOrthogonal(route);
    assert.ok(!graphView(graph, frame).bundled);
    assert.ok(graphView(graph, { ...frame, links: "bundled" }).bundled);
    assert.ok(!graphView(graph, { ...frame, links: "all" }).bundled);
  }
});

// A graph means the same thing if only the order of its declarations moved.
function meaning({ warnings, nodes, groups, ...graph }) {
  const sorted = (list) =>
    [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ...graph, nodes: sorted(nodes), groups: sorted(groups) };
}

const shop = `flowchart LR
  subgraph front [Storefront]
    Web --> Cart
  end
  subgraph back [Services]
    Orders --> Billing
    Orders -.->|retry| Queue
  end
  Cart -->|"place, pay"| Orders
  Billing --> Ledger[(Ledger)]
`;

test("Mermaid written from a graph reads back as the same graph", async () => {
  const systems = await readFile("scripts/js/fixtures/graphs/aos.mmd", "utf8");
  for (const source of [sample, systems, shop]) {
    const graph = parseMermaid(source);
    const text = formatMermaid(graph);
    assert.deepEqual(meaning(parseMermaid(text)), meaning(graph));
    assert.equal(formatMermaid(parseMermaid(text)), text);
  }
  // Direct data can hold IDs and labels that Mermaid reserves.
  const awkward = {
    direction: "TB",
    groups: [{ id: "the group", label: 'A "quoted" [group] #1' }],
    nodes: [
      { id: "end", label: "a|b;c <br> d", kind: "diamond" },
      { id: "job:1", label: "job:1", group: "the group" },
      { id: "job_1", label: "Second", kind: "circle" },
    ],
    edges: [
      { source: "end", target: "job:1", label: 'x | "y"', arrow: "both" },
      { source: "job:1", target: "job_1", dotted: true, arrow: "none" },
    ],
    layout: { order: ["job_1", "end"], hubs: ["job:1"] },
  };
  const read = parseMermaid(formatMermaid(awkward));
  assert.deepEqual(read.nodes.map((n) => n.label).sort(), [
    "Second",
    "a|b;c <br> d",
    "job:1",
  ]);
  assert.equal(read.groups[0].label, 'A "quoted" [group] #1');
  assert.deepEqual(
    read.edges.map((e) => [e.label, e.arrow, e.dotted]),
    [
      ['x | "y"', "both", false],
      ["", "none", true],
    ],
  );
  assert.equal(new Set(read.nodes.map((n) => n.id)).size, 3);
  assert.deepEqual(read.layout.order, ["job_1", "end_"]);
  // An assistant sees its own short numbers in place of the IDs.
  const numbers = new Map(
    ["front", "back", "Web", "Cart"].map((id, i) => [id, `${i + 10}`]),
  );
  const numbered = formatMermaid(parseMermaid("flowchart LR; Web --> Cart"), {
    name: (id) => numbers.get(id),
  });
  assert.match(numbered, /12\["Web"\]/);
  assert.match(numbered, /12 --> 13/);
  assert.equal(parseMermaid(numbered).edges[0].source, "12");
});

test("layout annotations stay comments and choose platforms, rows, order and hub", () => {
  const notes = `%% @layer money "Money": Billing, Ledger
%% @rows money | front, back
%% @order Queue, Orders
%% @hub Orders
%% @spacing 1.5
%% @links all
`;
  const plain = parseMermaid(shop);
  // Annotations can come before the header and name things declared later.
  const graph = parseMermaid(notes + shop);
  assert.deepEqual(
    { ...graph, layout: undefined },
    { ...plain, layout: undefined },
  );
  assert.equal(graph.warnings, 0);
  assert.deepEqual(meaning(parseMermaid(formatMermaid(graph))), meaning(graph));

  const layers = inferDepthLayers(graph);
  assert.deepEqual(
    layers.map(({ id, label, nodeIds }) => [id, label, [...nodeIds].sort()]),
    [
      ["money", "Money", ["Billing", "Ledger"]],
      ["front", "Storefront", ["Cart", "Web"]],
      ["back", "Services", ["Orders", "Queue"]],
    ],
  );
  const placed = arrange(graph);
  const node = (id, from = placed) => from.nodes.find((n) => n.id === id);
  // First row: higher and further back. Second row: front to the left.
  assert.ok(node("Billing").at[1] > node("Web").at[1]);
  assert.ok(node("Billing").at[2] < node("Web").at[2]);
  assert.ok(node("Web").at[0] < node("Queue").at[0]);
  assert.deepEqual(
    placed.nodes.filter((n) => n.hub).map((n) => n.id),
    ["Orders"],
  );
  assert.deepEqual(
    arrange(parseMermaid(shop)).nodes.filter((n) => n.hub),
    [],
  );
  assert.equal(graphView(graph, frame).bundled, false);
  assert.equal(graphView(graph, { ...frame, links: "bundled" }).bundled, true);

  const near = arrange({ ...graph, layout: { ...graph.layout, spacing: 1 } });
  const gap = (from) => node("Web", from).at[2] - node("Billing", from).at[2];
  assert.ok(gap(placed) > gap(near) * 1.2);
  // Options from the host still win.
  assert.deepEqual(arrange(graph, true, { spacing: 1 }), near);

  // Order also applies to a plain chain without platforms.
  const fan = "flowchart TD\nA --> B & C & D\n";
  const x = (source) => {
    const { nodes } = arrange(parseMermaid(source), false);
    return ["B", "C", "D"]
      .sort((a, b) => node(a, { nodes }).at[0] - node(b, { nodes }).at[0])
      .join("");
  };
  assert.equal(x(fan), "BCD");
  assert.equal(x(`${fan}%% @order D, B`), "DBC");
});

test("a mistake in an annotation names its line instead of being ignored", () => {
  for (const [note, message] of [
    ["@layer money Billing", /Line 1 Expected @layer/],
    [
      '@layer money "Money": Bilings',
      /Line 1 Unknown node or subgraph Bilings/,
    ],
    ["@rows money | front", /Line 1 Unknown node or subgraph money/],
    ["@order Web, Web", /Line 1 Duplicate position/],
    ["@hub front", /Line 1 Only a node can be a hub/],
    ["@spacing 0.5", /Line 1 Spacing/],
    ["@spacing", /Line 1 Spacing/],
    ["@links some", /Line 1 Use auto/],
    ["@order Web,,Cart", /Line 1 Expected names/],
  ])
    assert.throws(() => parseMermaid(`%% ${note}\n${shop}`), message, note);
  assert.throws(
    () => parseMermaid(`${shop}%% @layer a: Web\n%% @layer b: front`),
    /Line 12 Duplicate layer assignment/,
  );
  assert.throws(
    () => parseMermaid(`${shop}%% @hub Web\n%% @hub Cart`),
    /Line 12 Use @hub once/,
  );
  // Other comments belong to the author. An unknown keyword may be a typo.
  assert.equal(parseMermaid(`%% ask @sam about this\n${shop}`).warnings, 0);
  assert.equal(parseMermaid(`%% @layre money: Web\n${shop}`).warnings, 1);
});
