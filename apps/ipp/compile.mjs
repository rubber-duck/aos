import { execFileSync } from "node:child_process";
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

export async function compileApplications() {
  const builds = {};
  for (const name of ["chat", "assistant"]) {
    builds[name] = JSON.parse(await compileUI("browser", `apps/ipp/${name}`));
  }
  return JSON.stringify(builds);
}

async function uiDependencies(platform) {
  const client = product(platform);
  const sdk = await sdkPackage(client);
  sdk.modules["./index.ts"] += 'export { PortTransport } from "./transport";\n';
  return [await source("packages/aos"), await source("packages/ipp"), sdk];
}

export async function compileAuthoringCatalog() {
  return compile("browser", await uiDependencies("browser"), ".", true);
}

export async function compileUI(platform, directory, draft) {
  const packages = [
    ...(await uiDependencies(platform)),
    await source(directory),
  ];
  if (draft !== undefined) packages.at(-1).modules["./screen.ts"] = draft;
  return compile(platform, packages);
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
  return execFileSync(
    "target/debug/aos-native",
    [
      "app-build",
      "--platform",
      platform,
      "--export",
      entry,
      ...(catalog ? ["--catalog"] : []),
    ],
    { input: JSON.stringify(packages), maxBuffer: 16 * 1024 * 1024 },
  );
}
