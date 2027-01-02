import { execFile } from "node:child_process";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join, posix, relative, resolve } from "node:path";

/** The IPP checkout. */
export const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");

// Each directory holds AOS packages one level down. A package can move between
// repositories without a change to the builds, which only know its name.
const roots = [
  "packages",
  "applications",
  "apps/ipp",
  join(ipp, "integrations/aos"),
];

async function optional(read) {
  try {
    return await read;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return;
    throw error;
  }
}

/** Map every package name to its directory. */
export async function findPackages() {
  const found = new Map();
  for (const root of roots)
    for (const entry of (await optional(readdir(root))) ?? []) {
      const directory = join(root, entry);
      const text = await optional(
        readFile(join(directory, "package.json"), "utf8"),
      );
      const manifest = text && JSON.parse(text);
      // An npm package has the same file name and no manifestVersion.
      if (!manifest?.manifestVersion) continue;
      const other = found.get(manifest.name);
      if (other)
        throw new Error(
          `${manifest.name} is in both ${other} and ${directory}`,
        );
      found.set(manifest.name, directory);
    }
  return found;
}

export async function packageDirectory(name) {
  const directory = (await findPackages()).get(name);
  if (!directory) throw new Error(`No package ${name} in ${roots.join(", ")}`);
  return directory;
}

/** Read a package from its directory. */
export async function readPackage(directory) {
  const modules = {};
  for (const name of await readdir(directory))
    if (name.endsWith(".ts"))
      modules[`./${name}`] = await readFile(join(directory, name), "utf8");
  return {
    manifest: JSON.parse(
      await readFile(join(directory, "package.json"), "utf8"),
    ),
    modules,
  };
}

/** Read packages with everything they depend on, dependencies first. Each is a
 * name or a source. Generated sources have no directory and are `provided`. */
export async function withDependencies(packages, provided = []) {
  const sources = new Map(provided.map((one) => [one.manifest.name, one]));
  const visiting = new Set();
  const ordered = new Map();
  async function add(name) {
    if (ordered.has(name)) return;
    if (visiting.has(name)) throw new Error(`Dependency cycle at ${name}`);
    visiting.add(name);
    const source =
      sources.get(name) ?? (await readPackage(await packageDirectory(name)));
    for (const dependency of Object.keys(source.manifest.dependencies ?? {}))
      await add(dependency);
    ordered.set(name, source);
  }
  for (const one of packages) {
    if (typeof one !== "string") sources.set(one.manifest.name, one);
    await add(one.manifest?.name ?? one);
  }
  return [...ordered.values()];
}

/** Paths that let esbuild bundle a package and its dependencies. */
export async function packageAliases(name) {
  const aliases = {};
  for (const { manifest } of await withDependencies([name])) {
    const directory = await packageDirectory(manifest.name);
    for (const [entry, path] of Object.entries(manifest.exports))
      aliases[posix.join(manifest.name, entry)] = resolve(directory, path);
  }
  return aliases;
}

/** The parsed manifest and modules in one fixed form. The registry hashes the
 * same content, so the layout of a package.json makes no difference. */
function canonical({ manifest, modules }) {
  const sorted = (value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sorted(value[key])]),
        )
      : value;
  return JSON.stringify(
    sorted({ manifest: { dependencies: {}, ...manifest }, modules }),
  );
}

function git(directory, args, input = "") {
  return new Promise((ok, fail) => {
    const child = execFile(
      "git",
      ["-C", directory, "-c", "core.quotePath=false", ...args],
      { maxBuffer: Infinity, encoding: "buffer" },
      (error, output) => (error ? fail(error) : ok(output)),
    );
    child.stdin.on("error", () => {}); // The exit code says why git stopped.
    child.stdin.end(input);
  });
}

/** Read files as `commit:path`. A missing one is undefined. */
async function readObjects(top, names) {
  const output = await git(
    top,
    ["cat-file", "--batch"],
    names.map((name) => `${name}\n`).join(""),
  );
  const texts = [];
  let at = 0;
  for (const _ of names) {
    const end = output.indexOf(10, at);
    const header = output.toString("utf8", at, end);
    at = end + 1;
    if (header.endsWith(" missing")) {
      texts.push(undefined);
      continue;
    }
    const size = Number(header.split(" ").at(-1));
    texts.push(output.toString("utf8", at, at + size));
    at += size + 1;
  }
  return texts;
}

const lines = (output) => output.toString().split("\n").filter(Boolean);

/** Read a package as it was in a commit. */
async function readPackageAt(top, commit, directory) {
  const files = lines(
    await git(top, ["ls-tree", "--name-only", commit, `${directory}/`]),
  ).filter((path) => path.endsWith(".ts"));
  const [manifest, ...texts] = await readObjects(
    top,
    [`${directory}/package.json`, ...files].map((path) => `${commit}:${path}`),
  );
  if (manifest === undefined) return;
  return {
    manifest: JSON.parse(manifest),
    modules: Object.fromEntries(
      files.map((path, i) => [`./${path.split("/").at(-1)}`, texts[i]]),
    ),
  };
}

async function checkout(directory) {
  const [top] = lines(await git(directory, ["rev-parse", "--show-toplevel"]));
  return {
    top,
    directory: relative(top, await realpath(directory)).replaceAll("\\", "/"),
  };
}

/** The repository and commit that a package is built from, and whether its
 * source differs from that commit. Undefined outside a git checkout. */
export async function origin(name) {
  const path = await packageDirectory(name);
  let commit, at;
  try {
    at = await checkout(path);
    [commit] = lines(await git(at.top, ["rev-parse", "HEAD"]));
  } catch {
    return;
  }
  const committed = await readPackageAt(at.top, commit, at.directory);
  return {
    repository: at.top === (await optional(realpath(ipp))) ? "ipp" : "aos",
    commit,
    modified:
      !committed || canonical(committed) !== canonical(await readPackage(path)),
  };
}

// Before this commit, versions changed their source without a new number.
const start = "ccc53d0cb2e4681a6087ea89dd551bb3e3f931e0";

async function commit(top, name) {
  try {
    return lines(
      await git(top, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]),
    )[0];
  } catch {}
}

/** Commits on main that changed a manifest, oldest first. */
async function released(top) {
  const [shallow] = lines(
    await git(top, ["rev-parse", "--is-shallow-repository"]),
  );
  if (shallow === "true")
    throw new Error(`${top} needs its full history to check package versions`);
  const main =
    (await commit(top, "refs/heads/main")) ??
    (await commit(top, "refs/remotes/origin/main"));
  if (!main) throw new Error(`${top} has no main branch`);
  const first = await commit(top, start);
  const later = lines(
    await git(top, [
      "rev-list",
      "--first-parent",
      "--reverse",
      first ? `${first}..${main}` : main,
      "--",
      ":(glob)**/package.json",
    ]),
  );
  return first ? [first, ...later] : later;
}

/** Find packages whose source differs from the one that main first had under
 * the same version. A version that is not on main yet can still change. */
export async function changedVersions() {
  const checkouts = new Map();
  for (const path of (await findPackages()).values()) {
    const { top } = await checkout(path);
    checkouts.set(top, [...(checkouts.get(top) ?? []), path]);
  }
  const changed = [];
  for (const [top, paths] of checkouts) {
    const wanted = new Map();
    for (const path of paths) {
      const source = await readPackage(path);
      const { name, version } = source.manifest;
      wanted.set(`${name}@${version}`, source);
    }
    const manifests = [];
    for (const commit of await released(top))
      for (const path of lines(
        await git(top, ["ls-tree", "-r", "--name-only", commit]),
      ))
        if (path.endsWith("/package.json")) manifests.push([commit, path]);
    const texts = await readObjects(
      top,
      manifests.map(([commit, path]) => `${commit}:${path}`),
    );
    for (const [i, [commit, path]] of manifests.entries()) {
      const { manifestVersion, name, version } = JSON.parse(texts[i]);
      const id = `${name}@${version}`;
      const source = manifestVersion && wanted.get(id);
      if (!source) continue;
      wanted.delete(id);
      const first = await readPackageAt(
        top,
        commit,
        path.slice(0, -"/package.json".length),
      );
      if (canonical(first) !== canonical(source)) changed.push({ id, commit });
    }
  }
  return changed;
}

if (import.meta.main) {
  const changed = await changedVersions();
  for (const { id, commit } of changed)
    console.error(
      `${id} has other source than on main since ${commit.slice(0, 7)}. Give it a new version.`,
    );
  if (changed.length) process.exitCode = 1;
}
