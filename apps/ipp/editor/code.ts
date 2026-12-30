import {
  type Block,
  type By,
  colour,
  type Kind,
  languageOf,
  rest,
  type Row,
  type Token,
} from "@aos/code-editor";
import { element, type SemanticNode } from "@aos/semantic-vocabulary";
import type { Buffer } from "./buffer";
import { type Diff, type Editor, nameOf, offered } from "./model";
import { advance, type Ink, Page } from "./page";
import { measure, type Viewport, whole } from "./viewport";
import { hiddenIn, spread, Wrap } from "./wrap";

/** The kinds of words, in tones that stand for nothing else in AOS. */
const tones: Partial<Record<Kind, string>> = {
  comment: "#6f8d95",
  string: "#c3b5e2",
  number: "#e0b3c9",
  constant: "#e0b3c9",
  keyword: "#8db4ea",
  type: "#a9d0d8",
  property: "#c9dadc",
  tag: "#8db4ea",
  heading: "#f1f8f6",
  punctuation: "#93a9af",
};
/** Paper, not light: which side of a comparison a line is on. */
const ground = { added: "#14343b", removed: "#2c2029" };
const part = { added: "#1f5a63", removed: "#523440" };
const chosen = "#1f6679";

/** What is drawn where, so that a pointer in it can be understood. */
export type Shown = {
  top: number;
  row: number;
  /** Where the letters begin, and how wide one is. */
  left: number;
  letter: number;
  view?: Viewport;
  wrap?: Wrap;
  diff?: Diff;
  /** What each row shows: a line of the text or of the comparison. */
  rows: { line?: number; part: number; index?: number }[];
};

/** Coloured words of one row, as one text for each colour. */
function letters(
  page: Page,
  shown: Shown,
  y: number,
  slot: string,
  chars: readonly string[],
  colours: readonly (string | number[])[],
  size: number,
): void {
  const layers = new Map<string | number[], string[]>();
  chars.forEach((char, i) => {
    if (char === " ") return;
    const layer = layers.get(colours[i]) ?? [];
    layers.set(colours[i], layer);
    while (layer.length < i) layer.push(" ");
    layer.push(char);
  });
  for (const [color, layer] of layers) {
    const start = layer.findIndex((char) => char !== " ");
    page.text(
      shown.left + start * shown.letter,
      y + (shown.row - size * 1.12) / 2,
      layer.slice(start).join(""),
      { size, color, key: `${slot}/${[...layers.keys()].indexOf(color)}` },
    );
  }
}

/** How much of a window there is, and how much stands around its text. */
export type Size = {
  cells: number;
  rows: number;
  large: boolean;
  /** It is the only panel in view, so it leads to the others. */
  alone: boolean;
  /** One line with a name, and the text. */
  bare?: boolean;
};

/** The file that is open, or the comparison of it. */
export function codePane(
  editor: Editor,
  ink: Ink,
  size: Size,
): { page: Page; shown: Shown } {
  const page = new Page(ink, size.cells, size.rows, size.large);
  const { width, row, edge } = page;
  const { buffer } = editor;
  const comparing = editor.view === "changes" ? editor.diff : undefined;
  const file = comparing?.file ?? editor.file ?? "";
  const bare = size.bare && !!file;
  let y = bare ? nameLine(editor, page, file) : tools(editor, page, size, file);
  y = bars(editor, page, y);
  const font = size.large ? 16 : 11.5;
  const shown: Shown = {
    top: y + 4,
    row: size.large ? 25 : 16.5,
    left: 0,
    letter: font * advance,
    rows: [],
  };
  if (!buffer && !comparing) {
    const lines = editor.loaded
      ? ["Open a file on the left,", "or type its name below."]
      : ["Opening the project…"];
    if (editor.loaded && size.alone) lines[0] = "Open a file from the list,";
    lines.forEach((line, i) => {
      page.line(edge * 2, y + 30 + i * row * 1.2, line, { color: ink.neutral });
    });
    return { page, shown };
  }
  const fit = Math.max(
    1,
    Math.floor((page.height - 4 - shown.top) / shown.row),
  );
  const area = {
    x: 0,
    y: shown.top,
    width,
    height: fit * shown.row,
  };
  const nodes = comparing
    ? comparison(editor, page, shown, fit, font)
    : buffer
      ? text(editor, whole(buffer), page, shown, fit)
      : [];
  page.elements.push(
    element("group", `code:${file}`, comparing ? `Changes in ${file}` : file, {
      at: area,
      children: nodes,
    }),
  );
  if (editor.typing && !comparing)
    page.parts.push({
      x: 3,
      y: shown.top - 2,
      width: width - 6,
      height: area.height + 4,
      finish: "focus",
      of: "text",
      layer: 6,
    });
  return { page, shown };
}

/**
 * One line that says which code this is. `facts` stand behind the name. It
 * answers with where the text can begin.
 */
export function caption(
  page: Page,
  {
    file,
    lines,
    facts = [],
    left = page.edge,
    right = page.width - page.edge,
  }: {
    file: string;
    lines?: string;
    facts?: { text: string; color: number[] | string }[];
    /** What is left of the one and right of the other is taken. */
    left?: number;
    right?: number;
  },
): number {
  const { row, small, ink } = page;
  const slash = file.lastIndexOf("/") + 1;
  let x = left;
  const say = (text: string, options: Parameters<Page["line"]>[3] = {}) => {
    x += page.line(x, 2, text, { ...options, room: right - x });
  };
  say(file.slice(slash));
  if (lines) say(`:${lines}`, { color: ink.neutral });
  for (const { text, color } of facts) {
    x += small;
    say(text, { size: small, color });
  }
  x += small;
  say(file.slice(0, Math.max(0, slash - 1)), {
    size: small,
    color: ink.neutral,
  });
  page.rule(row + 4);
  return row + 5;
}

/** All that is left above a bare text. A press on it brings the rest back. */
function nameLine(editor: Editor, page: Page, file: string): number {
  const { width, row, ink, small, edge } = page;
  const comparing = editor.view === "changes";
  const entry = editor.state(file);
  const change = editor.change(file);
  const errors = entry?.problems.errors ?? 0;
  // All of the line is the button.
  const at = { x: 0, y: 0, width, height: row + 4 };
  const tip = "Show the other panels";
  const glyph = Math.round(row * 0.6);
  page.press("bare", at, { tip, keeps: true });
  page.elements.push(element("button", "bare", tip, { at }));
  page.box(width - row, (row + 4 - glyph) / 2, glyph, glyph, {
    finish: "panelsIcon",
    color: ink.neutral,
    layer: 3,
    key: "bare",
  });
  let right = width - row - 4;
  const button = (action: string, label: string) => {
    right -= page.widthOf(label, small) + small * 1.5;
    page.button(action, label, right, 0, { height: row + 4 });
    right -= 5;
  };
  // What waits for the user is not hidden, and neither is the way out of a
  // comparison.
  const waits = editor.proposals.filter(([, p]) => p.state === "open").length;
  if (waits) button("page:review", `Review ${waits}`);
  if (comparing) button("view:code", "Back to the text");
  return caption(page, {
    file,
    right: right - edge,
    facts: [
      ...(entry?.unsaved ? [{ text: "not saved", color: ink.accent }] : []),
      ...(errors
        ? [
            {
              text: errors === 1 ? "1 error" : `${errors} errors`,
              color: ink.error,
            },
          ]
        : []),
      ...(change
        ? [
            {
              text: `+${change.added} −${change.removed}`,
              color: ink.neutral,
            },
          ]
        : []),
    ],
  });
}

/**
 * The way back, the files that are open and what can be done with this one. On
 * a phone it takes two rows.
 */
function tools(editor: Editor, page: Page, size: Size, file: string): number {
  const { width, bar, edge, small } = page;
  const { project, diff, buffer } = editor;
  const comparing = editor.view === "changes" ? diff : undefined;
  page.header();
  const y = size.large ? bar + 2 : 0;
  const h = size.large ? 48 : bar;
  let left = 4,
    right = width - 4,
    // Above the ground of the first row there is only room for the files.
    end = right;
  if (size.alone) {
    page.icon("page:files", "historyIcon", "Files", 0, 0);
    left = bar;
    const waits = editor.proposals.filter(([, p]) => p.state === "open").length;
    const label = waits ? `Review ${waits}` : "Review";
    const wide = page.widthOf(label, small) + small * 1.5;
    end -= wide + 4;
    page.button("page:review", label, end + 4, 2, { height: bar - 3 });
    if (!size.large) right = end;
  }
  const icon = (
    action: string,
    name: string,
    label: string,
    x: number,
    off = false,
    keeps = false,
  ) => {
    const size = h * 0.8;
    const at = y + (h - size) / 2;
    page.icon(action, name, label, x, at, { size, off, keeps });
    return size;
  };
  let x = size.large ? 2 : left;
  x += icon("back", "backIcon", "Back to where you were", x, !project?.back);
  x += icon("forward", "nextIcon", "Forward again", x, !project?.forward);
  if (file) {
    const step = h * 0.8;
    right -= step;
    icon("bare", "panelsIcon", "Show only the text", right, false, true);
    if (buffer && !comparing && buffer.blocks.size) {
      const open = buffer.folds.blocks.length > 0;
      right -= step;
      const [action, name, label] = open
        ? ["unfoldall", "unfoldIcon", "Unfold all blocks"]
        : ["foldall", "foldIcon", "Fold all blocks"];
      icon(action, name, label, right, false, true);
    }
    right -= 6;
    if (editor.state(file)?.unsaved) {
      right -= page.widthOf("Save", small) + small * 1.5;
      page.button("save", "Save", right, y + 3, {
        height: h - 5,
        finish: "primary",
      });
      right -= 6;
    }
    const change = editor.change(file);
    if (project?.git && (change || comparing)) {
      const count = change ? ` +${change.added} −${change.removed}` : "";
      const w = page.widthOf(`Code Changes${count}`, small) + small * 2.7;
      right -= w;
      const inset = size.large ? 4 : 5;
      page.choice(
        "view",
        "Show the text or its changes",
        [
          { action: "view:code", label: "Code", on: !comparing },
          {
            action: "view:changes",
            label: `Changes${count}`,
            on: comparing?.of === "base",
          },
        ],
        right,
        y + inset,
        w,
        h - inset * 2,
      );
      right -= 6;
    }
  }
  if (!size.large) {
    tabs(editor, page, x + 4, right);
    return bar + 1;
  }
  tabs(editor, page, left, end);
  // The tab has the name.
  page.line(x + 4, y, file.slice(0, Math.max(0, file.lastIndexOf("/"))), {
    height: h,
    size: small,
    color: page.ink.neutral,
    room: right - x - 4 - edge,
  });
  page.rule(y + h);
  return y + h + 1;
}

/** Files that are open, as many as fit around the one in view. */
function tabs(editor: Editor, page: Page, left: number, right: number): void {
  const { bar, ink } = page;
  const names = editor.tabs;
  const widthOf = (file: string) =>
    page.widthOf(tabName(file, names)) + bar + 12;
  // Those around the one that is open, as many as fit.
  const here = Math.max(0, names.indexOf(editor.file ?? ""));
  let from = here,
    to = here + 1,
    used = names.length ? widthOf(names[here]) : 0;
  for (;;) {
    const next =
      to < names.length && used + widthOf(names[to]) <= right - left
        ? to++
        : from > 0 && used + widthOf(names[from - 1]) <= right - left
          ? --from
          : undefined;
    if (next === undefined) break;
    used += widthOf(names[next]);
  }
  let x = left;
  for (const file of names.slice(from, to)) {
    const w = Math.min(widthOf(file), right - left);
    const on = file === editor.file;
    const entry = editor.state(file);
    const at = { x, y: 3, width: w - 3, height: bar - 5 };
    if (on) page.box(at.x, at.y, at.width, at.height, { finish: "current" });
    page.press(`tab:${file}`, at, { tip: file });
    page.line(x + 8, 1, tabName(file, names), {
      height: bar,
      room: w - bar - 6,
      color: entry?.problems.errors ? ink.error : on ? ink.text : ink.neutral,
    });
    // The dot of a text that is not on the disk becomes the way to close it.
    page.icon(
      `close:${file}`,
      "closeIcon",
      `Close ${file}`,
      x + w - bar + 1,
      2,
      { size: bar - 4 },
    );
    if (entry?.unsaved)
      page.line(x + w - bar - 3, 1, "•", { height: bar, color: ink.accent });
    page.elements.push(
      element("item", `tab:${file}`, file, {
        kind: "tab",
        at,
        state: {
          selected: on,
          status: entry?.conflict
            ? "conflict"
            : entry?.unsaved
              ? "unsaved"
              : "",
        },
      }),
    );
    x += w;
  }
}
/** The name of a file, with its folder if another tab has the same one. */
function tabName(file: string, all: readonly string[]): string {
  const parts = file.split("/");
  const name = parts.at(-1) as string;
  const twice = all.some(
    (other) => other !== file && other.endsWith(`/${name}`),
  );
  return twice && parts.length > 1 ? parts.slice(-2).join("/") : name;
}

/** What needs an answer or was just said, above the text. */
function bars(editor: Editor, page: Page, y: number): number {
  const { width, edge, ink, row, small } = page;
  const { file, offer, notice } = editor;
  const entry = file === null ? undefined : editor.state(file);
  const bar = (
    id: string,
    text: string,
    actions: { action: string; label: string }[],
    { waits = false, bad = false } = {},
  ) => {
    const h = row + 6;
    page.box(4, y + 2, width - 8, h - 2, {
      finish: waits ? "attention" : "row",
      key: id,
    });
    let right = width - edge;
    for (const { action, label } of [...actions].reverse()) {
      right -= page.widthOf(label, small) + small * 1.5;
      page.button(action, label, right, y + 2, { height: h - 3 });
      right -= 5;
    }
    page.line(edge + 2, y, text, {
      height: h,
      room: right - edge - 6,
      color: bad ? ink.error : ink.text,
    });
    page.elements.push(
      element("text", id, text, {
        at: { x: 4, y, width: width - 8, height: h },
        state: { attention: waits },
      }),
    );
    y += h + 1;
  };
  if (entry?.conflict)
    bar(
      "conflict",
      "Another program changed this file.",
      [
        { action: "disk", label: "Compare" },
        { action: "keep", label: "Keep mine" },
        { action: "discard", label: "Take theirs" },
      ],
      { waits: true },
    );
  if (offer)
    bar(
      "offer",
      offered(offer),
      [
        { action: "go", label: "Go there" },
        { action: "stay", label: "Stay" },
      ],
      { waits: true },
    );
  if (editor.view === "changes" && typeof editor.diff?.of === "object") {
    const id = editor.diff.of.proposal;
    const [, proposal] = editor.proposals.find(([p]) => p === id) ?? [];
    if (proposal) {
      const open = proposal.state === "open";
      bar(
        `proposed:${id}`,
        `${nameOf(proposal.by)} proposes: ${proposal.title}${open ? "" : ` (${proposal.state})`}`,
        open
          ? [
              { action: `accept:${id}`, label: "Accept" },
              { action: `reject:${id}`, label: "Reject" },
            ]
          : [{ action: "view:code", label: "Back to the text" }],
        { waits: open },
      );
    }
  }
  if (notice)
    bar("notice", notice.text, notice.actions ?? [], { bad: notice.bad });
  return y;
}

/** Move the text so that its caret shows, with something around a far one. */
function bring(view: Viewport, wrap: Wrap, fit: number): void {
  const { folds, buffer } = view;
  const { lines } = buffer;
  const within = (line: number) =>
    folds.first(Math.max(folds.from, Math.min(folds.to, line)));
  const line = within(lines.point(buffer.head).line);
  /** The first line from which this many rows reach to the end of `to`. */
  const back = (to: number, rows: number) => {
    let top = to;
    for (let left = rows - wrap.rows(to); top > folds.from; ) {
      const above = folds.previous(top);
      left -= wrap.rows(above);
      if (left < 0) break;
      top = above;
    }
    return top;
  };
  const lowest = back(line, fit);
  const far = (from: number, to: number) => folds.index(to) - folds.index(from);
  if (far(line, view.top) < 3 && far(view.top, lowest) < 3) {
    view.top = Math.min(line, Math.max(lowest, view.top));
    return;
  }
  const begins = Math.max(lowest, within(lines.point(buffer.start).line));
  const above = back(begins, Math.max(1, Math.floor(fit / 3)));
  // The end of the text stays at the lower edge.
  const end = back(folds.first(folds.to), fit);
  view.top = Math.max(lowest, Math.min(above, end));
}

/**
 * The lines of a file with everything that is said about them, in `fit` rows
 * from `shown.top` on.
 */
export function text(
  editor: Editor,
  view: Viewport,
  page: Page,
  shown: Shown,
  fit: number,
): SemanticNode[] {
  const { ink, width, large, small } = page;
  const { id, buffer, folds, focus } = view;
  const { lines, file, blocks } = buffer;
  const { letter, row, top } = shown;
  const { font, aside, gutter, margin } = measure(view, large);
  shown.left = gutter;
  shown.view = view;
  const until = (free: number) => width - free - (view.aside ?? 0);
  const wrapped = (free: number) =>
    new Wrap(view, Math.floor((until(free) - gutter) / letter), fit - 1);
  let wrap = wrapped(margin.none);
  /** Whether every line is in view, so there is nothing to scroll. */
  const fits = () => {
    if (view.bar || folds.shown > fit) return false;
    let rows = 0;
    for (let line = folds.from; line <= folds.to; line = folds.next(line))
      rows += wrap.rows(line);
    return rows <= fit;
  };
  const all = fits();
  const barred = !all && view.bar !== "never";
  if (barred) wrap = wrapped(margin.bar);
  const end = until(barred ? margin.bar : margin.none);
  shown.wrap = wrap;
  view.top = all
    ? folds.from
    : folds.first(Math.max(folds.from, Math.min(folds.to, view.top)));
  if (focus) {
    if (editor.covered && !all) bring(view, wrap, fit);
    editor.covered = false;
  }
  const max = all ? 0 : folds.shown - 1;
  const range = {
    id,
    position: folds.index(view.top),
    max: Math.max(1, max),
    step: row,
  };
  page.press(
    id,
    { x: 0, y: top, width: end + 4, height: fit * row },
    { select: id, ...(max && { scroll: range }) },
  );

  // Which line begins in which row.
  const first = new Map<number, number>();
  for (
    let line = view.top;
    line <= folds.to && shown.rows.length < fit;
    line = folds.next(line)
  ) {
    first.set(line, shown.rows.length);
    const count = wrap.rows(line);
    for (let part = 0; part < count && shown.rows.length < fit; part++)
      shown.rows.push({ line, part });
  }
  const last = shown.rows.at(-1)?.line ?? view.top;
  if (focus) editor.span = [view.top, folds.last(last)];
  /** The rows of these lines. What is folded shows at the line that stays. */
  const inView = (from: number, to: number) => {
    const begins = Math.max(folds.first(from), view.top);
    const start = first.get(begins);
    if (start === undefined || folds.first(to) < begins) return;
    const stop = first.get(folds.next(to)) ?? shown.rows.length;
    return { y: top + start * row, height: (stop - start) * row };
  };

  const nodes: SemanticNode[] = [];
  /** What stands behind the end of a line. */
  const said = new Map<number, { text: string; color: number[] | string }[]>();
  const say = (at: number, text: string, color: number[] | string) => {
    const line = folds.first(at);
    said.set(line, [...(said.get(line) ?? []), { text, color }]);
  };
  const lit = (by: By) => (by.kind === "user" ? ink.accent : ink.text);

  // Areas that an agent points at are white, and what the user said is cyan.
  const area = (
    key: string,
    from: number,
    to: number,
    color: number[] | string,
    strong = true,
  ) => {
    const at = inView(from, to);
    if (!at) return;
    page.box(gutter - 5, at.y, end - gutter + 9, at.height, {
      color,
      // Light adds up, so a little white is already bright on this ground.
      alpha: strong ? 0.022 : 0.009,
      key: `area/${key}`,
    });
    page.box(gutter - 7, at.y, large ? 3 : 2, at.height, {
      color,
      layer: 3,
      key: `edge/${key}`,
    });
    return {
      x: gutter - 7,
      y: at.y,
      width: end - gutter + 11,
      height: at.height,
    };
  };
  const lineSpan = ({
    start,
    end,
  }: {
    start: { line: number };
    end: { line: number; column: number };
  }) =>
    [
      start.line,
      end.column === 1 && end.line > start.line ? end.line - 1 : end.line,
    ] as const;
  for (const [id, mark] of editor.marks) {
    if (mark.file !== file || mark.lost) continue;
    const [from, to] = lineSpan(mark.range);
    const at = area(`mark-${id}`, from, to, lit(mark.by));
    if (!at) continue;
    say(
      Math.max(from, view.top),
      `${nameOf(mark.by)}: ${mark.note}`,
      lit(mark.by),
    );
    nodes.push(
      element("group", `mark:${id}`, mark.note || "Marked lines", {
        kind: "marked code",
        at,
      }),
    );
  }
  for (const [id, comment] of editor.comments) {
    if (
      comment.file !== file ||
      comment.lost ||
      comment.resolved ||
      comment.thread
    )
      continue;
    const [from, to] = lineSpan(comment.range);
    const at = area(`comment-${id}`, from, to, lit(comment.by), false);
    if (!at) continue;
    const answers = editor.comments.filter(([, c]) => c.thread === id).length;
    say(
      Math.max(from, view.top),
      `${nameOf(comment.by)}: ${comment.text.replace(/\s+/g, " ")}${answers ? ` (${answers})` : ""}`,
      lit(comment.by),
    );
    nodes.push(
      element("item", `comment:${id}`, comment.text, {
        kind: "commented code",
        at,
        state: { detail: `by ${nameOf(comment.by)}, ${answers} answers` },
      }),
    );
  }
  for (const { line, by, text } of view.notes ?? []) say(line, text, lit(by));
  const { shown: show } = editor;
  if (show?.file === file) {
    const [from, to] = lineSpan(show.range);
    if (area("show", from, to, lit(show.by)) && show.note)
      say(from, `${nameOf(show.by)}: ${show.note}`, lit(show.by));
  }
  for (const [address, agent] of editor.agents) {
    if (agent.file !== file) continue;
    const at = inView(agent.from, agent.to);
    if (!at) continue;
    // Where an agent is, beside the numbers.
    page.box(2, at.y, large ? 3 : 2, at.height, {
      color: ink.text,
      alpha: 0.7,
      layer: 3,
      key: `agent/${address}`,
    });
  }

  // Lines that are not as they were.
  const changes = new Map<number, "added" | "removed">();
  const changed = view.changes ?? editor.changes;
  if (changed?.file === file) {
    let next = 1;
    for (const { kind, after } of changed.rows) {
      if (kind === "added" && after) changes.set(after, "added");
      if (kind === "removed" && !changes.has(next))
        changes.set(next, "removed");
      if (after) next = after + 1;
    }
  }
  const everywhere = [...changes.keys()];
  // A folded block has the sign of what changed in it.
  for (const { from, to } of folds.blocks)
    if (!changes.has(from) && everywhere.some((at) => at > from && at <= to))
      changes.set(from, "added");
  // It also says what is wrong in it.
  const wrong = new Map<number, typeof buffer.problems>();
  for (const found of buffer.problems) {
    const line = folds.first(lines.point(found.start).line);
    if (found.problem.severity !== "error" || !folds.begins(line)) continue;
    if (folds.hides(lines.point(found.start).line))
      wrong.set(line, [...(wrong.get(line) ?? []), found]);
  }

  const caret = focus ? lines.point(buffer.head).line : 0;
  const selected = focus && buffer.end > buffer.start;
  for (const [line, slot] of first) {
    const { chars, columns } = spread(lines.line(line));
    const start = lines.start(line);
    const count = Math.min(wrap.rows(line), fit - slot);
    const y = top + slot * row;
    const name = `l${folds.index(line) % (fit + 1)}`;
    const block = blocks.get(line);
    const folded = folds.begins(line);
    if (line === caret && buffer.start === buffer.end)
      page.box(gutter - 5, y, end - gutter + 9, count * row, {
        color: ink.surface,
        key: "here",
      });
    const number = String(line);
    if (view.numbers)
      page.line(gutter - aside - number.length * letter, y, number, {
        size: font,
        height: row,
        color: line === caret ? ink.neutral : ink.line,
        key: `n${name}`,
      });
    if (block && (view.signs || folded)) {
      const size = large ? 12 : 8;
      page.box(gutter - aside + 3, y + (row - size) / 2, size, size, {
        finish: folded ? "nextIcon" : "expandIcon",
        color: folded ? ink.text : ink.line,
        layer: 3,
        key: `f${name}`,
      });
      page.press(
        `fold:${id}:${line}`,
        {
          x: large ? 0 : gutter - aside,
          y,
          width: large ? gutter - 6 : aside - 8,
          height: row,
        },
        { tip: folded ? "Unfold" : "Fold", keeps: true },
      );
    }
    const change = changes.get(line);
    if (change)
      page.box(
        gutter - (large ? 12 : 10),
        change === "added" ? y : y - 1.5,
        change === "added" ? 2 : 6,
        change === "added" ? count * row : 2,
        {
          color: change === "added" ? "#4f8f99" : "#8f5d70",
          layer: 2,
          key: `c${name}`,
        },
      );

    const colours: (string | number[])[] = Array(chars.length).fill(ink.text);
    for (const token of buffer.tokens(line)) {
      const tone = tones[token.kind];
      if (tone) colours.fill(tone, columns[token.start], columns[token.end]);
    }
    // The selection, and what is wrong here, over the rows of the line.
    const stretch = (
      from: number,
      to: number,
      draw: (x: number, y: number, width: number) => void,
      least = 0,
    ) => {
      const a =
        columns[Math.max(0, Math.min(from - start, columns.length - 1))];
      let b = columns[Math.max(0, Math.min(to - start, columns.length - 1))];
      // A line break that is selected shows as half a letter.
      if (to > start + columns.length - 1) b += 0.5;
      if (b - a < least) b = a + least;
      for (let part = 0; part < count; part++) {
        const left = Math.max(a, part * wrap.width),
          right = Math.min(b, (part + 1) * wrap.width + 0.5);
        if (right > left)
          draw(
            gutter + (left - part * wrap.width) * letter,
            y + part * row,
            (right - left) * letter,
          );
      }
    };
    const stop = lines.end(line);
    if (selected && buffer.start <= stop && buffer.end > start)
      stretch(buffer.start, Math.min(buffer.end, stop + 1), (x, y, w) => {
        page.box(x, y, w, row, {
          color: chosen,
          layer: 2,
          alpha: 0.85,
          key: `s${name}`,
        });
      });
    for (const { start: from, end: to, problem } of buffer.problems) {
      if (from > stop || to < start || (to === start && from < start)) continue;
      const bad = problem.severity === "error";
      const color = bad ? ink.error : ink.neutral;
      stretch(
        from,
        to,
        (x, y, w) => {
          page.box(x, y + row - 2, w, large ? 2 : 1.3, {
            color,
            layer: 3,
            key: `p${name}`,
          });
        },
        1,
      );
      if (from >= start) say(line, problem.message.split("\n")[0], color);
    }
    for (let part = 0; part < count; part++) {
      const from = part * wrap.width,
        to = from + wrap.width;
      letters(
        page,
        shown,
        y + part * row,
        `${name}.${part}`,
        chars.slice(from, to),
        colours.slice(from, to),
        font,
      );
    }
    const inside = wrong.get(line);
    if (inside) {
      const [{ start, problem }] = inside;
      const where = lines.point(start).line;
      const count = inside.length;
      const words = problem.message.split("\n")[0];
      say(
        line,
        `${count === 1 ? "Error" : `${count} errors, the first`} in line ${where}: ${words}`,
        ink.error,
      );
    }
    const used = chars.length - (wrap.rows(line) - 1) * wrap.width;
    let x = gutter + Math.max(0, used) * letter;
    // The end of a line can be below the last row in view.
    const ends = count === wrap.rows(line);
    if (folded && ends)
      x = stands(page, shown, view, folded, {
        x: x + letter / 2,
        y: y + (count - 1) * row,
        end,
        font,
        name,
        bad: !!inside,
        chosen: selected && buffer.start <= stop && buffer.end > stop,
      });
    const notes = said.get(line);
    if (notes && ends) {
      x += 3 * letter;
      notes.forEach(({ text, color }, i) => {
        if (end - x > 60)
          x +=
            12 +
            page.line(x, y + (count - 1) * row, text, {
              size: small,
              height: row,
              color,
              room: end - x,
              key: `m${name}/${i}`,
            });
      });
    }
    nodes.push(
      element(
        "item",
        `line:${file}:${line}`,
        `${line} ${lines.line(line).trim().slice(0, 160)}${folded ? " …" : ""}`,
        {
          kind: "line of code",
          at: {
            x: gutter - 5,
            y,
            width: end - gutter + 9,
            height: count * row,
          },
          state: {
            selected: selected
              ? buffer.start <= stop && buffer.end > start
              : line === caret,
            detail: [
              ...(folded ? [`folded up to line ${folded.to}`] : []),
              ...(notes ?? []).map((note) => note.text),
            ]
              .join(" · ")
              .slice(0, 200),
          },
        },
      ),
    );
  }
  // The caret. It is dim while the keyboard is somewhere else.
  const at = wrap.find(buffer.head);
  const slot = first.get(at.line);
  if (focus && slot !== undefined && slot + at.row < shown.rows.length)
    page.box(
      gutter + at.column * letter - 0.7,
      top + (slot + at.row) * row + 1,
      large ? 2.4 : 1.5,
      row - 2,
      {
        color: ink.accent,
        alpha: editor.typing ? 1 : 0.4,
        layer: 5,
        key: "caret",
      },
    );

  // Beside the thumb: where in the file something is.
  if (max > 0 && view.bar !== "never") {
    const track = fit * row;
    const count = folds.shown;
    page.bars(range, top, track, Math.min(fit, count), count + fit);
    const tick = (at: number, color: number[] | string, key: string) =>
      page.box(
        width - (large ? 26 : 16),
        top + (track * at) / count,
        large ? 8 : 5,
        2,
        { color, layer: 3, key },
      );
    const drawn = new Set<string>();
    const once = (line: number, color: number[] | string, kind: string) => {
      if (line < folds.from || line > folds.to) return;
      const place = folds.index(line);
      const at = Math.round((track * place) / count / 2);
      if (drawn.has(`${kind}${at}`)) return;
      drawn.add(`${kind}${at}`);
      tick(place, color, `tick/${kind}`);
    };
    for (const line of changes.keys()) once(line, "#4f8f99", "change");
    for (const [, mark] of editor.marks)
      if (mark.file === file && !mark.lost)
        once(mark.range.start.line, lit(mark.by), "mark");
    for (const [, comment] of editor.comments)
      if (comment.file === file && !comment.resolved && !comment.lost)
        once(comment.range.start.line, lit(comment.by), "comment");
    for (const { start, problem } of buffer.problems)
      if (problem.severity === "error")
        once(lines.point(start).line, ink.error, "error");
  }
  return nodes;
}

/**
 * What stands for the hidden lines of a block: how many they are, and the end
 * of it. Pressing it unfolds the block. It answers with where that ends.
 */
function stands(
  page: Page,
  shown: Shown,
  { id, buffer }: Viewport,
  block: Block,
  at: {
    x: number;
    y: number;
    end: number;
    font: number;
    name: string;
    bad: boolean;
    chosen: boolean;
  },
): number {
  const { ink, small } = page;
  const { row, letter } = shown;
  const { y, end, name } = at;
  const label = hiddenIn(block);
  const wide = page.widthOf(label, small) + small;
  const x = Math.min(at.x, end - wide);
  page.box(x, y + 1.5, wide, row - 3, {
    finish: "key",
    layer: 2,
    key: `h${name}`,
  });
  if (at.chosen)
    page.box(x, y + 1.5, wide, row - 3, {
      color: chosen,
      alpha: 0.85,
      layer: 3,
      key: `j${name}`,
    });
  page.line(x + small / 2, y, label, {
    size: small,
    height: row,
    color: at.bad ? ink.error : ink.neutral,
    key: `u${name}`,
  });
  const left = x + wide + letter / 2;
  const words = rest(buffer.lines, block);
  const room = Math.max(0, Math.floor((end - left) / letter));
  let used = 0;
  if (words && room > 1) {
    const { chars, columns } = spread(buffer.lines.line(words.line));
    const colours: (string | number[])[] = Array(chars.length).fill(ink.text);
    for (const token of buffer.tokens(words.line)) {
      const tone = tones[token.kind];
      if (tone) colours.fill(tone, columns[token.start], columns[token.end]);
    }
    const from = columns[words.at];
    const tail = chars.slice(from, columns[words.end]);
    if (tail.length > room) tail.splice(room - 1, tail.length, "…");
    used = tail.length;
    letters(
      page,
      { ...shown, left },
      y,
      `${name}.end`,
      tail,
      colours.slice(from),
      at.font,
    );
  }
  const stop = left + used * letter;
  page.press(
    `fold:${id}:${block.from}`,
    { x, y, width: stop - x, height: row },
    { tip: "Unfold", keeps: true },
  );
  return stop;
}

/** The colours of both sides. Each goes on from what its lines leave open. */
function coloursOf(diff: Diff, buffer: Buffer | undefined): Token[][] {
  const language = languageOf(diff.file);
  const own = buffer?.file === diff.file ? buffer : undefined;
  let old = "",
    fresh = "",
    begins = true;
  return diff.rows.map((row) => {
    if (row.kind === "gap") {
      begins = true;
      return [];
    }
    if (begins) {
      // What is left out here is in the text of the editor.
      const line = typeof diff.of === "object" ? row.before : row.after;
      old = fresh = own && line ? own.opened(line) : "";
      begins = false;
    }
    const { tokens, state } = colour(
      language,
      row.text,
      row.kind === "removed" ? old : fresh,
    );
    if (row.kind !== "added") old = state;
    if (row.kind !== "removed") fresh = state;
    return tokens;
  });
}
/**
 * Both sides of a comparison, one below the other. `one` is one of several
 * that show at once, and takes the place of the one that the window has.
 */
export function comparison(
  editor: Editor,
  page: Page,
  shown: Shown,
  fit: number,
  font: number,
  one?: Pick<Viewport, "id" | "buffer" | "focus"> & { diff: Diff },
): SemanticNode[] {
  const { ink, width, large } = page;
  const { letter, row, top } = shown;
  const diff = one?.diff ?? (editor.diff as NonNullable<Editor["diff"]>);
  const id = one?.id ?? "diff";
  shown.diff = diff;
  const { rows, file } = diff;
  const buffer = one?.buffer ?? editor.buffer;
  diff.colours ??= coloursOf(diff, buffer);
  const most = Math.max(
    1,
    ...rows.map((r) => Math.max(r.before ?? 0, r.after ?? 0)),
  );
  const digits = Math.max(3, String(most).length);
  const numbers = digits * letter;
  const gutter = 8 + numbers * 2 + letter * 4;
  shown.left = gutter;
  const end = width - (large ? 34 : 22);
  const columns = Math.floor((end - gutter) / letter);
  const max = Math.max(0, rows.length - fit);
  const position = Math.max(0, Math.min(max, editor.scroll[id] ?? 0));
  editor.scroll[id] = position;
  const range = { id, position, max, step: row };
  page.press(
    one ? id : "text",
    { x: 0, y: top, width: end + 4, height: fit * row },
    { select: id, ...(max && { scroll: range }) },
  );
  const nodes: SemanticNode[] = [];
  if (!rows.length)
    page.line(gutter, top, diff.key ? "No difference" : "Comparing…", {
      color: ink.neutral,
      height: row,
    });
  const side = typeof diff.of === "object" ? "before" : "after";
  const own = buffer?.file === file && one?.focus !== false;
  const from = own ? buffer.lines.point(buffer.start).line : 0;
  const to = own ? buffer.lines.point(buffer.end).line : 0;
  let index = Math.round(position);
  const seen: number[] = [];
  while (shown.rows.length < fit && index < rows.length) {
    const line: Row = rows[index];
    const y = top + shown.rows.length * row;
    const { chars, columns: at } = spread(line.text);
    const name = `d${index % (fit + 1)}`;
    const count = Math.min(
      line.kind === "gap" ? 1 : Math.max(1, Math.ceil(chars.length / columns)),
      fit - shown.rows.length,
    );
    for (let part = 0; part < count; part++) shown.rows.push({ index, part });
    index++;
    if (line.kind === "gap") {
      page.box(8, y + row / 2, end - 8, 0.8, { color: ink.line, key: name });
      const w = line.text.length * letter;
      page.box(gutter - 6, y, w + 12, row, {
        color: ink.page,
        layer: 2,
        key: `g${name}`,
      });
      page.line(gutter, y, line.text, {
        size: font,
        height: row,
        color: ink.neutral,
        key: `t${name}`,
      });
      continue;
    }
    const number = line[side];
    if (line.after) seen.push(line.after);
    const on = number !== undefined && number >= from && number <= to;
    if (line.kind !== "same")
      page.box(4, y, end, count * row, {
        color: ground[line.kind],
        key: `k${name}`,
      });
    if (on)
      page.box(4, y, large ? 3 : 2, count * row, {
        color: ink.accent,
        layer: 3,
        key: `o${name}`,
      });
    if (line.part && line.kind !== "same") {
      const start = at[line.part.start],
        stop = at[line.part.end];
      for (let part_ = 0; part_ < count; part_++) {
        const a = Math.max(start, part_ * columns) - part_ * columns,
          b = Math.min(stop, (part_ + 1) * columns) - part_ * columns;
        if (b > a)
          page.box(
            gutter + a * letter,
            y + part_ * row,
            (b - a) * letter,
            row,
            {
              color: part[line.kind],
              layer: 2,
              key: `w${name}`,
            },
          );
      }
    }
    for (const [value, x] of [
      [line.before, 8],
      [line.after, 8 + numbers + letter],
    ] as const)
      if (value) {
        const text = String(value);
        page.line(x + numbers - text.length * letter, y, text, {
          size: font,
          height: row,
          color: on ? ink.neutral : ink.line,
          key: `${x === 8 ? "b" : "a"}${name}`,
        });
      }
    const sign = { added: "+", removed: "−", same: "" }[line.kind];
    page.line(gutter - letter * 1.7, y, sign, {
      size: font,
      height: row,
      key: `g${name}`,
    });
    const colours: (string | number[])[] = Array(chars.length).fill(
      line.kind === "removed" ? ink.neutral : ink.text,
    );
    for (const token of diff.colours[index - 1] ?? []) {
      const tone = tones[token.kind];
      if (tone) colours.fill(tone, at[token.start], at[token.end]);
    }
    for (let part = 0; part < count; part++)
      letters(
        page,
        shown,
        y + part * row,
        `${name}.${part}`,
        chars.slice(part * columns, (part + 1) * columns),
        colours.slice(part * columns, (part + 1) * columns),
        font,
      );
    nodes.push(
      element(
        "item",
        `${line.kind === "removed" ? "was" : "line"}:${file}:${line.kind === "removed" ? line.before : line.after}`,
        `${sign || " "} ${line.text.trim().slice(0, 160)}`,
        {
          kind: `${line.kind} line`,
          at: { x: 4, y, width: end, height: count * row },
          state: { selected: on },
        },
      ),
    );
  }
  if (seen.length && one?.focus !== false)
    editor.span = [Math.min(...seen), Math.max(...seen)];
  page.bars(range, top, fit * row, fit, rows.length);
  return nodes;
}

/** The place in the text under the pointer. */
export function textAt(
  shown: Shown,
  editor: Editor,
  { x, y }: { x: number; y: number },
): number | undefined {
  const buffer = shown.view?.buffer ?? editor.buffer;
  if (!buffer || !shown.rows.length) return;
  const slot = Math.floor(y / shown.row);
  const row = shown.rows[Math.max(0, Math.min(slot, shown.rows.length - 1))];
  if (row.line !== undefined && shown.wrap) {
    if (slot >= shown.rows.length && slot >= 0)
      return buffer.lines.end(row.line);
    return shown.wrap.offset(
      row.line,
      row.part,
      (x - shown.left) / shown.letter,
    );
  }
  const { diff } = shown;
  if (row.index === undefined || diff?.file !== buffer.file) return;
  const line = diff.rows[row.index];
  const number = typeof diff.of === "object" ? line.before : line.after;
  return number === undefined ? undefined : buffer.lines.start(number);
}
