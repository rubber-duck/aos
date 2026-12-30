import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sdkPackage } from "../../scripts/ipp-sdk.mjs";
import {
  ipp,
  origin,
  packageDirectory,
  readPackage,
  withDependencies,
} from "../../scripts/packages.mjs";

export { ipp };

export function product(platform) {
  return join(
    ipp,
    "target",
    platform === "browser" ? "browser-build/render" : "gles-host",
  );
}

export async function compileScreen(platform, draft) {
  return compileUI(platform, "@app/screen", draft);
}

export async function compileApplications(compileApp = compileUI) {
  const builds = await Promise.all(
    ["chat", "stages", "editor"].map(async (name) => [
      name,
      JSON.parse(await compileApp("browser", `@app/${name}`)),
    ]),
  );
  return JSON.stringify(Object.fromEntries(builds));
}

// The SDK comes from the IPP build it has to match, not from a directory.
async function rendererSdk(platform, development = false) {
  const sdk = await sdkPackage(product(platform));
  sdk.modules["./index.ts"] += 'export { PortTransport } from "./transport";\n';
  if (development) sdk.manifest.version = pin(platform, sdk.modules);
  return sdk;
}

// Take a package name, or a directory for a test fixture.
async function application(target) {
  return readPackage(
    target.startsWith("@") ? await packageDirectory(target) : target,
  );
}

export async function compileAuthoringCatalog(development = false) {
  const sdk = await rendererSdk("browser", development);
  // The server also runs the session of the code editor from it.
  const packages = await withDependencies([
    "@ipp",
    "@aos/stage",
    "@aos/code-editor",
    "@typescript",
    sdk,
  ]);
  const catalog = await compile("browser", packages, ".", true);
  if (development) return catalog;
  // Say where each source comes from, so that a server can report a version
  // that was built from uncommitted source.
  const { source } = JSON.parse(
    await readFile(join(product("browser"), "build-identity.json"), "utf8"),
  );
  const origins = {};
  for (const { manifest } of packages) {
    const id = `${manifest.name}@${manifest.version}`;
    origins[id] =
      manifest.name === "@ipp/sdk"
        ? { repository: "ipp", commit: source.revision }
        : await origin(manifest.name);
    if (origins[id]?.modified)
      console.warn(`${id} is built from uncommitted source`);
  }
  return JSON.stringify({ ...JSON.parse(catalog), origins });
}

export async function compileUI(platform, target, draft) {
  const app = await application(target);
  if (draft !== undefined) app.modules["./screen.ts"] = draft;
  const sdk = await rendererSdk(platform);
  return compile(platform, await withDependencies([app], [sdk]));
}

export async function compileBuilder() {
  return compile("native", await withDependencies(["@app/native-builder"]));
}

// A development release gets its own catalog. Never rewrite a published pin.
function pin(platform, source) {
  return (
    `1.0.0-${platform}-` +
    createHash("sha256").update(JSON.stringify(source)).digest("hex")
  );
}

export async function compileDevelopmentUI(platform, target) {
  const app = await application(target);
  const sdk = await rendererSdk(platform, true);
  app.manifest.dependencies["@ipp/sdk"] = sdk.manifest.version;
  app.manifest.version = pin(platform, app);
  return compile(platform, await withDependencies([app], [sdk]));
}

export async function compileAgent(agent, entry = ".") {
  return compile("native", await withDependencies([`@aos/${agent}`]), entry);
}

function compile(platform, packages, entry = ".", catalog = false) {
  // Every app-build has a private registry. Compile independent actors in
  // parallel and retain the same bounded stdout and stderr per process.
  return new Promise((ok, fail) => {
    const child = execFile(
      "target/debug/aos-native",
      [
        "app-build",
        "--platform",
        platform,
        "--export",
        entry,
        ...(catalog ? ["--catalog"] : []),
      ],
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
      (error, output) => (error ? fail(error) : ok(output)),
    );
    child.stdin.on("error", (error) => {
      // If the compiler exited early, let its diagnostics explain why.
      if (error.code !== "EPIPE") fail(error);
    });
    child.stdin.end(JSON.stringify(packages));
  });
}
