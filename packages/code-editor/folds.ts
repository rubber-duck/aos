import type { Coloured } from "./syntax";
import type { Lines } from "./text";

/** Lines that belong together. Folded, only the first one shows. */
export type Block = {
  from: number;
  to: number;
  kind: "code" | "comment" | "text" | "imports" | "section";
};

const tab = 4;
function indentOf(line: string): number {
  let columns = 0;
  for (const char of line)
    if (char === " ") columns++;
    else if (char === "\t") columns += tab - (columns % tab);
    else break;
  return columns;
}
/** A line that only ends what an earlier one began. */
const closes = /^\s*(?:[)\]}]|<\/|end\b)/;
/** The end of a text or a comment of several lines, before any other word. */
const ends = /^\s*(?:`|\*\/|-->|"""|'''|"#)/;
const imports =
  /^(?:import\b(?!\s*[(.])|from\s+\S+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s|using\s|#\s*include\b|@(?:import|use)\b)/;

/** Whether the next line begins within a text or a comment. */
function held(language: string, state: string): boolean {
  if (language === "markdown") return state !== "";
  if (language === "html") return state === "!";
  return /^(?!\{).+$/.test(state.split(" ").at(-1) ?? "");
}

/** Languages whose blocks stand between brackets, and not only further in. */
const braces = new Set([
  "typescript",
  "tsx",
  "javascript",
  "rust",
  "json",
  "css",
  "code",
]);

/**
 * The brackets of a text, one line after the other. A line begins one pair at
 * most: the last one that it leaves open.
 */
class Pairs {
  private readonly open: { line: number; mark: string; last?: boolean }[] = [];
  private readonly found: { from: number; to: number }[] = [];
  /** The first line that something goes back to which ends in a line. */
  private readonly back = new Map<number, number>();
  /** Some bracket has no other one. */
  private odd = false;
  /** The lines that begin something: a bracket, a tag or a case. */
  readonly begins = new Set<number>();

  line(line: number, text: string, { tokens }: Coloured): void {
    const { open } = this;
    for (const { start, end, kind } of tokens) {
      if (kind !== "punctuation") continue;
      for (const mark of text.slice(start, end)) {
        if ("{[(".includes(mark)) open.push({ line, mark });
        const of = "{[("["}])".indexOf(mark)];
        if (!of) continue;
        const at = open.map((one) => one.mark).lastIndexOf(of);
        // Only a brace ends what is still open in it.
        const lost = open.slice(at + 1);
        if (lost.length) this.odd = true;
        if (at < 0 || (of !== "{" && lost.some((one) => one.mark === "{"))) {
          this.odd = true;
          continue;
        }
        const { line: from, last } = open[at];
        open.length = at;
        if (last) this.found.push({ from, to: line });
        if (from < line)
          this.back.set(line, Math.min(from, this.back.get(line) ?? from));
      }
    }
    const last = open.at(-1);
    if (last?.line === line) last.last = true;
    if (
      last?.line === line ||
      tokens.some(({ kind }) => kind === "tag") ||
      /^\s*(?:case|default)\b.*:\s*$/.test(text)
    )
      this.begins.add(line);
  }
  /** Every bracket has its other one. */
  private get sure(): boolean {
    return !this.odd && !this.open.length;
  }
  /**
   * The last line of what begins in a line, up to `to`. It ends before a line
   * that closes something from further above, as the last case of a switch.
   */
  end(from: number, to: number): number {
    if (this.sure)
      for (let line = from + 1; line <= to; line++)
        if ((this.back.get(line) ?? from) < from) return line - 1;
    return to;
  }
  /**
   * The pairs over several lines, the last one to end first. If a bracket is
   * missing somewhere, only those that the indentation confirms.
   */
  all(lines: Lines): { from: number; to: number }[] {
    const { sure } = this;
    return this.found
      .filter(({ from, to }) => {
        if (sure) return true;
        const [first, end] = [lines.line(from), lines.line(to)];
        return closes.test(end) && indentOf(first) === indentOf(end);
      })
      .sort((a, b) => b.to - a.to);
  }
}

/**
 * What can be folded, by the line that it begins in. Blocks follow the
 * indentation, which every language has. Where a language has brackets, a block
 * begins with one and goes on to its end. Texts and comments of several lines
 * say nothing about the indentation, and are blocks of their own.
 */
export function blocks(
  lines: Lines,
  language: string,
  colours: (line: number) => Coloured,
): Map<number, Block> {
  const found = new Map<number, Block>();
  const put = (from: number, to: number, kind: Block["kind"]) => {
    if (to > from) found.set(from, { from, to, kind });
  };
  /** Blocks that go on, innermost last. */
  const open: { line: number; indent: number }[] = [];
  /** Blocks whose last line is one that closes them. */
  const closing: Block[] = [];
  const sections: { line: number; level: number }[] = [];
  const prose = language === "markdown";
  const pairs = new Pairs();
  // Where a text or a comment began, and a run of comment lines.
  let long: number | undefined,
    said: { from: number; to: number } | undefined,
    last = 0,
    state = "";
  const end = (indent: number, line?: number) => {
    while (open.length && open[open.length - 1].indent >= indent) {
      const { line: from, indent: own } = open.pop() as (typeof open)[number];
      if (last <= from) continue;
      put(from, last, "code");
      if (line !== undefined && own === indent)
        closing.push({ from, to: line, kind: "code" });
    }
  };
  for (let line = 1; line <= lines.count; line++) {
    const text = lines.line(line);
    const coloured = colours(line);
    const { tokens, state: next } = coloured;
    if (!prose) pairs.line(line, text, coloured);
    const inside = held(language, state);
    const goes = held(language, next);
    if (inside) {
      long ??= line - 1;
      // Another one can begin where this one ends.
      if (!goes) {
        const first = lines.line(long).trimStart();
        const kind = /^(?:\/\*|<!--)/.test(first) ? "comment" : "text";
        closing.push({ from: long, to: line, kind });
        long = undefined;
      }
    }
    state = next;
    if (!text.trim()) continue;
    const indent = indentOf(text);
    if (inside) {
      // What follows the end of a text can begin a block, but where that end
      // stands says nothing about the blocks around it.
      const top = open.at(-1);
      if (!goes && ends.test(text) && indent >= (top?.indent ?? 0)) {
        if (top?.indent === indent) open.pop();
        open.push({ line, indent });
      }
    } else {
      const first = tokens.find(({ kind }) => kind !== "text");
      const only =
        !goes &&
        !prose &&
        first?.kind === "comment" &&
        first.end === text.length &&
        !text.slice(0, first.start).trim();
      if (only && said && said.to === last && last === line - 1) said.to = line;
      else {
        if (said) put(said.from, said.to, "comment");
        said = only ? { from: line, to: line } : undefined;
      }
      const level = prose ? /^(#{1,6})\s/.exec(text)?.[1].length : 0;
      if (level) {
        end(0);
        while (sections.length && sections[sections.length - 1].level >= level)
          put((sections.pop() as { line: number }).line, last, "section");
        sections.push({ line, level });
      } else {
        end(indent, closes.test(text) ? line : undefined);
        open.push({ line, indent });
      }
    }
    last = line;
  }
  if (said) put(said.from, said.to, "comment");
  if (long !== undefined) put(long, last, "text");
  end(0);
  for (const { line } of sections) put(line, last, "section");
  // `} else {` ends one block and begins another, so it stays in view. `) {`
  // goes on with what began before it, such as a function with its parameters.
  for (const { from, to, kind } of closing.sort((a, b) => b.to - a.to)) {
    const more = found.get(to);
    if (!more) put(from, to, kind);
    else if (/^\s*[)\]]/.test(lines.line(to)) || kind === "text")
      put(from, more.to, kind);
  }
  /** The same line, or the last one above it that says something. */
  const filled = (line: number) => {
    while (!lines.line(line).trim()) line--;
    return line;
  };
  for (const [from, { to, kind }] of found) {
    if (kind !== "code") continue;
    // A line that only goes on further in, such as a long sum, is no block.
    const own = !braces.has(language) || pairs.begins.has(from);
    const end = own ? pairs.end(from, to) : from;
    if (end === to) continue;
    found.delete(from);
    put(from, filled(end), kind);
  }
  // What is not indented is in the block too, such as the cases of a switch.
  for (const { from, to } of pairs.all(lines)) {
    const more = found.get(to);
    const goes = more && /^\s*[)\]]/.test(lines.line(to));
    const end = goes ? more.to : more ? filled(to - 1) : to;
    const own = found.get(from);
    if (end > (own?.to ?? from)) put(from, end, own?.kind ?? "code");
  }
  if (!prose) together(lines, found, put);
  return found;
}

/**
 * What a folded block shows behind its first line: the line that closes it, or
 * the first words of a comment that begins without any. `at` is where they are.
 */
export function rest(
  lines: Lines,
  { from, to, kind }: Block,
): { line: number; at: number; end: number } | undefined {
  const comment = kind === "comment" && !/\w/.test(lines.line(from));
  const line = comment ? from + 1 : to;
  const text = lines.line(line);
  if (!comment && !closes.test(text) && !ends.test(text)) return;
  const at = comment ? text.search(/[^\s*/#]/) : text.search(/\S/);
  return at < 0 ? undefined : { line, at, end: text.trimEnd().length };
}

/** Imports that follow each other are one block. */
function together(
  lines: Lines,
  found: ReadonlyMap<number, Block>,
  put: (from: number, to: number, kind: Block["kind"]) => void,
): void {
  for (let line = 1; line <= lines.count; line++) {
    if (!imports.test(lines.line(line))) continue;
    const from = line;
    let to = line,
      count = 0;
    for (; line <= lines.count; line++) {
      const text = lines.line(line);
      if (!text.trim()) continue;
      if (!imports.test(text)) break;
      count++;
      const own = found.get(line);
      if (own?.kind === "code") line = own.to;
      to = line;
    }
    if (count > 1) put(from, to, "imports");
    line--;
  }
}

/**
 * The lines that a view shows when some blocks are folded. The first line of a
 * folded block stands for all of it.
 */
export class Folds {
  /** The outermost blocks, in the order of the text. */
  readonly blocks: Block[] = [];
  /** How many lines are hidden before each of them. */
  private readonly before: number[] = [];
  /** How many lines show. */
  readonly shown: number;

  /** Only the lines `from` to `to` show, as in a piece of a text. */
  constructor(
    count: number,
    folded: Iterable<Block>,
    readonly from = 1,
    readonly to = count,
  ) {
    let hidden = 0;
    for (const whole of [...folded].sort((a, b) => a.from - b.from)) {
      const block = { ...whole, to: Math.min(whole.to, to) };
      if (block.from < from || block.to <= block.from) continue;
      const last = this.blocks.at(-1);
      if (last && block.from <= last.to) {
        hidden += Math.max(0, block.to - last.to);
        last.to = Math.max(last.to, block.to);
        continue;
      }
      this.blocks.push(block);
      this.before.push(hidden);
      hidden += block.to - block.from;
    }
    this.shown = to - from + 1 - hidden;
  }
  /** The place in the list of the last block that begins at or before a line. */
  private near(line: number): number {
    let low = 0,
      high = this.blocks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.blocks[middle].from <= line) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }
  /** The folded block that begins in this line. */
  begins(line: number): Block | undefined {
    const block = this.blocks[this.near(line)];
    return block?.from === line ? block : undefined;
  }
  /** The folded block that hides this line. */
  hides(line: number): Block | undefined {
    const block = this.blocks[this.near(line)];
    return block && line > block.from && line <= block.to ? block : undefined;
  }
  /** The line that shows for this one. */
  first(line: number): number {
    return this.hides(line)?.from ?? line;
  }
  /** The last line that shows together with this one. */
  last(line: number): number {
    const block = this.blocks[this.near(line)];
    return block && line <= block.to ? block.to : line;
  }
  /** The next line that shows. After the last one it is outside the text. */
  next(line: number): number {
    return this.last(line) + 1;
  }
  previous(line: number): number {
    return this.first(this.first(line) - 1);
  }
  /** How many lines show before this one. */
  index(line: number): number {
    const at = this.near(line);
    const first = this.first(line);
    if (at < 0) return first - this.from;
    const { from, to } = this.blocks[at];
    const inside = first > from ? to - from : 0;
    return first - this.from - this.before[at] - inside;
  }
  /** The line that shows after this many others. */
  line(index: number): number {
    let low = 0,
      high = this.blocks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.index(this.blocks[middle].from) < index) low = middle + 1;
      else high = middle;
    }
    const block = this.blocks[low - 1];
    if (!block) return index + this.from;
    return index + this.from + this.before[low - 1] + block.to - block.from;
  }
}
