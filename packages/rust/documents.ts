import type { Context, Json, ObjectValue } from "@aos";
import { Filesystem } from "@aos/filesystem";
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
export type Snapshot = Map<string, { hash: string; version?: number }>;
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
export class Documents {
  readonly files = new Map<string, Document>();
  readonly fs: Filesystem;
  readonly project: string;
  revision = 0;
  private version = 0;
  nextVersion(previous = 0): number {
    this.version = Math.max(previous, this.version) + 1;
    return this.version;
  }
  constructor(
    readonly ctx: Context,
    readonly client: LspClient,
    readonly onClose?: (uri: string) => void,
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
  private async close(doc: Document): Promise<void> {
    await this.client.notify("textDocument/didClose", {
      textDocument: { uri: doc.uri },
    });
    this.files.delete(doc.file);
    this.onClose?.(doc.uri);
    this.revision++;
  }
  async sync(file: string): Promise<Document> {
    relative(file);
    const old = this.files.get(file);
    if (old && old.hash === (await this.hash(file))) return old;
    const data = await this.read(file);
    // The cache budget limits live overlays, never the project index.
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
      version: this.nextVersion(old?.version),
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
              languageId: "rust",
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
    for (const doc of [...this.files.values()]) {
      if (!this.files.has(doc.file)) continue;
      try {
        await this.sync(doc.file);
      } catch (error) {
        // A removed source must not poison unrelated requests. Preserve
        // permission, transport and decoding failures.
        const entry = this.entry(doc.file);
        if ((error as { code?: string })?.code !== "ENOENT") {
          let absent: boolean;
          try {
            absent = (await this.fs.call("stat", { entry })).exists === false;
          } catch (statError) {
            // The filesystem reports a missing parent before looking up the leaf.
            absent = String(statError).includes("No such file or directory");
          }
          if (!absent) throw error;
        }
        await this.close(doc);
      }
    }
  }
  // An unopened file has no LSP version. Compare the analyzer's indexed
  // source with the scoped filesystem before binding its exact content hash.
  async capture(snapshot: Snapshot, uri: string): Promise<string> {
    const file = this.path(uri);
    if (!file?.endsWith(".rs"))
      throw new Error("unsupported: edit outside the Rust project");
    if (snapshot.has(file)) return file;
    const open = this.files.get(file);
    if (open) snapshot.set(file, { hash: open.hash, version: open.version });
    else {
      const { text, hash } = await this.read(file);
      if (
        (await this.client.request("rust-analyzer/viewFileText", { uri })) !==
        text
      )
        throw new Error(
          `stale: indexed source differs from ${file}; synchronize and retry`,
        );
      snapshot.set(file, { hash });
    }
    return file;
  }
  async assertCurrent(snapshot: Snapshot): Promise<void> {
    for (const [file, doc] of snapshot)
      if ((await this.hash(file)) !== doc.hash)
        throw new Error(`stale: ${file} changed during operation; retry`);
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
