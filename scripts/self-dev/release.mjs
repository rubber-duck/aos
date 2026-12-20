import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { checkConfig, discover, readOptional, remember } from "./config.mjs";
import { identity, snapshot } from "./inputs.mjs";

export { identity };

export async function verify(home, id) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Expected an exact release ID");
  const dir = join(home, "releases", id);
  if ((await identity(dir)) !== id)
    throw Error(`Release contents changed: ${id}`);
  const screen = JSON.parse(await readFile(join(dir, "screen.json")));
  const pin = screen.graph[`${screen.package}@${screen.version}`]["@ipp/sdk"];
  if (
    screen.platform !== "native" ||
    !/^@ipp\/sdk@1\.0\.0-native-[a-f0-9]{64}$/.test(pin)
  )
    throw Error("Missing native IPP SDK pin");
  const manifest = await readOptional(join(dir, "build.json"));
  const browser = manifest?.config?.browser
    ? await verifyBrowser(dir)
    : undefined;
  return { dir, pin, screen: screen.id, browser };
}

async function verifyBrowser(dir) {
  const load = async (name) =>
    JSON.parse(await readFile(join(dir, "browser", name)));
  const world = await load("world.json");
  const apps = await load("apps.json");
  const sdk = (app) => app.graph[`${app.package}@${app.version}`]["@ipp/sdk"];
  const pin = sdk(world);
  const catalog = await readOptional(join(dir, "authoring.json"));
  const pkg = catalog?.packages?.[pin];
  const builds = [world, await load("screen.json"), ...Object.values(apps)];
  if (
    !/^@ipp\/sdk@1\.0\.0-browser-[a-f0-9]{64}$/.test(pin) ||
    pkg?.manifest?.name !== "@ipp/sdk" ||
    pin !== `@ipp/sdk@${pkg.manifest.version}` ||
    builds.some(
      (app) =>
        app.platform !== "browser" ||
        sdk(app) !== pin ||
        !Object.hasOwn(app.graph, pin) ||
        Object.keys(app.graph).some(
          (key) => key.startsWith("@ipp/sdk@") && key !== pin,
        ),
    )
  )
    throw Error("Browser builds and authoring catalog must share one IPP SDK");
  // sdkPackage orders generated sources by name and appends the adapter
  // last. The registry serializes a sorted map, so restore that order.
  const { "./index.ts": adapter, ...modules } = pkg.modules;
  const ordered = Object.fromEntries(
    Object.keys(modules)
      .sort()
      .map((key) => [key, modules[key]]),
  );
  ordered["./index.ts"] = adapter;
  const digest = createHash("sha256")
    .update(JSON.stringify(ordered))
    .digest("hex");
  if (!adapter || !pin.endsWith(digest))
    throw Error("IPP SDK content does not match the release pin");
  const product = await load("ipp/build-identity.json");
  for (const [file, hash] of [
    ["runtime.wasm", product.runtime],
    ["contract.bin", product.contract],
  ]) {
    const bytes = await readFile(join(dir, "browser/ipp", file));
    if (createHash("sha256").update(bytes).digest("hex") !== hash)
      throw Error("IPP product mismatch: " + file);
  }
  return { pin, world: world.id };
}

async function selected(home, active, refresh = false) {
  const bundle = active ? (await verify(home, active)).dir : null;
  const manifest = bundle && (await readOptional(join(bundle, "build.json")));
  if (manifest && manifest.version !== 1)
    throw Error("Unsupported release build manifest");
  if (refresh) return { bundle, manifest, config: null };
  const config = manifest
    ? manifest.config
    : await readOptional(join(home, "config.json"));
  return { bundle, manifest, config };
}

export async function configuration(home, active) {
  const { manifest, config } = await selected(home, active);
  return { config, inputs: manifest?.inputs, revisions: manifest?.revisions };
}

async function compile(dir, config, cache, temp, { signal, onProgress }) {
  const host = join(dir, "host");
  const workspace = join(dir, "aos");
  const ippRoot = join(dir, "ipp");
  const file = join(temp, "resolved.json");
  await writeFile(file, JSON.stringify({ ...config, workspace, ippRoot }));
  await mkdir(cache, { recursive: true });
  await mkdir(join(temp, "stage"));
  signal?.throwIfAborted();
  const child = spawn(
    join(host, "aos-native"),
    [
      "dev-build",
      "--config",
      file,
      "--bundle",
      host,
      "--builder",
      join(host, "builder.json"),
      "--stage",
      join(temp, "stage"),
      "--cache",
      cache,
    ],
    {
      cwd: workspace,
      stdio: onProgress
        ? ["ignore", "ignore", "pipe"]
        : ["ignore", "inherit", "inherit"],
      // Older installed hosts only understand the original environment
      // contract. Both paths receive the same resolved inputs.
      env: {
        PATH: "/usr/bin:/bin",
        HOME: process.env.HOME,
        AOS_RUST_SYSROOT: config.rustSysroot,
        CARGO_HOME: config.cargoHome,
        AOS_BUILD_SYSROOT: config.buildSysroot ?? undefined,
        IPP_ROOT: ippRoot,
      },
    },
  );
  if (onProgress)
    createInterface({ input: child.stderr }).on("line", onProgress);
  const cancel = () => child.kill();
  signal?.addEventListener("abort", cancel, { once: true });
  await new Promise((ok, fail) => {
    child.once("error", fail);
    child.once("exit", (code, signal) =>
      code === 0 ? ok() : fail(Error(`AOS build failed (${signal ?? code})`)),
    );
  }).finally(() => signal?.removeEventListener("abort", cancel));
}

async function retain(source, dest, expected) {
  try {
    await rename(source, dest);
  } catch (error) {
    if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
    if (expected && (await identity(dest, true)) !== expected)
      throw Error("Stored build inputs changed");
  }
}

async function install(home, temp, manifest, signal) {
  const stage = join(temp, "stage");
  // Only the supervisor authors this record after the sandbox exits.
  await writeFile(
    join(stage, "build.json"),
    JSON.stringify(manifest, null, 2),
    { flag: "wx", mode: 0o600 },
  );
  const id = await identity(stage);
  const releases = join(home, "releases");
  await mkdir(releases, { recursive: true });
  signal?.throwIfAborted();
  await retain(stage, join(releases, id));
  await verify(home, id);
  return id;
}

export async function build(home, active, options = {}) {
  const {
    bundle,
    manifest,
    config: saved,
  } = await selected(home, active, options.refresh);
  // Only an explicit refresh may take settings from a different shell.
  const config = saved ?? options.config ?? (await discover(options));
  checkConfig(config);
  const temp = await mkdtemp(join(home, "build-"));
  try {
    const dir = join(temp, "inputs");
    const record = await snapshot(config, bundle, dir);
    await compile(dir, config, join(home, "cache"), temp, options);
    const store = join(home, "inputs");
    await mkdir(store, { recursive: true });
    await retain(dir, join(store, record.inputs), record.inputs);
    const id = await install(home, temp, record, options.signal);
    if (!manifest && !saved) await remember(home, config, temp);
    return id;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function reproduce(home, id, options = {}) {
  const { dir } = await verify(home, id);
  const manifest = await readOptional(join(dir, "build.json"));
  if (manifest?.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.inputs))
    throw Error("Release has no saved build inputs");
  const inputs = join(home, "inputs", manifest.inputs);
  if ((await identity(inputs, true)) !== manifest.inputs)
    throw Error("Stored build inputs changed");
  checkConfig(manifest.config);
  const temp = await mkdtemp(join(home, "reproduce-"));
  try {
    // Older source timestamps must never select newer cached artifacts.
    await compile(inputs, manifest.config, join(temp, "cache"), temp, options);
    const candidate = await install(home, temp, manifest, options.signal);
    return { candidate, reproducedFrom: id, identical: candidate === id };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
