import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { verifyGitSource } from "./source-text.mjs";
import { readOptional } from "./config.mjs";

// Release hashes retain the original file encoding for old installations.
// Frozen source trees can also contain relative package links.
export async function identity(root, sources = false) {
  const digest = createHash("sha256");
  async function visit(name) {
    const file = join(root, name);
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      if (sources) digest.update(`${JSON.stringify([name, "directory"])}\n`);
      for (const child of (await readdir(file)).sort())
        await visit(join(name, child));
    } else if (sources && stat.isSymbolicLink() && /^(aos|ipp)\//.test(name)) {
      const target = await readlink(file);
      const project = join(root, name.split("/")[0]);
      if (
        isAbsolute(target) ||
        !resolve(dirname(file), target).startsWith(`${project}/`)
      )
        throw Error(`External source link: ${name}`);
      digest.update(`${JSON.stringify([name, "link", target])}\n`);
    } else {
      if (!stat.isFile() || stat.nlink !== 1)
        throw Error(`Unexpected release entry ${name}`);
      digest.update(`${JSON.stringify([name, stat.mode, stat.size])}\n`);
      if (stat.size < 1024 * 1024) digest.update(await readFile(file));
      else
        for await (const chunk of createReadStream(file)) digest.update(chunk);
    }
  }
  await visit("");
  return digest.digest("hex");
}

function revision(dir) {
  try {
    const git = (...args) =>
      execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    // A scratch checkout nested under work/ may have no Git history.
    if (git("rev-parse", "--show-toplevel") === dir)
      return git("rev-parse", "HEAD");
  } catch {
    // The source digest also identifies uncommitted and non-Git inputs.
  }
  return null;
}

async function copy(root, entry, dest, name = entry) {
  if (
    !entry ||
    isAbsolute(entry) ||
    entry.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw Error("Invalid build input path");
  const source = join(root, entry);
  if ((await realpath(source)) !== source)
    throw Error(`Expected ordinary source path: ${source}`);
  await cp(source, join(dest, name), {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
}

// Freeze before compilation. In particular keep the host and actor that
// actually built the release, which can differ from the ones they produced.
export async function snapshot(config, bundle, dir) {
  const { workspace, ippRoot } = config;
  const revisions = { aos: revision(workspace), ipp: revision(ippRoot) };
  if (revisions.aos) await verifyGitSource(workspace, revisions.aos);
  if (revisions.ipp) await verifyGitSource(ippRoot, revisions.ipp);
  // An installed host brings the input list compiled into its sandbox.
  // Read checkout metadata only for bootstrap and pre-manifest releases.
  const inputs =
    (bundle && (await readOptional(join(bundle, "dev_inputs.json")))) ??
    JSON.parse(
      await readFile(
        new URL("../../crates/aos-native/src/dev_inputs.json", import.meta.url),
        "utf8",
      ),
    );
  const host = join(dir, "host");
  if (bundle) {
    await copy(bundle, "aos-native", host);
    await copy(bundle, "builder.json", host);
  } else {
    bundle = await realpath(".");
    await copy(bundle, "target/debug/aos-native", host, "aos-native");
    const { compileBuilder } = await import("../../apps/ipp/compile.mjs");
    await writeFile(join(host, "builder.json"), await compileBuilder());
  }
  await copy(bundle, "runtime/js/actor.js", host);
  for (const entry of [...inputs.aos, inputs.v8])
    await copy(workspace, entry, join(dir, "aos"));
  // Releases before these fonts name them one by one.
  const fonts = inputs.fonts ?? [inputs.font, inputs.mono];
  for (const entry of [...inputs.ipp, ...fonts])
    await copy(ippRoot, entry, join(dir, "ipp"));
  if (config.browser) {
    for (const entry of [...inputs.browser, inputs.bindgen])
      await copy(workspace, entry, join(dir, "aos"));
    // IPP computes its browser product identity with git ls-files and
    // rev-parse HEAD. Supply that view of the snapshot without exposing
    // operator Git settings, hooks, remotes, objects or ignored caches.
    const git = join(dir, "ipp/source-metadata");
    for (const name of ["objects", "refs", "info"])
      await mkdir(join(git, name), { recursive: true });
    await writeFile(join(git, "HEAD"), `${revisions.ipp ?? "0".repeat(40)}\n`);
    await writeFile(join(git, "info/exclude"), "/target/\n/node_modules/\n");
  }
  return { version: 1, config, revisions, inputs: await identity(dir, true) };
}
