// Draws the World with the real IPP and nothing else of AOS around it. A test
// or a person looking for a good picture says which floors there are and what
// they do, and takes screenshots.
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { launchBrowser } from "./launch-browser.mjs";

const root = resolve(import.meta.dirname, "../..");
const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");
const systems =
  "animation asset-dependencies hierarchy look-at final-propagation geometry surface world-attachment camera render"
    .split(" ")
    .map((name) => `ipp.${name}`);

/** Runs in the page. */
async function start({ systems, reduced, areas, settings }) {
  const load = (path) => import(path);
  const grid = await load("/world.js");
  const contract = await load("/ipp/generated.js");
  const { createWorkerHost } = await load("/ipp/worker.js");
  grid.initialize(await (await fetch("/grid.wasm")).arrayBuffer());
  const canvas = document.querySelector("canvas");
  const size = { width: innerWidth, height: innerHeight };
  Object.assign(canvas, size);
  const owner = createWorkerHost(
    new URL("/ipp/wasm-worker.js", location),
    new URL("/ipp/runtime.wasm", location),
    contract.MAX_MESSAGE_BYTES,
    { canvas: canvas.transferControlToOffscreen() },
  );
  const host = await contract.IppHostClient.connectTransport(owner.connect());
  const surface = await host.presentation.surface();
  const { reference } = await host.createWorld({ selectedSystems: systems });
  const world = await host.openWorld(reference);
  const shaders = await grid.createShaders(world, contract);
  const room = grid.create(host, world, shaders, contract, reduced);
  const refs = new Map();
  const whole = (area) => {
    if (!refs.has(area.id)) refs.set(area.id, { current: null });
    return {
      address: `/world/${area.id}`,
      owner: `/apps/${area.id}`,
      elevation: 0.75,
      color: "#74f1fb",
      connectTo: null,
      state: null,
      said: 0,
      seen: false,
      held: false,
      title: area.id,
      ref: refs.get(area.id),
      ...area,
    };
  };
  let now = { bloom: true, view: "world", ...settings };
  const { width, height } = size;
  await room.render(width, height, now, areas.map(whole));
  const output = await room.bind();
  const binding = await host.setRootOutput(output, {
    ...size,
    devicePixelRatio: 1,
  });
  const view = await host.presentation.select(surface, binding);
  window.bench = {
    grid,
    host,
    contract,
    refs,
    async render(areas, change = {}, how = "edit") {
      now = { ...now, ...change };
      await room.render(width, height, now, areas.map(whole), how);
    },
    signal: (messages) => room.signal(messages),
    sense: (kind, value) => room.sense(kind, value),
    async values(id) {
      const { entities } = await world.inspect();
      const entity = entities.find((e) => e.metadata.symbolicId === id);
      if (!entity) return;
      const values = {};
      for (const { component, fields, properties = {} } of entity.components) {
        if (component === contract.Transform.id) values.place = fields;
        for (const [name, { value }] of Object.entries(properties))
          values[name] = value;
      }
      return values;
    },
    async ids() {
      const { entities } = await world.inspect();
      return entities.flatMap((e) => e.metadata.symbolicId ?? []);
    },
    /** All different `values` that a part has in the next seconds. */
    async follow(id, seconds) {
      const seen = [];
      const end = performance.now() + 1000 * seconds;
      let last;
      while (performance.now() < end) {
        const values = (await window.bench.values(id)) ?? null;
        const now = JSON.stringify(values);
        if (now !== last) seen.push(values);
        last = now;
      }
      return seen;
    },
    async drawn() {
      for (let i = 0; i < 2; i++)
        await host.presentation.frame(view, { afterOutputs: [output] });
    },
  };
  await window.bench.drawn();
}

let bundled;
const bundle = () =>
  (bundled ??= build({
    entryPoints: [join(root, "apps/ipp/grid/world.tsx")],
    format: "esm",
    write: false,
    bundle: true,
    jsx: "automatic",
    nodePaths: [join(ipp, "node_modules")],
    alias: { "grid-wasm": resolve(root, "work/ipp-grid/lattice.js") },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.url": '""' },
  }).then(({ outputFiles }) => outputFiles[0].text));

/** The module that places floors and the assistant, without a World. */
export async function worldManager() {
  const { outputFiles } = await build({
    stdin: {
      contents: 'export * from "./apps/ipp/world/world-manager.ts";',
      resolveDir: root,
    },
    bundle: true,
    write: false,
    format: "esm",
    alias: { "@aos": join(root, "packages/aos/index.ts") },
    plugins: [
      {
        name: "ipp",
        setup(build) {
          build.onResolve({ filter: /^@ipp$/ }, () => ({
            path: "ipp",
            namespace: "ipp",
          }));
          build.onLoad({ filter: /.*/, namespace: "ipp" }, () => ({
            contents: "export const storeWorld = (world) => world;",
          }));
        },
      },
    ],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
  );
}

/**
 * Opens a World of `width` by `height` pixels with the `areas` and `settings`
 * that the World's `create` takes. What an area leaves out has a plain value.
 */
export async function openWorld({
  width = 1280,
  height = 800,
  reduced = false,
  areas = [],
  settings = {},
  browser: given,
} = {}) {
  const [code, browser] = await Promise.all([
    bundle(),
    given ?? launchBrowser(),
  ]);
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack));
  page.on("console", (message) => {
    if (message.type() === "error" && !/404/.test(message.text()))
      errors.push(message.text());
  });
  // Browsers only trust a page of this name as if it were served securely.
  await page.route("http://world.localhost/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<body style="margin:0;background:#000"><canvas></canvas>`,
      });
    if (pathname === "/world.js")
      return route.fulfill({ contentType: "text/javascript", body: code });
    return route.fulfill({
      path: resolve(
        root,
        pathname === "/grid.wasm"
          ? "work/ipp-app/browser/grid.wasm"
          : `work/ipp-app/browser${pathname}`,
      ),
    });
  });
  await page.goto("http://world.localhost/");
  await page.evaluate(start, { systems, reduced, areas, settings });
  return {
    page,
    errors,
    render: (areas, settings, how) =>
      page.evaluate(
        (all) => window.bench.render(...all),
        [areas, settings, how],
      ),
    /**
     * What the material and the place of a part are now, with all motion, or
     * nothing if it is not there.
     */
    values: (id) => page.evaluate((id) => window.bench.values(id), id),
    /** The ids of all parts that are there. */
    ids: () => page.evaluate(() => window.bench.ids()),
    /** All different `values` of a part in the next `seconds`, or null. */
    follow: (id, seconds) =>
      page.evaluate((args) => window.bench.follow(...args), [id, seconds]),
    signal: (...messages) =>
      page.evaluate((all) => window.bench.signal(all), messages),
    /** What agents read, point at and say, see `Senses` in world/room.ts. */
    sense: (kind, value) =>
      page.evaluate((all) => window.bench.sense(...all), [kind, value]),
    wait: (seconds) => page.waitForTimeout(1000 * seconds),
    async shot(path) {
      await page.evaluate(() => window.bench.drawn());
      return page.screenshot({ path });
    },
    async close() {
      await page.close();
      if (!given) await browser.close();
    },
  };
}
