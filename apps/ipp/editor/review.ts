import type {
  By,
  ChangeState,
  CommentEntry,
  Happened,
  ProposalEntry,
} from "@aos/code-editor";
import { fileIcon } from "./icons";
import { Lines } from "./lines";
import { did, type Editor, nameOf, spanOf } from "./model";
import type { SideRow, Tone } from "./side";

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
export const toneOf = (by: By): Tone =>
  by.kind === "user" ? "accent" : "normal";
const last = (file: string) => file.split("/").at(-1) as string;

/** One of the changes of a proposal, with what the user can do about it. */
export function change(
  lines: Lines,
  id: string,
  file: string,
  index: number,
  { range, state }: ChangeState,
): void {
  const span = spanOf(range);
  const text = `${span.includes("–") ? "Lines" : "Line"} ${span}`;
  const own = `${id}:${index}:${file}`;
  if (state !== "open")
    lines.say(text, { depth: 1, tone: "quiet", end: state });
  else
    lines.say(text, {
      ...{ depth: 1, tone: "quiet" },
      tools: ["Accept", "Reject"].map((label) => ({
        action: `${label.toLowerCase()}:${own}`,
        text: label,
        tip: `${label} ${span} of ${file}`,
      })),
    });
}

/** The proposals that wait for the user. `told` are those that a flow shows. */
export function waitingList(
  editor: Editor,
  lines: Lines,
  told: ReadonlySet<string>,
): void {
  for (const [id, proposal] of editor.proposals)
    if (proposal.state === "open" && !told.has(id))
      propose(lines, id, proposal);
  lines.gap();
}

/** What there is to talk about: agents, comments, marks and what is decided. */
export function reviewList(
  editor: Editor,
  lines: Lines,
  told: ReadonlySet<string>,
): void {
  const { file, agents, marks } = editor;
  lines.gap();
  if (!agents.length)
    lines.words(
      "No agent has joined yet. Ask one in Chat to review this project with you in the code editor.",
      { tone: "quiet" },
    );
  for (const [address, agent] of agents) {
    const place = agent.file && `${last(agent.file)}:${agent.from}`;
    lines.say(agent.name, {
      about: {
        ...{ id: `agent:${address}`, kind: "agent in the editor" },
        state: {
          status: agent.file ? did[agent.doing] : "joined",
          detail: agent.file ? `${agent.file}:${agent.from}` : undefined,
        },
      },
      bold: true,
      ...(agent.file && {
        action: `agent:${address}`,
        tip: `Go to where ${agent.name} is`,
        end: `${did[agent.doing]} ${place}`,
      }),
    });
    if (agent.title) lines.words(agent.title, { tone: "quiet" });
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
    lines.gap();
    lines.say("Comments", { tone: "quiet" });
  }
  for (const [id, comment] of threads) thread(editor, lines, id, comment);
  if (marks.length) {
    lines.gap();
    lines.say("Marked", {
      tone: "quiet",
      tools: [{ action: "unmark", text: "Clear marks" }],
    });
  }
  for (const [id, mark] of marks) {
    const span = spanOf(mark.range);
    lines.say(mark.note || "Marked lines", {
      about: {
        ...{ id: `marked:${id}`, kind: "mark" },
        state: { detail: `${mark.file}:${span}` },
      },
      tone: toneOf(mark.by),
      action: `mark:${id}`,
      tip: `Go to ${mark.file}:${span}`,
      end: `${last(mark.file)}:${span}${mark.lost ? " (gone)" : ""}`,
    });
  }
  for (const [id, proposal] of [...editor.proposals].reverse())
    if (proposal.state !== "open" && !told.has(id))
      propose(lines, id, proposal);
}

function propose(lines: Lines, id: string, proposal: ProposalEntry): void {
  const waits = proposal.state === "open";
  lines.gap();
  lines.words(proposal.title, {
    about: {
      ...{ id: `proposal:${id}`, label: proposal.title },
      kind: "proposed change",
      state: {
        ...{ status: proposal.state, attention: waits },
        detail: `by ${nameOf(proposal.by)}`,
      },
    },
    ...{ bold: true, tone: waits ? "attention" : "quiet" },
    ...{ action: `proposal:${id}`, tip: "Show what would change" },
  });
  lines.say(nameOf(proposal.by), {
    tone: "quiet",
    end: waits ? checked(proposal) : proposal.state,
  });
  if (!waits) return;
  if (proposal.note) lines.words(proposal.note);
  for (const { file, added, removed, changes } of proposal.files) {
    lines.say(last(file), {
      ...{ icon: fileIcon(file), action: `proposal:${id}:${file}` },
      note: file.slice(0, Math.max(0, file.lastIndexOf("/"))),
      end: `+${added} −${removed}`,
      tip: `Show the changes in ${file}`,
    });
    if (several(proposal))
      changes.forEach((one, index) => {
        change(lines, id, file, index, one);
      });
  }
  lines.buttons([
    { action: `accept:${id}`, text: "Accept all", primary: true },
    { action: `reject:${id}`, text: "Reject" },
    { action: `proposal:${id}`, text: "Show" },
  ]);
}

function thread(
  editor: Editor,
  lines: Lines,
  id: string,
  comment: CommentEntry,
): void {
  const answers = editor.comments
    .filter(([, c]) => c.thread === id)
    .sort(([, a], [, b]) => a.at - b.at);
  const on = editor.input === "reply" && editor.thread === id;
  const span = spanOf(comment.range);
  lines.say(nameOf(comment.by), {
    about: {
      ...{ id: `thread:${id}`, label: comment.text, kind: "comment" },
      state: {
        ...{ selected: on, status: comment.resolved ? "resolved" : "open" },
        detail: `${nameOf(comment.by)} on ${comment.file}:${span}`,
      },
    },
    bold: true,
    tone: comment.resolved ? "quiet" : toneOf(comment.by),
    end: `${last(comment.file)}:${span}${comment.lost ? " (gone)" : ""}`,
    action: `comment:${id}`,
    tip: `Go to ${comment.file}:${span}`,
  });
  if (comment.resolved)
    lines.say(comment.text, {
      tone: "quiet",
      tools: [{ action: `reopen:${id}`, text: "Open again" }],
    });
  else {
    lines.words(comment.text);
    for (const [, answer] of answers) {
      const tone = toneOf(answer.by);
      lines.say(nameOf(answer.by), { bold: true, tone, depth: 1 });
      lines.words(answer.text, { depth: 1 });
    }
    lines.buttons([
      { action: `reply:${id}`, text: "Answer", on },
      { action: `resolve:${id}`, text: "Resolve" },
      ...(comment.by.kind === "user" && !answers.length
        ? [{ action: `uncomment:${id}`, text: "Delete" }]
        : []),
    ]);
  }
  lines.gap();
}

export function problemsList(editor: Editor, lines: Lines): void {
  const { problems, project } = editor;
  if (!problems.length)
    lines.words(
      project?.language.state === "ready"
        ? "No problems in the open files."
        : project?.language.state === "failed"
          ? "The language service does not run."
          : "The language service starts…",
      { tone: "quiet" },
    );
  let before = "";
  problems.forEach(({ file, range, severity, message }, i) => {
    if (file !== before) {
      lines.gap();
      before = file;
      const note = file.slice(0, Math.max(0, file.lastIndexOf("/")));
      lines.say(last(file), { icon: fileIcon(file), note });
    }
    const { line, column } = range.start;
    const about: SideRow["about"] = {
      ...{ id: `problem:${file}:${line}:${column}:${i}`, label: message },
      ...{ kind: severity, state: { detail: `${file}:${line}` } },
    };
    const words = new Lines(lines.columns - 6);
    words.words(message, {
      ...{ about, action: `problem:${i}`, depth: 1 },
      tone: severity === "error" ? "error" : "normal",
    });
    Object.assign(words.rows[0], { end: String(line) });
    lines.rows.push(...words.rows);
  });
}

export function resultsList(editor: Editor, lines: Lines): void {
  const { results } = editor;
  const { title, items, busy } = results;
  lines.words(title, { tone: "quiet" });
  if (busy) lines.say("Looking…", { tone: "quiet" });
  else if (items.length)
    Object.assign(lines.rows[0], { end: String(items.length) });
  else lines.say("Nothing found");
  for (const [i, item] of items.entries()) {
    const on = i === results.at && !!item.file;
    const about = {
      ...{ id: `result:${i}`, kind: "search result" },
      label: item.text || item.detail,
      state: { selected: on, detail: item.detail },
    };
    if (!item.file) {
      lines.words(item.text, { about });
      continue;
    }
    const action = `result:${i}`;
    const depth = item.depth ?? 0;
    const icon = fileIcon(item.file);
    lines.say(item.text, { about, action, on, depth, icon });
    if (item.detail && item.detail !== item.text)
      lines.say(item.detail, { action, depth: depth + 1, tone: "quiet" });
  }
}

export function historyList(editor: Editor, lines: Lines): void {
  if (!editor.history.length)
    lines.say("Nothing happened yet", { tone: "quiet" });
  for (const entry of editor.history) {
    const place = entry.file
      ? `${last(entry.file)}${entry.line ? `:${entry.line}` : ""}`
      : "";
    const text = sentence(entry);
    lines.say(text, {
      about: {
        ...{ id: `history:${entry.id}`, kind: "event" },
        state: { detail: entry.file },
      },
      tone: toneOf(entry.by),
      ...(entry.file && {
        ...{ action: `history:${entry.id}`, tip: `${text}, ${place}` },
      }),
      end: new Date(entry.at).toTimeString().slice(0, 5),
      note: place,
    });
  }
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
