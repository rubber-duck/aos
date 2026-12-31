import {
  type By,
  type CallsEntry,
  Folds,
  type Row,
  type SectionEntry,
} from "@aos/code-editor";
import { element } from "@aos/semantic-vocabulary";
import type { Buffer } from "./buffer";
import { caption, comparison, type Shown, text } from "./code";
import type { Diff, Editor } from "./model";
import { folded, type Ink, Page } from "./page";
import { measure, type Viewport } from "./viewport";
import { hiddenIn, spread, Wrap } from "./wrap";

// One section: its code, and one line that says which code that is. All else
// shows only while the section has the user or the pointer.

export type Call = CallsEntry["calls"][number];
/** What a screen knows of a section besides its entry. */
export type View = {
  id: string;
  entry: SectionEntry;
  buffer: Buffer | undefined;
  /** Its comparison, if that shows in place of the text. */
  diff: Diff | undefined;
  /** What marks its changed lines. */
  changes: Diff | undefined;
  calls: readonly Call[];
  notes: readonly { line: number; by: By; text: string }[];
  /** Why it is here, as the flow says that the user follows. */
  why?: { by: By; text: string };
  /** The user is in it. */
  focus: boolean;
  /** The pointer is on its name. */
  near: boolean;
  /** What a panel can take at most, in cells. */
  widest: number;
  highest: number;
  large: boolean;
};
export type Size = {
  /** In cells. */
  width: number;
  height: number;
  /** It has more lines than there is room, so they scroll in it. */
  long: boolean;
};
const narrowest = 4.5;
/** What stays free below the code. */
const foot = 6;
/** The room for the way to what a line calls. */
const doorOf = (large: boolean) => (large ? 28 : 12);

/**
 * Where a section is in the text on this screen, which can be ahead of the
 * session by what the user has just typed.
 */
export function linesOf(
  { entry, focus }: Pick<View, "entry" | "focus">,
  buffer: Buffer,
): { from: number; to: number } {
  const { count } = buffer.lines;
  if (entry.kind === "file") return { from: 1, to: count };
  let { from, to } = entry;
  if (focus && !buffer.settled) {
    // The caret is where the letters came in.
    const { line } = buffer.lines.point(buffer.head);
    from = Math.min(from, line);
    to = Math.max(to, line);
  }
  return { from: Math.min(from, count), to: Math.max(1, Math.min(to, count)) };
}
function foldsOf(view: View, buffer: Buffer): Folds {
  const { from, to } = linesOf(view, buffer);
  return new Folds(buffer.lines.count, buffer.folds.blocks, from, to);
}
function whyLines({ why, large }: View, width: number): string[] {
  if (!why) return [];
  const small = large ? 18 : 10;
  return folded(why.text, Math.floor((60 * width - 20) / (small * 0.54)));
}
/** How many letters stand before the text of a comparison. */
function gutterOf({ rows }: Diff): number {
  const most = Math.max(
    1,
    ...rows.map((r) => Math.max(r.before ?? 0, r.after ?? 0)),
  );
  return Math.max(3, String(most).length) * 2 + 4;
}

const sizes = new WeakMap<object, Map<string, Size>>();
/** How large a panel has to be for all of its code. */
export function sizeOf(view: View): Size {
  const { entry, buffer, diff, large, widest, highest } = view;
  if (!buffer) {
    const count = entry.to - entry.from + 1;
    return {
      width: Math.min(widest, 6),
      height: Math.min(highest, (count * 16.5) / 60 + 1),
      long: false,
    };
  }
  // The same text has the same size, and this is asked for every picture.
  const about = diff?.rows ?? buffer.lines;
  const known = sizes.get(about) ?? new Map<string, Size>();
  sizes.set(about, known);
  const folds = foldsOf(view, buffer);
  const { from, to } = folds;
  const closed = folds.blocks.map((block) => block.from).join();
  const key = [from, to, closed, view.why?.text, widest, highest].join("/");
  const old = known.get(key);
  if (old) return old;
  const { letter, row, gutter, margin } = measure(
    { buffer, numbers: true },
    large,
  );
  const wide = (text: string) => spread(text).chars.length;
  let wanted = 0,
    left = gutter + margin.none + doorOf(large),
    rows: (columns: number) => number;
  if (diff) {
    const chars = diff.rows.map(({ text }) => wide(text));
    left = 8 + gutterOf(diff) * letter + margin.bar;
    wanted = Math.max(0, ...chars);
    rows = (columns) =>
      chars.reduce((n, c) => n + Math.max(1, Math.ceil(c / columns)), 0);
  } else {
    for (let line = from; line <= to; line = folds.next(line))
      wanted = Math.max(wanted, wide(buffer.lines.line(line)));
    rows = (columns) => {
      const wrap = new Wrap({ buffer, folds }, columns, 1);
      let count = 0;
      for (let line = from; line <= to; line = folds.next(line))
        count += wrap.rows(line);
      return count;
    };
  }
  const width = Math.max(
    Math.min(narrowest, widest),
    // The caret needs a place behind the last letter.
    Math.min(widest, Math.ceil(((wanted + 1) * letter + left) / 30) / 2),
  );
  const columns = Math.floor((60 * width - left) / letter);
  const why = whyLines(view, width).length;
  const above = (large ? 44 : 21) + (why ? why * (large ? 25 : 14) + 3 : 0) + 4;
  const height = (above + rows(columns) * row + foot) / 60;
  const size = {
    width,
    height: Math.min(highest, height),
    long: height > highest,
  };
  known.set(key, size);
  return size;
}

/**
 * A section in the overview of a flow: what it is called and why it is there,
 * in letters that one can read, where its code would be too small for that.
 */
export function cardPage(ink: Ink, view: View, cells: number): Page {
  const { id, entry, focus, near, why } = view;
  const { small } = new Page(ink, cells, 1, false);
  const step = 14;
  const lines = why
    ? folded(why.text, Math.floor((60 * cells - 20) / (small * 0.54)))
    : [];
  const height = 21 + step * (1 + lines.length) + 5;
  const page = new Page(ink, cells, height / 60, false);
  const { width, edge } = page;
  if (focus)
    page.box(0, 0, width, 2, { color: ink.accent, layer: 5, key: "here" });
  const at = { x: 0, y: 0, width, height };
  const place = `${entry.file.split("/").at(-1)}${entry.kind === "file" ? "" : `:${entry.from}–${entry.to}`}`;
  const tip = `Go to ${entry.file}`;
  page.press(`enter:${id}`, at, { tip });
  if (near) page.box(2, 2, width - 4, height - 4, { finish: "row" });
  let right = width - edge;
  if (entry.seen) {
    right -= page.widthOf("read", small);
    page.line(right, 2, "read", { size: small, color: ink.neutral });
  }
  page.line(edge, 2, entry.name, { bold: true, room: right - edge - small });
  const say = (text: string, y: number, color: number[]) =>
    page.line(edge, y, text, {
      ...{ size: small, height: step, color },
      room: width - 2 * edge,
    });
  say(place, 21, ink.neutral);
  const color = why?.by.kind === "user" ? ink.accent : ink.text;
  lines.forEach((line, i) => {
    say(line, 21 + step * (i + 1), color);
  });
  page.elements.push(
    element("group", `section:${id}`, `${entry.name} in ${place}`, {
      kind: "section in an overview",
      at,
      children: why ? [element("text", `why:${id}`, why.text, { at })] : [],
    }),
  );
  return page;
}

/** How much of a panel is in view. */
export type Cut = Size & {
  /** What is out of view above, in cells. Its name stays in view. */
  above: number;
};
/** What an arrow is about: a name in a line, or else all of the line. */
export type About = {
  line: number;
  /** Where the name is, in units of the line. */
  at?: readonly [number, number];
};
/** The height of an arrow on a page, in cells. */
export type Spot = {
  y: number;
  /** It is just below these words, from where to where. Without them they are
   * out of view, and it is where the page has its name or its end. */
  words?: readonly [number, number];
};
export type Drawn = {
  page: Page;
  shown: Shown;
  spot: (about: About) => Spot;
};

const places = new WeakMap<object, Map<string, About | null>>();
/**
 * Where some lines of a text have a name first, as a word of its own that is in
 * no comment. If the line `near` has it, that one is meant.
 */
export function named(
  buffer: Buffer,
  name: string,
  { from, to, near = from }: { from: number; to: number; near?: number },
): About | undefined {
  // The same text has it in the same place, and every picture asks for it.
  const known = places.get(buffer.lines) ?? new Map<string, About | null>();
  places.set(buffer.lines, known);
  const key = [from, to, near, name].join("/");
  const old = known.get(key);
  if (old !== undefined) return old ?? undefined;
  const quoted = name.replace(/[^\w]/g, "\\$&");
  const word = new RegExp(`(?<![\\w$])${quoted}(?![\\w$])`, "g");
  const inLine = (line: number): About | undefined => {
    for (const { index } of buffer.lines.line(line).matchAll(word)) {
      const end = index + name.length;
      const said = buffer
        .tokens(line)
        .some((t) => t.kind === "comment" && t.start <= index && t.end >= end);
      if (!said) return { line, at: [index, end] };
    }
    return;
  };
  const last = Math.min(to, buffer.lines.count);
  let found = name && near <= last ? inLine(near) : undefined;
  for (let line = from; name && !found && line <= last; line++)
    found = inLine(line);
  known.set(key, found ?? null);
  return found;
}
/** The words of a line that an arrow is about. */
function wordsOf(text: string, { at }: About): readonly [number, number] {
  if (at && at[1] <= text.length) return at;
  return [text.search(/\S|$/), text.trimEnd().length];
}
/**
 * The part of an arrow that is on a page. It runs in the gap below the row, from
 * the words to the side where it leaves or comes in, so it covers no letter.
 */
export function lead(
  page: Page,
  { y, words }: Spot,
  { right, lit, dotted }: { right: boolean; lit: boolean; dotted: boolean },
): void {
  if (!words) return;
  const [from, to] = words.map((x) => x * 60);
  const style = {
    color: lit ? page.ink.accent : page.ink.line,
    layer: lit ? 3 : 2,
  };
  const key = `lead/${Math.round(y * 60)}/${right ? "r" : "l"}${lit ? "!" : ""}`;
  const middle = y * 60;
  page.box(from, middle - 1, to - from, 2, {
    ...style,
    key: `${key}/${Math.round(from)}`,
  });
  const [a, b] = right ? [to, page.width] : [0, from];
  const run = (x: number, width: number, n: number) =>
    page.box(x, middle - 0.6, width, 1.2, { ...style, key: `${key}/${n}-` });
  if (!dotted) run(a, b - a, 0);
  const pitch = 13;
  for (let n = 0; dotted && n * pitch < b - a; n++) {
    const x = right ? b - (n + 1) * pitch : n * pitch;
    const first = Math.max(a, x),
      last = Math.min(b, x + 8);
    run(first, last - first, n);
  }
}
export function sectionPage(
  editor: Editor,
  ink: Ink,
  view: View,
  cut: Cut,
  /** Where the user has scrolled a long one. */
  scrolled: { top: number; slide: number },
  /** The wheel moves the group where a section does not scroll by itself. */
  pan: { position: number; max: number; step: number },
): Drawn {
  const { id, entry, buffer, diff, focus, near, large } = view;
  const page = new Page(ink, cut.width, cut.height, large);
  const { width, height, row, small, edge } = page;
  const name = `section:${id}`;
  // Cyan says where the user is.
  if (focus)
    page.box(0, 0, width, 2, { color: ink.accent, layer: 5, key: "here" });
  page.press(
    `enter:${id}`,
    { x: 0, y: 0, width, height: row + 4 },
    { tip: entry.file, keeps: true },
  );
  const lines = buffer ? linesOf(view, buffer) : entry;
  const state = editor.state(entry.file);
  const errors = (buffer?.problems ?? []).filter(({ start, problem }) => {
    const line = buffer?.lines.point(start).line ?? 0;
    return (
      problem.severity === "error" && line >= lines.from && line <= lines.to
    );
  }).length;
  let right = width - 4;
  const tool = (action: string, label: string, tip: string, on = false) => {
    const wide = page.widthOf(label, small) + small * 1.5;
    // The name goes first.
    if (right - wide < width * (large ? 0.6 : 0.42)) return;
    right -= wide;
    page.button(`${action}:${id}`, label, right, 0, {
      ...{ height: row + 4, tip, on, keeps: true },
    });
    right -= 4;
  };
  const icon = { size: row + 4, keeps: true };
  if (focus || near) {
    right -= row + 2;
    page.icon(`shut:${id}`, "closeIcon", "Close this section", right, 0, icon);
    tool("callers", "Callers", `Find what uses ${entry.name}`);
    if (entry.kind !== "file") tool("widen", "More", "Show what is around it");
    // These two come and go, so they stand where they push no other one away.
    if (view.changes || diff)
      tool(
        "differs",
        "Changes",
        diff ? "Show the text" : "Show what changed",
        !!diff,
      );
    if (entry.passing) tool("pin", "Keep", "Keep it when the next one opens");
  }
  let y = caption(page, {
    file: entry.file,
    ...(entry.kind !== "file" && { lines: `${lines.from}–${lines.to}` }),
    right: right - edge / 2,
    facts: [
      ...(entry.lost ? [{ text: "gone", color: ink.neutral }] : []),
      ...(state?.unsaved ? [{ text: "not saved", color: ink.accent }] : []),
      ...(errors
        ? [
            {
              text: errors === 1 ? "1 error" : `${errors} errors`,
              color: ink.error,
            },
          ]
        : []),
      ...(entry.seen ? [{ text: "read", color: ink.neutral }] : []),
    ],
  });
  if (view.why && !cut.above) {
    const color = view.why.by.kind === "user" ? ink.accent : ink.text;
    const step = large ? 25 : 14;
    for (const line of whyLines(view, cut.width)) {
      page.line(edge, y + 1, line, { size: small, height: step, color });
      y += step;
    }
    y += 3;
  }
  const {
    font,
    letter,
    row: step,
  } = buffer
    ? measure({ buffer, numbers: true }, large)
    : { font: 11.5, letter: 6.21, row: 16.5 };
  const shown: Shown = {
    ...{ top: y + 4, row: step, letter },
    ...{ left: 0, columns: 0, rows: [] },
  };
  const fit = Math.max(1, Math.floor((height - 2 - shown.top) / step));
  /** What is above the page, in rows of code. */
  const hidden = Math.max(0, Math.round((cut.above * 60) / step));
  let nodes: ReturnType<typeof text> = [];
  if (!buffer) page.line(edge, y + 4, "Opening…", { color: ink.neutral });
  else if (diff) {
    if (!cut.long) editor.scroll[name] = hidden;
    const one = { id: name, diff, buffer, focus };
    nodes = comparison(editor, page, shown, fit, font, one);
  } else {
    const folds = foldsOf(view, buffer);
    // The first line in view, below as many rows as are hidden.
    let above = folds.from;
    if (hidden && !cut.long) {
      const { gutter, margin } = measure({ buffer, numbers: true }, large);
      const free = width - gutter - margin.none - doorOf(large);
      const wrap = new Wrap({ buffer, folds }, Math.floor(free / letter), 1);
      for (let rows = 0; rows < hidden && above < folds.to; ) {
        rows += wrap.rows(above);
        above = folds.next(above);
      }
    }
    const port: Viewport = {
      ...{ id: name, buffer, folds, focus },
      numbers: true,
      top: cut.long ? scrolled.top : Math.min(above, folds.to),
      slide: scrolled.slide,
      bar: cut.long ? false : "never",
      aside: doorOf(large),
      ...(view.changes && { changes: view.changes }),
      notes: view.notes,
    };
    nodes = text(editor, port, page, shown, fit);
    if (cut.long) scrolled.top = port.top;
  }
  if (!cut.long)
    for (const control of page.controls)
      if (control.select === name) control.scroll = { id: name, ...pan };

  /** The line of the text that each row shows. */
  const rows = new Map<number, number>();
  shown.rows.forEach(({ line, index }, i) => {
    const one = index === undefined ? undefined : diff?.rows[index];
    const own =
      line ?? (typeof diff?.of === "object" ? one?.before : one?.after);
    if (own !== undefined && !rows.has(own)) rows.set(own, i);
  });
  // What a line leads to: its arrow begins here, or a press opens it.
  for (const line of new Set(view.calls.map((call) => call.line))) {
    const calls = view.calls.filter((call) => call.line === line);
    const slot = rows.get(line);
    if (slot === undefined) continue;
    const next = calls.find(({ to }) => to.section) ?? calls[0];
    const open = next.to.section !== undefined;
    const wide = doorOf(large);
    const glyph = large ? 14 : 8;
    const at = {
      // Beside the scroll bar, if there is one.
      x: width - wide - (cut.long ? (large ? 20 : 9) : 0),
      y: shown.top + slot * step,
      width: wide,
      height: step,
    };
    page.box(
      at.x + (wide - glyph) / 2,
      at.y + (step - glyph) / 2,
      glyph,
      glyph,
      {
        finish: "nextIcon",
        color: open ? ink.line : ink.text,
        layer: 6,
        key: `door${line}`,
      },
    );
    const { file, line: there } = next.to;
    const label = `${open ? "Go to" : "Open"} ${next.name} · ${file}:${there}`;
    const action = `door:${id}:${line}`;
    page.press(action, at, { tip: label });
    nodes.push(element("button", action, label, { at }));
  }
  if (focus && editor.typing && !diff)
    page.parts.push({
      ...{ x: 3, y: shown.top - 2, width: width - 6 },
      ...{ height: fit * step + 4, finish: "focus", of: name, layer: 6 },
    });
  const title = [
    `${entry.name}, lines ${lines.from}–${lines.to} of ${entry.file}`,
    focus && "the user is here",
    entry.seen && "read",
    view.why?.text,
  ]
    .filter(Boolean)
    .join(" · ");
  page.elements.push(
    element("group", name, title, {
      kind: "section of code",
      at: { x: 0, y: 0, width, height },
      children: nodes,
    }),
  );
  return {
    page,
    shown,
    spot(about) {
      const { line } = about;
      const folds = buffer && !diff ? foldsOf(view, buffer) : undefined;
      const shows = folds?.first(line) ?? line;
      const slot = rows.get(line) ?? rows.get(shows);
      const { left, columns: wide } = shown;
      if (slot !== undefined && buffer && wide) {
        const text =
          diff?.rows[shown.rows[slot].index ?? 0].text ??
          buffer.lines.line(shows);
        const { columns } = spread(text);
        let [from, to] = wordsOf(text, about).map((at) => columns[at]);
        const block = folds?.begins(shows);
        if (block && line !== shows) {
          // What a folded line hides is below the words that stand for it.
          const used = columns[text.length];
          const last = (shown.wrap?.rows(shows) ?? 1) - 1;
          from = Math.max(used + 0.5, last * wide);
          to = from + (page.widthOf(hiddenIn(block), small) + small) / letter;
        }
        const part = Math.floor(from / wide);
        const x = (column: number) =>
          (left + Math.min(wide, column - part * wide) * letter) / 60;
        if (slot + part < shown.rows.length)
          return {
            y: (shown.top + (slot + part + 1) * step) / 60,
            words: [x(from), x(to)],
          };
      }
      const [first = line] = rows.keys();
      return { y: (line <= first ? row / 2 : height - 4) / 60 };
    },
  };
}

/**
 * The part of a comparison that belongs to some lines of the text, with every
 * line of them. If that is more than `most` rows, only what changed shows, with
 * what is around it.
 */
export function partOf(
  diff: Diff,
  buffer: Buffer,
  { from, to }: { from: number; to: number },
  most: number,
): Diff {
  // What a proposal would change is compared with the text as it is.
  const now = typeof diff.of === "object" ? "before" : "after";
  const rows: Row[] = [];
  const short: Row[] = [];
  /** The last line of the text that came by, and how the numbers differ. */
  let last = 0,
    apart = 0;
  const fill = (until: number) => {
    const end = Math.min(until, to);
    for (let line = Math.max(last + 1, from); line <= end; line++)
      rows.push({
        kind: "same",
        before: now === "before" ? line : line - apart,
        after: now === "before" ? line + apart : line,
        text: buffer.lines.line(line),
      });
    last = Math.max(last, until);
  };
  for (const row of diff.rows) {
    if (row.kind === "gap") {
      if (short.length && last < to) short.push(row);
      continue;
    }
    const line = row[now];
    if (line !== undefined) fill(line - 1);
    // What only the other side has stands behind the line before it.
    const at = line ?? last;
    if (at >= (line === undefined ? from - 1 : from) && at <= to) {
      rows.push(row);
      short.push(row);
    }
    if (line !== undefined) last = line;
    if (row.kind === "same") apart = (row.after ?? 0) - (row.before ?? 0);
  }
  fill(to);
  while (short.at(-1)?.kind === "gap") short.pop();
  const changed = short.some(({ kind }) => kind !== "same" && kind !== "gap");
  return {
    ...diff,
    colours: undefined,
    rows: changed && rows.length > most ? short : rows,
  };
}
