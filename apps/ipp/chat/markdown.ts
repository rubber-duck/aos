// Markdown for a canvas of IPP. Positions and widths are in sizes of its letters,
// so wrapping, the scrollbar and painting share one row model. No HTML, image
// loading or navigation is delegated to the browser.
import { type Letters, lengthIn, widthOf } from "@ipp/letters";

type Style = {
  title?: boolean;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  link?: boolean;
};
type Run = Style & { text: string; x: number; width: number };
export type Line = {
  runs: Run[];
  kind?: "heading" | "code" | "quote" | "rule" | "table" | "header";
  tableWidth?: number;
  end?: boolean;
};
/** The space on both sides of what is in a cell or in a block of code. */
export const pad = 0.5;
/** How the words of a run are written. Letters of code are a little larger. */
export const lettersOf = ({ code, title }: Style): Letters =>
  code
    ? { size: 0.92, face: "code" }
    : { size: 1, face: title ? "name" : "text" };

function inline(text: string, style: Style = {}, depth = 0) {
  const runs: Run[] = [];
  let x = 0;
  function add(value: string, marks: Style) {
    if (!value) return;
    const width = widthOf(value, lettersOf(marks));
    runs.push({ ...marks, text: value, x, width });
    x += width;
  }
  // Match openers first. Unpaired delimiters stay literal while a reply is
  // streaming. Identifier underscores and escaped punctuation stay intact.
  const markers =
    /\\[\\`*_[\]~|]|\x60+|\*{1,3}|_{1,3}|~~|!?\[([^\]]+)\]\(([^)]+)\)/g;
  let from = 0;
  while (depth < 5) {
    const match = markers.exec(text);
    if (!match) break;
    const [token, label, href] = match;
    const start = match.index;
    const body = markers.lastIndex;
    let end = body;
    if (token[0] === "\\") {
      add(text.slice(from, start), style);
      add(token[1], style);
    } else if (label) {
      add(text.slice(from, start), style);
      add(label, { ...style, link: true });
      if (label !== href) add(" (" + href + ")", style);
    } else {
      const code = token[0] === "`";
      if (!code && (!text[body] || /\s/.test(text[body]))) continue;
      if (token[0] === "_" && /\w/.test(text[start - 1] ?? "")) continue;
      let close = text.indexOf(token, body);
      while (!code && close > body && text[close - 1] === "\\")
        close = text.indexOf(token, close + token.length);
      if (close <= body || (!code && /\s/.test(text[close - 1]))) continue;
      add(text.slice(from, start), style);
      const value = text.slice(body, close);
      if (code) add(value, { ...style, code: true });
      else {
        const marks =
          token === "~~"
            ? { strike: true }
            : {
                bold: style.bold || token.length >= 2,
                italic: style.italic || token.length !== 2,
              };
        for (const run of inline(value, { ...style, ...marks }, depth + 1))
          add(run.text, run);
      }
      end = close + token.length;
    }
    from = markers.lastIndex = end;
  }
  add(text.slice(from), style);
  return runs;
}

type Spot = { run: number; at: number };
/** Where a line from `from` on has no more space. */
function full(runs: Run[], from: Spot, space: number): Spot {
  // What needs exactly this much still fits after some arithmetic.
  let left = space + 1e-6;
  let { run, at } = from;
  for (; run < runs.length; run++, at = 0) {
    const text = runs[run].text.slice(at);
    const letters = lettersOf(runs[run]);
    const fits = lengthIn(text, letters, left);
    if (fits < text.length) {
      const [first = ""] = text;
      const stuck = run === from.run && !fits;
      return { run, at: at + (stuck ? first.length : fits) };
    }
    left -= widthOf(text, letters);
  }
  return { run, at };
}
/** The last gap between two words up to there, if the line has one. */
function gap(runs: Run[], from: Spot, end: Spot): Spot {
  if (end.run === runs.length || runs[end.run].text[end.at] === " ") return end;
  let { run, at } = end;
  for (;;) {
    const found = at && runs[run].text.lastIndexOf(" ", at - 1);
    if (at && found > (run === from.run ? from.at : -1))
      return { run, at: found };
    if (run === from.run) return end;
    at = runs[--run].text.length;
  }
}
function wrap(all: Run[], space: number, literal = false): Line[] {
  const runs = all.filter((run) => run.text);
  const rows: Line[] = [];
  let from: Spot = { run: 0, at: 0 };
  do {
    const stop = full(runs, from, space);
    const end = literal ? stop : gap(runs, from, stop);
    const row: Run[] = [];
    let x = 0;
    for (let run = from.run; run <= end.run && run < runs.length; run++) {
      const text = runs[run].text.slice(
        run === from.run ? from.at : 0,
        run === end.run ? end.at : undefined,
      );
      if (!text) continue;
      const width = widthOf(text, lettersOf(runs[run]));
      row.push({ ...runs[run], text, x, width });
      x += width;
    }
    rows.push({ runs: row });
    // The next line starts with a word.
    from = end;
    while (from.run < runs.length) {
      const { run, at } = from;
      if (at === runs[run].text.length) from = { run: run + 1, at: 0 };
      else if (!literal && runs[run].text[at] === " ")
        from = { run, at: at + 1 };
      else break;
    }
  } while (from.run < runs.length);
  return rows;
}

function cells(text: string) {
  return text
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((s) => s.trim());
}

const widthOfAll = (runs: Run[]) => runs.reduce((n, run) => n + run.width, 0);
/** A column of a table is at least this wide. */
const least = 1.7;
/**
 * Gives short columns their natural width, and shares what is left among longer
 * ones. The outside edges stay flush, even when every cell is short.
 */
function share(natural: number[], space: number) {
  let left = space;
  let most = Infinity;
  for (const [i, width] of [...natural].sort((a, b) => a - b).entries()) {
    const part = left / (natural.length - i);
    if (width > part) {
      most = part;
      break;
    }
    left -= width;
  }
  const widths = natural.map((width) => Math.min(width, most));
  const spare = space - widths.reduce((a, b) => a + b, 0);
  return widths.map((width) => width + spare / widths.length);
}

function table(
  raw: string[][],
  align: string[],
  space: number,
  minWidth: number,
) {
  const rows: Line[] = [];
  const matrix = raw.map((row, i) =>
    row.map((cell) => inline(cell, { bold: i === 0 })),
  );
  const natural = align.map((_, i) =>
    Math.max(least, ...matrix.map((row) => widthOfAll(row[i]))),
  );
  const around = align.length * 2 * pad;
  const whole = natural.reduce((a, b) => a + b, around);
  const tableWidth = Math.min(space, Math.max(minWidth, whole));
  const widths = share(natural, tableWidth - around);
  for (const [i, row] of matrix.entries()) {
    const wrapped = row.map((r, j) => wrap(r, widths[j]));
    const count = Math.max(...wrapped.map((c) => c.length));
    for (let k = 0; k < count; k++) {
      const runs: Run[] = [];
      let x = 0;
      for (const [j, cell] of wrapped.entries()) {
        const marks = cell[k]?.runs ?? [];
        const room = widths[j] - widthOfAll(marks);
        const shift = align[j].endsWith(":")
          ? align[j].startsWith(":")
            ? room / 2
            : room
          : 0;
        for (const r of marks) runs.push({ ...r, x: r.x + x + pad + shift });
        x += widths[j] + 2 * pad;
      }
      rows.push({
        runs,
        kind: i === 0 ? "header" : "table",
        tableWidth,
        end: k + 1 === count,
      });
    }
  }
  return rows;
}

const literal = (text: string, code = false): Run[] => [
  { text, x: 0, width: 0, ...(code && { code }) },
];

export function markdown(
  source: string,
  /** The width of a line. */
  space: number,
  plain = false,
  minTableWidth = space,
): Line[] {
  const rows: Line[] = [];
  const lines = source.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").split("\n");
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const value = lines[i];
    if (plain) {
      rows.push(...wrap(literal(value), space));
      continue;
    }
    const ticks = value.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (ticks?.[1].startsWith(fence) && value.trim() === ticks[1]) fence = "";
      else
        for (const row of wrap(literal(value, true), space - 2 * pad, true))
          rows.push({ ...row, kind: "code" });
      continue;
    }
    if (ticks) {
      fence = ticks[1];
      continue;
    }
    if (value.includes("|") && lines[i + 1]?.includes("|")) {
      const align = cells(lines[i + 1]);
      const first = cells(value);
      if (
        align.length === first.length &&
        align.length * (least + 2 * pad) <= space &&
        align.every((s) => /^:?-+:?$/.test(s))
      ) {
        const data = [first];
        i++;
        while (lines[i + 1]?.includes("|")) {
          const row = cells(lines[i + 1]);
          if (row.length !== align.length) break;
          data.push(row);
          i++;
        }
        rows.push(...table(data, align, space, minTableWidth));
        continue;
      }
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(value)) {
      rows.push({ runs: [], kind: "rule" });
      continue;
    }
    const heading = value.match(/^ {0,3}#{1,6}\s+/);
    const quote = value.match(/^\s*>\s?/);
    const list = value.match(/^( *)([-*+]|\d{1,6}[.)])\s+/);
    const prefix = list ? (list[2].length === 1 ? "•" : list[2]) : "";
    const indent = list ? Math.min(list[1].length, 6) * 0.5 : 0;
    const mark = widthOf(prefix, { size: 1 });
    const start = list ? indent + mark + 0.5 : quote ? 1 : 0;
    const body = value.slice((heading ?? quote ?? list)?.[0].length ?? 0);
    const style = heading ? { title: true } : {};
    const wrapped = wrap(inline(body, style), space - start);
    for (const [i, line] of wrapped.entries()) {
      if (heading) line.kind = "heading";
      if (quote) line.kind = "quote";
      for (const run of line.runs) run.x += start;
      if (list && !i)
        line.runs.unshift({
          text: prefix,
          x: indent,
          width: mark,
          bold: true,
        });
      rows.push(line);
    }
  }
  return rows;
}
