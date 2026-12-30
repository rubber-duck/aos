import type {
  ChangeEntry,
  FlowEntry,
  LayingEntry,
  SectionEntry,
} from "@aos/code-editor";
import { element } from "@aos/semantic-vocabulary";
import type { Board } from "./board";
import { filesList } from "./files";
import { type Editor, nameOf, offered, type Side } from "./model";
import { folded, type Ink, Page } from "./page";
import { checked, reviewList, several, type Tell } from "./review";

/**
 * The panel that leads through a review: what waits for the user, the flows with
 * their sections in the order to read them, and every list that the editor has.
 */
export function guidePage(
  editor: Editor,
  board: Board,
  ink: Ink,
  size: { cells: number; rows: number; large: boolean; alone: boolean },
): Page {
  const page = new Page(ink, size.cells, size.rows, size.large);
  const { width, bar, row, edge, small } = page;
  const { project } = editor;
  page.header();
  let left = 2,
    right = width;
  const back = size.alone && editor.section !== undefined;
  if (back) {
    page.icon("page:code", "nextIcon", "To the code", right - bar, 0);
    right -= bar;
  }
  page.icon("back", "backIcon", "Back to where you were", left, 0, {
    off: !project?.back,
    keeps: true,
  });
  left += bar * 0.8;
  page.icon("forward", "nextIcon", "Forward again", left, 0, {
    off: !project?.forward,
    keeps: true,
  });
  left += bar + 2;
  if (!size.large && board.sections.length > 1) {
    right -= bar * 0.85;
    page.icon(
      "overview",
      board.above ? "expandIcon" : "flowIcon",
      board.above ? "Show the code" : "Show all sections as an overview",
      right,
      0,
    );
  }
  for (const [action, icon, label] of [
    ["surface", "panelsIcon", "Show one file and the panels beside it"],
    ["refresh", "refreshIcon", "Look at the disk again"],
    ["create", "writeIcon", "New file"],
  ] as const) {
    right -= bar * 0.85;
    page.icon(action, icon, label, right, 0);
  }
  const room = right - left;
  const name = project?.name ?? "Project";
  const used = page.line(left, 0, name, { height: bar, bold: true, room });
  if (project?.branch)
    page.line(left + used + 8, 0, project.branch, {
      ...{ height: bar, size: small, color: ink.neutral },
      room: room - used - 8,
    });

  const errors = editor
    .all<{ problems: { errors: number } }>("file/")
    .reduce((n, [, { problems }]) => n + problems.errors, 0);
  const open = editor.proposals.filter(([, p]) => p.state === "open").length;
  const sides: [Side, string][] = [
    ["review", open ? `Review ${open}` : "Review"],
    ["files", "Files"],
    ["problems", errors ? `Problems ${errors}` : "Problems"],
    ["results", "Found"],
    ["history", "History"],
  ];
  let y = bar + 5;
  page.choice(
    "side",
    "What to list",
    sides.map(([side, label]) => ({
      action: `side:${side}`,
      label,
      on: editor.side === side,
    })),
    4,
    y,
    width - 8,
    row + 3,
  );
  y += row + 8;

  // What needs an answer stays above every list.
  for (const { id, text, waits, bad, actions } of waiting(editor)) {
    const lines = folded(text, Math.floor((width - 4 * edge) / (small * 0.54)));
    const step = small * 1.5;
    const height = lines.length * step + (actions.length ? row + 2 : 0) + 8;
    const at = { x: 4, y, width: width - 8, height };
    page.box(at.x, y, at.width, height, {
      finish: waits ? "attention" : "row",
      key: id,
    });
    lines.forEach((line, i) => {
      page.line(edge + 2, y + 3 + i * step, line, {
        ...{ size: small, height: step },
        color: bad ? ink.error : ink.text,
      });
    });
    let x = edge + 2;
    for (const { action, label } of actions)
      x +=
        page.button(action, label, x, y + 4 + lines.length * step, {
          keeps: true,
        }) + 5;
    page.elements.push(
      element("text", id, text, { at, state: { attention: waits } }),
    );
    y += height + 4;
  }

  if (editor.side === "files") filesList(editor, page, y + 1);
  else
    reviewList(editor, page, y + 1, (tell) => lead(editor, board, ink, tell));
  return page;
}

type Waiting = {
  id: string;
  text: string;
  waits: boolean;
  bad: boolean;
  actions: { action: string; label: string }[];
};
function waiting(editor: Editor): Waiting[] {
  const { file, offer, notice } = editor;
  const list: Waiting[] = [];
  if (file && editor.state(file)?.conflict)
    list.push({
      id: "conflict",
      text: `Another program changed ${file}.`,
      ...{ waits: true, bad: false },
      actions: [
        { action: "disk", label: "Compare" },
        { action: "keep", label: "Keep mine" },
        { action: "discard", label: "Take theirs" },
      ],
    });
  if (offer)
    list.push({
      id: "offer",
      text: offered(offer),
      ...{ waits: true, bad: false },
      actions: [
        { action: "go", label: "Go there" },
        { action: "stay", label: "Stay" },
      ],
    });
  if (notice)
    list.push({
      id: "notice",
      text: notice.text,
      ...{ waits: false, bad: notice.bad === true },
      actions: notice.actions ?? [],
    });
  return list;
}

/**
 * What a review begins with: its flows, what is open, and what is not saved. It
 * answers with the proposals that are one of the flows.
 */
function lead(editor: Editor, board: Board, ink: Ink, tell: Tell): Set<string> {
  const { say, words, buttons, gap, change, about } = tell;
  const told = new Set<string>();
  const { project, section: here } = editor;
  const flows = editor.all<FlowEntry>("flow/");
  const shown = new Set<string>();
  const row = (id: string, note?: string) => {
    const entry = editor.entries.get(`section/${id}`) as
      | SectionEntry
      | undefined;
    if (!entry) return;
    shown.add(id);
    const place = `${entry.file.split("/").at(-1)}${entry.kind === "file" ? "" : `:${entry.from}`}`;
    const done = about((at) =>
      element("item", `step:${id}`, entry.name, {
        kind: "section to read",
        at,
        state: {
          selected: id === here,
          status: entry.seen ? "read" : "not read",
          detail: `${entry.file}:${entry.from}${note ? ` · ${note}` : ""}`,
        },
      }),
    );
    say(entry.seen ? entry.name : `• ${entry.name}`, {
      ...{
        action: `enter:${id}`,
        on: id === here,
        indent: entry.seen ? 11 : 0,
      },
      color: entry.seen ? ink.neutral : ink.text,
      right: place === entry.name ? "" : place,
      tip: note ?? `${entry.file}:${entry.from}`,
    });
    done();
  };
  for (const [id, flow] of flows) {
    const of = typeof flow.of === "object" ? flow.of.proposal : undefined;
    const proposal = editor.proposals.find(([p]) => p === of)?.[1];
    const waits = proposal?.state === "open";
    if (of && proposal) told.add(of);
    const read = flow.sections.filter(
      ({ section }) =>
        (editor.entries.get(`section/${section}`) as SectionEntry | undefined)
          ?.seen,
    ).length;
    const followed = board.flow === id;
    const done = about((at) =>
      element("item", `flow:${id}`, flow.title, {
        kind: "flow of code",
        at,
        state: {
          selected: followed,
          detail: `by ${nameOf(flow.by)}, ${read} of ${flow.sections.length} read`,
        },
      }),
    );
    say(flow.title, {
      bold: true,
      color: waits
        ? ink.amber
        : flow.by.kind === "user"
          ? ink.accent
          : ink.text,
      right: `${read} of ${flow.sections.length}`,
      action: `flow:${id}`,
      tip: "Follow this flow",
    });
    done();
    if (flow.by.kind === "agent")
      say(`by ${nameOf(flow.by)}`, {
        color: ink.neutral,
        right: !proposal ? "" : waits ? checked(proposal) : proposal.state,
      });
    if (flow.note && followed) words(flow.note, ink.neutral);
    if (followed) {
      // Above the sections, of which there can be more than fit.
      buttons([
        {
          action: "step:next",
          label: "Next",
          finish: "primary",
          tip: "This one is read. Go to the next",
        },
        { action: "step:previous", label: "Back" },
        ...(waits
          ? [
              { action: `accept:${of}`, label: "Accept all" },
              { action: `reject:${of}`, label: "Reject" },
            ]
          : []),
        { action: `clear:${id}`, label: "Close" },
      ]);
      // The changes of a proposal stand under the sections that they are in.
      const changes = (proposal?.files ?? []).flatMap(({ file, changes }) =>
        changes.map((one, index) => ({ file, index, one })),
      );
      const single = !proposal || !several(proposal);
      const tellOf = (some: typeof changes) => {
        for (const own of some) {
          changes.splice(changes.indexOf(own), 1);
          change(of as string, own.file, own.index, own.one);
        }
      };
      for (const { section, note } of flow.sections) {
        row(section, note);
        const entry = editor.entries.get(`section/${section}`) as
          | SectionEntry
          | undefined;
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
        say(file, { color: ink.neutral });
        tellOf(changes.filter((own) => own.file === file));
      }
    }
    gap();
  }
  // What the session still works on, or why it could not.
  const laying = editor.all<LayingEntry>("laying/");
  for (const [id, { error }] of laying) {
    const title = editor.proposals.find(([p]) => p === id)?.[1].title;
    const what = title ?? "the changes";
    if (error) words(`Cannot lay out ${what}: ${error}`, ink.error);
    else say(`Laying out ${what}…`);
    gap();
  }
  const changed = editor.all<ChangeEntry>("change/").length;
  if (
    changed &&
    project?.base &&
    !flows.some(([, f]) => f.of === "changes") &&
    !laying.some(([id, { error }]) => id === "changes" && !error)
  ) {
    say(
      `${changed} ${changed === 1 ? "file" : "files"} changed since ${project.base.ref}`,
    );
    buttons([
      { action: "layout", label: "Lay them out", finish: "primary" },
      { action: "compare", label: "Compare" },
    ]);
    gap();
  }
  const alone = editor
    .all<SectionEntry>("section/")
    .filter(
      ([id]) =>
        !flows.some(([, f]) => f.sections.some((s) => s.section === id)),
    );
  if (alone.length) {
    say("Open", { color: ink.neutral });
    for (const [id] of alone) row(id);
    buttons([{ action: "clear", label: "Close all" }]);
    gap();
  }
  const unsaved = editor.tabs.filter((file) => editor.state(file)?.unsaved);
  if (unsaved.length) {
    say("Not saved", { color: ink.neutral });
    for (const file of unsaved) {
      say(file, { action: `file:${file}` });
      buttons([
        { action: `save:${file}`, label: "Save" },
        { action: `discard:${file}`, label: "Discard" },
      ]);
    }
    gap();
  }
  if (!flows.length && !alone.length && !changed)
    words(
      "Find a file, a @symbol or /text in the line below, or ask an agent to lay out how something works.",
      ink.neutral,
    );
  return told;
}
