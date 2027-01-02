// Draws graphs on a floor of the World with the real IPP and nothing else of
// AOS around it, see world-bench.mjs. A test or a person looking for a good
// picture gives the same graphs and options that an application would.
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { openWorld } from "./world-bench.mjs";

const root = resolve(import.meta.dirname, "../..");
const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");
const entry = `
export { createFonts, fontFiles } from "./apps/ipp/presentation.mjs";
export { createDiagramScene } from "./apps/ipp/grid/diagram.tsx";
export { createGraphScene, graphView, parseMermaid } from "./packages/ipp-graph/index.ts";`;

let bundled;
const bundle = () =>
  (bundled ??= build({
    stdin: { contents: entry, resolveDir: root },
    format: "esm",
    write: false,
    bundle: true,
    jsx: "automatic",
    nodePaths: [join(ipp, "node_modules")],
    alias: {
      "grid-wasm": resolve(root, "work/ipp-grid/lattice.js"),
      "@ipp/letters": resolve(root, "packages/ipp/letters.ts"),
    },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.url": '""' },
  }).then(({ outputFiles }) => outputFiles[0].text));

/** Runs in the page. */
async function attach({ floor, reduced }) {
  const load = (path) => import(path);
  const { createDiagramScene, createFonts, fontFiles, ...graph } =
    await load("/diagram.js");
  const { createGraphScene, graphView, parseMermaid } = graph;
  globalThis.ippGrid = { createDiagramScene };
  const { bench } = window;
  const { host, contract } = bench;
  const world = await host.openWorld(bench.refs.get(floor).current.world);
  const letters = await host.createWorld({
    selectedSystems: ["ipp.asset-dependencies", "ipp.canvas", "ipp.gui"],
  });
  const fonts = await Promise.all(
    fontFiles.map(async (path) => (await fetch(path)).arrayBuffer()),
  );
  const font = await createFonts(
    await host.openWorld(letters.reference),
    fonts,
  );
  const scene = await createGraphScene(world, contract, host, reduced);
  bench.diagrams = {
    draw: (graphs) =>
      scene.render(
        font,
        graphs.map(({ graph, mermaid, lost, ...options }) => ({
          ...graphView(graph ?? parseMermaid(mermaid), options),
          lost,
        })),
      ),
    touch: (at) => scene.touch(at),
    /** Every part there is: its name, its entity, its live place and parameters. */
    async parts() {
      const { entities } = await world.inspect();
      return entities.map(({ id, metadata, components }) => {
        const part = { id: metadata.symbolicId, entity: String(id) };
        for (const { component, fields, properties = {} } of components) {
          if (component === contract.Transform.id) part.place = fields;
          if (component === contract.MeshInstance.id) part.mesh = fields;
          for (const [name, { value }] of Object.entries(properties))
            part[name] = value;
        }
        return part;
      });
    },
  };
}

/** `floor` is the area the graphs stand on. The rest is for openWorld. */
export async function openDiagrams({ floor, reduced = false, ...options }) {
  const code = await bundle();
  const world = await openWorld({ ...options, reduced });
  const { page } = world;
  await page.route("http://world.localhost/diagram.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: code }),
  );
  await page.evaluate(attach, { floor, reduced });
  return {
    ...world,
    /** Each has a `graph` or `mermaid`, and the options of graphView. */
    draw: (...graphs) =>
      page.evaluate((all) => window.bench.diagrams.draw(all), graphs),
    /** What the pointer is on, like the payload of `app.touch`. */
    touch: (at) => page.evaluate((at) => window.bench.diagrams.touch(at), at),
    parts: () => page.evaluate(() => window.bench.diagrams.parts()),
  };
}
