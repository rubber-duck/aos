import { compare, splitLines } from "./diff";
import type { Language } from "./language";
import type { By, FlowEntry } from "./protocol";
import { type Doc, Refused, type Review } from "./review";
import {
  type Call,
  chosen,
  type Extent,
  extent,
  type Flow,
  introduced,
  type Section,
  type Surface,
  titled,
  units,
  type Declared,
  whole,
} from "./surface";
import type { Range } from "./text";

declare function setTimeout(callback: () => void, delay: number): number;

/** Nobody waits longer than this for the language service. What is known of
 * the text itself does until then, and arrows come when they are found. */
const patience = 1500;
/** Many sections that come together get one answer after the other. They wait
 * this long for what is in their files, and as long again for what they call.
 * Whoever asks for a flow has to get an answer within 10 seconds. */
const quick = 4000;
/** So does nobody who asks for all that changed. */
export const thorough = 15_000;
/** `undefined` once it took too long, or if it failed. */
const soon = <T>(work: Promise<T>, until: number): Promise<T | undefined> =>
  Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((done) => {
      setTimeout(() => done(undefined), Math.max(0, until - Date.now()));
    }),
  ]);

/** One part of a flow that is to be laid out. */
export type Part = {
  /** How links name it. */
  key: string;
  file: string;
  from?: number;
  to?: number;
  symbol?: string;
  note?: string;
};
export type Claim = { from: string; to: string; line?: number; note?: string };
type Way = {
  from: string;
  to: string;
  line: number;
  /** How many lines the other one has above the one that this leads to. */
  above: number;
};
type Ready = { part: Part; doc: Doc; extent: Extent };
type How = {
  /** The section with the line that leads to the new one. */
  from?: { section: string; line: number };
  /** The section that the new one leads to. */
  to?: string;
  passing?: boolean;
};

/** Finds out what belongs on the surface, and puts it there. */
export class Sections {
  private readonly outlines = new Map<
    string,
    { version: number; symbols: Promise<Declared[]> }
  >();
  /** The texts that the calls of each section were found in. */
  private readonly traced = new Map<string, string>();
  /** What some lines call, found before they were a section. */
  private readonly found = new Map<string, { calls: Call[]; in: string }>();
  private tracing: Promise<void> | undefined;
  private again = false;

  constructor(
    private readonly review: Review,
    private readonly surface: Surface,
    private readonly language: Language,
    private readonly load: (file: string) => Promise<Doc>,
  ) {}

  /** The symbols of a text, or none if nobody can say. */
  private async symbols(doc: Doc): Promise<Declared[]> {
    const { file, version } = doc;
    if (!this.language.handles(file) || this.language.state.state !== "ready")
      return [];
    let known = this.outlines.get(file);
    if (known?.version !== version) {
      known = { version, symbols: this.language.outline(file, doc.lines) };
      this.outlines.set(file, known);
      known.symbols.catch(() => this.outlines.delete(file));
    }
    return known.symbols;
  }
  private async known(
    doc: Doc,
    until = Date.now() + patience,
  ): Promise<Declared[]> {
    return (await soon(this.symbols(doc), until)) ?? [];
  }

  // One section.

  /** The section that shows a place already, or a new one beside the one that
   * it was opened from. */
  async open(
    by: By,
    doc: Doc,
    range: Range | undefined,
    how: How = {},
  ): Promise<Section> {
    const { surface } = this;
    const symbols = await this.known(doc);
    // Whatever something is opened from stays.
    for (const id of [how.from?.section, how.to]) {
      const used = id === undefined ? undefined : surface.sections.get(id);
      if (!used?.passing) continue;
      used.passing = false;
      surface.show(used);
    }
    const line = range?.start.line;
    const known =
      line === undefined
        ? [...surface.sections.values()].find(
            ({ file, kind }) => file === doc.file && kind === "file",
          )
        : surface.at(doc.file, line, this.review.user.section);
    const section = known ?? this.make(by, doc, line, symbols, how);
    if (!how.passing) section.passing = false;
    const at = doc.lines.start(line ?? surface.span(section)[0]);
    const { from, to } = how;
    if (from) {
      const source = surface.sections.get(from.section);
      const text = source && this.review.docs.get(source.file);
      if (source && text)
        this.uses(source, text.lines.start(from.line), section, at);
    }
    const target = to === undefined ? undefined : surface.sections.get(to);
    if (target) this.uses(section, at, target, target.start);
    surface.show(section);
    void this.trace();
    return section;
  }
  /** The service says that one uses the other. A call shows by itself, and any
   * other use has an arrow of its own. */
  private uses(a: Section, from: number, b: Section, to: number): void {
    if (a === b) return;
    if (a.calls.some((call) => call.section === b.id)) return;
    this.surface.link({
      by: { kind: "language" },
      from: { section: a.id, offset: from },
      to: { section: b.id, offset: to },
    });
  }
  private make(
    by: By,
    doc: Doc,
    line: number | undefined,
    symbols: Declared[],
    { from, to, passing }: How,
  ): Section {
    const { surface } = this;
    const all = [...surface.sections.values()];
    const what = line === undefined ? whole(doc) : extent(doc, line, symbols);
    const above = (line ?? what.from) - what.from;
    const put = (place: { column: number; row: number }) =>
      surface.open(doc, what, place, {
        ...{ by, alone: true },
        ...(passing && { passing }),
      });
    const last = passing && all.find((section) => section.passing);
    if (last) {
      // The next one of a list takes the place of the last.
      const { column, row } = last;
      surface.shut(last);
      return put({ column, row });
    }
    const source = from && surface.sections.get(from.section);
    if (source) return put(surface.beside(source, from.line, 1, above));
    const target = to === undefined ? undefined : surface.sections.get(to);
    if (target)
      return put(surface.beside(target, surface.opening(target), -1, above));
    // Something here can call it already.
    for (const caller of all)
      for (const { file, line, start } of caller.calls)
        if (file === doc.file && line >= what.from && line <= what.to) {
          const text = this.review.docs.get(caller.file);
          const at = text?.lines.point(start).line ?? 1;
          return put(surface.beside(caller, at, 1, line - what.from));
        }
    return put({ column: 0, row: surface.below });
  }
  /** Show what is around a section, or only what is around one of its lines. */
  async resize(section: Section, line?: number): Promise<void> {
    const doc = await this.load(section.file);
    const symbols = await this.known(doc);
    if (!this.surface.sections.has(section.id)) return;
    const [from, to] = this.surface.span(section);
    const next =
      line === undefined
        ? extent(doc, from, symbols, { from, to })
        : extent(doc, line, symbols);
    this.surface.resize(doc, section, next);
    void this.trace();
  }

  // Several that tell something together.

  /**
   * Lay sections out beside each other. One with the same lines that is there
   * already keeps its place, so nothing moves that the user has seen.
   */
  async lay(
    by: By,
    parts: readonly Part[],
    claims: readonly Claim[],
    about: Pick<FlowEntry, "title" | "note" | "of"> & { flow?: string },
    /** The flows that this one takes the place of. */
    instead: readonly string[] = [],
    began = Date.now(),
    time = quick,
  ): Promise<{ flow: string; sections: Record<string, string> }> {
    const { surface, review } = this;
    const symbols = new Map<string, Declared[]>();
    const enough = began + time;
    for (const { file } of parts)
      if (!symbols.has(file))
        symbols.set(file, await this.known(await this.load(file), enough));
    const find = () =>
      parts.map((part): Ready => {
        const doc = review.doc(part.file);
        const known = symbols.get(part.file) ?? [];
        return { part, doc, extent: this.extentOf(doc, part, known) };
      });
    const calls = await this.between(find(), began + 2 * time);
    // From here on nobody can come in between.
    const ready = find();
    const names = new Set(parts.map(({ key }) => key));
    for (const name of claims.flatMap(({ from, to }) => [from, to]))
      if (!names.has(name)) surface.section(name);
    const { flow: id, ...said } = about;
    const known = id === undefined ? undefined : surface.flows.get(id);
    const flow: Flow = {
      ...(known ?? { id: review.id(), by, sections: [] }),
      ...said,
    };
    const ids: Record<string, string> = {};
    const listed = () => {
      for (const { key, note } of parts) {
        if (!ids[key]) continue;
        const one = { section: ids[key], ...(note && { note }) };
        const at = flow.sections.findIndex((s) => s.section === ids[key]);
        if (at < 0) flow.sections.push(one);
        else if (note) flow.sections[at] = one;
      }
    };
    const fresh: Ready[] = [];
    for (const item of ready) {
      const { part, doc, extent } = item;
      const same = [...surface.sections.values()].find((section) => {
        const [from, to] = surface.span(section);
        const { file } = section;
        return file === doc.file && from === extent.from && to === extent.to;
      });
      if (!same) fresh.push(item);
      else {
        ids[part.key] = same.id;
        same.passing = false;
      }
    }
    listed();
    surface.flows.set(flow.id, flow);
    for (const id of instead) {
      const old = surface.flows.get(id);
      if (!old) continue;
      for (const section of surface.end(old)) {
        // Nobody closes the one that the user is in.
        if (section.id === review.user.section) section.alone = true;
        else surface.shut(section);
      }
    }
    const first = (key: string) =>
      fresh.find(({ part }) => part.key === key)?.extent.from ?? 1;
    const places = surface.arrange(
      fresh.map(({ part: { key }, extent: { from, to } }) => ({
        key,
        from,
        count: to - from + 1,
      })),
      [
        ...claims.map((c) => ({ ...c, line: c.line ?? first(c.from) })),
        ...calls,
      ],
    );
    for (const { part, doc, extent } of fresh) {
      const place = places.get(part.key) ?? { column: 0, row: surface.below };
      ids[part.key] = surface.open(doc, extent, place, { by }).id;
    }
    // In the order of the parts, whichever of them were there before.
    if (!known) flow.sections = [];
    listed();
    for (const { from, to, line, note } of claims) {
      const a = surface.section(ids[from] ?? from),
        b = surface.section(ids[to] ?? to);
      const text = review.docs.get(a.file)?.lines;
      const offset = line === undefined ? a.start : (text?.start(line) ?? 0);
      surface.link({
        by,
        from: { section: a.id, offset },
        to: { section: b.id, offset: b.start },
        ...(note && { note }),
      });
    }
    for (const id of Object.values(ids)) surface.show(surface.section(id));
    surface.showFlow(flow);
    void this.trace();
    return { flow: flow.id, sections: ids };
  }
  private extentOf(doc: Doc, part: Part, symbols: Declared[]): Extent {
    const { symbol, from, to } = part;
    const { count } = doc.lines;
    if ((from ?? 1) > count || (to ?? count) < (from ?? 1))
      throw new Refused("missing", `${doc.file} has ${count} lines`);
    if (symbol !== undefined) {
      const name = symbol.split(".").at(-1) ?? symbol;
      // `Queue.add` is only the one of that class. Of several with one name it
      // is a function rather than a constant in another one.
      const rank = (s: Declared) =>
        Number(symbol !== name && titled(s, symbols) === symbol) * 2 +
        Number(units.test(s.kind));
      const near = symbols
        .filter((s) => s.name === symbol || s.name === name)
        .filter(
          ({ range: { start, end } }) =>
            from === undefined || (start.line <= from && end.line >= from),
        )
        .sort((a, b) => rank(b) - rank(a) || a.depth - b.depth)[0];
      const line = near?.selection.start.line ?? lineOf(doc, name);
      if (line === undefined)
        throw new Refused("missing", `${doc.file} has no ${symbol}`);
      if (!near) return extent(doc, line, symbols);
      const { start, end } = near.range;
      const first = introduced(doc.lines, start.line);
      return chosen(doc, first, end.line, symbols);
    }
    if (from === undefined) return whole(doc);
    return to === undefined
      ? extent(doc, from, symbols)
      : chosen(doc, from, to, symbols);
  }
  /** The calls between these, by their keys, as many as are found in time. */
  private async between(
    ready: readonly Ready[],
    until: number,
  ): Promise<Way[]> {
    const found: Way[] = [];
    for (const { part, doc, extent } of ready) {
      const { from, to } = extent;
      const calls = await soon(this.calls(doc, from, to), until);
      if (!calls) break;
      this.found.set(`${doc.file} ${from} ${to}`, {
        ...{ calls, in: this.versions(doc.file, calls) },
      });
      for (const call of calls) {
        const other = ready.find(
          ({ doc, extent }) =>
            doc.file === call.file &&
            call.line >= extent.from &&
            call.line <= extent.to,
        );
        if (!other || other.part === part) continue;
        const { line } = doc.lines.point(call.start);
        const above = call.line - other.extent.from;
        found.push({ from: part.key, to: other.part.key, line, above });
      }
    }
    return found;
  }
  /** The pieces of a text that are not as they were `before`. */
  async changed(
    doc: Doc,
    before: string | null,
    until: number,
  ): Promise<Part[]> {
    if (before === null) return [{ key: doc.file, file: doc.file }];
    return this.around(
      doc,
      compare(splitLines(before), splitLines(doc.text)).flatMap((hunk) => {
        // What was only taken out has its place between two lines.
        const gone = !hunk.added && !doc.lines.line(hunk.to).trim();
        const first = Math.max(1, gone ? hunk.to - 1 : hunk.to);
        const count = Math.max(1, hunk.added);
        return Array.from({ length: count }, (_, i) => first + i);
      }),
      until,
    );
  }
  /** The pieces of a text that have these lines, each of them once. */
  async around(
    doc: Doc,
    lines: readonly number[],
    until = Date.now() + quick,
  ): Promise<Part[]> {
    const { file } = doc;
    const symbols = await this.known(doc, until);
    const found: { from: number; to: number }[] = [];
    for (const line of lines) {
      if (found.some(({ from, to }) => from <= line && to >= line)) continue;
      const at = Math.min(line, doc.lines.count);
      const { from, to } = extent(doc, at, symbols);
      found.push({ from, to });
    }
    return found
      .filter(
        (own, i) =>
          !found.some((other, n) => {
            const same = other.from === own.from && other.to === own.to;
            if (same) return n < i;
            return other.from <= own.from && other.to >= own.to;
          }),
      )
      .map(({ from, to }) => ({ key: `${file}:${from}`, file, from, to }));
  }

  // Where the code leads.

  /** What these lines call elsewhere in the project. */
  private async calls(doc: Doc, from: number, to: number): Promise<Call[]> {
    const found = new Map<number, Call>();
    const { lines, file } = doc;
    if (!this.language.handles(file)) return [];
    for (const called of await this.language.calls(file, from, to)) {
      const { line } = called.range.start;
      const here = called.file === file && line >= from && line <= to;
      // What stays within these lines leads nowhere.
      if (called.external || here) continue;
      for (const call of called.calls) {
        const start = lines.offset(call.start);
        found.set(start, {
          start,
          end: lines.offset(call.end),
          name: called.name ?? "",
          file: called.file,
          line,
        });
      }
    }
    return [...found.values()].sort((a, b) => a.start - b.start);
  }
  /** Find the calls again of all sections whose text went on. */
  trace(): Promise<void> {
    this.again = true;
    this.tracing ??= this.follow().finally(() => {
      this.tracing = undefined;
    });
    return this.tracing;
  }
  private async follow(): Promise<void> {
    const { surface, review, language } = this;
    while (this.again) {
      this.again = false;
      for (const section of [...surface.sections.values()]) {
        const { id, file } = section;
        const doc = review.docs.get(file);
        if (!doc || section.lost || !language.handles(file)) continue;
        if (language.state.state !== "ready") return;
        const now = () =>
          `${this.versions(file, section.calls)} ${surface.span(section)}`;
        const key = now();
        if (this.traced.get(id) === key) continue;
        const { version } = doc;
        const [from, to] = surface.span(section);
        let found: Call[];
        let own: Extent;
        try {
          const old = this.found.get(`${file} ${from} ${to}`);
          found =
            old && old.in === this.versions(file, old.calls)
              ? old.calls
              : await this.calls(doc, from, to);
          own = chosen(doc, from, to, await this.symbols(doc));
        } catch {
          // It is tried again when a text goes on, or the service is back.
          continue;
        }
        if (surface.sections.get(id) !== section) continue;
        if (
          doc.version !== version ||
          surface.span(section).join() !== `${from},${to}`
        ) {
          this.again = true;
          continue;
        }
        section.calls = found;
        // Until the service was ready only the first line said what it is.
        if (own.kind !== "lines" && section.kind !== "file")
          Object.assign(section, { name: own.name, kind: own.kind });
        this.traced.set(id, now());
        surface.settle();
        for (const link of [...surface.links.values()])
          if (
            link.by.kind === "language" &&
            link.from.section === id &&
            section.calls.some((call) => call.section === link.to.section)
          )
            surface.unlink(link);
        surface.show(section);
      }
      for (const id of this.traced.keys())
        if (!surface.sections.has(id)) this.traced.delete(id);
    }
    this.found.clear();
  }
  /** A change where a call leads to can move that, too. */
  private versions(file: string, calls: readonly Call[]): string {
    return [file, ...calls.map((call) => call.file)]
      .map((name) => `${name} ${this.review.docs.get(name)?.version}`)
      .join();
  }
}

/** Without a language service: the line that seems to define a name. */
function lineOf(doc: Doc, name: string): number | undefined {
  const word = name.replace(/[^\w$]/g, "").replaceAll("$", "\\$");
  if (!word) return;
  const defines = new RegExp(
    `\\b(?:class|const|def|enum|fn|func|function|interface|let|mod|struct|trait|type|var)\\s+${word}(?![\\w$])`,
  );
  for (let line = 1; line <= doc.lines.count; line++)
    if (defines.test(doc.lines.line(line))) return line;
}
