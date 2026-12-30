// Text that several authors change at the same time. An edit names a range of
// the text it was made for. Offsets count UTF-16 code units, like the language
// service and every editor on the platform.

/** Replace what is between `start` and `end`. */
export type Edit = { start: number; end: number; text: string };
/** One-based, as compilers print it. A column counts UTF-16 code units. */
export type Point = { line: number; column: number };
/** The end is exclusive. */
export type Range = { start: Point; end: Point };

/** Where each line of a text begins. */
export class Lines {
  private readonly starts: number[] = [0];
  constructor(readonly text: string) {
    for (
      let at = text.indexOf("\n");
      at !== -1;
      at = text.indexOf("\n", at + 1)
    )
      this.starts.push(at + 1);
  }
  /** A text that ends in a line break has an empty last line. */
  get count(): number {
    return this.starts.length;
  }
  /** A line without its break. It is empty outside the text. */
  line(number: number): string {
    const start = this.starts[number - 1];
    if (start === undefined) return "";
    const next = this.starts[number];
    return this.text.slice(start, next === undefined ? undefined : next - 1);
  }
  start(number: number): number {
    return this.starts[number - 1] ?? this.text.length;
  }
  /** The end of a line, before its break. */
  end(number: number): number {
    const next = this.starts[number];
    return next === undefined ? this.text.length : next - 1;
  }
  point(offset: number): Point {
    let low = 0,
      high = this.starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - this.starts[low] + 1 };
  }
  /** Outside the text it is the nearest place that exists. */
  offset({ line, column }: Point): number {
    if (line < 1) return 0;
    if (line > this.count) return this.text.length;
    return Math.min(this.start(line) + Math.max(0, column - 1), this.end(line));
  }
  range(start: number, end: number): Range {
    return { start: this.point(start), end: this.point(end) };
  }
  /** Whether a place exists exactly as it was given. */
  has({ line, column }: Point): boolean {
    return (
      line >= 1 &&
      line <= this.count &&
      column >= 1 &&
      column <= this.end(line) - this.start(line) + 1
    );
  }
}

/** How many bytes something takes in a message, as JSON. */
export function bytes(value: unknown): number {
  const text = JSON.stringify(value) ?? "";
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    count += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
  }
  return count;
}
/** This place, or the one before it if a character that needs two units would
 * be cut there. Half of one does not survive a message. */
export function whole(text: string, at: number): number {
  return /[\uD800-\uDBFF]/.test(text[at - 1] ?? "") &&
    /[\uDC00-\uDFFF]/.test(text[at] ?? "")
    ? at - 1
    : at;
}
/** Where a text has to end that begins at `from` and takes at most `room`. */
export function fitting(
  text: string,
  from: number,
  end: number,
  room: number,
): number {
  let to = end;
  while (to > from + 2 && bytes(text.slice(from, to)) > room)
    to = whole(text, from + Math.ceil((to - from) / 2));
  return to;
}

/** Sort edits, and refuse those that do not fit the text or each other. */
export function ordered(edits: readonly Edit[], length: number): Edit[] {
  const sorted = edits
    .map((edit, index) => ({ edit, index }))
    .sort((a, b) => a.edit.start - b.edit.start || a.index - b.index)
    .map(({ edit }) => ({
      start: edit.start,
      end: edit.end,
      text: edit.text,
    }));
  let last = 0;
  for (const { start, end } of sorted) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < last ||
      end < start ||
      end > length
    )
      throw new Error("These edits do not fit the text");
    last = end;
  }
  return sorted;
}

/** `edits` have to be in order. */
export function applyEdits(text: string, edits: readonly Edit[]): string {
  let result = "",
    at = 0;
  for (const edit of edits) {
    result += text.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return result + text.slice(at);
}

/** What takes these edits back, for the text that they result in. */
export function invert(text: string, edits: readonly Edit[]): Edit[] {
  let shift = 0;
  return edits.map((edit) => {
    const start = edit.start + shift;
    shift += edit.text.length - (edit.end - edit.start);
    return {
      start,
      end: start + edit.text.length,
      text: text.slice(edit.start, edit.end),
    };
  });
}

/**
 * Where an offset is after `edits`. Text that arrives exactly there goes
 * before it with `after`, and behind it otherwise.
 */
export function moved(
  offset: number,
  edits: readonly Edit[],
  after = false,
): number {
  let shift = 0;
  for (const { start, end, text } of edits) {
    if (start > offset || (start === offset && (end > start || !after))) break;
    if (end > offset) return start + shift + (after ? text.length : 0);
    shift += text.length - (end - start);
  }
  return offset + shift;
}

/**
 * The same edits for a text that `over` has changed first. Both were made for
 * one text. Of two insertions at one place, `over` comes first, unless these
 * are the ones that everybody has already. Nothing comes back when both touch
 * the same characters: nobody could say which of the two was meant.
 */
export function rebase(
  edits: readonly Edit[],
  over: readonly Edit[],
  first = false,
): Edit[] | undefined {
  const result: Edit[] = [];
  for (const { start, end, text } of edits) {
    let shift = 0;
    for (const other of over) {
      const tie = start === end && other.start === start && other.end === start;
      if (other.end <= start && !(first && tie))
        shift += other.text.length - (other.end - other.start);
      else if (other.start < end) return;
    }
    result.push({ start: start + shift, end: end + shift, text });
  }
  return result;
}

/** The one edit that leads from one text to another. */
export function replacement(from: string, to: string): Edit[] {
  if (from === to) return [];
  const most = Math.min(from.length, to.length);
  let start = 0;
  while (start < most && from.charCodeAt(start) === to.charCodeAt(start))
    start++;
  let same = 0;
  while (
    same < most - start &&
    from.charCodeAt(from.length - 1 - same) ===
      to.charCodeAt(to.length - 1 - same)
  )
    same++;
  // Never cut a character that needs two units.
  const inside = (text: string, at: number) =>
    /[\uDC00-\uDFFF]/.test(text[at] ?? "") &&
    /[\uD800-\uDBFF]/.test(text[at - 1] ?? "");
  if (inside(from, start) || inside(to, start)) start--;
  if (inside(from, from.length - same) || inside(to, to.length - same)) same--;
  return [
    {
      start,
      end: from.length - same,
      text: to.slice(start, to.length - same),
    },
  ];
}
