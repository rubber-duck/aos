import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";

// Use the same IPP product checkout and React peer as the receiving browser SDK.
// The actor worker has no network access, so resolve all JS at bundle time.
export async function buildGrid(ipp, target, development = false) {
  const temp = resolve("work/ipp-grid");
  const bindgen =
    process.env.WASM_BINDGEN ??
    (existsSync("work/build-tools/bin/wasm-bindgen")
      ? "work/build-tools/bin/wasm-bindgen"
      : "wasm-bindgen");
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "-p",
      "aos-ipp-grid",
    ],
    { stdio: "inherit" },
  );
  execFileSync(
    bindgen,
    [
      "target/wasm32-unknown-unknown/release/aos_ipp_grid.wasm",
      "--target",
      "web",
      "--out-dir",
      temp,
      "--out-name",
      "lattice",
    ],
    { stdio: "inherit" },
  );
  await copyFile(join(temp, "lattice_bg.wasm"), join(target, "grid.wasm"));
  await build({
    entryPoints: ["apps/ipp/grid/world.jsx"],
    format: "iife",
    globalName: "ippGrid",
    outfile: join(target, "grid.js"),
    bundle: true,
    jsx: "automatic",
    minify: true,
    nodePaths: [join(ipp, "node_modules")],
    // Supervised builds must pick up changes to the frozen IPP checkout,
    // including the React layer and its client support, without an old dist/.
    ...(development ? { conditions: ["development"] } : {}),
    alias: {
      "grid-wasm": join(temp, "lattice.js"),
      ...(development
        ? { "@ipp/client": join(ipp, "packages/ipp-client/src/index.ts") }
        : {}),
    },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.url": '""' },
  });
}
