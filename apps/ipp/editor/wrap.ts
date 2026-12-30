import type { Block } from "@aos/code-editor";
import type { Rows } from "./typing";
import type { Viewport } from "./viewport";

const tab = 4;
/**
 * The characters of a line as columns show them, one in each, and the column
 * of every unit of the text. The entry after the last one is the width.
 */
export function spread(line: string): { chars: string[]; columns: number[] } {
  const chars: string[] = [];
  const columns: number[] = [];
  for (const char of line) {
    for (let i = 0; i < char.length; i++) columns.push(chars.length);
    if (char === "\t")
      for (let n = tab - (chars.length % tab); n; n--) chars.push(" ");
    // A control character has no shape of its own.
    else chars.push(/\p{Cc}/u.test(char) ? "·" : char);
  }
  columns.push(chars.length);
  return { chars, columns };
}
/** The unit of the text at a column, or next to it. */
export function unitAt(columns: readonly number[], column: number): number {
  let best = 0;
  for (let i = 0; i < columns.length; i++)
    if (Math.abs(columns[i] - column) < Math.abs(columns[best] - column))
      best = i;
  return best;
}

/** What stands for the lines that a folded block hides. */
export function hiddenIn({ from, to }: Block): string {
  return to - from === 1 ? "1 line" : `${to - from} lines`;
}

/**
 * Long lines go on in the next row, so nothing is out of sight sideways. Lines
 * of a folded block have no row.
 */
export class Wrap implements Rows {
  constructor(
    private readonly view: Pick<Viewport, "buffer" | "folds">,
    readonly width: number,
    readonly page: number,
  ) {}
  /**
   * How many rows a line takes. What stands for a folded block gets one more if
   * it does not fit behind the text.
   */
  rows(line: number): number {
    const folded = this.view.folds.begins(line);
    const rows = this.filled(line);
    if (!folded) return rows;
    const { length } = spread(this.view.buffer.lines.line(line)).chars;
    const wide = hiddenIn(folded).length + 3;
    return length + wide > rows * this.width ? rows + 1 : rows;
  }
  /** How many rows have text. */
  private filled(line: number): number {
    const text = this.view.buffer.lines.line(line);
    if (text.length * tab <= this.width) return 1;
    return Math.max(1, Math.ceil(spread(text).chars.length / this.width));
  }
  /** The line of a place, the row in it and the column in that. */
  find(offset: number): { line: number; row: number; column: number } {
    const { folds, buffer } = this.view;
    const { lines } = buffer;
    const place = lines.point(offset);
    const line = folds.first(place.line);
    const column =
      line === place.line ? place.column : lines.line(line).length + 1;
    const at = spread(lines.line(line)).columns[column - 1];
    // The caret after a full row stays at its end.
    const row = Math.min(Math.floor(at / this.width), this.filled(line) - 1);
    return { line, row, column: at - row * this.width };
  }
  offset(line: number, row: number, column: number): number {
    const { lines } = this.view.buffer;
    const { columns } = spread(lines.line(line));
    const at = Math.max(0, Math.min(this.width, column)) + row * this.width;
    return lines.start(line) + unitAt(columns, at);
  }
  column(offset: number): number {
    return this.find(offset).column;
  }
  move(offset: number, by: number, goal: number): number {
    const { folds, buffer } = this.view;
    const { lines } = buffer;
    let { line, row } = this.find(offset);
    for (; by > 0; by--) {
      if (row + 1 < this.filled(line)) row++;
      else if (folds.next(line) <= folds.to) {
        line = folds.next(line);
        row = 0;
      } else return lines.end(line);
    }
    for (; by < 0; by++) {
      if (row) row--;
      else if (line > folds.from) {
        line = folds.previous(line);
        row = this.filled(line) - 1;
      } else return lines.start(line);
    }
    return this.offset(line, row, goal);
  }
}
