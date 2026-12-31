import type { ObjectValue } from "@aos";
import { type Block, blocks } from "./folds";
import type { By, FlowEntry, SectionEntry } from "./protocol";
import { type Doc, type Follower, Refused, type Review } from "./review";
import { colour, languageOf } from "./syntax";
import { type Edit, type Lines, moved, type Range } from "./text";

// Pieces of code that lie open beside each other, with what leads from one to
// another. The session has them, so the user and every agent see the same. Each
// one gets its place once and keeps it: `column` is how far along the flow it
// is, and `row` how many lines of text it is below the first one.

/** What the language service says is in a file. */
export type Declared = {
  name: string;
  kind: string;
  depth: number;
  range: Range;
  /** Where its name is. */
  selection: Range;
};
/** Whole lines of a file, and what they are. */
export type Extent = {
  from: number;
  to: number;
  name: string;
  kind: string;
};
/** A place that the code of a section leads to, as the language service says. */
export type Call = {
  start: number;
  end: number;
  name: string;
  file: string;
  line: number;
  /** The section that has it. */
  section?: string;
};
export type Section = {
  id: string;
  file: string;
  /** From the start of a line to the end of one. */
  start: number;
  end: number;
  /** Its first line that has words, and how many lines it has. They find it
   * again in a text that was changed while nobody looked. */
  first: string;
  count: number;
  name: string;
  kind: string;
  by: By;
  column: number;
  row: number;
  /** What `sum` said of its text when the user had been through it. */
  seen?: number;
  passing: boolean;
  /** Somebody opened it by itself, so it stays when a flow with it goes. */
  alone: boolean;
  lost: boolean;
  calls: Call[];
};
type End = { section: string; offset: number };
export type Link = {
  id: string;
  by: By | { kind: "language" };
  from: End;
  to: End;
  note?: string;
};
export type Flow = { id: string } & FlowEntry;

/** The header of a section and the room around it, in lines of text. */
const around = 5;
/** More lines than this show only while somebody scrolls in them. A place on
 * the surface does not have to be larger. */
const tall = 34;
/** How many columns sections take that have nothing to do with each other. */
const across = 3;
/** What is not longer shows as a whole instead of one of its parts. */
const comfortable = 40;

/** How far down a line is that has so many above it in its section. */
const down = (lines: number) => Math.min(comfortable, Math.max(0, lines));
const size = ({ count }: { count: number }) => Math.min(count, tall) + around;

/** Sections, links and flows. This does no input or output of its own. */
export class Surface implements Follower {
  readonly sections = new Map<string, Section>();
  readonly links = new Map<string, Link>();
  readonly flows = new Map<string, Flow>();

  constructor(private readonly review: Review) {}

  // What a review asks of those who have places in its texts.

  needs(file: string): boolean {
    for (const section of this.sections.values())
      if (section.file === file) return true;
    return false;
  }
  loaded(doc: Doc): void {
    for (const section of this.sections.values())
      if (section.file === doc.file) this.find(doc, section);
  }
  moved(doc: Doc, edits: Edit[]): void {
    const { lines } = doc;
    const at = (offset: number, after = false) => moved(offset, edits, after);
    for (const section of this.sections.values()) {
      if (section.file !== doc.file) continue;
      const { first, start, end } = section;
      // What the user has been through is not this any more.
      if (edits.some((e) => e.start <= end && e.end >= start))
        delete section.seen;
      // What is written at either end belongs to it, but not whole lines that
      // go in front of it.
      const above = edits.some(
        (e) => e.start === start && e.end === start && e.text.endsWith("\n"),
      );
      const from = lines.point(at(start, above)).line;
      const to = lines.point(at(section.end, true)).line;
      if (section.kind === "file") this.set(doc, section, 1, lines.count);
      else this.set(doc, section, from, Math.max(from, to));
      section.lost = !!first.trim() && !section.first.trim();
      if (section.lost) section.first = first;
      section.calls = section.calls.flatMap((call) => {
        const start = at(call.start, true),
          end = at(call.end);
        return end > start ? [{ ...call, start, end }] : [];
      });
    }
    for (const { from, to } of this.links.values())
      for (const end of [from, to])
        if (this.sections.get(end.section)?.file === doc.file)
          end.offset = at(end.offset, true);
  }
  shown(doc: Doc): void {
    for (const section of this.sections.values())
      if (section.file === doc.file) this.show(section);
  }

  /** Take these whole lines. */
  private set(doc: Doc, section: Section, from: number, to: number): void {
    const { lines } = doc;
    section.start = lines.start(from);
    section.end = lines.end(to);
    section.count = to - from + 1;
    for (let line = from; line <= to; line++) {
      section.first = lines.line(line);
      if (section.first.trim()) break;
    }
  }
  /** Find it again in a text that can be another one by now. */
  private find(doc: Doc, section: Section): void {
    const { lines } = doc;
    if (section.kind === "file") {
      this.set(doc, section, 1, lines.count);
      if (section.seen !== this.sum(section)) delete section.seen;
      return;
    }
    const { first, count } = section;
    const old = lines.point(Math.min(section.start, doc.text.length)).line;
    let best: number | undefined;
    for (let line = 1; line <= lines.count; line++)
      if (lines.line(line) === first)
        if (best === undefined || Math.abs(line - old) < Math.abs(best - old))
          best = line;
    section.lost = best === undefined || !first.trim();
    const from = best ?? old;
    this.set(doc, section, from, Math.min(lines.count, from + count - 1));
    section.first = first;
    section.count = count;
    section.calls = [];
    if (section.seen !== this.sum(section)) delete section.seen;
  }
  /** A number that is another one for almost every other text. */
  private sum({ file, start, end }: Section): number {
    const text = this.review.docs.get(file)?.text.slice(start, end) ?? "";
    let sum = 5381;
    for (let i = 0; i < text.length; i++)
      sum = (Math.imul(sum, 33) ^ text.charCodeAt(i)) >>> 0;
    return sum;
  }
  /** The user has been through it, or wants to do that once more. */
  look(section: Section, seen: boolean): void {
    if (seen) section.seen = this.sum(section);
    else delete section.seen;
    this.show(section);
  }
  /** Its lines, both included. */
  span(section: Section): [number, number] {
    const doc = this.review.docs.get(section.file);
    if (!doc) return [1, section.count];
    const { lines } = doc;
    return [lines.point(section.start).line, lines.point(section.end).line];
  }

  // What readers see.

  show(section: Section): void {
    const { id, file, name, kind, by, column, row } = section;
    const [from, to] = this.span(section);
    const entry: SectionEntry = {
      ...{ file, from, to, name, kind, by, column, row },
      ...(section.seen !== undefined && { seen: true }),
      ...(section.passing && { passing: true }),
      ...(section.lost && { lost: true }),
    };
    this.review.set(`section/${id}`, entry);
    const lines = this.review.docs.get(file)?.lines;
    this.review.set(
      `calls/${id}`,
      lines && section.calls.length
        ? {
            calls: section.calls.map((call) => {
              const { name, file, line, section } = call;
              const { start, end } = lines.range(call.start, call.end);
              return {
                line: start.line,
                column: start.column,
                end: end.line === start.line ? end.column : start.column,
                to: { file, line, ...(section && { section }) },
                name,
              };
            }),
          }
        : null,
    );
    for (const link of this.links.values())
      if (link.from.section === id || link.to.section === id)
        this.showLink(link);
  }
  private showLink({ id, by, from, to, note }: Link): void {
    const end = ({ section, offset }: End) => {
      const file = this.sections.get(section)?.file ?? "";
      const lines = this.review.docs.get(file)?.lines;
      return { section, line: lines?.point(offset).line ?? 1 };
    };
    this.review.set(`link/${id}`, {
      by,
      from: end(from),
      to: end(to),
      ...(note && { note }),
    });
  }
  showFlow({ id, ...entry }: Flow): void {
    this.review.set(`flow/${id}`, entry);
  }

  // Sections come, change and go.

  section(id: string): Section {
    const section = this.sections.get(id);
    if (!section) throw new Refused("missing", `There is no section ${id}`);
    return section;
  }
  /** The section that shows a line, the smallest one if there are several. */
  at(file: string, line: number, near?: string): Section | undefined {
    const all = [...this.sections.values()].filter((section) => {
      if (section.file !== file || section.lost) return false;
      const [from, to] = this.span(section);
      return line >= from && line <= to;
    });
    return (
      all.find(({ id }) => id === near) ??
      all.sort((a, b) => a.count - b.count)[0]
    );
  }
  open(
    doc: Doc,
    { from, to, name, kind }: Extent,
    place: { column: number; row: number },
    more: Pick<Section, "by"> & Partial<Pick<Section, "alone" | "passing">>,
  ): Section {
    const section: Section = {
      id: this.review.id(),
      ...{ file: doc.file, name, kind },
      ...{ start: 0, end: 0, first: "", count: 0 },
      ...{ passing: false, alone: false, lost: false, calls: [] },
      ...more,
      ...place,
    };
    this.set(doc, section, from, to);
    section.row = this.free(place.column, place.row, section.count);
    this.sections.set(section.id, section);
    this.settle();
    this.review.show(doc);
    return section;
  }
  /** Show more or less of the text, or another part of it. */
  resize(doc: Doc, section: Section, { from, to, name, kind }: Extent): void {
    Object.assign(section, { name, kind, calls: [] });
    this.set(doc, section, from, to);
    this.settle();
    this.show(section);
  }
  shut(section: Section): void {
    const { id } = section;
    this.sections.delete(id);
    this.review.set(`section/${id}`, null);
    this.review.set(`calls/${id}`, null);
    for (const link of [...this.links.values()])
      if (link.from.section === id || link.to.section === id) this.unlink(link);
    for (const flow of [...this.flows.values()]) {
      const left = flow.sections.filter(({ section }) => section !== id);
      if (left.length === flow.sections.length) continue;
      flow.sections = left;
      if (left.length) this.showFlow(flow);
      else this.end(flow);
    }
    this.settle();
  }
  /** Take a flow back. It answers with the sections that were only here for
   * it, which can go as well. */
  end(flow: Flow): Section[] {
    this.flows.delete(flow.id);
    this.review.set(`flow/${flow.id}`, null);
    const others = [...this.flows.values()].flatMap((other) => other.sections);
    return flow.sections.flatMap(({ section: id }) => {
      const section = this.sections.get(id);
      const wanted =
        section?.alone || others.some(({ section }) => section === id);
      return section && !wanted ? [section] : [];
    });
  }
  link(link: Omit<Link, "id">): Link {
    const { from, to, by } = link;
    const known = [...this.links.values()].find(
      (other) =>
        other.from.section === from.section &&
        other.to.section === to.section &&
        other.from.offset === from.offset &&
        other.by.kind === by.kind,
    );
    if (known) return known;
    const made = { id: this.review.id(), ...link };
    this.links.set(made.id, made);
    this.showLink(made);
    return made;
  }
  unlink(link: Link): void {
    this.links.delete(link.id);
    this.review.set(`link/${link.id}`, null);
  }
  /** Say which section each call leads to, now that some came or went. */
  settle(): void {
    for (const section of this.sections.values()) {
      let changed = false;
      section.calls = section.calls.map((call) => {
        const to = this.at(call.file, call.line)?.id;
        // Lines move before the language service knows of it.
        const next =
          to ?? (this.sections.has(call.section ?? "") && call.section);
        if (next === call.section || (!next && !call.section)) return call;
        changed = true;
        const { section: _, ...rest } = call;
        return next ? { ...rest, section: next } : rest;
      });
      if (changed) this.show(section);
    }
  }

  // Places.

  /** The free row of a column that is nearest to the wished one. */
  free(column: number, wished: number, count: number): number {
    const need = size({ count });
    const taken = [...this.sections.values()]
      .filter((section) => section.column === column)
      .map((section) => [section.row, section.row + size(section)] as const);
    const fits = (row: number) =>
      taken.every(([from, to]) => row >= to || row + need <= from);
    return [wished, ...taken.flatMap(([from, to]) => [to, from - need])]
      .filter(fits)
      .sort((a, b) => Math.abs(a - wished) - Math.abs(b - wished) || b - a)[0];
  }
  /**
   * Places for sections that come together. What leads to another one stands on
   * its left, beside the line that does. Those that nothing leads to follow
   * each other down, and then in the next column.
   */
  arrange(
    parts: readonly { key: string; from: number; count: number }[],
    /** `above` says how many lines the other one has over the one it leads to. */
    links: readonly {
      from: string;
      to: string;
      line: number;
      above?: number;
    }[],
  ): Map<string, { column: number; row: number }> {
    const places = new Map<string, { column: number; row: number }>();
    const own = new Map(parts.map((part) => [part.key, part]));
    const inner = links.filter(({ from, to }) => own.has(from) && own.has(to));
    const rank = ranks(
      parts.map(({ key }) => key),
      inner.map(({ from, to }) => [from, to] as const),
    );
    const joined = new Set(inner.flatMap(({ from, to }) => [from, to]));
    const begin = this.below;
    const taken = new Map<number, [number, number][]>();
    const put = (
      key: string,
      column: number,
      wished: number,
      count: number,
    ) => {
      const rows = taken.get(column) ?? [];
      taken.set(column, rows);
      const need = size({ count });
      const fits = (row: number) =>
        row >= begin && rows.every(([a, b]) => row >= b || row + need <= a);
      const row = [
        Math.max(begin, wished),
        ...rows.flatMap(([a, b]) => [b, a - need]),
      ]
        .filter(fits)
        .sort((a, b) => Math.abs(a - wished) - Math.abs(b - wished))[0];
      rows.push([row, row + need]);
      places.set(key, { column, row });
    };
    const reading = new Map(parts.map(({ key }, index) => [key, index]));
    const at = (map: Map<string, number>, key: string) => map.get(key) ?? 0;
    for (const { key, count } of parts
      .filter(({ key }) => joined.has(key))
      .sort(
        (a, b) =>
          at(rank, a.key) - at(rank, b.key) ||
          at(reading, a.key) - at(reading, b.key),
      )) {
      let wished = begin;
      for (const link of inner) {
        const place = places.get(link.from);
        const source = own.get(link.from);
        if (link.to !== key || !place || !source) continue;
        wished =
          place.row + down(link.line - source.from) - down(link.above ?? 0);
        break;
      }
      put(key, at(rank, key), wished, count);
    }
    const ends = [...taken.values()].flat().map(([, end]) => end);
    let top = ends.length ? Math.max(...ends) : begin;
    let column = 0,
      row = top,
      deepest = top;
    for (const { key, count } of parts) {
      if (joined.has(key)) continue;
      const need = size({ count });
      if (row > top && row + need > top + tall + around) {
        column++;
        if (column === across) {
          column = 0;
          top = deepest;
        }
        row = top;
      }
      places.set(key, { column, row });
      row += need;
      deepest = Math.max(deepest, row);
    }
    return places;
  }
  /** The first row below everything. */
  get below(): number {
    const ends = [...this.sections.values()].map((s) => s.row + size(s));
    return ends.length ? Math.max(...ends) : 0;
  }
  /**
   * Beside a line of a section, so that an arrow between that line and one of
   * the new section is straight. That one has `above` lines over it.
   */
  beside(section: Section, line: number, by: 1 | -1, above = 0) {
    const [from] = this.span(section);
    const row = section.row + down(line - from) - down(above);
    return { column: section.column + by, row };
  }
  /** The line that says what a section is, below its comments. */
  opening(section: Section): number {
    const [from, to] = this.span(section);
    const lines = this.review.docs.get(section.file)?.lines;
    let line = from;
    while (lines && line < to && introduces.test(lines.line(line))) line++;
    return line;
  }

  save(): ObjectValue {
    return {
      sections: [...this.sections.values()].map((s) => ({ ...s, calls: [] })),
      links: [...this.links.values()],
      flows: [...this.flows.values()],
    } as unknown as ObjectValue;
  }
  restore(saved: ObjectValue): void {
    const { sections, links, flows } = saved as unknown as {
      sections: Section[];
      links: Link[];
      flows: Flow[];
    };
    for (const section of sections) this.sections.set(section.id, section);
    for (const link of links) this.links.set(link.id, link);
    for (const flow of flows) this.flows.set(flow.id, flow);
  }
}

/**
 * How far along a flow each of these is: one further than the furthest that
 * leads to it. A way that comes back to where it began does not count.
 */
export function ranks(
  ids: readonly string[],
  links: readonly (readonly [string, string])[],
): Map<string, number> {
  const next = new Map(ids.map((id) => [id, new Set<string>()]));
  for (const [from, to] of links)
    if (from !== to && next.has(to)) next.get(from)?.add(to);
  const ranks = new Map<string, number>();
  const above = new Set<string>();
  const before = new Map(ids.map((id) => [id, [] as string[]]));
  const seen = new Set<string>();
  const order: string[] = [];
  const walk = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    above.add(id);
    for (const to of next.get(id) ?? [])
      if (!above.has(to)) {
        before.get(to)?.push(id);
        walk(to);
      }
    above.delete(id);
    order.unshift(id);
  };
  const led = new Set([...next.values()].flatMap((all) => [...all]));
  // Whatever nothing leads to is a beginning.
  for (const id of [...ids.filter((id) => !led.has(id)), ...ids]) walk(id);
  for (const id of order)
    ranks.set(
      id,
      Math.max(
        0,
        ...(before.get(id) ?? []).map((b) => (ranks.get(b) ?? 0) + 1),
      ),
    );
  return ranks;
}

const whole = (doc: Doc): Extent => ({
  from: 1,
  to: doc.lines.count,
  name: doc.file.slice(doc.file.lastIndexOf("/") + 1),
  kind: "file",
});
/** Symbols that are a section of their own, however few lines they have. */
export const units =
  /^(?:class|method|constructor|enum|interface|type|function|module|namespace)$/;
/** What is in these can stand alone. */
const holds = /^(?:class|lines|module|namespace)$/;
/** Without a language service only the first line says what a block is. */
function kindOf(line: string): string {
  if (/\b(?:class|impl|mod|module|namespace|struct|trait)\b/.test(line))
    return "class";
  return /\b(?:def|fn|func|function|sub)\b/.test(line) ? "function" : "lines";
}
/** Comments and decorators right above a symbol belong to it. */
const introduces = /^\s*(?:\/\/|\/\*|\*|@|#(?!\s*(?:include|if|end))|--\s)/;

export function introduced(lines: Lines, from: number): number {
  let line = from;
  while (line > 1 && introduces.test(lines.line(line - 1))) line--;
  return line;
}
/**
 * The piece of code around a line that makes sense alone: a function rather
 * than one of its lines, and a method rather than its long class. `wider` asks
 * for what is around those lines.
 */
export function extent(
  doc: Doc,
  line: number,
  symbols: readonly Declared[],
  wider?: { from: number; to: number },
): Extent {
  const { lines } = doc;
  const all = whole(doc);
  if (!wider && lines.count <= comfortable) return all;
  const found: (Extent & { own?: Declared })[] = symbols
    .filter(({ range, kind }) => {
      const { start, end } = range;
      return units.test(kind) || end.line > start.line || kind !== "property";
    })
    .map((own) => ({
      from: introduced(lines, own.range.start.line),
      to: own.range.end.line,
      name: own.name,
      kind: own.kind,
      own,
    }));
  const answer = ({ from, to, name, kind, own }: (typeof found)[number]) => ({
    ...{ from, to, kind },
    name: own ? titled(own, symbols) : name,
  });
  // Without a language service the indentation says what belongs together.
  if (!found.length)
    for (const { from, to } of blocksOf(doc).values()) {
      const line = lines.line(from);
      const start = introduced(lines, from);
      found.push({ from: start, to, name: titleOf(line), kind: kindOf(line) });
    }
  const chain = found
    .filter(({ from, to }) => from <= line && to >= line)
    .sort((a, b) => b.to - b.from - (a.to - a.from));
  if (wider) {
    const more = chain
      .filter(({ from, to }) => to - from > wider.to - wider.from)
      .at(-1);
    return more ? answer(more) : all;
  }
  let best: (typeof found)[number] | undefined;
  for (const next of chain) {
    if (best && !units.test(next.kind) && !holds.test(best.kind)) break;
    best = next;
    if (next.to - next.from < comfortable) break;
  }
  if (best) return answer(best);
  // Lines between two symbols, such as the imports.
  let [from, to] = [line, line];
  const free = (at: number) =>
    at >= 1 &&
    at <= lines.count &&
    !!lines.line(at).trim() &&
    !found.some((other) => other.from <= at && other.to >= at);
  while (free(from - 1)) from--;
  while (free(to + 1)) to++;
  return { from, to, name: titleAt(doc, from, to), kind: "lines" };
}
export function blocksOf(doc: Doc): Map<number, Block> {
  const language = languageOf(doc.file);
  let state: string | undefined;
  return blocks(doc.lines, language, (line) => {
    const coloured = colour(language, doc.lines.line(line), state);
    state = coloured.state;
    return coloured;
  });
}
const titleOf = (line: string) =>
  line
    .trim()
    .replace(/\s*[({[:=]+$/, "")
    .slice(0, 60);
/** The first of these lines that says something. */
function titleAt({ lines }: Doc, from: number, to: number): string {
  for (let at = from; at <= to; at++) {
    const title = titleOf(lines.line(at));
    if (title) return title;
  }
  return `Line ${from}`;
}
/** A method says whose it is, because many classes have one called `open`. */
export function titled(own: Declared, symbols: readonly Declared[]): string {
  const name = own.name.replace(/ callback$/, "");
  const { start, end } = own.range;
  const around = symbols
    .filter(
      ({ depth, kind, range }) =>
        depth < own.depth &&
        /^(?:class|enum|interface|module|namespace)$/.test(kind) &&
        range.start.line <= start.line &&
        range.end.line >= end.line,
    )
    .at(-1);
  return around ? `${around.name}.${name}` : name;
}
/** Some lines that somebody has chosen, with the name of what they are in. */
export function chosen(
  doc: Doc,
  from: number,
  to: number,
  symbols: readonly Declared[],
): Extent {
  const last = Math.min(to, doc.lines.count);
  if (from === 1 && last === doc.lines.count) return whole(doc);
  const own = symbols
    .filter(({ range }) => range.start.line <= last && range.end.line >= from)
    .sort((a, b) => {
      // The one that has as many of these lines in common, and few others.
      const off = ({ range: { start, end } }: Declared) =>
        Math.abs(start.line - from) + Math.abs(end.line - last);
      return off(a) - off(b);
    })[0];
  const same =
    own &&
    introduced(doc.lines, own.range.start.line) <= from &&
    own.range.start.line >= from &&
    own.range.end.line === last;
  return {
    from,
    to: last,
    name: own ? titled(own, symbols) : titleAt(doc, from, last),
    kind: same ? own.kind : "lines",
  };
}
export { whole };
