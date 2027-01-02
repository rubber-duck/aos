import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import {
  blockMesh,
  faceLanes,
  faces,
  stepMeshes,
  symbolMesh,
} from "../../apps/ipp/grid/diagram-mesh.ts";
import {
  createCast,
  partsOf,
  raised,
} from "../../apps/ipp/grid/diagram-parts.ts";
import {
  gap,
  headLength,
  linkFaces,
  linkMeshes,
  longest,
  most,
  pitch,
  reach,
} from "../../apps/ipp/grid/link-mesh.ts";
import { figuredMesh, models } from "../../apps/ipp/grid/models.ts";
import { moves } from "../../apps/ipp/grid/motion.ts";
import {
  cellOf,
  circle,
  panel,
  rect,
  Solid,
  soft,
  stroke,
} from "../../apps/ipp/grid/solid.ts";
import { claimed } from "../../apps/ipp/grid/work.ts";
import { homeView, tileSize } from "../../apps/ipp/web/ground.mjs";
import { height } from "../../apps/ipp/web/language.mjs";
import { pickControl } from "../../apps/ipp/web/navigation.mjs";
import { boxProjection } from "../../apps/ipp/web/projection.mjs";
import { widthOf } from "../../packages/ipp/letters.ts";
import { openDiagrams } from "./diagram-bench.mjs";
import { launchBrowser } from "./launch-browser.mjs";

const { outputFiles } = await build({
  stdin: {
    contents:
      'export {formatMermaid, parseMermaid, inferDepthLayers, kindIn, kindOf, kinds, arrange, spatialView, graphCenter, graphView, createGraphScene} from "@ipp/graph"; export {sample} from "./scripts/js/fixtures/graphs/sample";',
    resolveDir: process.cwd(),
  },
  alias: {
    "@ipp/graph": "./packages/ipp-graph/index.ts",
    "@ipp/letters": "./packages/ipp/letters.ts",
  },
  bundle: true,
  format: "esm",
  write: false,
});
const {
  formatMermaid,
  parseMermaid,
  inferDepthLayers,
  kindIn,
  kindOf,
  kinds,
  arrange,
  graphView,
  sample,
  graphCenter,
  spatialView,
  createGraphScene,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

const systems = await readFile("scripts/js/fixtures/graphs/aos.mmd", "utf8");

const frame = { id: "board", size: [22, 10, 16] };
const center = graphCenter(frame);

test("direct graph data has defaults and each view owns its placement and node IDs", () => {
  const graph = {
    nodes: [
      { id: "worker:1", kind: "plain" },
      { id: "jobs", kind: "plain" },
    ],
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
  assert.deepEqual(a.volumes.map((v) => v.nodeId).sort(), ["jobs", "worker:1"]);
  for (const [i, v] of a.volumes.entries()) {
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
  const drawn = [];
  const previous = globalThis.ippGrid;
  t.after(() => {
    if (previous === undefined) delete globalThis.ippGrid;
    else globalThis.ippGrid = previous;
  });
  globalThis.ippGrid = {
    createDiagramScene() {
      return {
        async render(data) {
          if (reject) throw Error("Render failed");
          drawn.push(data);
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

  // Only what is under the pointer lights up, and only when that changes.
  await scene.render("font", [a, b]);
  const lit = () =>
    drawn.at(-1).views.flatMap((v) => v.blocks.map((n) => n.lit));
  const count = drawn.length;
  await scene.touch({ action: second.action, pressed: false });
  assert.deepEqual(lit(), [0, 0.5]);
  await scene.touch({ action: second.action, pressed: false });
  assert.equal(drawn.length, count + 1);
  await scene.render("font", [a, b]);
  assert.deepEqual(lit(), [0, 0.5]);
  // It sinks under a press, and rises again after it.
  const hand = () => drawn.at(-1).views[1].blocks[0].hand;
  assert.equal(hand(), "over");
  await scene.touch({ action: second.action, pressed: true });
  assert.equal(hand(), "pressed");
  await scene.touch({ action: second.action, pressed: false });
  assert.equal(hand(), "over");
  await scene.touch({ action: "compare" });
  assert.deepEqual(lit(), [0, 0]);
  assert.equal(hand(), undefined);
  await scene.touch({});
  assert.equal(drawn.length, count + 5);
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
    graph.nodes.map((n) => [n.label, n.shape]),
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
    for (const spatial of [true, false]) {
      const [a, b, c] = arrange(graph, spatial).nodes;
      assert.equal(Math.sign(c.at[axis] - a.at[axis]), sign);
      assert.equal(Math.sign(b.at[axis] - a.at[axis]), sign);
      // Along a row they stand on one step. Towards the viewer they go down.
      const down = spatial && axis === 2 ? -sign : 0;
      assert.equal(Math.sign(c.at[1] - a.at[1]), down);
    }
    assert.ok(
      arrange(graph, false).nodes.every((n) => n.at[1] === n.size[1] / 2),
    );
  }
  const graph = parseMermaid(sample);
  const scene = arrange(graph, true);
  assert.deepEqual(
    scene.trays.map((box) => box.label),
    ["Ungrouped", "Ingress", "Compute Cluster", "Storage"],
  );
  const flat = arrange(graph, false);
  assert.equal(flat.boxes.length, 0);
  assert.equal(flat.steps.length, 0);
  assert.ok(flat.paths.every((route) => route.path.every((p) => p[1] === 0)));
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

const blockOf = (block) => figuredMesh(block.size, block.figure);
// Every mesh that the World builds from a view.
function meshes(view) {
  return [
    ...[...stepMeshes(view).values()].flat(),
    ...view.blocks.map(blockOf),
    ...Array.from(linkMeshes(view).values(), (l) => l.data),
  ];
}

test("Meshes of a graph stay finite, inside 16-bit indices and in the range of IPP's lanes", async () => {
  const long =
    "graph TD\n" +
    Array.from({ length: 60 }, (_, i) => `n${i}`).join("-->") +
    "; n59 -.-> n59; n0{Start} <--> n59((End));" +
    "n0 -.->|skip| n59;".repeat(20);
  for (const [source, options] of [
    [long, frame],
    [sample, frame],
    [systems, { ...frame, size: [32, 16, 32] }],
  ]) {
    const all = meshes(graphView(parseMermaid(source), options));
    assert.ok(all.length > 20);
    for (const bytes of all) {
      const view = new DataView(bytes.buffer);
      assert.equal(view.getUint32(0), 0x4950504d);
      const vertices = view.getUint32(8, true),
        indices = view.getUint32(12, true);
      assert.ok(vertices > 0 && vertices <= 65535);
      assert.equal(bytes.length, 16 + vertices * 24 + indices * 2);
      const numbers = new Float32Array(bytes.buffer, 16, vertices * 6);
      assert.ok(numbers.every(Number.isFinite));
      assert.ok(numbers.every((n, i) => i % 6 < 3 || (n >= 0 && n <= 1)));
      assert.ok(
        new Uint16Array(bytes.buffer, 16 + vertices * 24).every(
          (n) => n < vertices,
        ),
      );
    }
  }
});

// Decode the triangles sent to the World, independently of routing and outlines.
function triangles(bytes) {
  const count = new DataView(bytes.buffer).getUint32(8, true);
  const vertex = (i) => new Float32Array(bytes.buffer, 16 + i * 24, 6);
  const indices = new Uint16Array(bytes.buffer, 16 + 24 * count);
  return Array.from({ length: indices.length / 3 }, (_, i) =>
    [0, 1, 2].map((j) => vertex(indices[3 * i + j])),
  );
}

function touches(point, [a, b, c]) {
  const from = (p) => [0, 1, 2].map((i) => p[i] - a[i]);
  const dot = (p, q) => p.reduce((n, x, i) => n + x * q[i], 0);
  const [u, v, w] = [b, c, point].map(from);
  const uu = dot(u, u),
    uv = dot(u, v),
    vv = dot(v, v);
  const det = uu * vv - uv * uv;
  if (det <= 1e-12) return false;
  const r = (dot(w, u) * vv - dot(w, v) * uv) / det;
  const s = (dot(w, v) * uu - dot(w, u) * uv) / det;
  const tolerance = 0.0001;
  return (
    r >= -tolerance &&
    s >= -tolerance &&
    r + s <= 1 + tolerance &&
    Math.hypot(...w.map((x, i) => x - r * u[i] - s * v[i])) < tolerance
  );
}

// What the third color lane of a link says, see link-mesh.ts.
const faceOf = (v) => Math.floor(Math.round(v[5] * 32) / 4);
const sideOf = (v) => Math.round(v[5] * 32) % 4;

function checkTips(view) {
  const meshes = linkMeshes(view);
  for (const link of view.links) {
    const { data, length } = meshes.get(link.id);
    const wire = triangles(data);
    const check = (id, distance) => {
      // The point of a head is the only corner in the middle of the row.
      const tip = wire
        .flat()
        .find(
          (v) =>
            faceOf(v) === linkFaces.head &&
            sideOf(v) === 1 &&
            v[3] === Math.fround(distance / longest),
        );
      // The line reaches the head, also on dashed links.
      const near = Math.hypot(headLength, reach) + 0.001;
      assert.ok(
        wire
          .flat()
          .some(
            (v) =>
              faceOf(v) !== linkFaces.head &&
              Math.hypot(v[0] - tip[0], v[1] - tip[1], v[2] - tip[2]) < near,
          ),
        `${link.id}: detached head at ${id}`,
      );
      const { at, size } = view.blocks.find((block) => block.id === id);
      const local = at.map((x, i) => tip[i] - x);
      // The block alone. A link never ends at what stands on it.
      const solid = triangles(blockMesh("box", ...size));
      assert.ok(
        solid.some((t) => touches(local, t)),
        `${link.id}: tip at ${local} misses ${id} (${size})`,
      );
    };
    if (link.arrow !== "none") check(link.nodes[1], length);
    if (link.arrow === "both") check(link.nodes[0], 0);
  }
}

test("Arrow tips touch block triangles on the six-node Stage loop and at both ends of a link", () => {
  const loop = parseMermaid(`flowchart LR
  Peers("You + actors")
  Inbox[("Inbox")]
  Policy{"Priority"}
  Context["Context"]
  Model(("LLM"))
  Out["Dispatch"]
  Peers --> Inbox
  Inbox --> Policy
  Policy --> Context
  Context --> Model
  Model --> Out
  Out --> Peers
  %% @layer incoming "Receive": Peers, Inbox, Policy
  %% @layer outgoing "Respond": Out, Model, Context
  %% @rows outgoing | incoming
  %% @order Peers, Inbox, Policy, Out, Model, Context
  %% @spacing 1.7
  %% @links all`);
  const both = parseMermaid(
    "graph LR; D{Gate} <--> P((End)); P <--> R(Next); R -.-> D; D <--> D",
  );
  for (const [i, node] of both.nodes.entries())
    node.size = ["large", "small", "medium"][i];
  for (const graph of [loop, both])
    for (const options of [
      { size: [14, 6.5, 8] },
      { size: [20, 9, 11] },
      { mode: "flat" },
    ]) {
      const view = graphView(graph, { ...frame, ...options, links: "all" });
      assert.equal(view.links.length, graph.edges.length);
      checkTips(view);
    }
});

test("Focus only changes the light of blocks and links", async () => {
  const graph = parseMermaid(
    await readFile("scripts/js/fixtures/graphs/aos.mmd", "utf8"),
  );
  const dark = ({ blocks, links, connections, focus, ...view }) => ({
    ...view,
    blocks: blocks.map(({ lit, ...block }) => block),
    links: links.map(({ lit, ...link }) => link),
  });
  const idle = graphView(graph, frame);
  assert.ok([...idle.blocks, ...idle.links].every((part) => part.lit === 0));
  for (const focus of ["web", "worker", "agent"]) {
    const view = graphView(graph, { ...frame, focus });
    assert.deepEqual(dark(view), dark(idle), focus);
    const near = new Set(view.connections.flatMap((c) => [c.source, c.target]));
    for (const { id, lit } of view.blocks) {
      if (id === focus) assert.equal(lit, 1);
      else assert.equal(lit > 0, near.has(id), id);
      assert.ok(id === focus || lit < 0.5);
    }
    assert.ok(view.links.some((l) => l.lit === 1));
    for (const { nodes, lit } of view.links)
      assert.equal(lit, nodes.includes(focus) ? 1 : -1);
  }
});

test("A graph says what its nodes and links do, which changes nothing else in it", () => {
  const ends = [
    ["a", "b"],
    ["b", "c"],
    ["c", "d"],
  ];
  const graph = (nodes = {}, edges = []) => ({
    nodes: ["a", "b", "c", "d"].map((id) => ({ id, state: nodes[id] })),
    edges: ends.map(([source, target], i) => ({
      source,
      target,
      state: edges[i],
    })),
  });
  const said = graph({ a: "busy", b: "error", c: "done" }, ["error", "busy"]);
  const view = graphView(said, { ...frame, attention: ["a"] });
  // That it waits for the user comes before anything else.
  assert.deepEqual(
    view.blocks.map((b) => b.state),
    ["attention", "error", "done", undefined],
  );
  assert.deepEqual(
    view.links.map((l) => l.state),
    ["error", "busy", undefined],
  );
  assert.deepEqual(
    view.labels.map((l) => l.tone),
    ["text", "error", "text", "text"],
  );
  const plain = ({ blocks, links, labels, ...rest }) => ({
    ...rest,
    blocks: blocks.map(({ state, ...block }) => block),
    links: links.map(({ state, ...link }) => link),
    labels: labels.map(({ tone, ...label }) => label),
  });
  assert.deepEqual(plain(view), plain(graphView(graph(), frame)));
  assert.throws(() => graphView(graph({ a: "broken" }), frame), /attention/);
  assert.throws(() => graphView(graph({}, ["done"]), frame), /state of a link/);

  // Many links in one say the worst of them.
  const all = parseMermaid(systems);
  const bundle = () =>
    graphView(all, frame).links.find((l) => l.nodes.length > 2);
  const [a, b, c, d] = bundle().nodes;
  const edge = (source, target) =>
    all.edges.find((e) => e.source === source && e.target === target);
  edge(a, b).state = "busy";
  assert.equal(bundle().state, "busy");
  edge(c, d).state = "error";
  assert.equal(bundle().state, "error");

  // AOS has not seen any of it, so a block moves less than a tile that it has.
  const block = { state: "error" };
  assert.equal(raised(block).to, claimed * height.broken);
  assert.ok(raised({ state: "attention" }).to < height.flagSeen);
  assert.equal(raised({ state: "done" }).to, 0);
  assert.equal(raised({ hand: "over" }).to, height.hand);
  assert.equal(raised({ hand: "pressed" }).to, height.pressed);
});

test("A link says its kind and where it leads without light or motion", () => {
  const kinds = [
    ["forward", false],
    ["both", false],
    ["forward", true],
    ["none", false],
    ["none", true],
    ["both", true],
  ];
  const path = [
    [0, 0, 0],
    [4, 0, 0],
    [4, 0, 5],
  ];
  const links = kinds.map(([arrow, dotted], id) => ({
    ...{ id, arrow, dotted, path, nodes: [] },
  }));
  const meshes = linkMeshes({ links, blocks: [], bundled: true });
  const looks = links.map(({ id }) => {
    const { data, length } = meshes.get(id);
    const all = triangles(data).flat();
    const line = all.filter((v) => faceOf(v) !== linkFaces.head);
    const heads = all.filter((v) => faceOf(v) === linkFaces.head);
    // The dashes are counted along the link. It ends with a whole one, which
    // has a gap behind it that is not drawn.
    const dashes = Math.max(...line.map((v) => v[4] * most)) + gap / pitch;
    assert.ok(Math.abs(dashes - Math.round(dashes)) < 0.1, `${dashes}`);
    const from = Math.min(...line.map((v) => v[3])) * longest,
      to = Math.max(...line.map((v) => v[3])) * longest;
    return {
      face: [...new Set(line.map(faceOf))],
      heads: [...new Set(heads.map((v) => (v[3] > 0 ? "end" : "start")))],
      // The line ends where a head begins.
      free: [from, length - to].map((n) => +n.toFixed(3)),
    };
  });
  const { line, dashes } = linkFaces;
  const one = { heads: ["end"], free: [0, headLength] };
  const both = { heads: ["end", "start"], free: [headLength, headLength] };
  const none = { heads: [], free: [0, 0] };
  assert.deepEqual(looks, [
    { face: [line], ...one },
    { face: [line], ...both },
    { face: [dashes], ...one },
    { face: [line], ...none },
    { face: [dashes], ...none },
    { face: [dashes], ...both },
  ]);
});

test("A link is one ribbon without holes, with square corners", () => {
  const routes = [
    // Around a corner, up a wall, beside one that faces sideways, and down.
    [
      [0, 0, 0],
      [4, 0, 0],
      [4, 0, 5],
    ],
    [
      [0, 0, 5],
      [0, 0, 3],
      [0, 2, 3],
      [0, 2, 1],
      [3, 2, 1],
    ],
    [
      [0, 0, 0],
      [3, 0, 0],
      [3, 2, 0],
      [5, 2, 0],
      [5, 2, 2],
    ],
    [
      [6, 2, 0],
      [3, 2, 0],
      [3, 0, 0],
      [1, 0, 0],
    ],
    // Corners right after each other.
    [
      [0, 0, 0],
      [0.5, 0, 0],
      [0.5, 0, 0.5],
      [2, 0, 0.5],
    ],
  ];
  for (const path of routes)
    for (const arrow of ["none", "forward", "both"]) {
      const link = { id: "a", arrow, dotted: false, path, nodes: [] };
      const { data, length } = linkMeshes({
        ...{ links: [link], blocks: [], bundled: true },
      }).get("a");
      const about = `${arrow} ${JSON.stringify(path)}`;
      const line = triangles(data).filter(
        (t) => faceOf(t[0]) !== linkFaces.head,
      );
      // Whatever is laid at a time is as wide as the ribbon, up to the ends.
      const first = arrow === "both" ? headLength : 0,
        last = length - (arrow === "none" ? 0 : headLength);
      for (let s = first + 0.01; s < last - 0.005; s += 0.05)
        assert.ok(
          line.some((t) => {
            const along = t.map((v) => v[3] * longest);
            return Math.min(...along) <= s && Math.max(...along) >= s;
          }),
          `${about}: a hole at ${s}`,
        );
      // Nothing is wider than the ribbon, or folded over itself.
      const flat = line.filter((t) => t.every((v) => v[1] === t[0][1]));
      for (const [a, b, c] of flat) {
        const up =
          (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
        assert.ok(up > -1e-6, `${about}: folded at ${a}`);
      }
    }
  // It turns on the spot, and its outer corner is there.
  const [square] = routes;
  const { data } = linkMeshes({
    links: [{ id: "a", arrow: "none", path: square, nodes: [] }],
    blocks: [],
    bundled: true,
  }).get("a");
  const points = triangles(data).flat();
  const near = (n, to) => Math.abs(n - to) < 1e-4;
  assert.ok(points.some(([x, , z]) => near(x, 4 + reach) && near(z, -reach)));
  for (const [x, , z] of points)
    assert.ok(
      [x - 4, z].some((n) => near(Math.abs(n), reach)),
      `${[x, z]} is on neither of its two runs`,
    );
});

test("A graph that changes in part keeps the rest and only lays what is new", () => {
  const made = { steps: new Map(), links: new Map() };
  const cast = createCast();
  const show = (source) => {
    const view = graphView(parseMermaid(source), frame);
    const parts = partsOf(
      view,
      stepMeshes(view, made.steps),
      linkMeshes(view, made.links),
    );
    const groups = cast.update(parts, view.size);
    // Asked again, it says the same.
    assert.deepEqual(cast.update(parts, view.size), groups);
    return groups.map(({ key, leaves = false, members }) => ({
      key,
      leaves,
      members: new Map([...members].map(([name, m]) => [name, { ...m }])),
    }));
  };
  const names = ({ members }) => [...members.values()].map((m) => m.id);
  const finish = (groups) => {
    for (const { key } of groups) {
      cast.ended(key);
      cast.over(key);
    }
  };
  const before = show("graph LR; a-->b; b-->c");
  assert.equal(before.length, 1);
  assert.ok([...before[0].members.values()].every((m) => m.made));
  finish(before);

  const grown = show("graph LR; a-->b; b-->c; a-->d");
  const [old, fresh] = grown.filter((g) => !g.leaves);
  // At most the old way of a link goes.
  for (const { leaves, members } of grown)
    if (leaves) assert.ok([...members.values()].every((m) => m.part.of));
  const kept = names(old);
  assert.ok(kept.every((id) => names(before[0]).includes(id)));
  for (const name of ["node a", "node b", "node c"])
    assert.ok(old.members.has(name), name);
  assert.ok(fresh.members.has("node d"));
  // A new block and its links are lit as new. One that only takes another way
  // now is not.
  for (const { made, late, part } of fresh.members.values()) {
    if (part.kind !== "link") continue;
    assert.equal(made, part.of === "link a d 0", part.of);
    assert.ok(late > fresh.members.get("node d").late);
  }
  assert.ok(fresh.members.get("node d").made);
  finish(grown);

  const shrunk = show("graph LR; a-->b; b-->c");
  const gone = shrunk.find((g) => g.leaves);
  assert.ok(gone.members.has("node d"));
  assert.ok(!gone.members.has("node a"));
  finish(shrunk);
  assert.ok(!show("graph LR; a-->b; b-->c").some((g) => g.leaves));
  // Nothing of what is gone stays in the caches.
  assert.equal(made.links.size, 2);
});

test("A compound graph keeps stages on trays with distinct sockets", () => {
  const graph = parseMermaid(
    "graph LR; X-->A; subgraph g[Build]; A-->B-->C; end; C-->D[(Data)]-->E[(Backup)]; C-->E",
  );
  const { step, nodes, trays, paths } = arrange(graph, true);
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
  const d = lookup("D"),
    e = lookup("E");
  assert.ok(d.at[1] === e.at[1] || d.at[1] - e.at[1] >= step);
  // A figure of a database stands on it, so it is higher than a block.
  assert.ok(d.size[1] > lookup("A").size[1]);
  // Links from one node may share their way, but not links to a different one.
  const incoming = paths.filter((p) => ["C", "D"].includes(p.source));
  assert.equal(incoming.length, 3);
  for (const { path } of paths)
    for (const [i, p] of path.entries())
      if (i) assert.equal(p.filter((x, k) => x !== path[i - 1][k]).length, 1);
  const focused = graphView(graph, { ...frame, focus: "C" });
  // A press on the figure is one on its node.
  assert.equal(
    new Set(focused.volumes.map((v) => v.action)).size,
    nodes.length,
  );
  assert.equal(focused.volumes.length, nodes.length + 2);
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

const shapes = `flowchart LR
  In((Start)) --> Check{Valid?}
  Check -->|yes| Save[(Orders)]
  Check -->|no| Fix(Repair)
  Fix --> Check
  Save --> Out[Report]`;
const styled = `${shapes}
  %% @size small: Fix, Save
  %% @size large: In, Check
  %% @emphasis high: In, Out
  %% @emphasis low: Save`;
test("node styles survive a round trip and name changes", () => {
  const graph = parseMermaid(styled);
  assert.equal(graph.layout, undefined);
  assert.deepEqual(parseMermaid(formatMermaid(graph)), graph);
  const named = parseMermaid(formatMermaid(graph, { name: (id) => `n${id}` }));
  assert.equal(named.nodes.find((n) => n.id === "nCheck").size, "large");
  assert.equal(named.nodes.find((n) => n.id === "nSave").emphasis, "low");
  for (const [note, error] of [
    ["@size small: Check", /Duplicate size/],
    ["@size tiny: Out", /small, medium or large/],
    ["@emphasis high: Unknown", /Unknown node/],
    ["@emphasis mid: Fix", /high or low/],
  ])
    assert.throws(() => parseMermaid(`${styled}\n%% ${note}`), error);
});
const stages =
  "flowchart LR; A-->B; B-->C & D; C-->E-->C; E & D -.->|joins| F; F<-->G; G-->G";
const stores = `flowchart LR
  subgraph services [Services]
    Gateway --> Parser --> Indexer
  end
  Archive[(Archive)]
  Events[(events-db)]
  Parser --> Events
  Indexer --> Archive
  %% @layer stores "Stores": Archive, Events
  %% @rows stores | services
  %% @order Events, Archive`;
const graphs = { sample, shapes, styled, stages, stores, systems };
const turned = (source, direction) =>
  source.replace(/flowchart LR/, `flowchart ${direction}`);

// What a graph fills, in cells of the floor.
const within = (a, b) =>
  a.low.every((n, k) => n >= b.low[k] && a.high[k] <= b.high[k]);
const apart = (a, b) =>
  [0, 1, 2].some((k) => a.high[k] <= b.low[k] || b.high[k] <= a.low[k]);
const box = (corner, size) => ({
  low: corner,
  high: corner.map((n, k) => n + size[k]),
});
const around = ({ at, size }) =>
  box(
    at.map((n, k) => n - size[k] / 2),
    size,
  );

test("Everything lies on the lattice of the floor, apart from each other and inside its space", () => {
  const spaces = [
    [undefined, undefined],
    [
      [0, 0, 0],
      [24, 9, 12],
    ],
    [
      [2, 0.25, 1],
      [30, 12, 22],
    ],
    // Neither the corner nor the size are whole cells.
    [
      [-7.3, 0.1, 2.6],
      [13.9, 7.7, 11.2],
    ],
    [
      [100, 3, -50],
      [6, 4, 5],
    ],
  ];
  for (const [name, text] of Object.entries(graphs))
    for (const [origin, size] of spaces)
      for (const direction of ["LR", "RL", "TD", "BT"])
        for (const spatial of name === "systems" ? [true] : [true, false]) {
          const about = [name, origin, direction, spatial].join(" ");
          const graph = parseMermaid(turned(text, direction));
          const { step, nodes, boxes, trays, steps, paths, bundles } = arrange(
            graph,
            spatial,
            {},
            { origin, size },
          );
          // A tile is as large as one of the floor, or a half, a quarter and so on.
          assert.ok(step <= 1 / 2 && Number.isInteger(Math.log2(step)), about);
          const space = box(origin ?? [0, 0, 0], size ?? [32, 32, 32]);
          const on = (n, part) => Number.isInteger(n / (step * part));
          const solids = nodes.map(around),
            slabs = steps.map(around);
          for (const { low, high } of [...solids, ...slabs]) {
            assert.ok(within({ low, high }, space), about);
            // Whatever stands there covers whole tiles, which have two units.
            for (const k of [0, 2]) assert.ok(on(low[k], 2) && on(high[k], 2));
            assert.ok(on(low[1], 1 / 4) && on(high[1], 1 / 4), about);
          }
          for (const { path } of [...paths, ...bundles]) {
            assert.ok(path.length > 1, about);
            for (const p of path) {
              assert.ok(within({ low: p, high: p }, space), about);
              assert.ok(on(p[0], 1 / 2) && on(p[2], 1 / 2), about);
              assert.ok(on(p[1], 1 / 4), about);
            }
          }
          // Only what a tray or a platform holds may touch it.
          for (const list of [nodes, trays, boxes].map((l) => l.map(around)))
            for (const [i, a] of list.entries())
              for (const b of list.slice(i + 1)) {
                assert.ok(apart(a, b), about);
                assert.ok(
                  [0, 2].some(
                    (k) => a.high[k] <= b.low[k] || b.high[k] <= a.low[k],
                  ),
                  about,
                );
              }
          // Every node stands on something, and nothing cuts through it.
          for (const { low, high } of solids) {
            const under = slabs.filter(
              (s) => !apart({ low: [low[0], -99, low[2]], high }, s),
            );
            const level = Math.max(
              (origin?.[1] ?? 0) - step / 4,
              ...under.map((s) => s.high[1]),
            );
            if (under.length) assert.equal(low[1], level, about);
            for (const s of under)
              if (s.high[1] === level)
                for (const k of [0, 2])
                  assert.ok(low[k] >= s.low[k] && high[k] <= s.high[k], about);
          }
        }
});

test("A graph that does not fit closes its gaps first, then goes on in a new line, has smaller blocks after that, and halves its tiles at last", () => {
  const chain = (count) =>
    parseMermaid(
      `flowchart LR\n${Array.from({ length: count }, (_, i) => `n${i}`).join("-->")}`,
    );
  const measure = (graph, size, spatial = true) => {
    const { step, nodes } = arrange(graph, spatial, {}, { size });
    const [a, b] = nodes;
    return {
      // In cells of the floor, like the space.
      tile: 2 * step,
      block: a.size[0],
      gap: b.at[0] - a.at[0] - a.size[0],
      lines: new Set(nodes.map((n) => n.at[2])).size,
    };
  };
  for (const [size, tile, block, gap, lines] of [
    [[20, 4, 5], 1, 3, 2, 1],
    [[17, 4, 5], 1, 3, 1, 1],
    [[9, 4, 9], 1, 3, 1, 2],
    [[13, 4, 4], 1, 2, 1, 1],
    [[9, 4, 3], 0.5, 1.5, 0.5, 1],
  ])
    assert.deepEqual(
      measure(chain(4), size),
      { tile, block, gap, lines },
      `${size}`,
    );
  // Even a very long graph keeps names that can be read.
  assert.ok(measure(chain(60), [24, 13, 14]).tile >= 0.5);
  assert.ok(measure(chain(60), [24, 13, 14], false).tile >= 0.5);
});

// Names have to be readable where the World opens, whatever stands around them.
test("Nothing hides or crosses a name in the opening view of a desktop and a phone", () => {
  const inset = (1 - tileSize) / 2;
  const nearest = (at, ray, { low, high }) => {
    let [from, to] = [-Infinity, Infinity];
    for (let k = 0; k < 3; k++) {
      const a = (low[k] - at[k]) / ray[k];
      const b = (high[k] - at[k]) / ray[k];
      from = Math.max(from, Math.min(a, b));
      to = Math.min(to, Math.max(a, b));
      // The bounds of a flat triangle have zero depth along one axis.
      if (from > to) return -Infinity;
    }
    return to;
  };
  for (const [name, text] of Object.entries(graphs))
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ])
      for (const options of [
        { size: [24, 13, 14] },
        { size: [19, 11, 10] },
        { size: [11, 8, 8] },
        { size: [24, 13, 14], mode: "flat" },
      ]) {
        if (name === "systems" && (options.mode || options.size[0] < 24))
          continue;
        const [, , , yaw, pitch, cells] = homeView(width, height);
        const [y, p] = [yaw, pitch].map((n) => (n * Math.PI) / 180);
        const ray = [
          Math.sin(y) * Math.cos(p),
          Math.sin(p),
          Math.cos(y) * Math.cos(p),
        ];
        const graph = parseMermaid(text);
        const view = graphView(graph, {
          id: name,
          ...options,
        });
        const { step, blocks, slabs, labels } = view;
        const about = [name, width, options.size, options.mode].join(" ");
        const solids = [
          ...blocks.map(({ at, size: [w, h, d] }) =>
            box(
              [at[0] + inset, at[1], at[2] + inset],
              [w - 2 * inset, h - 1 / 16, d - 2 * inset],
            ),
          ),
          // The figures, as they are drawn.
          ...blocks.flatMap((b) => {
            const foot = b.size[1] - 1 / 16 + 1e-6;
            const above = triangles(blockOf(b))
              .flat()
              .filter(([, y]) => y > foot);
            assert.equal(above.length > 0, Boolean(b.figure));
            if (!above.length) return [];
            const [low, high] = ["min", "max"].map((f) =>
              [0, 1, 2].map(
                (k) => Math[f](...above.map((p) => p[k])) + b.at[k],
              ),
            );
            return [{ low, high }];
          }),
          ...slabs.map((s) =>
            box(
              [s.x + inset, s.low, s.z + inset],
              [s.w - 2 * inset, s.high - s.low, s.d - 2 * inset],
            ),
          ),
        ];
        const wires = [...linkMeshes(view).values()].flatMap(({ data }) =>
          triangles(data).map(([a, b, c]) => ({
            low: [0, 1, 2].map((k) => Math.min(a[k], b[k], c[k])),
            high: [0, 1, 2].map((k) => Math.max(a[k], b[k], c[k])),
          })),
        );
        const names = labels.map(({ text, at: [x, y, z], ...letters }) => {
          const { size } = letters;
          const wide = widthOf(text, letters);
          // Where the text is on the screen, with X along the names.
          const [across, up] = [x, y].map((n, k) => n - (z * ray[k]) / ray[2]);
          for (let i = 0; i <= 6; i++)
            for (const v of [-0.36, 0.36]) {
              const at = [x + (wide * i) / 6, y + v * size, z];
              const front = (list) =>
                list.reduce(
                  (most, part) => Math.max(most, nearest(at, ray, part)),
                  -Infinity,
                );
              const wire = front(wires),
                solid = front(solids);
              // From the text to the viewer there is nothing at all.
              assert.ok(
                Math.max(wire, solid) <= 1e-6,
                `${about}: ${text} is hidden`,
              );
              // And the next thing behind it is not a link.
              assert.ok(
                wire <= Math.max(solid, -99),
                `${about}: a link runs behind ${text}`,
              );
            }
          return box([across, up - 0.4 * size, 0], [wide, 0.8 * size, 1]);
        });
        for (const [i, a] of names.entries())
          for (const b of names.slice(i + 1)) assert.ok(apart(a, b), about);
        // A floor is seen from closer than this once the user goes there.
        if (name !== "systems" && options.size[0] === 24)
          for (const node of graph.nodes) {
            const label = labels.find((l) => l.text === node.label);
            const pixels = (height / cells) * step * label.size;
            const least = width > height ? 17 : 4.8;
            const minimum = node.size === "small" ? 0.7 * least : least;
            assert.ok(pixels > minimum, `${about}: ${node.label} ${pixels}`);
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

test("A press hits a node exactly where it is drawn, for every shape", () => {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    const [, , , yaw, pitch, cells] = homeView(width, height);
    const project = boxProjection(width, height, [6, 0, 6, yaw, pitch, cells]);
    const view = graphView(parseMermaid(styled), {
      id: "shapes",
      origin: [0.3, 0, 0.7],
      size: [24, 9, 12],
    });
    // Those of an older package have other fronts, and are one unit deep.
    const size = [4, 1.5];
    const old = ["box", "store", "pill", "round", "hexagon"].map((shape) => ({
      ...{ id: `old ${shape}`, shape, at: [2, 0, 3], size },
    }));
    const tall = [size[0] - 0.08, size[1] - 1 / 16, 0.92];
    for (const { id, shape, at } of old)
      view.volumes.push({
        ...{ nodeId: id, action: id, shape },
        at: at.map(
          (n, k) => view.corner[k] + view.step * (n + [2, tall[1] / 2, 0.5][k]),
        ),
        size: tall.map((n) => n * view.step),
      });
    for (const { id, shape = "box", at, size } of [...view.blocks, ...old]) {
      const { action, ...volume } = view.volumes.findLast(
        (v) => v.nodeId === id,
      );
      const control = { ...project(volume.at, volume.size), action };
      control.volume.shape = volume.shape;
      // The triangles of the block on the screen.
      const bytes = new DataView(blockMesh(shape, ...size).buffer);
      const [count, corners] = [8, 12].map((n) => bytes.getUint32(n, true));
      const points = Array.from({ length: count }, (_, n) => {
        const place = [0, 1, 2].map(
          (k) =>
            view.corner[k] +
            view.step * (at[k] + bytes.getFloat32(16 + 24 * n + 4 * k, true)),
        );
        const dot = project(place, [1e-6, 1e-6, 1e-6]);
        return [dot.x + dot.width / 2, dot.y + dot.height / 2];
      });
      const index = (n) => bytes.getUint16(16 + 24 * count + 2 * n, true);
      const drawn = (x, y) => {
        for (let n = 0; n < corners; n += 3) {
          const sides = [0, 1, 2].map((k) => {
            const [a, b] = [k, (k + 1) % 3].map((j) => points[index(n + j)]);
            return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
          });
          if (sides.every((n) => n >= 0) || sides.every((n) => n <= 0))
            return true;
        }
        return false;
      };
      let inside = 0,
        outside = 0;
      const near = width > height ? 1.5 : 0.8;
      for (let u = -0.05; u < 1.06; u += 0.025)
        for (let v = -0.05; v < 1.06; v += 0.05) {
          const x = control.x + u * control.width;
          const y =
            control.y +
            v * control.height +
            (control.slope ?? 0) * (u - 0.5) * control.width;
          const around = [
            [0, 0],
            [near, 0],
            [-near, 0],
            [0, near],
            [0, -near],
          ].map(([dx, dy]) => drawn(x + dx, y + dy));
          // The very edge may go either way.
          if (new Set(around).size > 1) continue;
          const hit = pickControl([control], x, y) === control;
          assert.equal(hit, around[0], `${shape} at ${u}, ${v}`);
          if (hit) inside++;
          else outside++;
        }
      assert.ok(inside > 200 && outside > 50, `${shape} ${inside} ${outside}`);
    }
  }
});

test("Every kind has a figure of its own that stays in its place and has no color", () => {
  assert.deepEqual(kinds.map((k) => k.kind).sort(), Object.keys(models).sort());
  const drawn = new Set(),
    moving = new Set();
  const h = 1.25,
    foot = h - 1 / 16;
  const cornersOf = (mesh) => {
    const view = new DataView(mesh.buffer);
    return Array.from({ length: view.getUint32(8, true) }, (_, i) =>
      Array.from({ length: 6 }, (_, k) =>
        view.getFloat32(16 + 24 * i + 4 * k, true),
      ),
    );
  };
  const plain = cornersOf(figuredMesh([6, h, 4])).length;
  // A small, a medium and a large block.
  for (const { kind } of kinds)
    for (const [w, d] of [
      [4, 4],
      [6, 4],
      [8, 6],
    ]) {
      const cell = cellOf([w, h, d]);
      const mesh = figuredMesh([w, h, d], { kind });
      const corners = cornersOf(mesh);
      assert.ok(corners.length > plain + 60, kind);
      for (const [x, y, z, ...lanes] of corners) {
        assert.ok(
          lanes.every((n) => n >= 0 && n <= 1),
          `${kind} has a lane outside of its range`,
        );
        if (y <= foot + 1e-6) continue;
        // How its part moves, and around what, is in the rest of the third lane.
        const code = Math.round(((lanes[2] * 16) % 1) * 65536);
        const way = Math.floor(code / 4096);
        assert.ok(Object.values(moves).includes(way), `${kind} ${way}`);
        if (way) moving.add(kind);
        // What is next in a queue is not there until the queue moves on.
        const middle = Math.floor((code % 4096) / 64) / 4 - 8;
        if (way === moves.advance && Math.abs(middle) > 5) continue;
        // The space that the layout keeps free for it.
        assert.ok(y <= foot + 7 * cell + 1e-4, `${kind} is too high: ${y}`);
        assert.ok(
          Math.abs(z - d / 2) <= 4 * cell + 1e-4,
          `${kind} is too deep: ${z}`,
        );
        assert.ok(
          Math.abs(x - w / 2) <= 5 * cell + 1e-4,
          `${kind} is too wide: ${x}`,
        );
      }
      if (w === 6) drawn.add(Buffer.from(mesh).toString("base64"));
    }
  assert.equal(drawn.size, kinds.length);
  // The others only have the light that climbs every figure.
  assert.ok(moving.size > kinds.length / 2, `${moving.size}`);
});

test("A figure covers what its outline does, also with holes and thin rims", () => {
  const areaOf = (points) =>
    Math.abs(
      points.reduce((sum, [x, y], i) => {
        const [r, t] = points[(i + 1) % points.length];
        return sum + (x * t - r * y) / 2;
      }, 0),
    );
  const u = [
    [0, 0],
    [6, 0],
    [6, 6],
    [4, 6],
    [4, 2],
    [2, 2],
    [2, 6],
    [0, 6],
  ];
  for (const [name, outline, ...holes] of [
    ["ring", circle(0, 0, 3), circle(0, 0, 2)],
    ["thin ring", circle(0, 0, 3), circle(0, 0, 2.9)],
    ["frame", panel(0, 0, 8, 6, 1), rect(1, 1, 3, 5), rect(4, 1, 7, 5)],
    ["fork", u],
    ["round fork", soft(u, 0.4)],
    ["bar", rect(0, 0, 0.1, 5)],
    [
      "line",
      stroke(
        soft(
          [
            [0, 0],
            [4, 0],
            [4, 5],
          ],
          1.5,
          true,
        ),
        0.6,
        true,
      ),
    ],
  ]) {
    const solid = new Solid();
    solid.plate(outline, 0, 1, holes);
    const corner = (n) => solid.vertices.slice(6 * n, 6 * n + 6);
    let area = 0;
    const lines = [];
    for (let i = 0; i < solid.indices.length; i += 3) {
      const all = solid.indices.slice(i, i + 3).map(corner);
      if (all.some(([, , z]) => z !== 1)) continue;
      const [[a, b], [c, d], [e, f]] = all;
      // Each triangle looks to the front, so none covers another one.
      const part = ((c - a) * (f - b) - (e - a) * (d - b)) / 2;
      assert.ok(part > -1e-6, `${name} ${part}`);
      area += part;
      lines.push(...all.map((p) => p[3]));
    }
    const wanted = holes.reduce((n, h) => n - areaOf(h), areaOf(outline));
    assert.ok(Math.abs(area - wanted) < 1e-3, `${name} ${area} ${wanted}`);
    assert.ok(Math.max(...lines) > 0, name);
  }
});

test("A curve has no lines on it, and an edge has one", () => {
  // How many faces of a body look like one piece without an edge in between.
  const edges = (make) => {
    const solid = new Solid();
    make(solid);
    const { shell, glass } = faces;
    const kinds = new Set();
    for (let n = 0; n < solid.count; n++)
      kinds.add(Math.floor(solid.vertices[6 * n + 5] * faceLanes + 1e-5));
    return [kinds.has(shell), kinds.has(glass)];
  };
  // A ball is all curve, a box all edges, and a disc has both.
  assert.deepEqual(
    edges((m) => m.ball(0, 3, 0, 2)),
    [true, false],
  );
  assert.deepEqual(
    edges((m) => m.plate(rect(0, 0, 4, 4), 0, 1)),
    [false, true],
  );
  assert.deepEqual(
    edges((m) => m.plate(circle(0, 0, 2), 0, 1)),
    [true, true],
  );
});

test("A graph of an older package still has its stores and symbols", () => {
  const view = graphView({ nodes: [{ id: "a", kind: "plain" }] }, frame);
  const [block] = view.blocks;
  const symbol = { name: "web", strokes: [[0, 0, 1, 1]], at: [1, 1, 1] };
  const old = {
    ...block,
    ...{ shape: "store", size: [4, 1.5], symbol: { ...symbol, size: 0.4 } },
  };
  const parts = partsOf(
    { ...view, blocks: [old] },
    stepMeshes(view),
    new Map(),
  );
  assert.deepEqual(
    parts.map((p) => p.kind),
    ["block", "sign"],
  );
  assert.deepEqual(parts[0].make(), blockMesh("store", 4, 1.5));
  assert.deepEqual(parts[1].make(), symbolMesh(symbol.strokes, 0.4));
});

test("What a node is comes from its kind, then from the last word of its name", () => {
  for (const [name, kind] of [
    ["Order service", "service"],
    ["AI agent", "agent"],
    ["events-db", "database"],
    ["OrderQueue", "queue"],
    ["Worker 2", "worker"],
    ["User services", "service"],
    ["Users", "team"],
    ["Orders (Postgres)", "database"],
    ["Cache · 92% full", "cache"],
    // Without a word that is clear, there is no figure.
    ["Priority", undefined],
    ["Data model", undefined],
    ["Build stage", undefined],
    ["Service level", undefined],
    ["日本語", undefined],
    ["", undefined],
  ])
    assert.equal(kindIn(name), kind, name);
  assert.equal(kindOf("stage"), "stage");
  assert.equal(kindOf("Vector database"), "database");
  assert.equal(kindOf("invoice line"), undefined);

  const source = `flowchart LR
  A[Orders] --> B[(Archive)] --> C[(Ledger)] --> D[Worker] --> E(Queue)
  %% @kind database: A
  %% @kind plain: D`;
  const graph = parseMermaid(source);
  assert.deepEqual(parseMermaid(formatMermaid(graph)), graph);
  const first = graphView(graph, frame);
  assert.deepEqual(
    first.blocks.map((b) => b.figure?.kind),
    ["database", "store", "database", undefined, "queue"],
  );
  assert.throws(
    () => parseMermaid(`${source}\n  %% @kind gizmo: B`),
    /Line 5 Unknown kind gizmo/,
  );
  // An older graph says the shape of a block as its kind.
  const nodes = [
    { id: "a", kind: "circle" },
    { id: "b", kind: "user", shape: "diamond" },
    { id: "c", shape: "diamond" },
    { id: "d", shape: "diamond", label: "Cache" },
  ];
  assert.deepEqual(
    graphView({ nodes }, frame)
      .blocks.sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((b) => b.figure?.kind),
    // Where ways part a shape says enough, unless there is more to go by.
    [undefined, "user", "decision", "cache"],
  );

  // It stays what it was while its name says nothing else.
  const renamed = (label) =>
    graphView(
      parseMermaid(source.replace("Queue", label)),
      frame,
      first,
    ).blocks.find((b) => b.id === "E").figure?.kind;
  assert.equal(renamed("Queue is full"), "queue");
  assert.equal(renamed("Cache"), "cache");
});

test("All blocks of a graph have one size, and all of it consists of whole tiles of the floor", () => {
  const whole = (n) => Math.abs(n - Math.round(n)) < 1e-9;
  for (const [name, text] of Object.entries(graphs))
    for (const space of [
      [11, 8, 8],
      [19, 11, 10],
      [24, 13, 14],
    ]) {
      const graph = parseMermaid(text);
      const origin = [3, 0, -5];
      const view = graphView(graph, { id: name, origin, size: space });
      const { step, tile, layer, blocks, slabs, corner } = view;
      const asked = new Map(graph.nodes.map((n) => [n.id, n.size]));
      const sizes = new Map();
      for (const { id, at, size } of blocks) {
        const own = asked.get(id) ?? "medium";
        sizes.set(own, new Set([...(sizes.get(own) ?? []), size.join(" x ")]));
        for (const n of [at[0], at[2], size[0], size[2]])
          assert.ok(whole(n / tile));
      }
      for (const [own, all] of sizes)
        assert.equal(all.size, 1, `${name} ${own}: ${[...all]}`);

      // A tile is a cell of the floor, or a half or a quarter of one.
      assert.ok(whole(1 / (tile * step)), `${name} ${tile} ${step}`);
      if (space[0] === 24 && name !== "systems") {
        // Where there is space, a node covers three by two of them.
        assert.equal(tile * step, 1, name);
        const plain = blocks.find((b) => !asked.get(b.id));
        assert.deepEqual([plain.size[0] * step, plain.size[2] * step], [3, 2]);
      }
      for (const { id, x, z, w, d, low, high } of slabs) {
        for (const n of [x, z, w, d])
          assert.ok(whole(n / tile), `${name} ${id}`);
        // And it is a stack of layers that are all equally high.
        for (const n of [low, high])
          assert.ok(whole(n / layer), `${name} ${id}`);
      }
      for (const k of [0, 2])
        assert.ok(whole(corner[k] / (tile * step)), `${name} ${corner}`);
    }

  // A long name makes no block wider. It has more lines instead.
  const long = "Customer notification service";
  const nodes = [{ id: "a", label: long }, { id: "b" }];
  const named = (graph, before) => graphView(graph, frame, before);
  const view = named({ nodes });
  const lines = view.labels.filter((l) => l.node === "a");
  assert.deepEqual(
    lines.map((l) => l.text),
    ["Customer", "notification", "service"],
  );
  assert.deepEqual(
    view.blocks.map((b) => b.size),
    [
      [6, 2.75, 4],
      [6, 2.75, 4],
    ],
  );
  const heights = lines.map((l) => l.at[1]);
  assert.deepEqual(
    heights,
    heights.toSorted((a, b) => b - a),
  );
  // It stays that way when the name gets shorter for a while.
  const short = named({ nodes: [{ id: "a" }, { id: "b" }] }, view);
  assert.deepEqual(short.blocks[0].size, [6, 2.75, 4]);

  // The tiles of a step are those of a floor: with a gap, and never askew.
  const [step] = stepMeshes({
    size: [4, 1, 2],
    slabs: [{ id: "s", x: 0, z: 0, w: 4, d: 2, low: 0, high: 2 }],
    tile: 2,
    layer: 1,
  }).get("s");
  const all = triangles(step);
  const top = all.filter((t) => t.every(([, y]) => y === 2));
  const edges = new Set(top.flat().map(([x]) => x.toFixed(2)));
  assert.deepEqual([...edges].sort(), ["0.08", "1.92", "2.08", "3.92"]);
  // Between two layers there is one too, and it is as wide.
  const front = all.filter((t) =>
    t.every(([, , z]) => z.toFixed(2) === "1.92"),
  );
  const levels = new Set(front.flat().map(([, y]) => y.toFixed(3)));
  assert.deepEqual([...levels].sort(), ["0.000", "1.000", "1.160", "2.000"]);
});

test("A link never goes down only to come up again", () => {
  const options = { id: "level", size: [40, 14, 24], links: "all" };
  for (const [name, text] of Object.entries(graphs)) {
    if (name === "systems") continue;
    for (const direction of ["LR", "TD"]) {
      const graph = parseMermaid(turned(text, direction));
      const { blocks, links } = graphView(graph, options);
      for (const { id, nodes, path } of links) {
        const high = path.map(([, y]) => y);
        const top = high.indexOf(Math.max(...high));
        const rises = (all) => all.every((y, i) => !i || y >= all[i - 1]);
        assert.ok(
          rises(high.slice(0, top + 1)) && rises(high.slice(top).reverse()),
          `${name} ${direction}: ${id} at ${high}`,
        );
        // Nor below both of the blocks that it joins.
        const ends = nodes.map((n) => blocks.find((b) => b.id === n).at[1]);
        assert.ok(Math.min(...high) >= Math.min(...ends), `${name}: ${id}`);
      }
    }
  }
  // Two blocks on steps with a lane between them: one straight line.
  const near = parseMermaid("flowchart LR\n a[One] --> b[Two]");
  const [{ path }] = graphView(near, options).links;
  assert.equal(path.length, 2, JSON.stringify(path));
});

test("Links go around the figures and end at the block below them", () => {
  for (const [name, text] of Object.entries(graphs))
    for (const size of [
      [24, 9, 12],
      [14, 10, 8],
    ]) {
      const view = graphView(parseMermaid(text), { id: name, size });
      if (view.bundled) continue;
      checkTips(view);
      const stands = new Set(
        view.blocks.filter((b) => b.figure).map((b) => b.id),
      );
      // A press on it is one on its node, so its space is there as a volume.
      const figures = view.volumes
        .filter(
          (v, i, all) =>
            stands.has(v.nodeId) &&
            all.findIndex((w) => w.nodeId === v.nodeId) === i,
        )
        .map(({ nodeId, at, size }) => {
          const [low, high] = [-0.5, 0.5].map((part) =>
            at.map((n, k) => (n + part * size[k] - view.corner[k]) / view.step),
          );
          return { id: nodeId, low, high };
        });
      assert.equal(figures.length, stands.size);
      for (const [link, { data }] of linkMeshes(view))
        for (const corners of triangles(data)) {
          const [low, high] = ["min", "max"].map((f) =>
            [0, 1, 2].map((k) => Math[f](...corners.map((p) => p[k]))),
          );
          for (const figure of figures)
            assert.ok(
              apart(figure, { low, high }),
              `${name}: ${link} runs through the figure on ${figure.id}`,
            );
        }
    }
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
  // Each layer has a platform of its own, in the order of the links.
  const { nodes, boxes } = arrange(graph);
  assert.equal(boxes.length, plan.length);
  for (const [i, { nodeIds }] of plan.entries())
    for (const { id, at, size } of nodes) {
      const inside = [0, 2].every(
        (k) =>
          Math.abs(at[k] - boxes[i].at[k]) + size[k] / 2 <=
          boxes[i].size[k] / 2,
      );
      assert.equal(inside, nodeIds.includes(id), id);
    }
  assert.ok(boxes[0].at[0] < boxes[1].at[0]);
  assert.ok(boxes[1].at[0] < boxes[2].at[0]);
  for (const source of [
    "A-->B-->C-->A",
    "A-->B; A-->B; B---C",
    "A<-->B; C---D",
    "A-->B-->C; D-->E-->F",
    "A-->B-->C; A-->C",
  ]) {
    const scene = arrange(parseMermaid("graph LR; " + source));
    assert.equal(scene.layers.length, 1, source);
    assert.equal(scene.boxes.length, 0, source);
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
  const avenue = ([a, b]) => b.at[0] - a.at[0] - (a.size[0] + b.size[0]) / 2;
  assert.equal(avenue(scene.boxes), 2);
  assert.equal(avenue(spaced.boxes), 4);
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
        bottom === deck.at[1] + deck.size[1] / 2 &&
        [0, 2].every(
          (k) =>
            Math.abs(tray.at[k] - deck.at[k]) + tray.size[k] / 2 <=
            deck.size[k] / 2,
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
  assertSharedSurface(layout);
  for (const tray of layout.trays) {
    const members = layout.nodes.filter((n) => n.group === tray.label);
    assert.ok(members.length);
    const base = Math.min(...members.map((n) => n.at[1] - n.size[1] / 2));
    assert.equal(base, tray.at[1] + tray.size[1] / 2, tray.label);
  }
});

test("Unmodified AoS Mermaid infers platforms and aggregates only actual connections", async () => {
  const source = await readFile("scripts/js/fixtures/graphs/aos.mmd", "utf8");
  assert.ok(source.length <= 8192);
  const graph = parseMermaid(source);
  const { step, nodes, paths, layers, boxes, trays, bundles } = arrange(graph);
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
  for (const id of ["codex", "agy", "claude", "muse"])
    assert.equal(owner.get(id), owner.get("agent"));
  assert.ok(byId.get("web").at[2] < byId.get("native").at[2]);
  assert.ok(byId.get("native").at[2] < byId.get("proc").at[2]);
  const slice = arrange(graph, true, { slice: owner.get("agent") });
  assert.equal(slice.bundles.length, 0);
  assertSharedSurface(slice);
  const local = (items, id) => items.find((n) => n.id === id);
  assert.ok(local(slice.nodes, "agent").hub);
  // A slice has the whole space for itself.
  assert.ok(slice.step > step);
  assert.equal(
    slice.nodes.length,
    layers.find((l) => l.id === owner.get("agent")).nodeIds.length,
  );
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
      // On the front of the platform, or on a side.
      const [x, z] = [0, 2].map(
        (k) => Math.abs(end[k] - deck.at[k]) - deck.size[k] / 2,
      );
      assert.ok(x === 0 ? z < 0 : z === 0 && x < 0);
    }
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
  // Node IDs in a bundle describe membership, not individual terminals.
  assert.deepEqual(linkMeshes(view), linkMeshes({ ...view, blocks: [] }));
  assert.ok(view.blocks.filter((b) => b.figure).length > 20);
  const incident = graph.edges.filter(
    (e) => e.source === "agent" || e.target === "agent",
  );
  assert.deepEqual(
    view.connections.map((e) => e.label),
    incident.map((e) => e.label),
  );
  const inspect = graphView(graph, { ...frame, focus: "agent", connection: 1 });
  assert.equal(inspect.bundled, false);
  checkTips(inspect);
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
  assert.equal(new Set(controls.map((c) => c.action)).size, 96);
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

test("any label reads back from Mermaid, and a link without a proper one is still a link", () => {
  const labels = [
    "C:\\logs\\",
    '\\"',
    'say "hi"\\',
    ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)),
    ...["#92;", "#quot;", "a|b", "日本語 \\", "`x`", "%% @hub a", "end"],
  ];
  for (const label of labels) {
    const graph = {
      groups: [{ id: "g", label }],
      nodes: ["box", "round", "diamond", "cylinder", "circle"].map((kind) => ({
        id: kind,
        kind,
        label,
        group: "g",
      })),
      edges: [{ source: "box", target: "round", label }],
    };
    const read = parseMermaid(formatMermaid(graph));
    for (const node of read.nodes)
      assert.equal(node.label, label.trim() || node.id, node.id);
    assert.equal(read.edges[0].label, label.trim());
    if (label.trim()) assert.equal(read.groups[0].label, label);
  }
  // Links can come from data that nobody checked.
  const labeled = (label) => {
    const link = { source: "a", target: "b", label };
    const graph = { nodes: [{ id: "a" }, { id: "b" }], edges: [link] };
    assert.equal(graphView(graph, frame).links.length, 1);
    return parseMermaid(formatMermaid(graph)).edges[0].label;
  };
  assert.deepEqual([null, undefined, 5].map(labeled), ["", "", "5"]);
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
  const street = ({ boxes: [back, front] }) =>
    front.at[2] - back.at[2] - (front.size[2] + back.size[2]) / 2;
  assert.equal(street(near), 1);
  assert.equal(street(placed), 2);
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

const spot = ({ corner, step }) => {
  const at = (p) => p.map((n, k) => corner[k] + n * step).join();
  return at;
};
function moved(before, after) {
  const [from, to] = [spot(before), spot(after)];
  const old = new Map(before.blocks.map((b) => [b.id, from(b.at)]));
  return after.blocks
    .filter((b) => old.get(b.id) !== to(b.at))
    .map((b) => b.id);
}
function rerouted(before, after) {
  const [from, to] = [spot(before), spot(after)];
  const old = new Map(before.links.map((l) => [l.id, l.path.map(from).join()]));
  return after.links
    .filter((l) => old.get(l.id) !== l.path.map(to).join())
    .map((l) => l.id);
}
const services = (label = (i) => `Service ${i}`, more = []) => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({
    id: `n${i}`,
    label: label(i),
  }));
  const edges = nodes.slice(1).map(({ id }, i) => ({
    source: `n${i >> 1}`,
    target: id,
  }));
  for (const [source, target] of more) {
    if (!nodes.some((n) => n.id === target))
      nodes.push({ id: target, label: target });
    edges.push({ source, target });
  }
  return { nodes, edges };
};
const board = { id: "board", size: [22, 9, 13] };

test("a graph that changes keeps its picture as far as it can", () => {
  const first = graphView(services(), board);
  const next = (graph, more) => graphView(graph, { ...board, ...more }, first);

  // Texts of the same width, shorter ones and the focus are not a new layout.
  for (const [i, view] of [
    next(services((i) => `Service ${i}`.toUpperCase())),
    next(services((i) => `S${i}`)),
    next(services(), { focus: "n3" }),
  ].entries()) {
    assert.deepEqual(moved(first, view), [], String(i));
    assert.deepEqual(rerouted(first, view), [], String(i));
    assert.deepEqual(
      view.blocks.map((b) => b.size),
      first.blocks.map((b) => b.size),
    );
  }
  const shorter = next(services((i) => `S${i}`));
  assert.ok(shorter.labels.some((l) => l.text === "S7"));

  // A new link or node leaves the others and their links alone.
  const link = next(services(undefined, [["n1", "n11"]]));
  assert.deepEqual(moved(first, link), []);
  assert.deepEqual(rerouted(first, link), ["link n1 n11 0"]);
  const node = next(services(undefined, [["n11", "new"]]));
  assert.deepEqual(moved(first, node), ["new"]);

  // Growing once is enough for a text that goes on changing.
  const status = (text) =>
    services((i) => (i === 3 ? `Service 3 ${text}` : `Service ${i}`));
  const grown = next(status("running 12"));
  const grownBack = graphView(status("ok"), board, grown);
  const again = graphView(status("running 99"), board, grownBack);
  assert.deepEqual(moved(grown, grownBack), []);
  assert.deepEqual(moved(grown, again), []);
  assert.deepEqual(rerouted(grown, again), []);

  // Another place moves everything together, and another space is a new start.
  const beside = graphView(services(), { ...board, origin: [5, 0, 3] }, first);
  assert.deepEqual(
    beside.corner,
    first.corner.map((n, k) => n + [5, 0, 3][k]),
  );
  assert.deepEqual(
    graphView(services(), { ...board, size: [9, 5, 5] }, first),
    graphView(services(), { ...board, size: [9, 5, 5] }),
  );
  // The author's wishes come first.
  const wished = { ...services(), layout: { order: ["n6", "n5", "n4", "n3"] } };
  assert.deepEqual(next(wished), graphView(wished, board));
});

test("a changed text does not route the links of a large graph again", () => {
  const large = (text) => {
    const nodes = Array.from({ length: 100 }, (_, i) => ({
      id: `n${i}`,
      label: i === 7 ? text : `Service number ${i}`,
    }));
    const edges = nodes
      .slice(1)
      .map(({ id }, i) => ({ source: `n${i >> 1}`, target: id }));
    return { nodes, edges };
  };
  const cost = (work) => {
    const before = process.cpuUsage();
    const result = work();
    const { user, system } = process.cpuUsage(before);
    return { result, cost: user + system };
  };
  const first = cost(() => graphView(large("Service number 7"), board));
  const next = cost(() =>
    graphView(large("Service status 7"), board, first.result),
  );
  assert.deepEqual(moved(first.result, next.result), []);
  assert.deepEqual(rerouted(first.result, next.result), []);
  assert.ok(next.cost < first.cost / 4, `${next.cost} of ${first.cost}`);
});

// The same with the real IPP: what is on the floor, as it is drawn.
const seen = {
  areas: [{ id: "map", x: -11, z: -7, width: 22, depth: 13 }],
  settings: { active: "/world/map", pose: [0.75, 2, 0, 17, 24, 17] },
  floor: "map",
};
let browser;
before(async () => {
  browser = await launchBrowser();
});
after(() => browser?.close());

const storage = (more = {}, extra = []) => ({
  id: "stores",
  origin: [1, 0, 1],
  size: [20, 9, 11],
  graph: {
    nodes: [
      { id: "parser", state: more.parser },
      { id: "db", kind: "cylinder", state: more.db },
      ...extra.map((id) => ({ id })),
    ],
    edges: [
      { source: "parser", target: "db", state: more.link },
      ...extra.map((target) => ({ source: "parser", target })),
    ],
  },
  focus: more.focus,
});
// Whether a part is drawn, see the time in its `home` in diagram.tsx.
const there = ({ appear, home }) =>
  home[2] < -1000 || (appear > 0.999 && home[2] < 1000);
/** The parts that are drawn with the glass of a diagram, when they fulfil `is`. */
async function partsWhen(world, is) {
  for (let i = 0; ; i++) {
    const all = await world.parts();
    const parts = new Map(
      all.filter((p) => p.home).map((p) => [p.id.split("/")[2], p]),
    );
    if (is(parts)) return parts;
    assert.ok(i < 100, `Still ${JSON.stringify([...parts])}`);
    await world.wait(0.1);
  }
}

test("A graph on a floor rises, changes in place and goes, without a gap", async (t) => {
  const world = await openDiagrams({ ...seen, browser });
  t.after(() => world.close());
  const stands = (parts) => parts.size && [...parts.values()].every(there);
  await world.draw(storage());
  const before = await partsWhen(world, stands);
  // Once it stands, no moment comes in which something of it is missing.
  for (let i = 0; i < 12; i++)
    assert.ok(stands(await partsWhen(world, Boolean)));

  await world.draw(
    storage({ parser: "busy", db: "error", link: "busy" }, ["log"]),
  );
  const sinks = claimed * height.broken;
  const after = await partsWhen(
    world,
    (parts) =>
      stands(parts) && Math.abs(parts.get("node db 1").raise - sinks) < 0.01,
  );
  for (const name of ["node parser 1", "node db 1"])
    assert.equal(after.get(name).entity, before.get(name).entity, name);
  assert.ok([...after.keys()].some((name) => name.startsWith("node log ")));
  // What an agent says is weaker than what AOS has seen.
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`);
  near(after.get("node parser 1").states[0], claimed);
  near(after.get("node db 1").states[1], claimed);
  const wire = [...after].find(([name]) => name.startsWith("link parser db"));
  near(wire[1].states[0], claimed);

  // Without a connection it goes dark where it stands, and wakes up again.
  const told = storage({ parser: "busy", db: "error", link: "busy" }, ["log"]);
  for (const lost of [true, false]) {
    await world.draw({ ...told, lost });
    const dark = (part) => Math.abs(part.lost - (lost ? 1 : 0)) < 0.01;
    const same = await partsWhen(
      world,
      (parts) => stands(parts) && [...parts.values()].every(dark),
    );
    assert.deepEqual([...same.keys()].sort(), [...after.keys()].sort());
  }

  await world.draw();
  await partsWhen(world, (parts) => !parts.size);
  assert.deepEqual(world.errors, []);
});

test("A figure moves for as long as its node is in a state, and never without motion", async (t) => {
  for (const reduced of [false, true]) {
    const world = await openDiagrams({ ...seen, browser, reduced });
    t.after(() => world.close());
    // Where the clock is that moves the figures of these nodes.
    const clocks = async (names) => {
      const parts = await partsWhen(world, (parts) => parts.size);
      return names.map((name) => parts.get(`node ${name} 1`).idle ?? 0);
    };
    await world.draw(storage({ parser: "busy" }));
    await world.wait(0.5);
    const first = await clocks(["parser", "db"]);
    await world.wait(0.2);
    const second = await clocks(["parser", "db"]);
    assert.equal(first[1], 0);
    assert.equal(second[1], 0);
    if (reduced) assert.deepEqual([first[0], second[0]], [0, 0]);
    else assert.ok(second[0] !== first[0], `${first} ${second}`);

    // It calms down first, and then it is as it was drawn.
    await world.draw(storage());
    if (!reduced) await partsWhen(world, (p) => !p.get("node parser 1").idle);
    assert.deepEqual(await clocks(["parser", "db"]), [0, 0]);
    assert.deepEqual(world.errors, []);
  }
});

test("A step that gets higher or lower stays the same step", async (t) => {
  const world = await openDiagrams({ ...seen, browser });
  t.after(() => world.close());
  const graph = (label) => ({
    mermaid: `flowchart TD
      a["${label}"] --> b[Orders]`,
    ...{ id: "g", size: [12, 8, 12] },
  });
  const stands = (parts) => parts.size && [...parts.values()].every(there);
  await world.draw(graph("Mail"));
  const before = await partsWhen(world, stands);
  const steps = (parts) =>
    [...parts].filter(([name]) => name.startsWith("step "));
  assert.ok(steps(before).length > 0);
  // Three lines need higher blocks, so what is behind them moves up.
  await world.draw(graph("Customer notification service"));
  const after = await partsWhen(
    world,
    (parts) =>
      stands(parts) &&
      steps(parts).some(([name, { top }]) => top > before.get(name)?.top + 0.4),
  );
  for (const [name, { entity }] of steps(before))
    assert.equal(after.get(name).entity, entity, name);
  assert.deepEqual(world.errors, []);
});

test("The user's line runs from block to block, and without motion all is there at once", async (t) => {
  for (const reduced of [false, true]) {
    const world = await openDiagrams({ ...seen, browser, reduced });
    t.after(() => world.close());
    await world.draw(storage({ db: "error" }));
    if (reduced) {
      const parts = await partsWhen(world, Boolean);
      assert.ok([...parts.values()].every(there));
      assert.equal(
        parts.get("node db 1").raise,
        Math.fround(claimed * height.broken),
      );
      assert.equal(parts.get("node db 1").states[1], Math.fround(claimed));
    }
    const line = async () =>
      (await world.parts()).find((p) => p.id === "graph-focus");
    assert.ok(!((await line())?.shown > 0));
    const places = [];
    for (const focus of ["parser", "db"]) {
      await world.draw(storage({ db: "error", focus }));
      await world.wait(reduced ? 0.1 : 1.2);
      const { shown, place, high } = await line();
      assert.ok(shown > 0.5, `${shown}`);
      places.push([place.x, high[0]]);
    }
    assert.ok(places[1][0] > places[0][0] + places[0][1], `${places}`);
    await world.draw(storage({ db: "error" }));
    await world.wait(reduced ? 0.1 : 1.2);
    assert.ok((await line()).shown < 0.01);
    assert.deepEqual(world.errors, []);
  }
});
