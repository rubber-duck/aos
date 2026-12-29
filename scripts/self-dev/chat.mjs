// Private stdio of the server's development actor. Only that actor selects
// the project, after checking the sender's live role. Requests cannot install
// a checkout, select a process or call the editor's mutation protocol.
import { execFileSync } from "node:child_process";
import { realpathSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { checkout } from "./checkout.mjs";
import { readOptional } from "./config.mjs";
import { Files } from "./language/files.mjs";

const MAX_REPLY = 12 * 1024;
const size = (value) => Buffer.byteLength(JSON.stringify(value));
class RequestError extends Error {}

// Record the two supplied sources of provenance separately. An older
// catalog identifies its @ipp package only, never the native executable.
function identity(project, catalog, renderer, packaging) {
  let origin = project === "ipp" ? renderer?.source : packaging;
  let servedSource =
    project === "ipp" ? "browser renderer" : "AOS checkout at packaging";
  if (project === "aos" && !packaging) {
    origin = Object.entries(catalog?.origins ?? {}).find(
      ([key, o]) => key.startsWith("@ipp@") && o.repository === "aos",
    )?.[1];
    servedSource = "@ipp package";
  }
  const revision = origin?.revision ?? origin?.commit;
  return {
    servedSource,
    servedRevision:
      typeof revision === "string" &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)
        ? revision
        : null,
    servedModified:
      typeof origin?.modified === "boolean" ? origin.modified : null,
  };
}

function paths(files, path, search) {
  const names = [];
  const prefix = path ? `${path}/` : "";
  for (const scope of ["code", "docs"])
    files.scan(scope, (name) => {
      if (name.startsWith(prefix) || (search && name === path))
        names.push(name);
    });
  if (path && !names.length)
    throw new RequestError("No accessible project path");
  return names.sort();
}

function* entries(files, path, query) {
  const prefix = path ? `${path}/` : "";
  const filter = query?.toLowerCase();
  let previous;
  for (const name of paths(files, path, false)) {
    if (filter && !name.toLowerCase().includes(filter)) continue;
    const slash = filter ? -1 : name.indexOf("/", prefix.length);
    const entry = slash < 0 ? name : name.slice(0, slash);
    if (entry !== previous)
      yield { path: entry, kind: slash < 0 ? "file" : "directory" };
    previous = entry;
  }
}

// One excerpt per matching line, at the first literal match. Positions use
// the same 1-based UTF-16 columns as the language operations.
function* matches(files, path, query) {
  for (const name of paths(files, path, true)) {
    const { source } = files.read(name);
    let line = 0;
    for (const text of source.split("\n")) {
      line++;
      const at = text.indexOf(query);
      if (at < 0) continue;
      yield {
        path: name,
        line,
        column: at + 1,
        text: text
          .slice(Math.max(0, at - 96), at + query.length + 160)
          .toWellFormed(),
      };
    }
  }
}

function page(base, key, items, { offset = 0, limit = 50 }) {
  const result = { ...base, offset, [key]: [], nextOffset: null };
  // Account for separators and the next offset before adding each record.
  let budget = MAX_REPLY - size(result) - 16;
  let index = 0;
  for (const item of items) {
    if (index++ < offset) continue;
    const cost = size(item) + 1;
    if (cost > budget || result[key].length === limit) {
      if (!result[key].length)
        throw new RequestError(
          "Record too large. Read the file by byte range.",
        );
      result.nextOffset = index - 1;
      break;
    }
    result[key].push(item);
    budget -= cost;
  }
  return result;
}

function sourcePage(base, source, { offset = 0, limit = 4096 }) {
  const bytes = Buffer.from(source);
  const continuation = (i) => (bytes[i] & 0xc0) === 0x80;
  if (offset > bytes.length || continuation(offset))
    throw new RequestError("Expected a UTF-8 byte boundary in the source");
  let end = Math.min(bytes.length, offset + limit);
  for (;;) {
    while (continuation(end)) end--;
    if (end === offset && offset < bytes.length)
      throw new RequestError("Increase the byte limit");
    const result = {
      ...base,
      offset,
      source: bytes.toString("utf8", offset, end),
      nextOffset: end === bytes.length ? null : end,
    };
    // Escaping quotes, control characters, etc. can make a short page large.
    if (size(result) < MAX_REPLY) return result;
    if (end === offset) throw new RequestError("Oversized metadata");
    end = offset + Math.floor((end - offset) / 2);
  }
}

const symbol = ({ name, kind, line, column }) => ({
  name: name.slice(0, 512).toWellFormed(),
  kind,
  line,
  column,
});
const pointOps = ["inspect", "definition", "references"];
const operations = [
  "info",
  "list",
  "read",
  "search",
  "outline",
  "diagnostics",
  ...pointOps,
];
function validate(params) {
  const { project, op, path, query, offset, limit, line, column, revision } =
    params;
  if (!["aos", "ipp"].includes(project) || !operations.includes(op))
    throw new RequestError("Unknown read-only project operation");
  const integer = (n, min, max = 2147483647) =>
    Number.isInteger(n) && n >= min && n <= max;
  if (
    (offset !== undefined && !integer(offset, 0)) ||
    (limit !== undefined && !integer(limit, 1, 8192))
  )
    throw new RequestError("Expected offset >= 0 and limit 1..8192");
  if (pointOps.includes(op) && !(integer(line, 1) && integer(column, 1)))
    throw new RequestError("Expected one-based line and column");
  if (
    (query !== undefined &&
      (typeof query !== "string" || query.length > 256)) ||
    (op === "search" && !query)
  )
    throw new RequestError("Expected a literal query up to 256 characters");
  if (
    (path !== undefined && (typeof path !== "string" || path.length > 1024)) ||
    (!["info", "list", "search"].includes(op) && !path)
  )
    throw new RequestError("Expected a project-relative source path");
  if (
    revision !== undefined &&
    (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))
  )
    throw new RequestError("Expected a file revision");
}

async function serve(workspace, ippRoot, native, browser) {
  const projects = {
    aos: new Files("aos", workspace, { inspection: true }),
    ipp: new Files("ipp", ippRoot, { inspection: true }),
  };
  const packaging = await readOptional(join(native, "source.json"));
  const catalog = await readOptional(join(native, "authoring.json"));
  const renderer = await readOptional(
    join(browser, "ipp", "build-identity.json"),
  );
  const sdk = Object.values(catalog?.packages ?? {}).find(
    (p) => p.manifest.name === "@ipp/sdk",
  );
  let language;
  async function handle(params) {
    validate(params);
    const { project, op, path, query, revision } = params;
    const files = projects[project];
    const head = { project, op };
    if (op === "info") {
      const current = checkout(files.root);
      return {
        ...head,
        checkoutRevision: current.revision,
        dirty: current.modified,
        ...identity(project, catalog, renderer, packaging),
      };
    }
    if (op === "list" || op === "search") {
      const prefix = path === "." ? "" : path?.replace(/(?<=.)\/$/, "");
      if (op === "list")
        return page(head, "entries", entries(files, prefix, query), params);
      return page(head, "matches", matches(files, prefix, query), params);
    }
    const file = files.read(path);
    if (revision !== undefined && revision !== file.revision)
      throw new RequestError("Stale source revision. Read the file again.");
    const base = {
      ...head,
      path,
      language: file.language,
      revision: file.revision,
    };
    if (op === "read") return sourcePage(base, file.source, params);
    if (!["rust", "typescript", "javascript"].includes(file.language))
      throw new RequestError(
        "Language operations require Rust, TypeScript or JavaScript",
      );
    if (!language) {
      const { createWorkspace } = await import("./workspace.mjs");
      let sysroot;
      language = await createWorkspace(
        {
          workspace,
          ippRoot,
          cargoHome: process.env.CARGO_HOME ?? join(homedir(), ".cargo"),
          get rustSysroot() {
            sysroot ??= execFileSync("rustc", ["--print", "sysroot"], {
              encoding: "utf8",
              cwd: resolve(import.meta.dirname, "../.."),
              timeout: 10000,
              stdio: ["ignore", "pipe", "pipe"],
            }).trim();
            return sysroot;
          },
          features: ["window"],
        },
        () => sdk,
      );
    }
    // A project-scoped reader has no Studio operator session, edit tickets,
    // release authority, raw LSP or browser credentials.
    const reader = {
      id: project,
      signal: new AbortController().signal,
      can: () => false,
      require(action, target) {
        if (action !== "read" || target !== project)
          throw new RequestError("Read access only");
      },
    };
    const result = await language.call(reader, op, {
      ...params,
      revision: file.revision,
    });
    if (op === "inspect")
      return sourcePage({ ...base, ...symbol(result) }, result.source, params);
    if (op === "outline")
      return page(base, "symbols", result.symbols.map(symbol), params);
    const key = op === "diagnostics" ? "diagnostics" : "locations";
    const records = result[key];
    // Studio bounds these replies to 256 entries. Never imply complete
    // coverage at the cap, or that a language check is a compiler run.
    if (records.length === 256) base.possiblyTruncated = true;
    if (key === "diagnostics")
      for (const row of records)
        row.message = row.message
          .replace(/(?:file:\/\/)?\/[A-Za-z0-9_./-]+/g, "[path]")
          .slice(0, 768)
          .toWellFormed();
    return page(base, key, records, params);
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // A cancelled server request can close both pipes before its result.
  process.stdout.once("error", () => lines.close());
  try {
    for await (const line of lines) {
      let result;
      try {
        result = await handle(JSON.parse(line));
        if (size(result) >= MAX_REPLY)
          throw new RequestError("Reply too large");
      } catch (error) {
        // OS, Git and tool errors may contain absolute paths, source excerpts
        // or configuration. Only return errors authored for this channel.
        result = {
          error:
            error instanceof RequestError
              ? error.message
              : "Source unavailable or language inspection failed. Check the project path, position and installed language tools.",
        };
      }
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  } finally {
    await language?.close();
  }
}

if (import.meta.main) {
  const roots = process.argv.slice(2);
  if (
    roots.length !== 4 ||
    !roots.every((path) => isAbsolute(path) && statSync(path).isDirectory())
  )
    throw Error("Expected four project and bundle directories");
  const [aos, ipp, native, browser] = roots.map((root) => realpathSync(root));
  if (`${aos}/`.startsWith(`${ipp}/`) || `${ipp}/`.startsWith(`${aos}/`))
    throw Error("Use separate project roots");
  try {
    await serve(aos, ipp, native, browser);
  } finally {
    // When the parent exits first the mirrors still close on EOF. Remove
    // only the empty scratch directory the server reserved for this worker.
    const scratch = process.env.AOS_DEVELOPMENT_TMPDIR;
    if (scratch && scratch === process.env.TMPDIR)
      try {
        rmdirSync(scratch);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) process.exitCode = 1;
      }
  }
}
