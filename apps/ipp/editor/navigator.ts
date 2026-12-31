import type { FlowEntry, LayingEntry, SectionEntry } from "@aos/code-editor";
import type { Board } from "./board";
import { filesHead, filesList } from "./files";
import { fileIcon, symbolIcon } from "./icons";
import { bytesOf, inView, Lines, type Listed } from "./lines";
import { type Editor, nameOf, offered, type Side } from "./model";
import {
  change,
  checked,
  historyList,
  problemsList,
  resultsList,
  reviewList,
  several,
  waitingList,
} from "./review";
import type { SideButton, SidePanel, SideRow } from "./side";

// What leads through the code stands in the flat Shell, beside the World. The
// World has only code. See side.ts for what goes from here to the Shell.

/** A message to the Shell holds 64 KiB, and this one has more to say. */
const mostBytes = 48 * 1024;
/** How many lines of a list are worth its name. */
const least = 3;

/** The panel, or only its button while it is closed. */
export function navigator(editor: Editor, board: Board): SidePanel {
  const { project, room, listed: open } = editor;
  const waits = editor.proposals.filter(([, p]) => p.state === "open").length;
  const asks = [editor.offer, conflict(editor)].filter(Boolean).length;
  const panel: SidePanel = {
    ...{ layout: "side", anchor: "top-left", icon: "tree", open },
    title: project?.name || "Project",
    toggle: "navigator",
    waits: waits + asks,
    blocks: [],
  };
  if (!open) return panel;
  const errors = editor
    .all<{ problems: { errors: number } }>("file/")
    .reduce((n, [, { problems }]) => n + problems.errors, 0);
  const tabs: [Side, string, string, Partial<SideButton>?][] = [
    ["files", "folder", "Files"],
    ["review", "comment", "Review", { badge: waits, tone: "attention" }],
    ["problems", "warning", "Problems", { badge: errors, tone: "error" }],
    ["results", "search", "Found"],
    ["history", "history", "History"],
  ];
  panel.tabs = tabs.map(([side, icon, text, more]) => ({
    ...{ action: `side:${side}`, icon, text, on: editor.side === side },
    ...more,
  }));

  const { rows, columns } = room;
  const foot = tools(editor, board, columns);
  const asked = editor.surface ? waiting(editor, columns) : [];
  let above = [
    ...asked,
    ...(editor.side === "files" ? filesHead(editor, columns) : []),
  ];
  let [id, list, reveal] = listOf(editor, board, columns);
  const spare = rows - foot.length - above.length - least;
  if (spare < 0) {
    // On a low screen it scrolls together, so that all of it can be reached.
    list = [...above, ...list];
    if (reveal >= 0) reveal += above.length;
    // A question comes into view, wherever the list was.
    if (asked.length) [id, reveal] = [`asked/${id}`, -1];
    above = [];
  }
  // Where the user is keeps its place, however long the list above it is.
  const here = around(editor, board, columns);
  const most = Math.max(least, Math.floor(rows * (room.docked ? 0.4 : 0.3)));
  const height = Math.min(here.length, most, Math.max(0, spare));
  if (editor.scroll.section !== Number(editor.section)) {
    editor.scroll.section = Number(editor.section);
    editor.scroll.here = 0;
  }
  let fit = Math.max(1, rows - height - foot.length - above.length);
  let at = editor.scroll[id] ?? 0;
  if (reveal >= 0 && (reveal < at || reveal >= at + fit - 2))
    at = reveal - Math.floor(fit / 3);
  at = unfolded(editor, list, at, fit);
  for (;;) {
    const shown = inView(list, at, fit, columns);
    const near = inView(here, editor.scroll.here ?? 0, height, columns);
    editor.scroll[id] = shown.position;
    editor.scroll.here = near.position;
    panel.blocks = [
      { id: "head", rows: above },
      { id, ...shown, tree: editor.side === "files" },
      ...(height ? [{ id: "here", ...near, tree: true, end: true }] : []),
      { id: "tools", rows: foot, end: true },
    ];
    // Paths can be very long. Then there are fewer of them at once.
    const bytes = bytesOf(panel);
    if (bytes <= mostBytes || fit === 1) return panel;
    fit = Math.max(1, Math.floor((fit * mostBytes) / bytes));
  }
}

const conflict = (editor: Editor) =>
  !!editor.file && editor.state(editor.file)?.conflict === true;

/** The list that is chosen, and which line of it has to come into view. */
function listOf(
  editor: Editor,
  board: Board,
  columns: number,
): [string, Listed[], number] {
  const { side, listing, scroll } = editor;
  if (side === "files") {
    const rows = filesList(editor, board, columns);
    const at = rows.findIndex(({ on }) => on);
    // Where the user is stays in view until they look at another part of it.
    return [listing, rows, scroll.reveal ? at : -1];
  }
  const lines = new Lines(columns);
  if (side === "problems") problemsList(editor, lines);
  else if (side === "results") resultsList(editor, lines);
  else if (side === "history") historyList(editor, lines);
  else {
    const told = new Set(
      editor
        .all<FlowEntry>("flow/")
        .map(([, { of }]) => (typeof of === "object" ? of.proposal : "")),
    );
    waitingList(editor, lines, told);
    flowsList(editor, board, lines);
    reviewList(editor, lines, told);
  }
  return [`side/${side}`, lines.rows, -1];
}

/** Where to scroll to, so that what was just unfolded shows what is in it. */
function unfolded(
  editor: Editor,
  rows: Listed[],
  at: number,
  fit: number,
): number {
  const { unfolding } = editor;
  const own = rows.findIndex(({ toggle }) => toggle && toggle === unfolding);
  if (own < 0) return at;
  const { depth = 0, open } = rows[own];
  const rest = rows.slice(own + 1);
  const end = rest.findIndex((row) => (row.depth ?? 0) <= depth);
  const count = end < 0 ? rest.length : end;
  // It can still be on its way.
  const [next] = rest;
  const coming = (row: Listed) => !("make" in row) && !row.about;
  if (open && (!count || (count === 1 && coming(next)))) return at;
  editor.unfolding = undefined;
  if (!open) return at;
  return Math.min(own, Math.max(at, own + count + 1 - fit));
}

/** What needs an answer stays above every list. */
function waiting(editor: Editor, columns: number): SideRow[] {
  const { file, offer, notice } = editor;
  const lines = new Lines(columns);
  const ask = (
    id: string,
    text: string,
    buttons: SideButton[],
    tone: SideRow["tone"] = "attention",
  ) => {
    const state = { attention: tone === "attention" };
    lines.words(text, { about: { id, label: text, state }, tone });
    lines.buttons(buttons.map((one) => ({ ...one, keeps: true })));
    lines.gap();
  };
  if (conflict(editor))
    ask("conflict", `Another program changed ${file}.`, [
      { action: "disk", text: "Compare" },
      { action: "keep", text: "Keep mine" },
      { action: "discard", text: "Take theirs" },
    ]);
  if (offer)
    ask("offer", offered(offer), [
      { action: "go", text: "Go there", primary: true },
      { action: "stay", text: "Stay" },
    ]);
  if (notice)
    ask(
      "notice",
      notice.text,
      (notice.actions ?? []).map(({ action, label }) => ({
        ...{ action, text: label },
      })),
      notice.bad ? "error" : "normal",
    );
  return lines.rows;
}

/**
 * The code graph around the user: the section they are in, what leads there and
 * what it leads to. Those that are open are bright, and a press on another one
 * opens it beside this one.
 */
function around(editor: Editor, board: Board, columns: number): SideRow[] {
  const { section: id } = editor;
  const entry = editor.entries.get(`section/${id}`) as SectionEntry | undefined;
  if (!editor.surface || !id || !entry) return [];
  const lines = new Lines(columns);
  const last = (file: string) => file.split("/").at(-1) as string;
  lines.say(entry.name, {
    about: {
      ...{ id: `here:${id}`, kind: "section with the user" },
      state: { detail: `${entry.file}:${entry.from}–${entry.to}` },
    },
    ...{ icon: symbolIcon(entry.kind), bold: true, action: `enter:${id}` },
    end: entry.kind === "file" ? "" : `${last(entry.file)}:${entry.from}`,
    tip: `Go to ${entry.name}`,
  });
  const other = (key: string, to: string, tip: string): SideRow | undefined => {
    const known = editor.entries.get(`section/${to}`) as
      | SectionEntry
      | undefined;
    const near = known?.file === entry.file;
    return (
      known && {
        about: {
          ...{ id: `${key}:${to}`, kind: "open section" },
          state: { detail: `${known.file}:${known.from}` },
        },
        ...{ text: known.name, icon: symbolIcon(known.kind), depth: 1 },
        end: `${near ? "" : last(known.file)}:${known.from}`,
        ...{ action: `enter:${to}`, tip: `${tip} ${known.name}` },
      }
    );
  };
  const from = board.before(id);
  lines.say("Used by", {
    tone: "quiet",
    end: from.length ? "" : "nothing open",
    tools: [
      {
        ...{ action: `callers:${id}`, text: "Find all" },
        tip: `Find all uses of ${entry.name}`,
      },
    ],
  });
  for (const one of from) {
    const row = other("before", one, "Go to");
    if (row) lines.rows.push(row);
  }
  // What is not of this project comes last.
  const foreign = ({ file }: { file: string }) =>
    Number(/(?:^|\/)node_modules\//.test(file));
  const calls = board.after(id).sort((a, b) => foreign(a) - foreign(b));
  if (calls.length) lines.say("Uses", { tone: "quiet" });
  calls.forEach(({ name, file, line, section, action }) => {
    const row = section && other("after", section, "Go to");
    lines.rows.push(
      row
        ? { ...row, action }
        : {
            about: {
              ...{ id: `after:${file}:${line}`, kind: "code that is used" },
              state: { detail: `${file}:${line}` },
            },
            ...{ text: name, icon: "function", tone: "quiet", depth: 1 },
            ...{
              end: `${file === entry.file ? "" : last(file)}:${line}`,
              action,
            },
            tip: `Open ${name} beside this`,
          },
    );
  });
  return lines.rows;
}

/** How the World shows the code, and the way back. */
function tools(editor: Editor, board: Board, columns: number): SideRow[] {
  const lines = new Lines(columns);
  const { surface, project } = editor;
  lines.buttons(
    [
      {
        ...{ action: "surface:off", text: "One file", on: !surface },
        tip: "Show one file at a time",
      },
      {
        ...{ action: "surface:on", text: "Connected", on: surface },
        tip: "Show functions beside each other, with arrows between them",
      },
    ],
    {
      tools: [
        {
          ...{ action: "back", icon: "back", text: "Back to where you were" },
          ...{ off: !project?.back, keeps: true },
        },
        {
          ...{ action: "forward", icon: "next", text: "Forward again" },
          ...{ off: !project?.forward, keeps: true },
        },
        ...(surface && board.sections.length > 1
          ? [
              {
                ...{ action: "overview", icon: "flow", on: board.above },
                text: board.above
                  ? "Show the code"
                  : "Show all sections as an overview",
              },
            ]
          : []),
      ],
    },
  );
  return lines.rows;
}

/** What a review goes through: its flows, what is open, and what is not saved. */
function flowsList(editor: Editor, board: Board, lines: Lines): void {
  const { project, section: here } = editor;
  const flows = editor.all<FlowEntry>("flow/");
  const entryOf = (id: string) =>
    editor.entries.get(`section/${id}`) as SectionEntry | undefined;
  const row = (id: string, note?: string) => {
    const entry = entryOf(id);
    if (!entry) return;
    const place = `${entry.file.split("/").at(-1)}${entry.kind === "file" ? "" : `:${entry.from}`}`;
    lines.say(entry.name, {
      about: {
        ...{ id: `step:${id}`, kind: "section to read" },
        state: {
          selected: id === here,
          status: entry.seen ? "read" : "not read",
          detail: `${entry.file}:${entry.from}${note ? ` · ${note}` : ""}`,
        },
      },
      ...{ action: `enter:${id}`, on: id === here },
      icon: entry.seen ? "check" : symbolIcon(entry.kind),
      tone: entry.seen ? "quiet" : "normal",
      end: place === entry.name ? "" : place,
      tip: note ?? `${entry.file}:${entry.from}`,
    });
  };
  for (const [id, flow] of flows) {
    const of = typeof flow.of === "object" ? flow.of.proposal : undefined;
    const proposal = editor.proposals.find(([p]) => p === of)?.[1];
    const waits = proposal?.state === "open";
    const read = flow.sections.filter(
      ({ section }) => entryOf(section)?.seen,
    ).length;
    const followed = board.flow === id;
    const count = `${read} of ${flow.sections.length}`;
    lines.say(flow.title, {
      about: {
        ...{ id: `flow:${id}`, kind: "flow of code" },
        state: {
          selected: followed,
          detail: `by ${nameOf(flow.by)}, ${count} read`,
        },
      },
      ...{ bold: true, icon: "flow", end: count, action: `flow:${id}` },
      tone: waits ? "attention" : flow.by.kind === "user" ? "accent" : "strong",
      tip: "Follow this flow",
    });
    if (flow.by.kind === "agent")
      lines.say(`by ${nameOf(flow.by)}`, {
        tone: "quiet",
        end: !proposal ? "" : waits ? checked(proposal) : proposal.state,
      });
    if (flow.note && followed) lines.words(flow.note, { tone: "quiet" });
    if (followed) {
      // Above the sections, of which there can be more than fit.
      lines.buttons([
        {
          ...{ action: "step:next", text: "Next", primary: true },
          tip: "This one is read. Go to the next",
        },
        { action: "step:previous", text: "Back" },
        { action: `clear:${id}`, text: "Close" },
      ]);
      if (waits)
        lines.buttons([
          { action: `accept:${of}`, text: "Accept all" },
          { action: `reject:${of}`, text: "Reject" },
        ]);
      // The changes of a proposal stand under the sections that they are in.
      const changes = (proposal?.files ?? []).flatMap(({ file, changes }) =>
        changes.map((one, index) => ({ file, index, one })),
      );
      const single = !proposal || !several(proposal);
      const tellOf = (some: typeof changes) => {
        for (const own of some) {
          changes.splice(changes.indexOf(own), 1);
          change(lines, of as string, own.file, own.index, own.one);
        }
      };
      for (const { section, note } of flow.sections) {
        row(section, note);
        const entry = entryOf(section);
        if (entry && !single)
          tellOf(
            changes.filter(
              ({ file, one: { range } }) =>
                file === entry.file &&
                range.start.line <= entry.to &&
                range.end.line >= entry.from,
            ),
          );
      }
      // Those whose section is closed can still be decided.
      while (changes.length && !single) {
        const [{ file }] = changes;
        lines.say(file, { tone: "quiet", icon: fileIcon(file) });
        tellOf(changes.filter((own) => own.file === file));
      }
    }
    lines.gap();
  }
  // What the session still works on, or why it could not.
  const laying = editor.all<LayingEntry>("laying/");
  for (const [id, { error }] of laying) {
    const title = editor.proposals.find(([p]) => p === id)?.[1].title;
    const what = title ?? "the changes";
    if (error)
      lines.words(`Cannot lay out ${what}: ${error}`, { tone: "error" });
    else lines.words(`Laying out ${what}…`);
    lines.gap();
  }
  const changed = editor.changed.length;
  if (
    changed &&
    project?.base &&
    !flows.some(([, f]) => f.of === "changes") &&
    !laying.some(([id, { error }]) => id === "changes" && !error)
  ) {
    lines.words(
      `${changed} ${changed === 1 ? "file" : "files"} changed since ${project.base.ref}`,
    );
    lines.buttons([
      {
        ...{ action: "layout", text: "Lay them out", primary: true },
        tip: "Show each changed function, with arrows between them",
      },
      { action: "compare", text: "Compare" },
    ]);
    lines.gap();
  }
  const alone = editor
    .all<SectionEntry>("section/")
    .filter(
      ([id]) =>
        !flows.some(([, f]) => f.sections.some((s) => s.section === id)),
    );
  if (alone.length && editor.surface) {
    lines.say("Open", {
      tone: "quiet",
      tools: [{ action: "clear", text: "Close all" }],
    });
    for (const [id] of alone) row(id);
    lines.gap();
  }
  const unsaved = editor.tabs.filter((file) => editor.state(file)?.unsaved);
  if (unsaved.length) {
    lines.say("Not saved", { tone: "quiet" });
    for (const file of unsaved) {
      const name = file.split("/").at(-1) as string;
      lines.say(name, {
        about: { id: `unsaved:${file}`, kind: "file that is not saved" },
        ...{ action: `file:${file}`, icon: fileIcon(file), tip: file },
        tools: [
          { action: `save:${file}`, text: "Save" },
          { action: `discard:${file}`, text: "Discard" },
        ],
      });
    }
    lines.gap();
  }
  if (!flows.length && !changed)
    lines.words(
      "Ask an agent to lay out how something works, or find a file, a @symbol or /text in the line below.",
      { tone: "quiet" },
    );
}
