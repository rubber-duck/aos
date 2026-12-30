import type { ObjectValue } from "@aos";
import {
  element,
  type Region,
  type SemanticNode,
} from "@aos/semantic-vocabulary";
import type {
  By,
  ChangeState,
  CommentEntry,
  Happened,
  ProposalEntry,
  Range,
} from "@aos/code-editor";
import { did, type Editor, nameOf, type Side, spanOf } from "./model";
import { advance, folded, type Ink, Page } from "./page";

type Draw = (y: number, scroll: ObjectValue) => void;

/** What there is to talk about: proposals, comments, problems and results. */
export function reviewPane(
  editor: Editor,
  ink: Ink,
  size: { cells: number; rows: number; large: boolean; alone: boolean },
): Page {
  const page = new Page(ink, size.cells, size.rows, size.large);
  const { width, bar, edge } = page;
  page.header();
  let left = edge;
  if (size.alone) {
    page.icon("page:code", "backIcon", "Back to the text", 0, 0);
    left = bar + 6;
  }
  const errors = editor
    .all<{ problems: { errors: number } }>("file/")
    .reduce((n, [, { problems }]) => n + problems.errors, 0);
  const open = editor.proposals.filter(([, p]) => p.state === "open").length;
  const sides: [Side, string][] = [
    ["review", open ? `Review ${open}` : "Review"],
    ["problems", errors ? `Problems ${errors}` : "Problems"],
    ["results", "Found"],
    ["history", "History"],
  ];
  page.choice(
    "side",
    "What to list",
    sides.map(([side, label]) => ({
      action: `side:${side}`,
      label,
      on: editor.side === side,
    })),
    left,
    4,
    width - left - edge,
    bar - 7,
  );
  reviewList(editor, page, bar + 6);
  return page;
}

/** What says something in a list. */
export type Tell = {
  say: (label: string, options?: Say) => void;
  words: (text: string, color: number[], indent?: number) => void;
  buttons: (list: Button[]) => void;
  gap: () => void;
  /** One of the changes of a proposal, with what the user can do about it. */
  change: (
    id: string,
    file: string,
    index: number,
    change: ChangeState,
  ) => void;
  /** Everything until its answer is called has one meaning. */
  about: (make: (at: Region) => SemanticNode) => () => void;
};
type Button = {
  action: string;
  label: string;
  finish?: string;
  on?: boolean;
  tip?: string;
};
type Say = {
  color?: number[];
  action?: string;
  bold?: boolean;
  right?: string;
  indent?: number;
  tip?: string;
  on?: boolean;
};

/** What the language service says about a proposal. */
export const checked = ({ checks }: ProposalEntry): string =>
  checks.state === "checking"
    ? "checking types…"
    : checks.state === "checked"
      ? checks.errors
        ? `${checks.errors} type errors`
        : "no type errors"
      : "";
/** One of several changes can be taken alone. */
export const several = ({ files }: ProposalEntry): boolean =>
  files.length > 1 || files.some(({ changes }) => changes.length > 1);

/**
 * One of the lists below a header. `lead` says what comes before a review, and
 * answers with the proposals that it has told of.
 */
export function reviewList(
  editor: Editor,
  page: Page,
  top: number,
  lead?: (tell: Tell) => Set<string>,
): void {
  const { width, row, edge, small, ink } = page;
  const { file } = editor;
  const rows: Draw[] = [];
  const nodes: SemanticNode[] = [];
  const room = width - 2 * edge - 10;
  const columns = Math.floor(room / (small * advance));
  const lit = (by: By) => (by.kind === "user" ? ink.accent : ink.text);
  const gap = () => rows.push(() => {});
  const say = (
    label: string,
    {
      color = ink.text,
      action,
      bold,
      right,
      indent = 0,
      tip,
      on = false,
    }: Say = {},
  ) =>
    rows.push((y, scroll) => {
      const end = right ? page.widthOf(right, small) + 8 : 0;
      if (on) page.box(4, y, width - 14, row, { finish: "current" });
      if (action)
        page.press(
          action,
          { x: 4, y, width: width - 14, height: row },
          { ...(tip && { tip }), ...scroll },
        );
      page.line(edge + indent, y, label, {
        size: small,
        color,
        bold,
        room: room - indent - end,
      });
      if (right)
        page.line(width - 14 - edge - page.widthOf(right, small), y, right, {
          size: small,
          color: ink.neutral,
        });
    });
  const words = (text: string, color: number[], indent = 0) => {
    const fit = Math.floor((room - indent) / (small * advance));
    for (const line of folded(text, fit)) say(line, { color, indent });
  };
  const buttons = (list: Button[]) =>
    rows.push((y) => {
      let x = edge;
      for (const { action, label, ...look } of list)
        x += page.button(action, label, x, y, look) + 6;
    });
  /** Everything from here on belongs to one thing with this meaning. */
  const about = (make: (at: Region) => SemanticNode) => {
    const from = rows.length;
    return () => {
      const own = rows.slice(from);
      let drawn = false;
      own.forEach((draw, i) => {
        rows[from + i] = (y, scroll) => {
          // The first row in view stands for all of them.
          if (!drawn) {
            drawn = true;
            const height = Math.min(
              (own.length - i) * row,
              page.height - 6 - y,
            );
            nodes.push(make({ x: 4, y, width: width - 14, height }));
          }
          draw(y, scroll);
        };
      });
    };
  };

  const change: Tell["change"] = (id, file, index, { range, state }) =>
    rows.push((y) => {
      page.line(edge + 10, y, inWords(range), {
        size: small,
        color: ink.neutral,
      });
      let right = width - 14 - edge;
      if (state !== "open") {
        page.line(right - page.widthOf(state, small), y, state, {
          size: small,
          color: ink.neutral,
        });
        return;
      }
      for (const [verb, label] of [
        ["reject", "Reject"],
        ["accept", "Accept"],
      ]) {
        right -= page.widthOf(label, small) + small * 1.5;
        page.button(`${verb}:${id}:${index}:${file}`, label, right, y, {
          tip: `${label} ${spanOf(range)} of ${file}`,
        });
        right -= 5;
      }
    });

  if (editor.side === "review") {
    const told = lead?.({ say, words, buttons, gap, change, about });
    const agents = editor.agents;
    if (!agents.length)
      words(
        "No agent has joined yet. Ask one in Chat to review this project with you in the code editor.",
        ink.neutral,
      );
    for (const [address, agent] of agents) {
      const done = about((at) =>
        element("item", `agent:${address}`, agent.name, {
          kind: "agent in the editor",
          at,
          state: {
            status: agent.file ? did[agent.doing] : "joined",
            detail: agent.file ? `${agent.file}:${agent.from}` : "",
          },
        }),
      );
      say(agent.name, {
        bold: true,
        ...(agent.file && {
          action: `agent:${address}`,
          tip: `Go to where ${agent.name} is`,
          right: `${did[agent.doing]} ${agent.file.split("/").at(-1)}:${agent.from}`,
        }),
      });
      if (agent.title) say(agent.title, { color: ink.neutral });
      done();
    }
    const proposals = editor.proposals
      .filter(([, p]) => p.state === "open")
      .concat(editor.proposals.filter(([, p]) => p.state !== "open").reverse());
    for (const [id, proposal] of proposals) {
      if (told?.has(id)) continue;
      gap();
      propose(id, proposal);
    }
    const threads = editor.comments
      .filter(([, c]) => !c.thread)
      .sort(
        ([, a], [, b]) =>
          Number(a.resolved) - Number(b.resolved) ||
          Number(b.file === file) - Number(a.file === file) ||
          a.file.localeCompare(b.file) ||
          a.range.start.line - b.range.start.line,
      );
    if (threads.length) {
      gap();
      say("Comments", { color: ink.neutral });
    }
    for (const [id, comment] of threads) thread(id, comment);
    const marks = editor.marks;
    if (marks.length) {
      gap();
      say("Marked", { color: ink.neutral });
      for (const [id, mark] of marks) {
        const done = about((at) =>
          element("item", `marked:${id}`, mark.note || "Marked lines", {
            kind: "mark",
            at,
            state: { detail: `${mark.file}:${spanOf(mark.range)}` },
          }),
        );
        say(mark.note || "Marked lines", {
          color: lit(mark.by),
          action: `mark:${id}`,
          tip: `Go to ${mark.file}:${spanOf(mark.range)}`,
          right: `${mark.file.split("/").at(-1)}:${spanOf(mark.range)}${mark.lost ? " (gone)" : ""}`,
        });
        done();
      }
      buttons([{ action: "unmark", label: "Clear marks" }]);
    }
  } else if (editor.side === "problems") {
    const { problems } = editor;
    if (!problems.length)
      say(
        editor.project?.language.state === "ready"
          ? "No problems in the open files"
          : editor.project?.language.state === "failed"
            ? "The language service does not run"
            : "The language service starts…",
        { color: ink.neutral },
      );
    let last = "";
    problems.forEach((problem, i) => {
      if (problem.file !== last) {
        if (last) gap();
        last = problem.file;
        say(problem.file, { color: ink.neutral });
      }
      const { line, column } = problem.range.start;
      const color = problem.severity === "error" ? ink.error : ink.text;
      const label = problem.message;
      const done = about((at) =>
        element(
          "item",
          `problem:${problem.file}:${line}:${column}:${i}`,
          label,
          {
            kind: problem.severity,
            at,
            state: { detail: `${problem.file}:${line}` },
          },
        ),
      );
      folded(label, columns - 6).forEach((text, part) => {
        say(text, {
          color,
          action: `problem:${i}`,
          ...(!part && { right: String(line) }),
        });
      });
      done();
    });
  } else if (editor.side === "results") {
    const { results } = editor;
    say(results.title, {
      color: ink.neutral,
      right: results.busy
        ? "…"
        : results.items.length
          ? String(results.items.length)
          : "",
    });
    if (!results.busy && !results.items.length) say("Nothing found", {});
    results.items.forEach((item, i) => {
      const on = i === results.at && !!item.file;
      const done = about((at) =>
        element("item", `result:${i}`, item.text || (item.detail ?? ""), {
          kind: "search result",
          at,
          state: { selected: on, detail: item.detail },
        }),
      );
      if (item.file) {
        say(item.text, {
          action: `result:${i}`,
          on,
          indent: 12 * (item.depth ?? 0),
        });
        if (item.detail && item.detail !== item.text)
          say(item.detail, { action: `result:${i}`, color: ink.neutral, on });
      } else words(item.text, ink.text);
      done();
    });
  } else {
    if (!editor.history.length)
      say("Nothing happened yet", { color: ink.neutral });
    for (const entry of editor.history) {
      const place = entry.file
        ? `${entry.file.split("/").at(-1)}${entry.line ? `:${entry.line}` : ""}`
        : "";
      const done = about((at) =>
        element("item", `history:${entry.id}`, sentence(entry), {
          kind: "event",
          at,
          state: { detail: entry.file },
        }),
      );
      say(sentence(entry), {
        color: lit(entry.by),
        ...(entry.file && { action: `history:${entry.id}`, tip: entry.file }),
        right:
          `${place} ${new Date(entry.at).toTimeString().slice(0, 5)}`.trim(),
      });
      done();
    }
  }

  function inWords(range: Range): string {
    const span = spanOf(range);
    return `${span.includes("–") ? "Lines" : "Line"} ${span}`;
  }
  function propose(id: string, proposal: ProposalEntry) {
    const waits = proposal.state === "open";
    const done = about((at) =>
      element("item", `proposal:${id}`, proposal.title, {
        kind: "proposed change",
        at,
        state: {
          status: proposal.state,
          attention: waits,
          detail: `by ${nameOf(proposal.by)}`,
        },
      }),
    );
    say(proposal.title, {
      bold: true,
      color: waits ? ink.amber : ink.neutral,
      right: waits ? "" : proposal.state,
      action: `proposal:${id}`,
      tip: "Show what would change",
    });
    say(nameOf(proposal.by), {
      color: ink.neutral,
      right: checked(proposal),
    });
    if (waits) {
      if (proposal.note) words(proposal.note, ink.text);
      for (const { file, added, removed, changes } of proposal.files) {
        say(file, {
          action: `proposal:${id}:${file}`,
          right: `+${added} −${removed}`,
          tip: `Show the changes in ${file}`,
        });
        if (several(proposal))
          changes.forEach((one, index) => {
            change(id, file, index, one);
          });
      }
      buttons([
        { action: `accept:${id}`, label: "Accept all", finish: "primary" },
        { action: `reject:${id}`, label: "Reject" },
        { action: `proposal:${id}`, label: "Show" },
      ]);
    }
    done();
  }
  function thread(id: string, comment: CommentEntry) {
    const answers = editor.comments
      .filter(([, c]) => c.thread === id)
      .sort(([, a], [, b]) => a.at - b.at);
    const on = editor.input === "reply" && editor.thread === id;
    const where = `${comment.file.split("/").at(-1)}:${spanOf(comment.range)}`;
    const done = about((at) =>
      element("item", `thread:${id}`, comment.text, {
        kind: "comment",
        at,
        state: {
          selected: on,
          status: comment.resolved ? "resolved" : "open",
          detail: `${nameOf(comment.by)} on ${comment.file}:${spanOf(comment.range)}`,
        },
      }),
    );
    say(nameOf(comment.by), {
      bold: true,
      color: comment.resolved ? ink.neutral : lit(comment.by),
      right: `${where}${comment.lost ? " (gone)" : ""}`,
      action: `comment:${id}`,
      tip: `Go to ${comment.file}:${spanOf(comment.range)}`,
    });
    if (comment.resolved) {
      say(comment.text.replace(/\s+/g, " "), {
        color: ink.neutral,
        right: "resolved",
      });
      buttons([{ action: `reopen:${id}`, label: "Open again" }]);
    } else {
      words(comment.text, ink.text);
      for (const [, answer] of answers) {
        say(nameOf(answer.by), {
          bold: true,
          color: lit(answer.by),
          indent: 12,
        });
        words(answer.text, ink.text, 12);
      }
      buttons([
        { action: `reply:${id}`, label: "Answer", on },
        { action: `resolve:${id}`, label: "Resolve" },
        ...(comment.by.kind === "user" && !answers.length
          ? [{ action: `uncomment:${id}`, label: "Delete" }]
          : []),
      ]);
    }
    gap();
    done();
  }

  const id = `side/${editor.side}`;
  editor.scroll[id] = page.list(
    id,
    top,
    page.height - 6,
    rows,
    editor.scroll[id] ?? 0,
  );
  page.elements.push(
    element("group", "review", "Review", {
      at: { x: 0, y: top, width, height: page.height - top },
      children: nodes,
    }),
  );
}

function sentence({ by, what, detail }: Happened): string {
  const done =
    what === "edited" && detail
      ? ({ undo: "took back an edit", redo: "did it again" }[detail] ??
        (detail === "create" ? "made a new file" : `edited ${detail}`))
      : what === "compared"
        ? `compared with ${detail}`
        : `${what}${detail ? ` ${detail.replace(/\s+/g, " ")}` : ""}`;
  return `${nameOf(by)} ${done}`;
}
