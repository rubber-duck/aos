import type { Edit } from "@aos/code-editor";
import type { Buffer } from "./buffer";

/** One key, or what was typed or pasted, as the Shell passes it on. */
export type Typed =
  | { kind: "focus"; focused: boolean }
  | { kind: "text"; text: string; paste?: boolean; first?: boolean }
  | {
      kind: "key";
      key: string;
      code: string;
      shift: boolean;
      alt: boolean;
      /** Control or Command. */
      mod: boolean;
      /** Command alone, which moves by lines where Control moves by words. */
      meta: boolean;
      repeat?: boolean;
    };
type Key = Extract<Typed, { kind: "key" }>;

const lineComment: Record<string, string> = {
  python: "#",
  shell: "#",
  yaml: "#",
  toml: "#",
};
const uncommented = new Set(["markdown", "json", "html", "css", "text"]);

/** How the text is indented: with tabs, or with that many spaces. */
export function indentOf(text: string): string {
  if (/^\t/m.test(text)) return "\t";
  const steps = new Map<number, number>();
  let last = 0;
  for (const [, space] of text.slice(0, 40_000).matchAll(/^( *)[^\s*]/gm)) {
    const step = Math.abs(space.length - last);
    if (step > 1) steps.set(step, (steps.get(step) ?? 0) + 1);
    last = space.length;
  }
  const [best] = [...steps].sort((a, b) => b[1] - a[1]);
  return " ".repeat(best && best[0] <= 8 ? best[0] : 2);
}

const kindOf = (char: string) =>
  /\s/.test(char) ? 0 : /[\p{L}\p{N}_$]/u.test(char) ? 1 : 2;
/** The next end of a word in one direction. */
export function wordFrom(text: string, at: number, by: 1 | -1): number {
  const next = () => text[by === 1 ? at : at - 1];
  const more = () => (by === 1 ? at < text.length : at > 0);
  if (!more()) return at;
  // A line break is a stop of its own.
  if (next() === "\n") return at + by;
  while (more() && next() !== "\n" && kindOf(next()) === 0) at += by;
  if (!more() || next() === "\n") return at;
  const kind = kindOf(next());
  while (more() && kindOf(next()) === kind) at += by;
  return at;
}
/** The word around a place. */
export function wordAt(text: string, at: number): [number, number] {
  const char = text[at] ?? "\n";
  const kind =
    char === "\n" || (kindOf(char) !== 1 && kindOf(text[at - 1] ?? " ") === 1)
      ? kindOf(text[at - 1] ?? "\n")
      : kindOf(char);
  let start = at,
    end = at;
  const same = (c: string | undefined) =>
    c !== undefined && c !== "\n" && kindOf(c) === kind;
  while (start > 0 && same(text[start - 1])) start--;
  while (end < text.length && same(text[end])) end++;
  return [start, end];
}
/** One character on, never into the middle of one that needs two units. */
function step(text: string, at: number, by: 1 | -1): number {
  const next = Math.max(0, Math.min(text.length, at + by));
  const inside =
    /[\uDC00-\uDFFF]/.test(text[next] ?? "") &&
    /[\uD800-\uDBFF]/.test(text[next - 1] ?? "");
  return inside ? next + by : next;
}

/** The lines that the selection touches. A folded block counts as a whole. */
export function linesOf(buffer: Buffer): [number, number] {
  const { lines, start, end, folds } = buffer;
  const from = lines.point(start).line,
    to = lines.point(end);
  // A selection that ends before the first letter of a line leaves it out.
  const last =
    to.line > from && to.column === 1 && end > start ? to.line - 1 : to.line;
  return [folds.first(from), folds.last(last)];
}

/** Put `text` in place of the selection. */
export function write(buffer: Buffer, text: string, kind = ""): void {
  const { start, end } = buffer;
  if (start === end && !text) return;
  buffer.change([{ start, end, text }], start === end ? kind : "");
  buffer.anchor = buffer.head = start + text.length;
  buffer.goal = undefined;
}

export function type(buffer: Buffer, text: string, paste = false): void {
  const { lines, start, end } = buffer;
  const { line, column } = lines.point(start);
  const before = lines.line(line).slice(0, column - 1);
  // A bracket that closes a block goes back to where the block began.
  if (
    !paste &&
    start === end &&
    /^[}\])]$/.test(text) &&
    /^\s+$/.test(before)
  ) {
    const unit = indentOf(buffer.text);
    if (before.endsWith(unit)) buffer.anchor = start - unit.length;
  }
  write(buffer, text.replaceAll("\r\n", "\n"), paste ? "" : "typed");
}

/** Change every line that the selection touches, and keep it selected. */
function each(buffer: Buffer, edit: (line: string, at: number) => Edit[]) {
  const [from, to] = linesOf(buffer);
  const { lines } = buffer;
  const edits: Edit[] = [];
  for (let line = from; line <= to; line++)
    edits.push(...edit(lines.line(line), lines.start(line)));
  if (!edits.length) return;
  const empty = buffer.anchor === buffer.head;
  const back = buffer.head < buffer.anchor;
  const shift = (offset: number, after: boolean) => {
    let sum = 0;
    for (const { start, end, text } of edits) {
      if (start > offset || (start === offset && !after)) break;
      sum += text.length - (Math.min(end, offset) - start);
    }
    return offset + sum;
  };
  const start = shift(buffer.start, empty),
    end = shift(buffer.end, true);
  buffer.change(edits);
  buffer.anchor = back ? end : start;
  buffer.head = back ? start : end;
  if (empty) buffer.anchor = buffer.head;
}
function indent(buffer: Buffer): void {
  const unit = indentOf(buffer.text);
  each(buffer, (line, start) =>
    line.trim() ? [{ start, end: start, text: unit }] : [],
  );
}
function outdent(buffer: Buffer): void {
  const unit = indentOf(buffer.text);
  each(buffer, (line, start) => {
    const space = /^\t/.test(line) ? 1 : (/^ */.exec(line)?.[0].length ?? 0);
    const end = start + Math.min(space, unit.length);
    return end > start ? [{ start, end, text: "" }] : [];
  });
}
function toggleComment(buffer: Buffer): void {
  const { lines, language } = buffer;
  if (uncommented.has(language)) return;
  const mark = lineComment[language] ?? "//";
  const [from, to] = linesOf(buffer);
  const used = [];
  for (let line = from; line <= to; line++)
    if (lines.line(line).trim()) used.push(lines.line(line));
  const all = used.every((line) => line.trimStart().startsWith(mark));
  const column = Math.min(...used.map((line) => line.search(/\S/)));
  each(buffer, (line, start) => {
    if (!line.trim()) return [];
    if (!all) {
      const at = start + column;
      return [{ start: at, end: at, text: `${mark} ` }];
    }
    const at = line.search(/\S/);
    const end = at + mark.length + (line[at + mark.length] === " " ? 1 : 0);
    return [{ start: start + at, end: start + end, text: "" }];
  });
}
/** Swap the selected lines with the line or the folded block next to them. */
function carry(buffer: Buffer, by: 1 | -1): void {
  const { lines, anchor, head, folds } = buffer;
  const [from, to] = linesOf(buffer);
  const other = by === 1 ? to + 1 : folds.first(from - 1);
  if (other < 1 || other > lines.count) return;
  const last = folds.last(other);
  const text = buffer.text.slice(lines.start(other), lines.end(last));
  const above = lines.start(from),
    below = lines.end(to);
  // Only the other lines move, so what is folded in these stays so.
  buffer.change(
    by === 1
      ? [
          { start: above, end: above, text: `${text}\n` },
          { start: below, end: lines.end(last), text: "" },
        ]
      : [
          { start: lines.start(other), end: above, text: "" },
          { start: below, end: below, text: `\n${text}` },
        ],
  );
  const shift = by * (text.length + 1);
  buffer.select(anchor + shift, head + shift);
  if (last === other) return;
  const block = buffer.blocks.get(by === 1 ? from : to - (last - other));
  if (block) buffer.fold([block]);
}

/** How the lines are shown: the row above or below a place, and the page. */
export type Rows = {
  /** The place `rows` further down, in the column `goal`. */
  move(offset: number, rows: number, goal: number): number;
  column(offset: number): number;
  page: number;
};

/**
 * What a key does to the text and the caret. `false` if it does nothing here,
 * so that the application can use it.
 */
export function press(buffer: Buffer, key: Key, rows: Rows): boolean {
  const { shift, alt, mod, meta } = key;
  const { text, lines } = buffer;
  const word = alt || (mod && !meta);
  const go = (head: number, goal?: number) => {
    buffer.select(shift ? buffer.anchor : head, head);
    buffer.goal = goal;
    return true;
  };
  const { line } = lines.point(buffer.head);
  const vertical = (by: number) => {
    const goal = buffer.goal ?? rows.column(buffer.head);
    return go(rows.move(buffer.head, by, goal), goal);
  };
  const home = () => {
    const first =
      lines.start(line) + Math.max(0, lines.line(line).search(/\S/));
    return go(buffer.head === first ? lines.start(line) : first);
  };
  // What is folded at the end stays so, and is selected as a whole.
  const bottom = () =>
    go(shift ? text.length : buffer.outside(text.length, -1));
  switch (key.key) {
    case "ArrowLeft":
    case "ArrowRight": {
      const by = key.key === "ArrowLeft" ? -1 : 1;
      if (meta) return by === -1 ? home() : go(lines.end(line));
      if (!word && !shift && buffer.start !== buffer.end)
        return go(by === -1 ? buffer.start : buffer.end);
      const next = word ? wordFrom : step;
      return go(buffer.outside(next(text, buffer.head, by), by));
    }
    case "ArrowUp":
    case "ArrowDown": {
      const by = key.key === "ArrowUp" ? -1 : 1;
      if (alt) {
        carry(buffer, by);
        return true;
      }
      if (mod) return by === -1 ? go(0) : bottom();
      return vertical(by);
    }
    case "PageUp":
      return vertical(-rows.page);
    case "PageDown":
      return vertical(rows.page);
    case "Home":
      return mod ? go(0) : home();
    case "End":
      return mod ? bottom() : go(lines.end(line));
    case "Backspace":
    case "Delete": {
      if (buffer.start === buffer.end) {
        const by = key.key === "Backspace" ? -1 : 1;
        const { column } = lines.point(buffer.head);
        const before = lines.line(line).slice(0, column - 1);
        const unit = indentOf(text);
        const next = word ? wordFrom : step;
        const hidden = lines.point(next(text, buffer.head, by)).line;
        if (buffer.folds.hides(hidden)) {
          // Show first what would be deleted.
          buffer.unfold(hidden, hidden);
          return true;
        }
        buffer.anchor =
          by === -1 && meta
            ? lines.start(line)
            : !word && by === -1 && before.endsWith(unit) && !before.trim()
              ? buffer.head - unit.length
              : next(text, buffer.head, by);
        const { start, end } = buffer;
        if (start === end) return true;
        buffer.change([{ start, end, text: "" }], `gone${by}`);
        buffer.anchor = buffer.head = start;
        buffer.goal = undefined;
      } else write(buffer, "");
      return true;
    }
    case "Enter": {
      if (mod) return false;
      const { line, column } = lines.point(buffer.start);
      const before = lines.line(line).slice(0, column - 1);
      const space = /^\s*/.exec(before)?.[0] ?? "";
      const opens = /[{([]\s*$/.test(before) || /=>\s*$/.test(before);
      const inner = opens ? space + indentOf(text) : space;
      const closes = opens && /^\s*[})\]]/.test(text.slice(buffer.end));
      write(buffer, closes ? `\n${inner}\n${space}` : `\n${inner}`);
      if (closes) buffer.select(buffer.head - space.length - 1);
      return true;
    }
    case "Tab": {
      const [from, to] = linesOf(buffer);
      const one =
        lines.point(buffer.end).line === lines.point(buffer.start).line;
      if (shift) outdent(buffer);
      else if (from !== to && !(one && buffer.start === buffer.end))
        indent(buffer);
      else {
        const unit = indentOf(text);
        const { column } = lines.point(buffer.start);
        const room = unit.length - ((column - 1) % unit.length);
        write(buffer, unit === "\t" ? unit : " ".repeat(room));
      }
      return true;
    }
  }
  if (!mod) return false;
  switch (key.key.toLowerCase()) {
    case "a":
      buffer.select(0, text.length);
      return true;
    case "/":
      toggleComment(buffer);
      return true;
  }
  return false;
}
