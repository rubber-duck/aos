import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildSync } from "esbuild";

// Use the same clients, document overlays and RPC correlation as native AOS.
// Compile only this installation's fixed imports, never a project path supplied
// by the browser. Do this at startup, before accepting edits.
const installation = resolve(import.meta.dirname, "../../..");
const clients = buildSync({
  stdin: {
    contents: ["rust", "typescript"]
      .map(
        (lang) => `
    import { LspClient as ${lang}Client } from "./packages/${lang}/client";
    import { Documents as ${lang}Docs } from "./packages/${lang}/documents";
    export const ${lang} = {Client:${lang}Client, Docs:${lang}Docs};
  `,
      )
      .join("\n"),
    loader: "ts",
    resolveDir: installation,
  },
  alias: {
    "@aos/process": join(installation, "packages/os-process/index.ts"),
    "@aos/filesystem": join(installation, "packages/filesystem/index.ts"),
  },
  bundle: true,
  format: "esm",
  write: false,
});
const actors = await import(
  `data:text/javascript;base64,${Buffer.from(clients.outputFiles[0].contents).toString("base64")}`
);

const rootUri = "file:///project/";
const folders = [{ uri: rootUri, name: "project" }];

// AOS applications resolve actor packages through manifests, not node_modules.
// Supply the server with the equivalent source paths in its private project.
function actorPaths(root, files, sdk) {
  const paths = Object.create(null);
  for (const path of files.keys()) {
    if (!/^packages\/[^/]+\/package\.json$/.test(path)) continue;
    const manifest = JSON.parse(readFileSync(join(root, path), "utf8"));
    if (manifest.manifestVersion !== 1) continue;
    for (const [key, entry] of Object.entries(manifest.exports ?? {})) {
      const file =
        typeof entry === "string" ? entry : (entry?.native ?? entry?.browser);
      if (typeof file !== "string" || !file.startsWith("./")) continue;
      const module = dirname(path) + file.slice(1);
      if (files.has(module))
        paths[manifest.name + key.slice(1)] = [`./${module}`];
    }
  }
  // Materialize the activated bindings in the private mirror only. No
  // generated path is accepted by the editor's source or write protocol.
  if (sdk) {
    const dir = join(root, ".ipp-sdk");
    mkdirSync(dir, { recursive: true });
    for (const [file, source] of Object.entries(sdk.modules)) {
      if (!/^\.\/[A-Za-z0-9_-]+\.ts$/.test(file))
        throw Error("Unexpected SDK module path");
      writeFileSync(join(dir, file), source);
    }
    paths["@ipp/sdk"] = ["./.ipp-sdk/index.ts"];
  }
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        target: "ESNext",
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "preserve",
        noEmit: true,
        paths,
      },
    }),
  );
}

// Don't expose the checkout, credentials, git metadata, build trees or Cargo
// configuration to a project-controlled import or include!(). Only the selected
// language and its manifests are mirrored. The tools see a read-only mount.
function mirror(files, lang, sdk) {
  const root = mkdtempSync(join(tmpdir(), "aos-language-"));
  let versions = new Map();
  return {
    root,
    sync() {
      const current = new Map();
      files.scan(lang, (path, stat) => {
        const id = `${stat.ino}:${stat.ctimeMs}:${stat.size}`;
        current.set(path, id);
        if (versions.get(path) === id) return;
        const source = join(files.root, path);
        if (realpathSync(source) !== source)
          throw Error("Unexpected link in project sources");
        const dest = join(root, path);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(source, `${dest}.tmp`, constants.COPYFILE_FICLONE);
        renameSync(`${dest}.tmp`, dest);
      });
      for (const path of versions.keys())
        if (!current.has(path)) rmSync(join(root, path), { force: true });
      if (
        files.project === "aos" &&
        lang === "typescript" &&
        !current.has("tsconfig.json") &&
        (versions.size !== current.size ||
          [...current].some(
            ([name, id]) =>
              name.endsWith("package.json") && versions.get(name) !== id,
          ))
      )
        actorPaths(root, current, sdk);
      versions = current;
    },
    close() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function sandbox(config, root, rust) {
  const args = [
    "--unshare-all",
    "--new-session",
    "--die-with-parent",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/home/actor",
    "--ro-bind",
    root,
    "/project",
    "--chdir",
    "/project",
  ];
  for (const dir of ["lib", "lib64"]) {
    if (existsSync(`/usr/${dir}`))
      args.push(
        "--ro-bind",
        `/usr/${dir}`,
        `/usr/${dir}`,
        "--symlink",
        `usr/${dir}`,
        `/${dir}`,
      );
  }
  if (rust) {
    if (!existsSync(join(config.rustSysroot, "bin/rust-analyzer")))
      throw Error("Install rust-analyzer for the saved Rust toolchain");
    args.push(
      "--ro-bind",
      config.rustSysroot,
      "/rust",
      "--ro-bind",
      join(config.cargoHome, "registry"),
      "/home/actor/.cargo/registry",
      "--",
      "/rust/bin/rust-analyzer",
    );
  } else {
    args.push("--ro-bind", "/usr/bin/node", "/usr/bin/node");
    for (const name of ["typescript", "typescript-language-server"])
      args.push(
        "--ro-bind",
        join(installation, "node_modules", name),
        `/node_modules/${name}`,
      );
    args.push(
      "--",
      "/usr/bin/node",
      "/node_modules/typescript-language-server/lib/cli.mjs",
      "--stdio",
    );
  }
  return spawn("/usr/bin/bwrap", args, {
    env: {
      PATH: "/rust/bin:/usr/bin",
      LANG: "C.UTF-8",
      HOME: "/home/actor",
      CARGO_NET_OFFLINE: "true",
      CARGO_TARGET_DIR: "/tmp/target",
      RAYON_NUM_THREADS: "4",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Use Node buffers for the clients' framed process interface. Keep large
// protocol responses, in particular references, bounded before JSON parsing.
function frames(child) {
  const input = child.stdout[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function more() {
    const { value, done } = await input.next();
    if (done) throw Error("Language server stopped");
    buffer = Buffer.concat([buffer, value]);
  }
  child.stdin.on("error", () => {});
  return {
    async read() {
      let i = buffer.indexOf("\r\n\r\n");
      while (i < 0) {
        if (buffer.length > 8192) throw Error("Invalid language server header");
        await more();
        i = buffer.indexOf("\r\n\r\n");
      }
      const length = Number(
        /^Content-Length:\s*(\d+)\s*$/im.exec(
          buffer.toString("ascii", 0, i),
        )?.[1],
      );
      if (!Number.isSafeInteger(length) || length > 32 * 1024 * 1024)
        throw Error("Invalid language server frame size");
      buffer = buffer.subarray(i + 4);
      const body = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        if (!buffer.length) await more();
        const consumed = buffer.copy(body, offset);
        offset += consumed;
        buffer = buffer.subarray(consumed);
      }
      return { frame: JSON.parse(body.toString("utf8")) };
    },
    async write(frame) {
      const body = JSON.stringify(frame);
      await new Promise((ok, fail) =>
        child.stdin.write(
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          (e) => (e ? fail(e) : ok()),
        ),
      );
    },
    async close() {
      child.kill("SIGKILL");
    },
  };
}

export async function server(config, files, lang, sdk) {
  const rust = lang === "rust";
  const project = mirror(files, lang, sdk);
  let child;
  try {
    project.sync();
    const features =
      rust &&
      files.project === "aos" &&
      existsSync(join(project.root, "crates/aos-native/Cargo.toml"))
        ? config.features
        : [];
    const rustSettings = {
      cargo: { features, buildScripts: { enable: false }, allTargets: false },
      checkOnSave: false,
      cachePriming: { enable: false },
      procMacro: { enable: false },
      numThreads: 4,
    };
    child = sandbox(config, project.root, rust);
    const { Client, Docs } = actors[lang];
    const client = new Client(frames(child), rootUri);
    client.rpc.options.timeoutMs = 40000;
    let error;
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.once("error", (e) => {
      error = e;
    });
    const stopped = once(child, "close").catch(() => {});
    const docs = new Docs(
      {
        options: { filesystem: "/workspace/files" },
        async call(_, type, { entry }) {
          if (type !== "read-lines")
            throw Error("Only document reads are allowed");
          const { source, revision } = files.read(entry);
          return { text: source, sha256: revision };
        },
      },
      client,
    );
    const ready = Promise.withResolvers();
    client.rpc.failure = (e) => {
      error ??= e;
      ready.resolve();
    };
    client.rpc.receive = async (frame) => {
      if (
        frame.method === "experimental/serverStatus" &&
        frame.params.quiescent
      )
        ready.resolve();
      if (frame.id === undefined) return;
      if (frame.method === "workspace/configuration")
        return client.answer(
          frame,
          frame.params.items.map(({ section }) =>
            rust ? rustSettings : client.configuration(section),
          ),
        );
      if (frame.method === "workspace/workspaceFolders")
        return client.answer(frame, folders);
      if (frame.method === "workspace/applyEdit")
        return client.answer(frame, { applied: false });
      await client.answer(frame, null);
    };
    void client.rpc.pump();
    try {
      const response = await client.request("initialize", {
        processId: null,
        rootUri,
        workspaceFolders: folders,
        initializationOptions: rust
          ? rustSettings
          : client.initializationOptions(),
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          workspace: { configuration: true, workspaceFolders: true },
          textDocument: {
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            diagnostic: {},
          },
          experimental: { serverStatusNotification: true },
        },
      });
      client.capabilities = response.capabilities;
      if ((client.capabilities.positionEncoding ?? "utf-16") !== "utf-16")
        throw Error("Unsupported server encoding");
      await client.notify("initialized");
      if (rust) {
        const timeout = delay(30000, false, { ref: false });
        if ((await Promise.race([ready.promise, timeout])) === false)
          throw Error("Rust project initialization timed out");
      } else {
        await client.notify("workspace/didChangeConfiguration", {
          settings: client.configuration(""),
        });
      }
      if (error) throw error;
    } catch (e) {
      throw Error(
        `Cannot start ${lang} language server. ${error ?? e} ${stderr}`.trim(),
      );
    }
    return {
      client,
      docs,
      sdkVersion: sdk?.manifest.version,
      async open(path) {
        if (error) throw error;
        project.sync();
        // Keep only a small set of open overlays. Evicted documents are read
        // afresh on demand and a saved preview still requires the same hash.
        while (docs.files.size >= 16) {
          const [name, old] = docs.files.entries().next().value;
          await client.notify("textDocument/didClose", {
            textDocument: { uri: old.uri },
          });
          docs.files.delete(name);
        }
        await docs.refresh();
        return docs.sync(path);
      },
      async close() {
        await client.rpc.close();
        await stopped;
        project.close();
      },
    };
  } catch (e) {
    child?.kill("SIGKILL");
    project.close();
    throw e;
  }
}
