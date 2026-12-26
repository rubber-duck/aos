import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sdkPackage } from "../../scripts/ipp-sdk.mjs";

export const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");

export function product(platform) {
  return join(
    ipp,
    "target",
    platform === "browser" ? "browser-build/render" : "gles-host",
  );
}

async function source(dir) {
  const modules = {};
  for (const name of await readdir(dir))
    if (name.endsWith(".ts"))
      modules[`./${name}`] = await readFile(join(dir, name), "utf8");
  return {
    manifest: JSON.parse(await readFile(join(dir, "package.json"), "utf8")),
    modules,
  };
}

export async function compileScreen(platform, draft) {
  return compileUI(platform, "apps/ipp/screen", draft);
}

export async function compileApplications(compileApp = compileUI) {
  const builds = await Promise.all(
    ["chat", "stages"].map(async (name) => [
      name,
      JSON.parse(await compileApp("browser", `apps/ipp/${name}`)),
    ]),
  );
  return JSON.stringify(Object.fromEntries(builds));
}

async function uiDependencies(platform, development = false, app) {
  const client = product(platform);
  const sdk = await sdkPackage(client);
  sdk.modules["./index.ts"] += 'export { PortTransport } from "./transport";\n';
  if (development) sdk.manifest.version = pin(platform, sdk.modules);
  // The authoring catalog has everything. An app gets what it asks for.
  const wanted = Object.keys(app?.manifest.dependencies ?? {});
  const stage = wanted.includes("@aos/stage");
  const drawn = stage || wanted.includes("@aos/semantic-ipp");
  const packages = ["aos", "ipp"];
  if (!app || drawn || wanted.includes("@aos/semantic-vocabulary"))
    packages.push("semantic-vocabulary");
  if (!app || drawn || wanted.includes("@ipp/graph"))
    packages.push("ipp-graph");
  if (!app || drawn) packages.push("semantic-ipp");
  if (!app || stage) packages.push("stage");
  return [
    ...(await Promise.all(packages.map((name) => source(`packages/${name}`)))),
    sdk,
  ];
}

export async function compileAuthoringCatalog(development = false) {
  return compile(
    "browser",
    await uiDependencies("browser", development),
    ".",
    true,
  );
}

export async function compileUI(platform, directory, draft) {
  const app = await source(directory);
  if (draft !== undefined) app.modules["./screen.ts"] = draft;
  return compile(platform, [
    ...(await uiDependencies(platform, false, app)),
    app,
  ]);
}

export async function compileBuilder() {
  const sources = await Promise.all(
    ["packages/aos", "packages/os-process", "apps/ipp/development"].map(source),
  );
  return compile("native", sources);
}

// A development release gets its own catalog. Never rewrite a published pin.
function pin(platform, source) {
  return (
    `1.0.0-${platform}-` +
    createHash("sha256").update(JSON.stringify(source)).digest("hex")
  );
}

export async function compileDevelopmentUI(platform, directory) {
  const app = await source(directory);
  const packages = await uiDependencies(platform, true, app);
  app.manifest.dependencies["@ipp/sdk"] = packages.at(-1).manifest.version;
  app.manifest.version = pin(platform, app);
  return compile(platform, [...packages, app]);
}

export async function compileAgent(agent, entry = ".") {
  const packages = await Promise.all(
    [
      "aos",
      "filesystem",
      "os-process",
      "agent-tools",
      "agent-runtime",
      agent,
    ].map((name) => source(`packages/${name}`)),
  );
  return compile("native", packages, entry);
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
