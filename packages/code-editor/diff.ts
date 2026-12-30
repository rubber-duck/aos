import { type Edit, replacement } from "./text";

// Which lines differ between two texts, for a person to read.

/** Lines `from` up to but not including `from + removed` give way to `added`
 * lines that begin at `to`. Both sides count from one. */
export type Hunk = { from: number; removed: number; to: number; added: number };

/** A line of a comparison. A side that does not have it has no number. */
export type Row = {
  kind: "same" | "removed" | "added" | "gap";
  before?: number;
  after?: number;
  text: string;
  /** What differs within the line, if the other side has one like it. */
  part?: { start: number; end: number };
};

export function splitLines(text: string): string[] {
  const lines = text.split("\n");
  // The break of the last line does not begin another one.
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Steps of the exact search before a stretch counts as rewritten. It only
 * decides how short the answer is. The answer is right either way. */
const effort = 4_000_000;

/** The changed stretches of two lists of lines, in order. */
export function compare(
  before: readonly string[],
  after: readonly string[],
): Hunk[] {
  // Numbers compare faster than lines.
  const known = new Map<string, number>();
  const ids = (lines: readonly string[]) =>
    Int32Array.from(lines, (line) => {
      const id = known.get(line);
      if (id !== undefined) return id;
      known.set(line, known.size);
      return known.size - 1;
    });
  const a = ids(before),
    b = ids(after);
  const hunks: Hunk[] = [];
  function changed(a0: number, a1: number, b0: number, b1: number) {
    if (a0 === a1 && b0 === b1) return;
    const last = hunks.at(-1);
    if (
      last &&
      last.from + last.removed === a0 + 1 &&
      last.to + last.added === b0 + 1
    ) {
      last.removed += a1 - a0;
      last.added += b1 - b0;
    } else
      hunks.push({
        from: a0 + 1,
        removed: a1 - a0,
        to: b0 + 1,
        added: b1 - b0,
      });
  }
  function between(a0: number, a1: number, b0: number, b1: number) {
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
      a0++;
      b0++;
    }
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
      a1--;
      b1--;
    }
    if (a0 === a1 || b0 === b1) return changed(a0, a1, b0, b1);
    // Lines that are on both sides exactly once keep a reader oriented.
    const anchors = unique(a0, a1, b0, b1);
    if (!anchors.length) return exact(a0, a1, b0, b1);
    for (const [x, y] of anchors) {
      between(a0, x, b0, y);
      a0 = x + 1;
      b0 = y + 1;
    }
    between(a0, a1, b0, b1);
  }
  function unique(a0: number, a1: number, b0: number, b1: number) {
    const seen = new Map<number, [number, number, number, number]>();
    for (let i = a0; i < a1; i++) {
      const entry = seen.get(a[i]);
      if (entry) entry[0]++;
      else seen.set(a[i], [1, i, 0, 0]);
    }
    for (let i = b0; i < b1; i++) {
      const entry = seen.get(b[i]);
      if (!entry) continue;
      entry[2]++;
      entry[3] = i;
    }
    const pairs = [...seen.values()]
      .filter(([inA, , inB]) => inA === 1 && inB === 1)
      .map(([, x, , y]): [number, number] => [x, y])
      .sort((p, q) => p[0] - q[0]);
    // The longest run of them that has the same order on both sides.
    const ends: number[] = [],
      previous: number[] = [];
    pairs.forEach(([, y], index) => {
      let low = 0,
        high = ends.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (pairs[ends[middle]][1] < y) low = middle + 1;
        else high = middle;
      }
      previous[index] = low ? ends[low - 1] : -1;
      ends[low] = index;
    });
    const run: [number, number][] = [];
    for (let at = ends.at(-1) ?? -1; at >= 0; at = previous[at])
      run.push(pairs[at]);
    return run.reverse();
  }
  /** The shortest answer, after E. W. Myers. */
  function exact(a0: number, a1: number, b0: number, b1: number) {
    const n = a1 - a0,
      m = b1 - b0;
    const middle = n + m + 1;
    const reach = new Int32Array(2 * (n + m) + 3);
    const trace: Int32Array[] = [];
    let spent = 0,
      found = false;
    for (let d = 0; d <= n + m && !found; d++) {
      trace.push(reach.slice(middle - d - 1, middle + d + 2));
      for (let k = -d; k <= d; k += 2) {
        let x =
          k === -d || (k !== d && reach[middle + k - 1] < reach[middle + k + 1])
            ? reach[middle + k + 1]
            : reach[middle + k - 1] + 1;
        while (x < n && x - k < m && a[a0 + x] === b[b0 + x - k]) x++;
        reach[middle + k] = x;
        if (x >= n && x - k >= m) {
          found = true;
          break;
        }
      }
      spent += 2 * d + 3;
      if (spent > effort) break;
    }
    if (!found) return changed(a0, a1, b0, b1);
    const steps: [number, number, number, number][] = [];
    let x = n,
      y = m;
    for (let d = trace.length - 1; d > 0; d--) {
      const row = trace[d];
      const at = (k: number) => row[k + d + 1];
      const k = x - y;
      const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
      const from = down ? k + 1 : k - 1;
      const px = at(from),
        py = px - from;
      steps.push(down ? [px, px, py, py + 1] : [px, px + 1, py, py]);
      x = px;
      y = py;
    }
    for (const [x0, x1, y0, y1] of steps.reverse())
      changed(a0 + x0, a0 + x1, b0 + y0, b0 + y1);
  }
  between(0, a.length, 0, b.length);
  return hunks;
}

/**
 * The edits that lead from one text to another. Lines that are the same in both
 * stay out of them, so whatever belongs to such a line keeps its place.
 */
export function revision(from: string, to: string): Edit[] {
  const [all] = replacement(from, to);
  if (!all) return [];
  const old = from.slice(all.start, all.end);
  if (!old.includes("\n") || !all.text.includes("\n")) return [all];
  // Whole lines around what differs. Before and after them both are the same.
  const start = all.start && from.lastIndexOf("\n", all.start - 1) + 1;
  const next = from.indexOf("\n", all.end);
  const end = next === -1 ? from.length : next;
  const before = from.slice(start, end).split("\n"),
    after = to.slice(start, to.length - (from.length - end)).split("\n");
  const starts: number[] = [];
  let at = start;
  for (const line of before) {
    starts.push(at);
    at += line.length + 1;
  }
  const ending = (line: number) => starts[line] + before[line].length;
  const edits: Edit[] = [];
  const replace = (from: number, old: string, text: string) => {
    for (const edit of replacement(old, text))
      edits.push({ ...edit, start: from + edit.start, end: from + edit.end });
  };
  for (const { from: one, removed, to: other, added } of compare(
    before,
    after,
  )) {
    const line = one - 1;
    const lines = after.slice(other - 1, other - 1 + added);
    if (removed === added)
      for (let i = 0; i < removed; i++)
        replace(starts[line + i], before[line + i], lines[i]);
    else if (removed && added)
      replace(
        starts[line],
        before.slice(line, line + removed).join("\n"),
        lines.join("\n"),
      );
    else if (added && line < before.length)
      edits.push({
        start: starts[line],
        end: starts[line],
        text: `${lines.join("\n")}\n`,
      });
    else if (added) {
      const last = ending(before.length - 1);
      edits.push({ start: last, end: last, text: `\n${lines.join("\n")}` });
    } else if (line + removed < before.length)
      edits.push({
        start: starts[line],
        end: starts[line + removed],
        text: "",
      });
    else
      edits.push({
        start: ending(line - 1),
        end: ending(line + removed - 1),
        text: "",
      });
  }
  return edits;
}

/** Where two versions of a line differ. Nothing if they have little in common. */
export function partsOf(
  before: string,
  after: string,
):
  | [{ start: number; end: number }, { start: number; end: number }]
  | undefined {
  const most = Math.min(before.length, after.length);
  let start = 0;
  while (start < most && before[start] === after[start]) start++;
  let same = 0;
  while (
    same < most - start &&
    before[before.length - 1 - same] === after[after.length - 1 - same]
  )
    same++;
  const shared = before.slice(0, start) + before.slice(before.length - same);
  if (shared.trim().length * 3 < Math.max(before.trim().length, 1)) return;
  return [
    { start, end: before.length - same },
    { start, end: after.length - same },
  ];
}

/** The changes with some lines around them. What is left out is one gap. */
export function rows(
  before: readonly string[],
  after: readonly string[],
  hunks: readonly Hunk[],
  around = 3,
): Row[] {
  const result: Row[] = [];
  // The next line of the new text that has not been written.
  let next = 1,
    offset = 0;
  const same = (from: number, to: number) => {
    for (let line = from; line <= to; line++)
      result.push({
        kind: "same",
        before: line + offset,
        after: line,
        text: after[line - 1],
      });
  };
  const context = (until: number, last: boolean) => {
    // What follows the change before, and what leads to the next one.
    const first = next === 1 && !result.length;
    const lead = last ? until + 1 : Math.max(next, until - around + 1);
    const trail = first ? next - 1 : Math.min(until, next + around - 1);
    if (trail + 1 >= lead - 1 && !last && !first) same(next, until);
    else {
      same(next, trail);
      const hidden = lead - trail - 1;
      if (hidden > 0)
        result.push({
          kind: "gap",
          text: `${hidden} ${hidden === 1 ? "line" : "lines"}`,
        });
      same(lead, until);
    }
  };
  for (const { from, removed, to, added } of hunks) {
    context(to - 1, false);
    const pairs = removed === added;
    const parts = pairs
      ? Array.from({ length: removed }, (_, i) =>
          partsOf(before[from - 1 + i], after[to - 1 + i]),
        )
      : [];
    for (let i = 0; i < removed; i++)
      result.push({
        kind: "removed",
        before: from + i,
        text: before[from - 1 + i],
        ...(parts[i] && { part: parts[i]?.[0] }),
      });
    for (let i = 0; i < added; i++)
      result.push({
        kind: "added",
        after: to + i,
        text: after[to - 1 + i],
        ...(parts[i] && { part: parts[i]?.[1] }),
      });
    next = to + added;
    offset = from + removed - next;
  }
  if (hunks.length) context(after.length, true);
  return result;
}
