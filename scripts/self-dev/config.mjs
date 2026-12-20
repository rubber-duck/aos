// Keep the local build profile small and explicit. Never persist process.env
// or pass operator credentials into the build host.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

function query(tool, ...args) {
  return execFileSync(tool, args, {
    encoding: "utf8",
    timeout: 10000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function versions(rustSysroot) {
  return {
    rustc: query(join(rustSysroot, "bin/rustc"), "-vV"),
    cargo: query(join(rustSysroot, "bin/cargo"), "--version"),
    node: query("/usr/bin/node", "--version"),
    python: query("/usr/bin/python3", "--version"),
    cc: query("/usr/bin/cc", "--version").split("\n")[0],
  };
}

export async function discover({
  workspace = ".",
  ippRoot,
  browser = false,
} = {}) {
  const local = resolve(workspace, "work/build-deps/sysroot");
  const deps =
    process.env.AOS_BUILD_SYSROOT ?? (existsSync(local) ? local : null);
  const cargoHome = await realpath(
    process.env.CARGO_HOME ?? join(homedir(), ".cargo"),
  );
  let sysroot;
  try {
    sysroot = query("rustc", "--print", "sysroot");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    sysroot = query(join(cargoHome, "bin/rustc"), "--print", "sysroot");
  }
  const rustSysroot = await realpath(sysroot);
  return {
    version: 1,
    workspace: await realpath(workspace),
    ippRoot: await realpath(ippRoot ?? process.env.IPP_ROOT ?? "../ipp"),
    rustSysroot,
    cargoHome,
    buildSysroot: deps ? await realpath(deps) : null,
    tools: versions(rustSysroot),
    profile: "dev",
    features: ["window"],
    renderer: "gles-host",
    ...(browser ? { browser: true } : {}),
    jobs: 8,
    sourceDateEpoch: Number(process.env.SOURCE_DATE_EPOCH ?? 0),
  };
}

export function checkConfig(config) {
  if (
    config?.version !== 1 ||
    ![
      config.workspace,
      config.ippRoot,
      config.rustSysroot,
      config.cargoHome,
    ].every((path) => typeof path === "string" && isAbsolute(path)) ||
    !(
      config.buildSysroot === null ||
      (typeof config.buildSysroot === "string" &&
        isAbsolute(config.buildSysroot))
    ) ||
    !config.tools ||
    config.profile !== "dev" ||
    JSON.stringify(config.features) !== '["window"]' ||
    config.renderer !== "gles-host" ||
    (config.browser !== undefined && typeof config.browser !== "boolean") ||
    !Number.isSafeInteger(config.sourceDateEpoch) ||
    config.sourceDateEpoch < 0 ||
    !Number.isInteger(config.jobs) ||
    config.jobs < 1 ||
    config.jobs > 8
  )
    throw Error("Unsupported saved build configuration");
  const actual = versions(config.rustSysroot);
  for (const [tool, version] of Object.entries(actual))
    if (config.tools[tool] !== version)
      throw Error(
        `Saved ${tool} version changed. Restore it or use build --refresh for a new build.`,
      );
  for (const path of [join(config.cargoHome, "registry"), config.buildSysroot])
    if (path && !existsSync(path))
      throw Error(`Missing build dependency: ${path}`);
}

export async function readOptional(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// Legacy releases have no manifest. Remember the first working environment
// so even the original bootstrap or a rollback can build in a fresh shell.
export async function remember(home, config, temp) {
  const file = join(temp, "config.json");
  await writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  await rename(file, join(home, "config.json"));
}
