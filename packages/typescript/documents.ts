import type { Context, Json, ObjectValue } from "@aos";
import { Filesystem } from "@aos/filesystem";
import type { Lender, Loan } from "@aos/process/edits";
import { object, type LspClient } from "./client";
export type Position = { line: number; character: number };
export type Range = { start: Position; end: Position };
export type Document = {
  file: string;
  uri: string;
  text: string;
  hash: string;
  version: number;
};
export function relative(value: string, empty = false): string {
  if (empty && (value === "." || value === "")) return "";
  if (
    !value ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw new Error("Expected a project-relative path without traversal");
  return value;
}
export function range(value: Json | undefined): Range {
  const r = object(value),
    start = object(r.start),
    end = object(r.end);
  for (const p of [start, end])
    if (
      !Number.isInteger(p.line) ||
      !Number.isInteger(p.character) ||
      Number(p.line) < 0 ||
      Number(p.character) < 0
    )
      throw new Error("Invalid server range");
  return { start: start as Position, end: end as Position };
}
export function publicRange(r: Range): ObjectValue {
  return {
    start: { line: r.start.line + 1, column: r.start.character + 1 },
    end: { line: r.end.line + 1, column: r.end.character + 1 },
  };
}
export class Documents implements Lender {
  readonly pattern = /\.[cm]?[jt]sx?$/;
  readonly include = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
  readonly files = new Map<string, Document>();
  readonly fs: Filesystem;
  readonly project: string;
  revision = 0;
  constructor(
    readonly ctx: Context,
    readonly client: LspClient,
  ) {
    this.fs = new Filesystem(ctx, ctx.options.filesystem as string);
    this.project = relative((ctx.options.project as string) || ".", true);
  }
  entry(file: string): string {
    return [this.project, relative(file)].filter(Boolean).join("/");
  }
  uri(file: string): string {
    return (
      this.client.rootUri +
      relative(file).split("/").map(encodeURIComponent).join("/")
    );
  }
  path(uri: string): string | null {
    if (!uri.startsWith(this.client.rootUri)) return null;
    try {
      return relative(
        decodeURIComponent(uri.slice(this.client.rootUri.length)),
      );
    } catch {
      return null;
    }
  }
  async read(file: string): Promise<{ text: string; hash: string }> {
    let text = "",
      hash = "",
      offset = 1;
    for (;;) {
      const page = await this.fs.call("read-lines", {
        entry: this.entry(file),
        offset,
        limit: 500,
      });
      if (hash && page.sha256 !== hash)
        throw new Error("stale: file changed while reading; retry");
      hash = page.sha256 as string;
      text += page.text as string;
      if (text.length > 1024 * 1024)
        throw new Error("Document exceeds 1 MiB text limit");
      if (!page.hasMoreAfter) break;
      if (!page.lines) throw new Error("File read made no progress");
      offset += page.lines as number;
    }
    if (text.includes("\r"))
      throw new Error(`${file}: source requires LF line endings`);
    return { text, hash };
  }
  async hash(file: string): Promise<string> {
    return (
      await this.fs.call("read-lines", { entry: this.entry(file), limit: 1 })
    ).sha256 as string;
  }
  async sourceFiles(
    directory = "",
    pattern = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  ): Promise<{ files: string[]; truncated: boolean }> {
    const folder = [this.project, relative(directory, true)]
      .filter(Boolean)
      .join("/");
    const found = await this.fs.call("glob", {
      pattern,
      directory: folder,
      limit: 500,
    });
    return {
      files: String(found.text ?? "")
        .split("\n")
        .filter(Boolean)
        .map((entry) =>
          this.project ? entry.slice(this.project.length + 1) : entry,
        )
        .filter((file) => /\.[cm]?[jt]sx?$/.test(file)),
      truncated: found.truncated === true,
    };
  }
  async bootstrap(): Promise<Document | undefined> {
    const existing = [...this.files.values()].find(
      (doc) =>
        /\.[cm]?[jt]sx?$/.test(doc.file) && !/\.d\.[cm]?ts$/.test(doc.file),
    );
    if (existing) return existing;
    const { files } = await this.sourceFiles();
    // Prefer a TS module to a standalone JS tooling script in mixed projects.
    const file =
      files.find(
        (file) => /\.[cm]?tsx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file),
      ) ??
      files.find((file) => !/\.d\.[cm]?ts$/.test(file)) ??
      files[0];
    return file ? this.sync(file) : undefined;
  }
  async absent(file: string): Promise<void> {
    try {
      if (
        (await this.fs.call("stat", { entry: this.entry(file) })).exists ===
        false
      )
        return;
    } catch (error) {
      if (String(error).includes("No such file or directory")) return;
      throw error;
    }
    throw new Error("stale: module already exists; use a replacement preview");
  }
  async virtual(file: string): Promise<Document> {
    relative(file);
    if (!/\.[cm]?[jt]sx?$/.test(file))
      throw new Error("Expected a TypeScript/JavaScript module filename");
    await this.absent(file);
    const doc = { file, uri: this.uri(file), text: "", hash: "", version: 1 };
    await this.client.notify("textDocument/didOpen", {
      textDocument: {
        uri: doc.uri,
        languageId: /tsx$/.test(file)
          ? "typescriptreact"
          : /jsx$/.test(file)
            ? "javascriptreact"
            : /\.[cm]?js$/.test(file)
              ? "javascript"
              : "typescript",
        version: 1,
        text: "",
      },
    });
    return doc;
  }
  async closeVirtual(doc: Document): Promise<void> {
    await this.client.notify("textDocument/didClose", {
      textDocument: { uri: doc.uri },
    });
  }
  async projectInfo(directory = ""): Promise<ObjectValue> {
    const folder = relative(directory, true);
    const directories = [
      "",
      ...folder
        .split("/")
        .filter(Boolean)
        .map((_, i, parts) => parts.slice(0, i + 1).join("/")),
    ];
    if (directories.length > 12)
      throw new Error("Project context path exceeds 12 levels");
    const context: ObjectValue[] = [];
    let budget = 18000;
    for (const dir of directories)
      for (const name of [
        "AGENTS.md",
        "README.md",
        "package.json",
        "tsconfig.json",
        "jsconfig.json",
      ]) {
        const file = [dir, name].filter(Boolean).join("/");
        try {
          const page = await this.fs.call("read-lines", {
            entry: this.entry(file),
            limit: 160,
          });
          const text = String(page.text ?? "").slice(0, Math.min(6000, budget));
          budget -= text.length;
          context.push({
            file,
            text,
            truncated:
              Boolean(page.hasMoreAfter) ||
              text.length < String(page.text ?? "").length,
          });
        } catch (error) {
          if (!String(error).includes("No such file or directory"))
            context.push({ file, error: String(error) });
        }
        if (budget <= 0) return { context, truncated: true };
      }
    return { context, truncated: false };
  }
  private async close(doc: Document): Promise<void> {
    await this.client.notify("textDocument/didClose", {
      textDocument: { uri: doc.uri },
    });
    this.files.delete(doc.file);
    this.revision++;
  }
  async sync(file: string): Promise<Document> {
    relative(file);
    const old = this.files.get(file);
    let data: { text: string; hash: string };
    try {
      if (old && old.hash === (await this.hash(file))) return old;
      data = await this.read(file);
    } catch (error) {
      if (old) await this.close(old);
      throw error;
    }
    // The cache budget limits open documents, never the project.
    let total = data.text.length;
    for (const doc of this.files.values())
      if (doc !== old) total += doc.text.length;
    for (const doc of this.files.values()) {
      if (total <= 16 * 1024 * 1024) break;
      if (doc === old) continue;
      await this.close(doc);
      total -= doc.text.length;
    }
    const doc = {
      file,
      uri: this.uri(file),
      ...data,
      version: (old?.version ?? 0) + 1,
    };
    await this.client.notify(
      old ? "textDocument/didChange" : "textDocument/didOpen",
      old
        ? {
            textDocument: { uri: doc.uri, version: doc.version },
            contentChanges: [{ text: doc.text }],
          }
        : {
            textDocument: {
              uri: doc.uri,
              languageId: /\.[cm]?tsx$/.test(file)
                ? "typescriptreact"
                : /\.[cm]?jsx$/.test(file)
                  ? "javascriptreact"
                  : /\.[cm]?js$/.test(file)
                    ? "javascript"
                    : "typescript",
              version: doc.version,
              text: doc.text,
            },
          },
    );
    this.files.set(file, doc);
    this.revision++;
    return doc;
  }
  async refresh(): Promise<void> {
    // A file that cannot be read any more is closed. It must not block requests
    // about other files, and a request that needs it reports the reason.
    for (const file of [...this.files.keys()])
      if (this.files.has(file)) await this.sync(file).catch(() => {});
  }
  // tsserver searches the project of each open file. It does not know a sibling
  // project, nor who imports a file that no configuration names. Load the files
  // that can use a name and that it lacks. An external project reads them from
  // disk in one step, where opening each would rebuild the program every time.
  async load(loan: Loan, doc: Document, names: string[]): Promise<void> {
    const lacking = (files: string[], known: Set<string>) =>
      files.filter((file) => !known.has(this.client.native(file)));
    const own = await this.client.project(doc);
    let files = lacking(await loan.mentions(names), own.files);
    if (!files.length) return;
    const configs = (
      await this.fs.files("glob", {
        pattern: "**/{tsconfig,jsconfig}.json",
        directory: this.project,
      })
    ).files
      .map((entry) =>
        this.project ? entry.slice(this.project.length + 1) : entry,
      )
      .filter((config) => {
        const folder = config.slice(0, config.lastIndexOf("/") + 1);
        return files.some((file) => file.startsWith(folder));
      });
    if (configs.length) {
      await this.client.openProject("configured", configs);
      for (const config of configs)
        files = lacking(files, (await this.client.project(doc, config)).files);
    }
    // Without a configuration the document joins them, so that the server can
    // offer it what they declare.
    if (files.length)
      await this.client.openProject(
        "loose",
        own.configured ? files : [doc.file, ...files],
      );
  }
  async open(files: { file: string; text: string }[]): Promise<void> {
    await this.client.tsserver("updateOpen", {
      openFiles: files.map(({ file, text }) => ({
        file: this.client.native(file),
        fileContent: text,
        projectRootPath: this.client.native("").replace(/\/$/, ""),
      })),
    });
  }
  async release(files: string[]): Promise<void> {
    await Promise.all([
      files.length
        ? this.client.tsserver("updateOpen", {
            closedFiles: files.map((file) => this.client.native(file)),
          })
        : null,
      this.client.closeProjects(),
    ]);
  }
  position(doc: Document, line: number, column: number): Position {
    const lines = doc.text.split("\n"),
      text = lines[line - 1];
    if (
      !Number.isInteger(line) ||
      !Number.isInteger(column) ||
      line < 1 ||
      column < 1 ||
      text === undefined ||
      column > text.length + 1
    )
      throw new Error(
        "Position is outside document (one-based UTF-16 line/column)",
      );
    return { line: line - 1, character: column - 1 };
  }
  snippet(doc: Document, r: Range, budget: number): ObjectValue {
    const text = doc.text
      .split("\n")
      .slice(r.start.line, Math.min(r.end.line + 1, r.start.line + 40))
      .join("\n");
    return {
      text: text.slice(0, budget),
      startLine: r.start.line + 1,
      truncated: text.length > budget || r.end.line - r.start.line >= 40,
    };
  }
}
