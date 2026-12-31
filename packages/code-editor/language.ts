import {
  type Context,
  grantActorAccess,
  type Json,
  type ObjectValue,
} from "@aos";
import type { Problem, ProjectEntry } from "./protocol";
import type { Doc } from "./review";
import type { Declared } from "./surface";
import { Lines, type Range, replacement } from "./text";

type Text = { text: string; saved: Doc["saved"] };
export type Location = {
  file: string;
  range: Range;
  name?: string;
  text?: string;
  /** It is outside the project, so the editor cannot open it. */
  external?: boolean;
};
type Job = { run: () => Promise<void>; later: boolean };

const items = (value: Json | undefined) =>
  (Array.isArray(value) ? value : []) as ObjectValue[];
/** One request carries at most 64 KiB, and a character can take three bytes. */
const room = 16_000;
const severities = ["error", "warning", "information", "hint"] as const;
const kinds: Record<number, string> = {
  2: "module",
  3: "namespace",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  22: "enum member",
  26: "type parameter",
};

/**
 * The TypeScript project actor, for texts that nobody has saved. It answers one
 * request after the other, so what the user waits for goes before the checks.
 */
export class Language {
  private address = "";
  private readonly jobs: Job[] = [];
  private busy = false;
  /** The text it has in place of a file, and how it calls that text. */
  private readonly held = new Map<string, { text: string; hash: string }>();
  state: ProjectEntry["language"] = { state: "none" };

  constructor(
    private readonly ctx: Context,
    private readonly options: ObjectValue | undefined,
    /** All texts that may differ from the disk. */
    private readonly texts: () => Iterable<Doc>,
    private readonly changed: () => void,
  ) {
    if (options) this.state = { state: "starting" };
  }
  handles(file: string): boolean {
    return this.state.state !== "none" && /\.[cm]?[jt]sx?$/.test(file);
  }
  private become(state: ProjectEntry["language"]): void {
    this.state = state;
    this.changed();
  }
  async open(): Promise<void> {
    if (!this.options) return;
    try {
      const { self } = await this.ctx.auth.identity();
      this.address = await this.ctx.spawn({
        name: "typescript",
        package: "@typescript",
        version: "1.2.0",
        export: "./project",
        options: { ...this.options, owner: self.address, ownerId: self.id },
      });
      await grantActorAccess(this.ctx, this.address, self.id);
      this.become({ state: "ready" });
    } catch (error) {
      this.become({ state: "failed", detail: String(error) });
    }
    void this.pump();
  }
  async restart(): Promise<void> {
    if (this.state.state !== "failed") return;
    this.become({ state: "starting" });
    if (!this.address) return this.open();
    this.held.clear();
    try {
      await this.request("restart-project", {});
      this.become({ state: "ready" });
    } catch (error) {
      this.become({ state: "failed", detail: String(error) });
    }
    // What came meanwhile has waited for this, whatever became of it.
    void this.pump();
  }
  async close(): Promise<void> {
    if (this.address) await this.ctx.call(this.address, "project.close");
  }

  private async request(
    operation: string,
    payload: ObjectValue,
  ): Promise<ObjectValue> {
    let result = await this.ctx.call(this.address, operation, payload, {
      timeoutMs: 120_000,
    });
    if (result.stream) {
      const { text } = await this.ctx.readText(
        String((result.stream as ObjectValue).name),
        { maxBytes: 64 * 1024 * 1024 },
      );
      result = JSON.parse(String(text)) as ObjectValue;
    }
    if (result.error) {
      const error = String(result.error);
      if (error.includes("Language server failed"))
        this.become({ state: "failed", detail: error });
      throw new Error(error.replace(/^(?:Error: )+/, ""));
    }
    return result;
  }
  /** Run something once it is its turn. Checks wait for everything else. */
  private enqueue<T>(run: () => Promise<T>, later: boolean): Promise<T> {
    return new Promise((resolve, reject) => {
      this.jobs.push({
        later,
        run: async () => {
          if (this.state.state !== "ready")
            throw new Error(
              `The language service is not there: ${this.state.detail ?? this.state.state}`,
            );
          await run().then(resolve);
        },
      });
      const job = this.jobs.at(-1) as Job;
      const inner = job.run;
      job.run = () => inner().catch(reject);
      void this.pump();
    });
  }
  private async pump(): Promise<void> {
    if (this.busy || this.state.state === "starting") return;
    this.busy = true;
    try {
      while (this.jobs.length) {
        const next = this.jobs.findIndex((job) => !job.later);
        await this.jobs.splice(Math.max(next, 0), 1)[0].run();
      }
    } finally {
      this.busy = false;
    }
  }

  /** Give it the texts as they are now. */
  private async sync(instead?: ReadonlyMap<string, string>): Promise<void> {
    const wanted = new Map<string, Text>();
    for (const { file, text, saved, theirs } of this.texts())
      if (
        this.handles(file) &&
        (text !== saved?.text || saved.crlf || theirs !== undefined)
      )
        wanted.set(file, { text, saved });
    for (const [file, text] of instead ?? [])
      if (this.handles(file))
        wanted.set(file, { text, saved: wanted.get(file)?.saved ?? null });
    for (const file of [...this.held.keys()])
      if (!wanted.has(file)) {
        this.held.delete(file);
        await this.request("draft", { file, clear: true });
      }
    for (const [file, { text, saved }] of wanted) {
      const from =
        this.held.get(file) ?? (saved && !saved.crlf ? saved : undefined);
      if (this.held.get(file)?.text === text) continue;
      if (from)
        try {
          await this.draft(file, from, text);
          continue;
        } catch (error) {
          if (!String(error).includes("stale")) throw error;
        }
      await this.draft(file, undefined, text);
    }
  }
  private async draft(
    file: string,
    from: { text: string; hash: string } | undefined,
    text: string,
  ): Promise<void> {
    const [edit] = replacement(from?.text ?? "", text);
    let held = from?.text ?? "",
      hash = from?.hash,
      at = edit?.start ?? 0,
      end = edit?.end ?? 0,
      rest = edit?.text ?? "";
    do {
      let part = rest.slice(0, room);
      if (/[\uD800-\uDBFF]$/.test(part) && part.length < rest.length)
        part = part.slice(0, -1);
      rest = rest.slice(part.length);
      const result = await this.request("draft", {
        file,
        ...(hash !== undefined && { base: hash }),
        edits: [
          { range: new Lines(held).range(at, end), text: part },
        ] as unknown as Json,
      });
      held = held.slice(0, at) + part + held.slice(end);
      hash = String(result.sha256);
      this.held.set(file, { text: held, hash });
      at = end = at + part.length;
    } while (rest);
  }

  /** Ask about the texts as they are when it is the request's turn. */
  ask(operation: string, payload: ObjectValue): Promise<ObjectValue> {
    return this.enqueue(async () => {
      await this.sync();
      return this.request(operation, payload);
    }, false);
  }
  /** Ask for a list of places. */
  async places(
    operation: string,
    payload: ObjectValue,
  ): Promise<{ items: Location[]; cursor?: string }> {
    const result = await this.ask(operation, {
      ...payload,
      includeSource: true,
    });
    return {
      items: items(result.items).map((item) => place(item)),
      ...(result.nextCursor && { cursor: String(result.nextCursor) }),
    };
  }
  /** What a file declares. `lines` is its text. */
  async outline(file: string, lines: Lines): Promise<Declared[]> {
    // The language server calls a type with a name a variable.
    const type = /^(?:export\s+|default\s+|declare\s+)*type\s/;
    return this.enqueue(async () => {
      await this.sync();
      const depths = new Map<string, number>();
      const all = await this.request("outline", { file, whole: true });
      return items(all.items).map((item) => {
        const depth = item.parent
          ? (depths.get(String(item.parent)) ?? 0) + 1
          : 0;
        depths.set(String(item.symbol), depth);
        const kind = kinds[Number(item.kind)] ?? "symbol";
        const range = item.range as unknown as Range;
        const start = lines.offset(range.start);
        return {
          name: String(item.name),
          kind:
            kind === "variable" &&
            type.test(lines.text.slice(start, start + 99))
              ? "type"
              : kind,
          depth,
          range,
          selection: (item.selection ?? item.range) as unknown as Range,
        };
      });
    }, false);
  }
  /** What the code in some lines calls, with the places where it does. It waits
   * for whatever the user waits for. */
  calls(
    file: string,
    from: number,
    to: number,
  ): Promise<(Location & { calls: Range[] })[]> {
    return this.enqueue(async () => {
      await this.sync();
      const all = await this.request("find-calls", {
        ...{ file, line: from, to, direction: "outgoing" },
      });
      return items(all.items).map((item) => ({
        ...place(item),
        calls: items(item.callRanges) as unknown as Range[],
      }));
    }, true);
  }
  private async problems(file: string): Promise<Problem[]> {
    const found: Problem[] = [];
    let cursor: Json | undefined;
    do {
      const page: ObjectValue = await this.request(
        "diagnostics",
        cursor ? { file, cursor, limit: 100 } : { file, limit: 100 },
      );
      for (const item of items(page.items))
        found.push({
          file: String(item.file),
          range: item.range as unknown as Range,
          severity: severities[Number(item.severity ?? 1) - 1] ?? "error",
          message: String(item.message),
          code: item.code ?? null,
        });
      cursor = page.nextCursor;
    } while (cursor);
    return found;
  }
  /** What is wrong with a file, in the text it has once its turn has come. */
  check(doc: Doc): Promise<{ version: number; problems: Problem[] }> {
    return this.enqueue(async () => {
      await this.sync();
      const { version } = doc;
      return { version, problems: await this.problems(doc.file) };
    }, true);
  }
  /** What is wrong with files if they had these texts. */
  checkInstead(texts: ReadonlyMap<string, string>): Promise<Problem[]> {
    return this.enqueue(async () => {
      await this.sync(texts);
      const found: Problem[] = [];
      for (const file of texts.keys())
        if (this.handles(file)) found.push(...(await this.problems(file)));
      return found;
    }, true);
  }
}

function place(item: ObjectValue): Location {
  const range = (item.selection ?? item.range) as unknown as Range;
  const source = item.source as ObjectValue | undefined;
  return {
    file: String(item.file ?? item.uri),
    range,
    ...(item.name && { name: String(item.name) }),
    ...(source && {
      text: String(source.text).split("\n")[0].trim().slice(0, 300),
    }),
    ...(item.external && { external: true }),
  };
}
