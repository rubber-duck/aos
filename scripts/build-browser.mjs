import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
const version = "0.2.129";
const binary =
  process.env.WASM_BINDGEN ??
  (existsSync("work/build-tools/bin/wasm-bindgen")
    ? "work/build-tools/bin/wasm-bindgen"
    : "wasm-bindgen");
let installed;
try {
  installed = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
} catch {
  throw new Error(
    `Install wasm-bindgen-cli ${version}: cargo install wasm-bindgen-cli --version ${version} --locked --root work/build-tools`,
  );
}
if (installed !== `wasm-bindgen ${version}`)
  throw new Error(`Expected wasm-bindgen ${version}, found ${installed}`);
execFileSync(
  "cargo",
  [
    "build",
    "-p",
    "aos-browser",
    "--target",
    "wasm32-unknown-unknown",
    "--locked",
  ],
  { stdio: "inherit" },
);
mkdirSync("work/browser", { recursive: true });
execFileSync(
  binary,
  [
    "target/wasm32-unknown-unknown/debug/aos_browser.wasm",
    "--target",
    "web",
    "--out-dir",
    "work/browser",
    "--out-name",
    "aos_browser",
  ],
  { stdio: "inherit" },
);
