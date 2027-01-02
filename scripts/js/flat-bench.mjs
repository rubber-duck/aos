// Draws flat parts with the real IPP and nothing else of AOS around them: the
// parts of a window, Chat, a Stage or the Shell, and native controls beside
// them. A test or a person looking for a good picture says which parts there
// are and what the pointer does, and takes screenshots.
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { launchBrowser } from "./launch-browser.mjs";

const root = resolve(import.meta.dirname, "../..");
const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");
const systems =
  "animation asset-dependencies lifecycle-publisher canvas gui gui-layout world-attachment hierarchy look-at final-propagation geometry surface"
    .split(" ")
    .map((name) => `ipp.${name}`);

/** Runs in the page. */
async function start({ systems, reduced }) {
  const load = (path) => import(path);
  const { createBench, createFonts, fontFiles, iconFont, ...gui } =
    await load("/flat.js");
  const contract = await load("/ipp/generated.js");
  const { createWorkerHost } = await load("/ipp/worker.js");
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
  const fonts = await Promise.all(
    fontFiles.map(async (path) => (await fetch(path)).arrayBuffer()),
  );
  const font = await createFonts(world, fonts);
  const icons = await world.createAsset(17, iconFont());
  const flat = createBench(host, world, contract, {
    font,
    icons: icons.source,
    reduced,
    size,
  });
  await flat.render([]);
  const output = { kind: "canvas", world: reference };
  const binding = await host.setRootOutput(output, {
    ...size,
    devicePixelRatio: 1,
  });
  const view = await host.presentation.select(surface, binding);
  gui.attachCanvasGuiInput(canvas, await host.input.open(view), {
    wheelStep: 100,
    onError: (error) => reportError(error),
  });
  window.flat = {
    ...flat,
    async drawn() {
      for (let i = 0; i < 2; i++)
        await host.presentation.frame(view, { afterOutputs: [output] });
    },
  };
  await window.flat.drawn();
}

let bundled;
const bundle = () =>
  (bundled ??= build({
    stdin: {
      contents: `
        export * from "./scripts/js/fixtures/flat-bench.jsx";
        export { createFonts, fontFiles } from "./apps/ipp/presentation.mjs";
        export { iconFont } from "./apps/ipp/web/icons.mjs";
        export { attachCanvasGuiInput } from "@ipp/react/gui";`,
      resolveDir: root,
    },
    format: "esm",
    write: false,
    bundle: true,
    jsx: "automatic",
    nodePaths: [join(ipp, "node_modules")],
    alias: { "grid-wasm": resolve("work/ipp-grid/lattice.js") },
    define: { "process.env.NODE_ENV": '"production"' },
  }).then(({ outputFiles }) => outputFiles[0].text));

/**
 * Opens a page with a canvas of its size. `render` takes parts as windows and
 * the Shell have them and native controls, see fixtures/flat-bench.jsx. `touch`
 * puts the pointer on a rectangle of the parts. `errors` collects what went
 * wrong, also in a shader.
 */
export async function openFlat({
  width,
  height,
  reduced = false,
  browser: given,
}) {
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
  await page.route("http://flat.localhost/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<body style="margin:0;background:#000"><canvas tabindex="0" style="display:block"></canvas>`,
      });
    if (pathname === "/flat.js")
      return route.fulfill({ contentType: "text/javascript", body: code });
    return route.fulfill({
      path: resolve("work/ipp-app/browser") + pathname,
    });
  });
  await page.goto("http://flat.localhost/");
  await page.evaluate(start, { systems, reduced });
  const call = (name, ...values) =>
    page.evaluate(
      async ([name, values]) => {
        const answer = await window.flat[name](...values);
        await window.flat.drawn();
        return answer;
      },
      [name, values],
    );
  return {
    page,
    errors,
    render: (parts, natives) => call("render", parts, natives),
    look: (look) => call("look", look),
    touch: (at, pressed) => call("touch", at, pressed),
    hear: (who, level) => call("hear", who, level),
    wait: (seconds) => page.waitForTimeout(1000 * seconds),
    async shot(path, clip) {
      await page.evaluate(() => window.flat.drawn());
      return page.screenshot({ path, clip });
    },
    async close() {
      await page.close();
      if (!given) await browser.close();
    },
  };
}
