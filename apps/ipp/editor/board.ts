import type { ObjectValue } from "@aos";
import type {
  By,
  CallsEntry,
  FlowEntry,
  LinkEntry,
  SectionEntry,
} from "@aos/code-editor";
import { type Panel, type Path, route, type Way } from "./arrows";
import type { Shown } from "./code";
import { type Diff, type Editor, found, lineRange, nameOf } from "./model";
import { type Ink, Page } from "./page";
import {
  type About,
  type Drawn,
  lead,
  linesOf,
  named,
  partOf,
  type Size,
  type Spot,
  cardPage,
  sectionPage,
  sizeOf,
  type View,
} from "./section";

const gap = 1;
/** Fewer cells than this make too many lines go on in the next row, and more
 * than that is only air. Two columns can be narrower, because an arrow needs
 * both of its ends. */
const narrow = 9,
  pair = 7.5,
  wide = 11;
/**
 * From one column to the next. Every column has the same room, so none moves
 * when another gets a wider section. A panel is at most a gap narrower.
 */
export function pitchOf(width: number): number {
  const two = width + gap >= 2 * pair ? 2 : 1;
  const columns = Math.max(two, Math.floor((width + gap) / narrow));
  return Math.min(wide, (width + gap) / columns);
}
/** Between two panels in a column. */
const below = 0.5;
/** The least that is worth showing of a panel that is partly out of view. */
const least = 1.1;

export type Link = {
  id: string;
  path: Path;
  dotted: boolean;
  lit: boolean;
  by: string;
};
type Place = Size & { view: View; x: number; y: number; full: number };
/** Where the sections show. */
export type Region = {
  width: number;
  height: number;
  large: boolean;
  /** One section at a time. */
  alone: boolean;
};

/**
 * What one screen does with the sections of the session: how far the group has
 * moved, what is scrolled, and which of them show as a comparison.
 */
export class Board {
  /** The section whose name the pointer is on. */
  near: string | undefined;
  /** How far the group is moved: whole columns, and cells down. */
  column = 0;
  down = 0;
  readonly drawn = new Map<string, Drawn>();
  /** What the user chose to compare in a section, or that they want the text. */
  private readonly compared = new Map<string, Diff["of"] | "text">();
  private readonly scrolled = new Map<string, { top: number; slide: number }>();
  private readonly diffs = new Map<string, Diff>();
  private readonly parts = new Map<string, { key: unknown[]; diff: Diff }>();
  private followed: string | undefined;
  /** The section that was brought into view last, and how large it was. */
  private brought = "";
  private led: string | undefined;
  private drag:
    | { x: number; y: number; column: number; down: number }
    | undefined;
  private pitch = narrow;
  /** The overview shows, for as long as the user is in one of these. */
  private over: Set<string | undefined> | undefined;
  private range = { position: 0, max: 0, step: 16.5 };

  constructor(private readonly editor: Editor) {}

  /** The overview shows in place of the code. */
  get above(): boolean {
    return !!this.over;
  }
  get sections(): [string, SectionEntry][] {
    return this.editor.all<SectionEntry>("section/");
  }
  private entry(id: string | undefined): SectionEntry | undefined {
    return this.editor.entries.get(`section/${id}`) as SectionEntry | undefined;
  }
  /** The flow that the user follows: the one they chose, or where they are. */
  get flow(): string | undefined {
    const flows = this.editor.all<FlowEntry>("flow/");
    const { section } = this.editor;
    const has = ([, flow]: [string, FlowEntry]) =>
      flow.sections.some((s) => s.section === section);
    const chosen = flows.find(([id]) => id === this.followed);
    return ((chosen && (!section || has(chosen)) ? chosen : flows.find(has)) ??
      chosen ??
      flows[0])?.[0];
  }
  private flowEntry(id = this.flow): FlowEntry | undefined {
    return this.editor.entries.get(`flow/${id}`) as FlowEntry | undefined;
  }
  /** Where the user writes. */
  get shown(): Shown | undefined {
    return this.drawn.get(this.editor.section ?? "")?.shown;
  }

  // Comparisons. Each section shows its part of that of its file.

  private diffOf(file: string, of: Diff["of"]): Diff | undefined {
    const { editor } = this;
    const name = `${file} ${JSON.stringify(of)}`;
    const old = this.diffs.get(name);
    if (
      typeof of === "object" &&
      !editor.entries.has(`proposal/${of.proposal}`)
    )
      return;
    if (of === "base" && !editor.change(file)) return;
    const settled = editor.buffers.get(file)?.settled ?? true;
    if (settled && old?.key !== editor.keyOf(file, of))
      void editor.later(`diff ${name}`, async () => {
        const difference = () =>
          editor.difference(file, of, this.diffs.get(name));
        this.diffs.set(name, await editor.spare(file, difference));
      });
    return old;
  }
  /** What a section compares, if it does. */
  private comparing(id: string, entry: SectionEntry): Diff["of"] | undefined {
    const said = this.compared.get(id);
    if (said) return said === "text" ? undefined : said;
    const flow = this.flowEntry();
    if (!flow?.of || !flow.sections.some(({ section }) => section === id))
      return;
    if (flow.of === "changes")
      return this.editor.change(entry.file) ? "base" : undefined;
    const { proposal } = flow.of;
    const known = this.editor.proposals.find(([p]) => p === proposal);
    return known?.[1].state === "open" ? { proposal } : undefined;
  }
  private viewOf(id: string, entry: SectionEntry, region: Region): View {
    const { editor } = this;
    const { file } = entry;
    const buffer = editor.need(file);
    const focus = id === editor.section;
    const changes = this.diffOf(file, "base");
    const of = this.comparing(id, entry);
    const all = of && this.diffOf(file, of);
    let diff: Diff | undefined;
    if (all && buffer) {
      const { from, to } = linesOf({ entry, focus }, buffer);
      const most = Math.floor((region.height * 60 - 40) / 16.5);
      const key = [all, from, to, most, buffer.lines];
      const old = this.parts.get(id);
      const same = old?.key.every((part, i) => part === key[i]);
      const part = same
        ? old
        : { key, diff: partOf(all, buffer, { from, to }, most) };
      if (part) {
        this.parts.set(id, part);
        // A section in which nothing differs shows its text.
        if (part.diff.rows.some(({ kind }) => /added|removed/.test(kind)))
          diff = part.diff;
      }
    }
    const flows = editor.all<FlowEntry>("flow/");
    const mine = this.flow;
    const said = flows
      .sort(([a], [b]) => Number(b === mine) - Number(a === mine))
      .flatMap(([, { by, sections }]) =>
        sections
          .filter(({ section, note }) => section === id && note)
          .map(({ note }) => ({ by, text: note as string })),
      )[0];
    return {
      ...{ id, entry, buffer, diff, changes, focus },
      calls: this.callsOf(id),
      notes: this.links
        .filter(([, link]) => link.from.section === id && link.note)
        .map(([, { from, by, note }]) => ({
          line: from.line,
          by: by as By,
          text: `${nameOf(by as By)}: ${note}`,
        })),
      ...(said && { why: said }),
      near: this.near === id,
      widest: region.alone
        ? region.width
        : Math.min(this.pitch - gap, region.width),
      highest: region.height,
      large: region.large,
    };
  }
  /** What a section calls, in the text as it is on this screen. */
  private callsOf(id: string): CallsEntry["calls"] {
    const { entries, buffers } = this.editor;
    const known = entries.get(`calls/${id}`) as CallsEntry | undefined;
    const buffer = buffers.get(this.entry(id)?.file ?? "");
    if (!known || !buffer || buffer.settled) return known?.calls ?? [];
    return known.calls.map((call) => {
      const { line, column, end } = call;
      const at = buffer.here({
        start: { line, column },
        end: { line, column: end },
      });
      const start = buffer.lines.point(at.start);
      const wide = Math.max(0, at.end - at.start);
      return { ...call, ...start, end: start.column + wide };
    });
  }
  private get links(): [string, LinkEntry][] {
    return this.editor.all<LinkEntry>("link/");
  }
  /** The open sections that lead to this one, with a call or an arrow. */
  before(id: string): string[] {
    return this.sections
      .map(([from]) => from)
      .filter(
        (from) =>
          from !== id &&
          (this.callsOf(from).some(({ to }) => to.section === id) ||
            this.links.some(
              ([, link]) =>
                link.from.section === from && link.to.section === id,
            )),
      );
  }
  /** What a section leads to, each once, in the order of its lines. */
  after(id: string): {
    name: string;
    file: string;
    line: number;
    section?: string;
    action: string;
  }[] {
    const found = new Map<string, ReturnType<Board["after"]>[number]>();
    for (const { name, to } of this.callsOf(id)) {
      const { file, line, section } = to;
      const key = section ?? `${file}:${line}`;
      if (section !== id && !found.has(key))
        found.set(key, {
          ...{ name, file, line, section },
          action: `call:${id}:${line}:${file}`,
        });
    }
    for (const [, { from, to }] of this.links) {
      const { section, line } = to;
      const entry = this.entry(section);
      if (from.section === id && entry && !found.has(section))
        found.set(section, {
          ...{ name: entry.name, file: entry.file, line, section },
          action: `enter:${section}`,
        });
    }
    return [...found.values()];
  }

  /**
   * Where every section stands. Its column and its row are its own for good. It
   * only moves down from there as far as those above it need the room.
   */
  private places(region: Region): Place[] {
    const line = (region.large ? 25 : 16.5) / 60;
    const ends = new Map<number, number>();
    return this.sections
      .filter(([id]) => !region.alone || id === this.editor.section)
      .sort(([, a], [, b]) => a.column - b.column || a.row - b.row)
      .map(([id, entry]) => {
        const view = this.viewOf(id, entry, region);
        const size = sizeOf(view);
        if (region.alone)
          return { ...size, view, x: 0, y: 0, full: size.height };
        const { column, row } = entry;
        const y = Math.max(row * line, ends.get(column) ?? -Infinity);
        ends.set(column, y + size.height + below);
        return { ...size, view, x: column * this.pitch, y, full: size.height };
      });
  }
  /** When the user comes to a section: the lines of others that lead there. */
  private leading(mine: Place | undefined): Map<string, number> {
    const lines = new Map<string, number>();
    const id = mine?.view.id;
    if (this.led === id) return lines;
    this.led = id;
    for (const [from] of this.sections) {
      const call = this.callsOf(from).find(({ to }) => id && to.section === id);
      if (call && from !== id) lines.set(from, call.line);
    }
    return lines;
  }
  /** Whether something that a section leads to stands further along. */
  private ahead({ view }: Place): boolean {
    const { id, entry, calls } = view;
    const targets = [
      ...calls.map(({ to }) => to.section),
      ...this.links
        .filter(([, { from }]) => from.section === id)
        .map(([, { to }]) => to.section),
    ];
    return targets.some(
      (to) => (this.entry(to)?.column ?? -Infinity) > entry.column,
    );
  }
  /**
   * Move the group as little as it takes to have all of a section in view, and
   * the column that it leads to.
   */
  private bring(place: Place, region: Region): void {
    const { x, y, width, height } = place;
    const { column } = place.view.entry;
    const columns = Math.floor((region.width + gap) / this.pitch + 0.01);
    if (columns > 1 && column > this.column + columns - 2 && this.ahead(place))
      this.column = column - columns + 2;
    const left = this.column * this.pitch;
    if (x < left) this.column = Math.round(x / this.pitch);
    else if (x + width > left + region.width + 0.01)
      this.column = Math.ceil((x + width - region.width) / this.pitch - 0.001);
    if (y < this.down) this.down = y;
    else if (y + height > this.down + region.height)
      this.down = y + height - region.height;
  }

  /** The panels that are in view, and the arrows between them. */
  draw(
    ink: Ink,
    region: Region,
  ): {
    panes: {
      id: string;
      at: { x: number; y: number };
      drawn: Pick<Drawn, "page">;
      cells: number;
      height: number;
    }[];
    links: Link[];
    shift: { x: number; y: number };
    /** In an overview: what is on it, as it stands in the region. */
    cards?: Page;
  } {
    const { editor, drawn } = this;
    drawn.clear();
    if (this.over && !this.over.has(editor.section)) this.over = undefined;
    if (this.over && !region.alone) return this.overview(ink, region);
    this.pitch = pitchOf(region.width);
    const places = this.places(region);
    const known = new Set(places.map(({ view }) => view.id));
    for (const map of [this.compared, this.scrolled, this.parts])
      for (const id of map.keys()) if (!this.entry(id)) map.delete(id);
    const mine = places.find(({ view }) => view.focus);
    if (mine && !region.alone) {
      const now = [
        mine.view.id,
        mine.x,
        mine.y,
        mine.width,
        mine.height,
      ].join();
      if (now !== this.brought || editor.covered) this.bring(mine, region);
      this.brought = now;
    }
    this.limit(places, region);
    const left = this.column * this.pitch;
    const panels: Panel[] = [];
    const lead = this.leading(mine);
    const panes = places.flatMap((place) => {
      const { view, x, y, width, height, long } = place;
      const { id } = view;
      if (x < left - 0.01 || x + width > left + region.width + 0.01) return [];
      const top = Math.max(y, this.down);
      const end = Math.min(y + height, this.down + region.height);
      if (end - top < Math.min(least, height) - 0.01) return [];
      const scrolled = this.scrolled.get(id) ?? {
        top: view.entry.from,
        slide: 0,
      };
      this.scrolled.set(id, scrolled);
      const cut = { width, height: end - top, long, above: top - y };
      const draw = () =>
        sectionPage(editor, ink, view, cut, scrolled, this.range);
      let one = draw();
      const line = lead.get(id);
      const { rows, view: port } = one.shown;
      if (long && port && line && !rows.some((row) => row.line === line)) {
        // What leads to where the user is comes into view with it.
        const { folds } = port;
        const at = folds.index(line) - Math.floor(rows.length / 2);
        scrolled.top = folds.line(Math.max(folds.index(folds.from), at));
        scrolled.slide = 0;
        one = draw();
      }
      drawn.set(id, one);
      const { column } = view.entry;
      panels.push({ id, column, x, y: top, width, height: end - top });
      return [
        {
          id: `section-${id}`,
          at: { x, y: top },
          drawn: one,
          cells: width,
          height: end - top,
        },
      ];
    });
    editor.seeing = new Set(panels.map(({ id }) => this.entry(id)?.file ?? ""));
    const shift = { x: -left, y: -this.down };
    if (region.alone) return { panes, links: [], shift };
    return { panes, links: this.arrows(panels, known), shift };
  }
  /**
   * All sections as cards, small enough to see where a flow goes. They keep
   * their columns and their order, and stand beside what leads to them.
   */
  private overview(ink: Ink, region: Region): ReturnType<Board["draw"]> {
    const { sections } = this;
    const columns = sections.map(([, { column }]) => column);
    const first = Math.min(...columns);
    const count = Math.max(...columns) - first + 1;
    const between = 0.8;
    // Columns come closer until a card is too narrow for its words.
    const room = (region.width + between) / count;
    this.pitch = Math.max(3.8, Math.min(6, room));
    const cells = this.pitch - between;
    const ends = new Map<number, number>();
    const tops = new Map<string, number>();
    const leads = (id: string) => [
      ...sections.flatMap(([from]) => {
        const to = this.callsOf(from).map(({ to }) => to.section);
        return to.includes(id) ? [from] : [];
      }),
      ...this.links
        .filter(([, { to }]) => to.section === id)
        .map(([, { from }]) => from.section),
    ];
    const places = sections
      .sort(([, a], [, b]) => a.column - b.column || a.row - b.row)
      .map(([id, entry]) => {
        const view = this.viewOf(id, entry, region);
        const page = cardPage(ink, view, cells);
        const height = page.rows;
        const { column } = entry;
        const beside = leads(id).flatMap((from) => tops.get(from) ?? []);
        const end = ends.get(column) ?? 0;
        const near = beside.length ? Math.min(...beside) : 0;
        // With many of them that could be far down, where nobody would look.
        const y = near < end + region.height / 2 ? Math.max(end, near) : end;
        tops.set(id, y);
        ends.set(column, y + height + 0.35);
        const x = column * this.pitch;
        const size = { width: cells, height, long: false, full: height };
        return { ...size, view, x, y, page };
      });
    const mine = places.find(({ view }) => view.focus);
    const now = `over ${mine?.view.id}`;
    if (mine && now !== this.brought) this.bring(mine, region);
    this.brought = now;
    this.limit(places, region);
    const visible = Math.floor((region.width + between) / this.pitch + 0.01);
    this.column = Math.max(
      first,
      Math.min(first + count - visible, this.column),
    );
    const left = this.column * this.pitch;
    const seen = places.filter(
      ({ x, y, width, height }) =>
        x > left - 0.01 &&
        x + width < left + region.width + 0.01 &&
        y > this.down - 0.01 &&
        y + height < this.down + region.height + 0.01,
    );
    const panels = seen.map(({ view, x, y, width, height }) => ({
      ...{ id: view.id, column: view.entry.column },
      ...{ x, y, width, height },
    }));
    // One sheet for all of them, because each pane takes a while to make. It
    // reaches as far as the group does, and only moves with that.
    const top = Math.min(...places.map(({ y }) => y));
    const bottom = Math.max(...places.map(({ y, height }) => y + height));
    const all = { width: count * this.pitch - between, height: bottom - top };
    const at = { x: first * this.pitch, y: top };
    const sheet = new Page(ink, all.width, all.height, false, true);
    // What the pointer meets is no larger than the place for the group.
    const cards = new Page(ink, region.width, region.height, false, true);
    for (const { view, page, x, y } of seen) {
      sheet.put(view.id, page, x - at.x, y - at.y);
      cards.put(view.id, page, x - left, y - this.down);
    }
    return {
      panes: [
        {
          ...{ id: "overview", at, drawn: { page: sheet } },
          ...{ cells: all.width, height: all.height },
        },
      ],
      links: this.arrows(
        panels,
        new Set(places.map(({ view }) => view.id)),
        true,
      ),
      shift: { x: -left, y: -this.down },
      cards,
    };
  }
  private limit(places: Place[], region: Region): void {
    if (!places.length || region.alone) {
      this.column = this.down = 0;
      return;
    }
    const columns = places.map(({ view }) => view.entry.column);
    this.column = Math.max(
      Math.min(...columns),
      Math.min(Math.max(...columns), this.column),
    );
    const first = Math.min(...places.map(({ y }) => y));
    const last = Math.max(...places.map(({ y, height }) => y + height));
    const most = Math.max(first, last - region.height);
    this.down = Math.max(first, Math.min(most, this.down));
    const step = 16.5;
    this.range = {
      position: ((this.down - first) * 60) / step,
      max: ((most - first) * 60) / step,
      step,
    };
  }
  /**
   * The line that defines something in a section, or else what all of it is
   * about. The service says which line that is, but not while the text goes on.
   */
  private defines(id: string, name?: string, near?: number): About | undefined {
    const entry = this.entry(id);
    const buffer = entry && this.editor.buffers.get(entry.file);
    if (!entry || !buffer) return;
    const { from, to, kind } = entry;
    if (name === undefined && /^(?:file|lines)$/.test(kind)) return;
    const own = name ?? entry.name.split(".").at(-1) ?? "";
    const found = named(buffer, own, { from, to, near });
    return found ?? (near === undefined ? undefined : { line: near });
  }
  /** Arrows between the panels. On `cards` there is no code to begin at. */
  private arrows(panels: Panel[], known: Set<string>, cards = false): Link[] {
    const { editor, drawn } = this;
    /** `spots` are the words that it is about, on the page of their section. */
    type Known = Way &
      Omit<Link, "path"> & { spots: { at: "from" | "to"; spot: Spot }[] };
    const ways = new Map<string, Known>();
    const from = new Map(panels.map((panel) => [panel.id, panel]));
    const near = [editor.section, this.near];
    const add = (
      id: string,
      a: string,
      b: string,
      by: string,
      begins: About,
      ends: About | undefined,
    ) => {
      const panel = from.get(a);
      const start = drawn.get(a)?.spot(begins);
      if (!panel || !(start || cards) || !known.has(b)) return;
      const y = panel.y + (start?.y ?? 0.27);
      const first = start ? [{ at: "from" as const, spot: start }] : [];
      const stop = ends && drawn.get(b)?.spot(ends);
      const target = from.get(b);
      const end = target && stop?.words && target.y + stop.y;
      // The same call once more in a row has the same arrow. A line says nothing
      // in the name, so that an arrow stays the same one while lines move.
      let name = id;
      for (let n = 1; ways.has(name); n++) {
        const old = ways.get(name);
        if (old?.y === y && old.end === end) return old.spots.push(...first);
        name = `${id}.${n}`;
      }
      ways.set(name, {
        ...{ id: name, from: a, to: b, y },
        ...(end !== undefined && { end }),
        ...{ by, dotted: by !== "language" },
        lit: near.includes(a) || near.includes(b),
        spots: [...first, ...(stop ? [{ at: "to" as const, spot: stop }] : [])],
      });
    };
    for (const { id } of panels) {
      const buffer = editor.buffers.get(this.entry(id)?.file ?? "");
      for (const { line, column, end, name, to } of this.callsOf(id)) {
        if (!to.section) continue;
        // Of `store.put` only the last word is what is called.
        const words = buffer?.lines.line(line).slice(column - 1, end - 1);
        const start = words?.endsWith(name) ? end - name.length : column;
        add(
          `${id}-${to.section}`,
          id,
          to.section,
          "language",
          { line, at: [start - 1, end - 1] },
          this.defines(to.section, name, to.line),
        );
      }
    }
    for (const [id, { by, from: a, to: b }] of this.links) {
      const { line, section } = a;
      const entry = this.entry(section);
      const buffer = entry && editor.buffers.get(entry.file);
      const name = this.entry(b.section)?.name.split(".").at(-1);
      // The service says what is used there. An agent speaks of the line, or of
      // all of the section if it begins there.
      const about =
        by.kind === "language"
          ? buffer && name && named(buffer, name, { from: line, to: line })
          : line === entry?.from && this.defines(section);
      const ends = this.defines(b.section);
      add(id, section, b.section, by.kind, about || { line }, ends);
    }
    const paths = route(
      panels,
      [...ways.values()],
      (column) => column * this.pitch,
    );
    const links = [...paths]
      .map(([id, path]) => ({ ...(ways.get(id) as Known), path }))
      .sort((a, b) => Number(b.lit) - Number(a.lit));
    // Uses of one thing come in together, and what the user is at comes first.
    const led = new Set<string>();
    for (const { path, spots, lit, dotted, ...way } of links)
      for (const { at, spot } of spots) {
        const panel = from.get(way[at]) as Panel;
        const [x] = path[at === "from" ? 0 : path.length - 1];
        const right = x > panel.x + panel.width / 2;
        const key = JSON.stringify([way[at], spot, right]);
        const page = drawn.get(way[at])?.page;
        if (!page || led.has(key)) continue;
        led.add(key);
        lead(page, spot, { right, lit, dotted });
      }
    return links.map(({ id, path, dotted, lit, by }) => ({
      ...{ id, path, dotted, lit, by },
    }));
  }

  // What the user does.

  /** The place between the panels, which moves the group. */
  ground(region: Region): ObjectValue {
    const at = {
      x: 0,
      y: 0,
      width: region.width * 60,
      height: region.height * 60,
    };
    const { range } = this;
    return {
      action: "board",
      ...at,
      select: "board",
      ...(range.max > 0 && { scroll: { id: "board", ...range } }),
    };
  }
  scroll({ id, position, delta }: ObjectValue): boolean {
    const name = String(id);
    const by = Number(delta ?? 0);
    const section = name.startsWith("section:") ? name.slice(8) : undefined;
    if (!section && name !== "board") return false;
    const one = section && this.drawn.get(section);
    const control = one
      ? one.page.controls.find((c) => c.select === name)
      : undefined;
    const own =
      (control?.scroll as ObjectValue | undefined)?.max !== this.range.max;
    if (one && own) {
      const { view, diff } = one.shown;
      const kept = this.scrolled.get(section);
      if (view && !diff && kept) {
        const { folds } = view;
        const now =
          folds.index(kept.top) - folds.index(folds.from) + kept.slide;
        const at = Number(position ?? now) + by;
        const top = Math.max(0, Math.min(folds.shown - 1, Math.round(at)));
        kept.top = folds.line(folds.index(folds.from) + top);
        kept.slide = Math.max(-0.5, Math.min(0.5, at - top));
      } else {
        const { scroll } = this.editor;
        scroll[name] = Number(position ?? scroll[name] ?? 0) + by;
      }
      return true;
    }
    const { step } = this.range;
    const now = this.range.position;
    this.down += ((Number(position ?? now) + by - now) * step) / 60;
    return true;
  }
  /** Drag the ground, and all that stands on it comes along. */
  pull({ phase, x, y }: ObjectValue): void {
    const at = { x: Number(x) / 60, y: Number(y) / 60 };
    if (phase === "down")
      this.drag = { ...at, column: this.column, down: this.down };
    else if (phase === "move" && this.drag) {
      const { drag } = this;
      this.down = drag.down + drag.y - at.y;
      this.column = drag.column + Math.round((drag.x - at.x) / this.pitch);
    } else this.drag = undefined;
  }
  /** The pointer is on one of the controls of a section, or on none. */
  touch(action: unknown): boolean {
    const [verb, id] = String(action ?? "").split(":");
    const near =
      /^(?:enter|shut|pin|callers|differs|widen|door|call)$/.test(verb) &&
      this.entry(id)
        ? id
        : undefined;
    if (near === this.near) return false;
    this.near = near;
    return true;
  }
  /** Show the text of a section, to write in it. */
  write(id = this.editor.section): void {
    if (id) this.compared.set(id, "text");
  }
  /** Compare a section with something. */
  compare(id: string | undefined, of: Diff["of"]): void {
    if (id) this.compared.set(id, of);
  }

  /** A press on something of the surface. Nothing if it is not about that. */
  async act(verb: string, rest: string): Promise<ObjectValue | undefined> {
    const { editor } = this;
    const { section } = editor;
    const go = async (data: ObjectValue) => {
      const reply = await editor.act(data);
      if (reply?.user) await editor.land(reply);
      return !!reply;
    };
    const enter = async (id: string) => {
      // The place in the section that the user leaves is told first.
      if (editor.file) await editor.flush(editor.file);
      return go({ op: "enter", section: id });
    };
    switch (verb) {
      case "overview":
        this.over = this.over ? undefined : new Set([section]);
        this.brought = "";
        editor.page = "code";
        return {};
      case "enter":
        this.over = undefined;
        if (rest !== section) await enter(rest);
        editor.page = "code";
        return {};
      case "shut":
        await go({ op: "shut", section: rest });
        return {};
      case "clear":
        await go({ op: "clear", ...(rest && { flow: rest }) });
        return {};
      case "pin":
      case "widen":
        await editor.act({ op: verb, section: rest });
        return {};
      case "differs": {
        const entry = this.entry(rest);
        if (!entry) return {};
        const now = this.comparing(rest, entry);
        const shows =
          now && this.parts.get(rest) && this.compared.get(rest) !== "text";
        this.compared.set(rest, shows ? "text" : (now ?? "base"));
        return {};
      }
      case "callers":
        this.callers(rest);
        return {};
      case "fold": {
        // It can be in another section than the caret, and in another file.
        const [, id, line] = rest.split(":");
        const entry = this.entry(id);
        if (!entry) break;
        editor.need(entry.file)?.toggle(Number(line));
        return {};
      }
      case "flow":
        this.followed = rest;
        for (const { section } of this.flowEntry(rest)?.sections.slice(0, 1) ??
          [])
          if (
            !this.flowEntry(rest)?.sections.some(
              (s) => s.section === editor.section,
            )
          )
            await enter(section);
        return {};
      case "step": {
        const { sections = [] } = this.flowEntry() ?? {};
        const ids = sections.map((s) => s.section);
        for (const id of this.over ? ids : []) this.over?.add(id);
        const at = ids.indexOf(section ?? "");
        if (rest === "previous") {
          if (at > 0) await enter(ids[at - 1]);
          return {};
        }
        if (at >= 0) await editor.act({ op: "seen", section: ids[at] });
        const later = [...ids.slice(at + 1), ...ids.slice(0, Math.max(0, at))];
        const next = later.find((id) => !this.entry(id)?.seen);
        if (next) await enter(next);
        else if (at >= 0)
          editor.notice = { text: "You have read all of this flow." };
        return {};
      }
      case "layout": {
        // It can take a while. The state then leads there, as to what an agent
        // shows.
        await editor.act({ op: "layout", ...(rest && { proposal: rest }) });
        this.followed = undefined;
        editor.side = "review";
        if (!editor.room.docked) editor.page = "list";
        return {};
      }
      case "door":
      case "call": {
        // What a line calls, or the calls of one thing that a list has.
        const [id, line, ...file] = rest.split(":");
        const calls = (
          (editor.entries.get(`calls/${id}`) as CallsEntry | undefined)
            ?.calls ?? []
        ).filter((call) =>
          verb === "door"
            ? call.line === Number(line)
            : call.to.line === Number(line) && call.to.file === file.join(":"),
        );
        // Along its arrow, or else to what the line calls first.
        const along = calls.find(({ to }) => to.section)?.to.section;
        const [next] = calls;
        if (along) await enter(along);
        else if (next) {
          const { file, line: there } = next.to;
          const at = lineRange(there).start;
          await editor.open(file, { start: at, end: at }, false, {
            from: { section: id, line: next.line },
          });
        }
        editor.page = "code";
        return {};
      }
    }
    return undefined;
  }
  /** List what uses the symbol of a section. Each opens on the left of it. */
  private callers(id: string): void {
    const { editor } = this;
    const entry = this.entry(id);
    const buffer = entry && editor.need(entry.file);
    if (!entry || !buffer) return;
    const { from, to } = linesOf(
      { entry, focus: id === editor.section },
      buffer,
    );
    // `Queue.add` is called `add` where it stands.
    const name = entry.name.split(".").at(-1) ?? "";
    const place = named(buffer, name, { from, to });
    editor.search(
      `Uses of ${entry.name}`,
      async () => {
        if (!place) throw new Error(`${entry.name} has no name to look for`);
        const { file } = entry;
        const { list } = await editor.pages({
          op: "references",
          file,
          line: place.line,
          column: (place.at?.[0] ?? 0) + 1,
        });
        return list
          .map(found)
          .filter(
            ({ file, range }) =>
              file !== entry.file ||
              !range ||
              range.start.line < from ||
              range.start.line > to,
          );
      },
      false,
      { to: id },
    );
  }
  /** The first and the last place in the text that belong to the section. */
  within(): [number, number] | undefined {
    const { editor } = this;
    const { buffer, section } = editor;
    const entry = this.entry(section);
    if (!entry || !buffer || buffer.file !== entry.file) return;
    const { from, to } = linesOf({ entry, focus: false }, buffer);
    return [buffer.lines.start(from), buffer.lines.end(to)];
  }
}
