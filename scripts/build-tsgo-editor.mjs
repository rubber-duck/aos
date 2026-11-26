import { build } from "esbuild";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../runtime/typescript-editor/package.json", import.meta.url),
);
const lib = join(
  dirname(require.resolve("@typescript/typescript-wasip1-wasm/package.json")),
  "lib",
);
const dest = "work/browser/tsgo";
await mkdir(dest, { recursive: true });
const libraries = {};
async function include(name) {
  if (Object.hasOwn(libraries, name)) return;
  const text = await readFile(join(lib, name), "utf8");
  libraries[name] = text;
  for (const match of text.matchAll(/\/\/\/\s*<reference lib="([\w.]+)"/g))
    await include(`lib.${match[1]}.d.ts`);
}
await include("lib.es2022.d.ts");
await Promise.all([
  cp(join(lib, "tsc.wasm"), join(dest, "tsc.wasm")),
  writeFile(join(dest, "libraries.json"), JSON.stringify(libraries)),
  build({
    entryPoints: ["runtime/typescript-editor/worker.mjs"],
    outfile: join(dest, "worker.js"),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    legalComments: "inline",
  }),
]);
