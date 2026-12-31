import { cut, folded } from "./page";
import type { SideButton, SideRow } from "./side";

/** The lines of a list in the navigator, one after the other. */
export class Lines {
  readonly rows: SideRow[] = [];
  /** `columns` is how many letters a line has. */
  constructor(readonly columns: number) {}

  say(text: string, more: Omit<SideRow, "text"> = {}): void {
    this.rows.push({ text, ...more });
  }
  /** Words that go on in the next line where one is full. */
  words(text: string, more: Omit<SideRow, "text"> = {}): void {
    const { about, ...rest } = more;
    // A step to the right is about two letters wide.
    const room = this.columns - 2 * (more.depth ?? 0);
    folded(text, room).forEach((line, i) => {
      this.say(line, i ? rest : more);
    });
  }
  /** Buttons beside each other, in as many lines as they need. */
  buttons(all: SideButton[], more: Omit<SideRow, "buttons"> = {}): void {
    let row: SideButton[] = [],
      used = 0;
    for (const one of all) {
      // They have smaller letters, and some room around them.
      const wide = one.icon ? 5 : Array.from(one.text).length * 0.87 + 3.3;
      if (row.length && used + wide > this.columns) {
        this.rows.push({ ...more, buttons: row });
        [row, used] = [[], 0];
      }
      row.push(one);
      used += wide;
    }
    if (row.length) this.rows.push({ ...more, buttons: row });
  }
  /** What comes next is about something else. */
  gap(): void {
    const last = this.rows.at(-1);
    if (last && (last.text || last.buttons)) this.rows.push({});
  }
}

/**
 * A line of a list that can be very long. The rest of it is made only when it
 * comes into view, and it always says what it is about.
 */
export type Later = Pick<SideRow, "on" | "open" | "toggle" | "depth"> & {
  make: () => SideRow;
};
export type Listed = SideRow | Later;

/** As many of these lines as fit, from where the user has scrolled to. */
export function inView(
  rows: readonly Listed[],
  at: number,
  fit: number,
  columns: number,
): { rows: SideRow[]; position: number; total: number } {
  const position = Math.max(0, Math.min(rows.length - fit, at));
  const first = Math.round(position);
  const made = (row: Listed) => ("make" in row ? row.make() : row);
  const shown = rows.slice(first, first + fit).map(made);
  // The first line in view says what it is about, wherever that began.
  let own = first;
  const alone = (row: Listed) =>
    "make" in row || !!row.about || (!row.text && !row.buttons);
  while (own > 0 && !alone(rows[own])) own--;
  if (own !== first) {
    const { about, text } = made(rows[own]);
    const label = about?.label ?? text;
    if (about) shown[0] = { ...shown[0], about: { ...about, label } };
  }
  return {
    rows: shown.map((row) => short(row, columns)),
    ...{ position, total: rows.length },
  };
}

/** What a line cannot show anyway does not go to the Shell. */
function short(row: SideRow, columns: number): SideRow {
  // One letter more than fits, so that the Shell says that it goes on.
  const fits = (text?: string) => text && cut(text, columns + 1);
  const { about, tip } = row;
  const label = about?.label ?? row.text;
  return {
    ...row,
    ...{ text: fits(row.text), note: fits(row.note), end: fits(row.end) },
    tip: tip && cut(tip, 300),
    // Whoever reads the screen gets more of it than the line shows.
    ...(about && { about: { ...about, label: label && cut(label, 300) } }),
  };
}

/** How many bytes something takes in a message. */
export function bytesOf(value: unknown): number {
  const text = JSON.stringify(value);
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Both halves of a letter outside of the first plane take two.
    if (code > 0x7f)
      bytes += code > 0x7ff && (code & 0xf800) !== 0xd800 ? 2 : 1;
  }
  return bytes;
}
