import type { Context, Json, ObjectValue } from "@aos";

// Multi-file edits proposed by a language server. The language packages share
// this: which files the server has to know, what it read, and the result.
const object = (value: Json | undefined): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
const array = (value: Json | undefined): ObjectValue[] =>
  Array.isArray(value) ? value.map(object) : [];

export interface Project {
  path(uri: string): string | null;
  hash(file: string): Promise<string>;
}
export interface Lender extends Project {
  /** Documents that are already open and current. */
  readonly files: ReadonlyMap<string, { hash: string; version: number }>;
  /** Files of this language, as a path pattern and as a glob. */
  readonly pattern: RegExp;
  readonly include: string;
  readonly project: string;
  readonly fs: {
    files(
      type: "glob" | "grep",
      payload: ObjectValue,
    ): Promise<{ files: string[]; skipped: Map<string, string> }>;
  };
  read(file: string): Promise<{ text: string; hash: string }>;
  open(files: { file: string; text: string }[]): Promise<void>;
  release(files: string[]): Promise<void>;
}
// Requests in a group overlap instead of each waiting for a round trip. Its
// size bounds how many texts are held at one time, not how many files there are.
async function* grouped<T, R>(
  items: Iterable<T>,
  work: (item: T) => Promise<R>,
): AsyncGenerator<R> {
  const all = [...items];
  for (let i = 0; i < all.length; i += 16)
    yield* await Promise.all(all.slice(i, i + 16).map(work));
}

/** The identifier at or just before a position, as an editor selects it. */
export function wordAt(line: string, character: number): string | undefined {
  for (const match of line.matchAll(/[\p{ID_Continue}$]+/gu))
    if (match.index <= character && character <= match.index + match[0].length)
      return match[0];
}

/** The content an answer was computed from, and the files it leaves out. */
export class Sources {
  readonly bound: Map<string, { hash: string; version?: number }>;
  readonly skipped = new Map<string, string>();
  readonly gone = new Set<string>();
  constructor(bound: Sources["bound"] = new Map()) {
    this.bound = new Map(bound);
  }
  has(file: string): boolean {
    return (
      this.bound.has(file) || this.skipped.has(file) || this.gone.has(file)
    );
  }
  /** One file that cannot be read is left out and named. A file that no longer
   * exists has nothing to edit, even if the server still lists it. */
  async read<T>(file: string, read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch (error) {
      const text = String(error);
      if (text.includes("stale:")) throw error;
      if (text.includes("No such file or directory")) this.gone.add(file);
      else this.skipped.set(file, text);
    }
  }
}

/** Files that a server holds open for one request. Only their hashes stay here. */
export class Loan extends Sources {
  private readonly lent: string[] = [];
  private constructor(readonly docs: Lender) {
    super();
  }
  static async during<T>(
    docs: Lender,
    work: (loan: Loan) => Promise<T>,
  ): Promise<T> {
    const loan = new Loan(docs);
    try {
      return await work(loan);
    } finally {
      // The closes are sent even if the server is too slow to confirm them. A
      // server that is gone fails the next request with its own reason.
      await docs.release(loan.lent).catch(() => {});
    }
  }
  /** Files whose text mentions one of these names. No other file can hold an
   * edit for them, whatever the server has loaded or noticed so far. */
  async mentions(names: string[]): Promise<string[]> {
    if (!names.length) return [];
    const { fs, project, include } = this.docs;
    const any = names
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    const found = await fs.files("grep", {
      pattern: `(?:^|[^\\w$])(?:${any})(?:$|[^\\w$])`,
      output: "files",
      directory: project,
      include,
    });
    const inside = (entry: string) =>
      project ? entry.slice(project.length + 1) : entry;
    for (const [entry, error] of found.skipped)
      this.skipped.set(inside(entry), error);
    return found.files.map(inside);
  }
  /** True if the server received text that it may not have used before. */
  async open(files: Iterable<string>): Promise<boolean> {
    let batch: { file: string; text: string }[] = [];
    let size = 0;
    const before = this.lent.length;
    const wanted = new Set<string>();
    for (const file of files) {
      if (this.has(file)) continue;
      const held = this.docs.files.get(file);
      if (held)
        this.bound.set(file, { hash: held.hash, version: held.version });
      else wanted.add(file);
    }
    for await (const { file, data } of grouped(wanted, async (file) => ({
      file,
      data: await this.read(file, () => this.docs.read(file)),
    }))) {
      if (!data) continue;
      // A process frame holds 2 MiB, and escaping can double the text.
      if (size + data.text.length > 512 * 1024) {
        await this.docs.open(batch);
        batch = [];
        size = 0;
      }
      this.lent.push(file);
      this.bound.set(file, { hash: data.hash });
      batch.push({ file, text: data.text });
      size += data.text.length;
    }
    if (batch.length) await this.docs.open(batch);
    return this.lent.length > before;
  }
  /** Ask again until every file the answer edits is open with known content. */
  async settle<T>(
    ask: () => Promise<T>,
    edits: (answer: T) => ObjectValue[],
  ): Promise<T> {
    for (;;) {
      const answer = await ask();
      const files = edits(answer).flatMap((edit) => this.targets(edit));
      if (!(await this.open(files))) return answer;
    }
  }
  private targets(edit: ObjectValue): string[] {
    // proposal() refuses these as a whole.
    if (array(edit.documentChanges).some((change) => change.kind)) return [];
    return editGroups(edit)
      .map((group) => this.docs.path(group.uri) ?? "")
      .filter((file) => this.docs.pattern.test(file));
  }
  /** What one of several edits depends on: the file it was asked for and the
   * files it changes. */
  only(file: string, edit: ObjectValue): Sources {
    const part = new Sources();
    for (const name of [file, ...this.targets(edit)]) {
      const source = this.bound.get(name);
      const error = this.skipped.get(name);
      if (source) part.bound.set(name, source);
      if (error) part.skipped.set(name, error);
      if (this.gone.has(name)) part.gone.add(name);
    }
    return part;
  }
}

export function editGroups(edit: ObjectValue) {
  const groups: { uri: string; edits: ObjectValue[]; version?: Json }[] = [];
  for (const [uri, edits] of Object.entries(object(edit.changes)))
    groups.push({ uri, edits: array(edits) });
  for (const change of array(edit.documentChanges)) {
    if (change.kind)
      throw new Error(
        "unsupported: edit includes file creation/deletion/rename; use filesystem operations explicitly",
      );
    const doc = object(change.textDocument);
    groups.push({
      uri: String(doc.uri),
      edits: array(change.edits),
      version: doc.version,
    });
  }
  return groups;
}

export async function assertCurrent(
  project: Project,
  sources: Sources,
): Promise<void> {
  for await (const { file, same } of grouped(
    sources.bound,
    async ([file, { hash }]) => ({
      file,
      same: (await project.hash(file)) === hash,
    }),
  ))
    if (!same)
      throw new Error(`stale: ${file} changed during operation; retry`);
}

function publicRange(value: Json | undefined): ObjectValue {
  const range = object(value);
  const point = (value: Json | undefined) => {
    const { line, character } = object(value);
    if (
      !Number.isInteger(line) ||
      !Number.isInteger(character) ||
      Number(line) < 0 ||
      Number(character) < 0
    )
      throw new Error("Invalid server range");
    return { line: Number(line) + 1, column: Number(character) + 1 };
  };
  return { start: point(range.start), end: point(range.end) };
}

/** Keep the hash or read error from the query. A later page cannot verify
 * old coordinates against a file that has only just become readable. */
export async function pendingLocations(
  docs: Lender,
  values: Json[],
): Promise<ObjectValue[]> {
  const places = values.map(object).map((value) => ({
    value,
    file: docs.path(String(value.targetUri ?? value.uri)),
  }));
  const hashes = new Map<string | null, string | { error: string } | null>();
  for await (const { file, hash } of grouped(
    new Set(places.map(({ file }) => file)),
    async (file) => ({
      file,
      hash: file
        ? (docs.files.get(file)?.hash ??
          (await docs.hash(file).catch((error) => ({ error: String(error) }))))
        : null,
    }),
  ))
    hashes.set(file, hash);
  return places.map(({ value, file }): ObjectValue => {
    const hash = hashes.get(file);
    if (file && typeof hash !== "string")
      return {
        file,
        range: publicRange(
          value.targetSelectionRange ?? value.selectionRange ?? value.range,
        ),
        error: hash?.error ?? "Source hash unavailable",
      };
    return { pendingLocation: value, pendingHash: hash ?? null };
  });
}

/** One content-checked stream with every edit. Files that could not be read are
 * named beside it, with the number of edits the server wanted there. */
export async function proposal(
  ctx: Context,
  project: Project,
  edit: ObjectValue,
  sources: Sources,
): Promise<ObjectValue> {
  const files: ObjectValue[] = [];
  const missed = new Map<string, number>();
  for (const group of editGroups(edit)) {
    const file = project.path(group.uri);
    if (file && sources.gone.has(file)) continue;
    if (file && sources.skipped.has(file)) {
      missed.set(file, (missed.get(file) ?? 0) + group.edits.length);
      continue;
    }
    const source = file ? sources.bound.get(file) : undefined;
    if (!source)
      throw new Error("unsupported: edit targets a file outside the project");
    if (group.version != null && group.version !== source.version)
      throw new Error("stale: edit version differs from synchronized document");
    if (group.edits.some((edit) => String(edit.newText ?? "").includes("\r")))
      throw new Error("Server edit requires LF line endings");
    files.push({
      file,
      expectedSha256: source.hash,
      edits: group.edits.map((e) => ({
        range: publicRange(e.range),
        text: e.newText ?? "",
      })),
    });
  }
  await assertCurrent(project, sources);
  const skipped = [...sources.skipped].map(([file, error]) => ({
    file,
    error,
    edits: missed.get(file) ?? 0,
  }));
  const partial: ObjectValue = skipped.length ? { skipped } : {};
  const value = {
    format: "aos.text-edits/1",
    coordinates: "one-based-utf16",
    files,
    ...partial,
    applied: false,
  };
  return {
    ...(skipped.length
      ? {
          status: "incomplete",
          reason:
            "Some files could not be read. This proposal leaves them out, and they may use the old code.",
        }
      : {}),
    applied: false,
    files: files.map((f) => ({
      file: f.file,
      expectedSha256: f.expectedSha256,
      edits: (f.edits as Json[]).length,
    })),
    ...partial,
    stream: await ctx.publishText(JSON.stringify(value), { chunked: true }),
  };
}
