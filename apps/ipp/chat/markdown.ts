// Markdown for a fixed-pitch IPP canvas. Positions and widths are in glyph
// advances, so wrapping, the scrollbar and painting share one row model.
// No HTML, image loading or navigation is delegated to the browser.
type Style = {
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

function inline(text: string, style: Style = {}, depth = 0) {
  const runs: Run[] = [];
  let x = 0;
  function add(value: string, marks: Style) {
    if (!value) return;
    const width = Array.from(value).length;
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

function wrap(runs: Run[], columns: number, literal = false): Line[] {
  columns = Math.max(1, columns);
  const chars = Array.from(runs.map((r) => r.text).join(""));
  if (!chars.length) return [{ runs: [] }];
  const rows: Line[] = [];
  let index = 0;
  for (let start = 0; start < chars.length; ) {
    let end = Math.min(start + columns, chars.length);
    if (!literal && end < chars.length && chars[end] !== " ") {
      for (let j = end - 1; j > start; j--) {
        if (chars[j] !== " ") continue;
        end = j;
        break;
      }
    }
    const row: Run[] = [];
    while (index < runs.length && runs[index].x < end) {
      const r = runs[index];
      const a = Math.max(start, r.x);
      const b = Math.min(end, r.x + r.width);
      if (b > a)
        row.push({
          ...r,
          x: a - start,
          width: b - a,
          text: chars.slice(a, b).join(""),
        });
      if (r.x + r.width > end) break;
      index++;
    }
    rows.push({ runs: row });
    start = end;
    if (!literal) while (chars[start] === " ") start++;
  }
  return rows;
}

function cells(text: string) {
  return text
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((s) => s.trim());
}

function table(
  raw: string[][],
  align: string[],
  columns: number,
  minWidth: number,
) {
  const rows: Line[] = [];
  const matrix = raw.map((row, i) =>
    row.map((cell) => inline(cell, { bold: i === 0 })),
  );
  // Give short columns their natural width and share the remainder among
  // longer ones. Keep a character of breathing room around each cell.
  const widths = align.map((_, i) =>
    Math.max(
      3,
      ...matrix.map((row) => row[i].reduce((n, run) => n + run.width, 0)),
    ),
  );
  const natural = widths.reduce((a, b) => a + b, align.length * 2);
  const tableWidth = Math.min(columns, Math.max(minWidth, natural));
  const budget = tableWidth - align.length * 2;
  for (let n = widths.reduce((a, b) => a + b, 0); n > budget; n--)
    widths[widths.indexOf(Math.max(...widths))]--;
  // Keep the outside edges flush, even when every cell is short.
  const spare = budget - widths.reduce((a, b) => a + b, 0);
  for (let j = 0; j < spare; j++) widths[j % widths.length]++;
  for (const [i, row] of matrix.entries()) {
    const wrapped = row.map((r, j) => wrap(r, widths[j]));
    const count = Math.max(...wrapped.map((c) => c.length));
    for (let k = 0; k < count; k++) {
      const runs: Run[] = [];
      let x = 0;
      for (const [j, cell] of wrapped.entries()) {
        const marks = cell[k]?.runs ?? [];
        const room = widths[j] - marks.reduce((n, r) => n + r.width, 0);
        const shift = align[j].endsWith(":")
          ? align[j].startsWith(":")
            ? room / 2
            : room
          : 0;
        for (const r of marks) runs.push({ ...r, x: r.x + x + 1 + shift });
        x += widths[j] + 2;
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

function literal(text: string) {
  return [{ text, width: Array.from(text).length, x: 0 }];
}

export function markdown(
  source: string,
  columns: number,
  plain = false,
  minTableWidth = columns,
): Line[] {
  const rows: Line[] = [];
  const lines = source.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").split("\n");
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const value = lines[i];
    if (plain) {
      rows.push(...wrap(literal(value), columns));
      continue;
    }
    const ticks = value.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (ticks?.[1].startsWith(fence) && value.trim() === ticks[1]) fence = "";
      else
        for (const row of wrap(literal(value), columns - 2, true))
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
        align.length * 5 <= columns &&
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
        rows.push(...table(data, align, columns, minTableWidth));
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
    const indent = list ? Math.min(list[1].length, 6) : 0;
    const pad = list ? indent + prefix.length + 1 : quote ? 2 : 0;
    const body = value.slice((heading ?? quote ?? list)?.[0].length ?? 0);
    const wrapped = wrap(inline(body, { bold: !!heading }), columns - pad);
    for (const [i, line] of wrapped.entries()) {
      if (heading) line.kind = "heading";
      if (quote) line.kind = "quote";
      for (const run of line.runs) run.x += pad;
      if (list && !i)
        line.runs.unshift({
          text: prefix,
          x: indent,
          width: prefix.length,
          bold: true,
        });
      rows.push(line);
    }
  }
  return rows;
}
