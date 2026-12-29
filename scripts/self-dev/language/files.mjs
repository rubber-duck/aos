import { requireLF } from "../source-text.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  closeSync,
  fstatSync,
  realpathSync,
  renameSync,
  writeFileSync,
  unlinkSync,
  fchmodSync,
} from "node:fs";
import { join, dirname } from "node:path";

const roots = {
  aos: ["crates", "apps", "packages", "runtime", "scripts"],
  ipp: ["crates", "tools", "packages", "examples", "integrations", "tests"],
};
const hidden = new Set([
  "target",
  "node_modules",
  "dist",
  "build",
  "work",
  "private",
  "secrets",
  "vendor",
  "coverage",
  "generated",
  "out",
  "tmp",
]);
const maxBytes = 1024 * 1024;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const safe = (name) =>
  /^[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*$/.test(name) &&
  !hidden.has(name.toLowerCase()) &&
  !/^(?:private|secrets?|credentials?|passwords?)(?:$|[.-])/i.test(name);

// The supervisor, its adapters and the code it loads are part of the trusted
// control path. Don't make its own source an editor target.
function trusted(project, path) {
  return (
    project === "aos" &&
    /^(scripts\/self-dev|crates\/aos-native\/src\/bin\/aos-studio-auth\.rs|apps\/ipp\/compile\.mjs|scripts\/ipp-sdk\.mjs|packages\/(rust|typescript|os-process|filesystem))(\/|$)/.test(
      path,
    )
  );
}

export class Files {
  constructor(project, dir, { inspection = false } = {}) {
    this.inspection = inspection;
    this.project = project;
    this.root = realpathSync(dir);
    this.dirs = roots[project];
  }

  language(path) {
    if (typeof path !== "string" || path.length > 1024) return;
    const parts = path.split("/");
    if (parts.length > 48 || !parts.every(safe)) return;
    const code = parts.length > 1 && this.dirs.includes(parts[0]);
    if (
      ((code || parts[0] === "docs") && path.endsWith(".md")) ||
      ["README.md", "AGENTS.md"].includes(path)
    )
      return "markdown";
    if (trusted(this.project, path)) return;
    // The Chat file browser may explain the project and renderer. These
    // formats never enter the editor or the language-service protocol.
    if (this.inspection && (code || parts.length === 1)) {
      if (["Cargo.toml", "package.json"].includes(parts.at(-1)))
        return "manifest";
      if (code && /\.(glsl|vert|frag|wgsl)$/.test(path)) return "shader";
    }
    if (!code) return;
    if (path.endsWith(".rs")) return "rust";
    if (/\.[cm]?tsx?$/.test(path)) return "typescript";
    if (/\.[cm]?jsx?$/.test(path)) return "javascript";
  }

  // No symlink in any component. Also reject hard links, devices and FIFOs.
  read(path) {
    const language = this.language(path);
    if (!language)
      throw Error("Outside the allowed source and documentation paths");
    const file = join(this.root, path);
    if (realpathSync(file) !== file)
      throw Error("Source links are not allowed");
    const fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > maxBytes ||
        realpathSync(`/proc/self/fd/${fd}`) !== file
      )
        throw Error("Expected an ordinary file of at most 1 MiB");
      const bytes = readFileSync(fd);
      const source = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      if (source.includes("\0")) throw Error("Expected a text file");
      requireLF(path, source);
      return { path, language, revision: hash(bytes), source };
    } finally {
      closeSync(fd);
    }
  }

  scan(scope, callback) {
    const visit = (dir) => {
      for (const entry of readdirSync(join(this.root, dir), {
        withFileTypes: true,
      })) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (
          !safe(entry.name) ||
          (scope !== "docs" && trusted(this.project, path)) ||
          path.length > 1024
        )
          continue;
        if (entry.isDirectory()) {
          if (
            dir
              ? path.split("/").length < 48
              : this.dirs.includes(path) ||
                (path === "docs" && scope === "docs")
          )
            visit(path);
          continue;
        }
        const language = this.language(path);
        if (!entry.isFile()) continue;
        const manifest =
          scope === "rust"
            ? ["Cargo.lock", "Cargo.toml"]
            : ["tsconfig.json", "jsconfig.json", "package.json"];
        if (scope === "rust" || scope === "typescript") {
          if (
            !(
              language === scope ||
              (scope === "typescript" && language === "javascript") ||
              manifest.includes(entry.name)
            )
          )
            continue;
        } else if (
          !language ||
          (language === "markdown") !== (scope === "docs")
        )
          continue;
        const stat = lstatSync(join(this.root, path));
        if (stat.size > maxBytes || stat.nlink !== 1 || !stat.isFile())
          continue;
        callback(path, stat);
      }
    };
    visit("");
  }

  list({ scope, query = "", offset = 0 }) {
    if (
      !["docs", "code"].includes(scope) ||
      typeof query !== "string" ||
      query.length > 256 ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw Error(
        "Expected code or docs, a short query and a non-negative offset",
      );
    const term = query.trim().toLowerCase();
    const matches = [];
    this.scan(scope, (path) => {
      if (
        path.toLowerCase().includes(term) ||
        (scope === "docs" &&
          this.read(path).source.toLowerCase().includes(term))
      )
        matches.push(path);
    });
    matches.sort();
    return {
      files: matches.slice(offset, offset + 100),
      total: matches.length,
    };
  }

  // All requests run through a single queue. Check again immediately before
  // rename. Other filesystem writers are outside that queue.
  replace(path, expected, source) {
    if (this.inspection) throw Error("Read-only project");
    requireLF(path, source);
    if (Buffer.byteLength(source) > maxBytes)
      throw Error("Updated file exceeds 1 MiB");
    const check = () => {
      const file = this.read(path);
      if (file.language === "markdown" || file.revision !== expected)
        throw Error("Stale edit. Inspect the declaration again.");
    };
    check();
    const file = join(this.root, path);
    const parent = openSync(
      dirname(file),
      constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const dir = `/proc/self/fd/${parent}`;
    const tmp = join(dir, `.aos-edit-${randomUUID()}`);
    let staged = false;
    try {
      if (realpathSync(dir) !== dirname(file))
        throw Error("Source directory changed");
      const fd = openSync(tmp, "wx", 0o600);
      staged = true;
      try {
        writeFileSync(fd, source);
        fchmodSync(fd, lstatSync(file).mode & 0o777);
      } finally {
        closeSync(fd);
      }
      check();
      renameSync(tmp, join(dir, path.split("/").at(-1)));
      staged = false;
    } finally {
      if (staged) unlinkSync(tmp);
      closeSync(parent);
    }
    return { path, revision: hash(source) };
  }
}
