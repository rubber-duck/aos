import type { ObjectValue } from "@aos";
import type { Scale } from "./scale";

/** One call as the server reports it. It never sends arguments or results. */
type Call = {
  name: string;
  /** What it did, or does while it runs. Other actors word a part of it. */
  text?: string;
  kind?: string;
  status: "running" | "completed" | "failed" | "stopped" | "unknown";
  elapsedMs?: number;
  reason?: string;
};
type Row = {
  text: string;
  status: Call["status"];
  kind?: string;
  count: number;
  elapsed: number;
  reason: string;
  /** The rest of each phrase, when several share their first word. */
  items?: string[];
};

const effects = new Set(["ask", "edit", "run"]);
/** A stop does not take back what this turn has already done. */
export const hadEffects = (message: ObjectValue) =>
  ((message.tools ?? []) as Call[]).some(
    (call) => effects.has(call.kind ?? "") && call.status !== "failed",
  );
/** What the agent does right now, if it uses a tool. */
export const currentStep = (message: ObjectValue) =>
  ((message.tools ?? []) as Call[])
    .filter((call) => call.status === "running" && call.kind !== "note")
    .pop()?.text;

/** The same call again counts up, and a run of files takes one line. */
export function toolRows(calls: Call[]): Row[] {
  const rows: Row[] = [];
  for (const call of calls) {
    const { status, kind, reason = "", elapsedMs = 0 } = call;
    const text = call.text ?? `Used ${call.name}`;
    const last = rows.at(-1);
    if (
      last?.text === text &&
      last.status === status &&
      last.reason === reason
    ) {
      last.count++;
      last.elapsed += elapsedMs;
    } else
      rows.push({ text, status, kind, reason, count: 1, elapsed: elapsedMs });
  }
  const folded: Row[] = [];
  for (let i = 0; i < rows.length; ) {
    const verb = rows[i].text.split(" ", 1)[0];
    let end = i;
    while (
      rows[end]?.kind === "read" &&
      rows[end].status === "completed" &&
      rows[end].text.startsWith(verb + " ")
    )
      end++;
    if (end - i < 3) {
      folded.push(rows[i++]);
      continue;
    }
    const some = rows.slice(i, end);
    folded.push({
      ...rows[i],
      text: verb,
      count: 1,
      elapsed: some.reduce((sum, row) => sum + row.elapsed, 0),
      items: some.map((row) => row.text.slice(verb.length + 1)),
    });
    i = end;
  }
  return folded;
}

function duration(ms: number) {
  // Less than a second says nothing to anyone.
  if (ms < 1000) return "";
  if (ms < 60_000) return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + " s";
  return Math.round(ms / 60_000) + " min";
}
const cut = (text: string, room: number) => {
  const chars = Array.from(text);
  return chars.length > room
    ? chars
        .slice(0, Math.max(1, room - 1))
        .join("")
        .trimEnd() + "…"
    : text;
};
/** As many names as fit, then how many more. */
function phrase({ text, items }: Row, room: number) {
  if (!items) return cut(text, room);
  for (let shown = items.length; shown > 0; shown--) {
    const rest = items.length - shown;
    const line =
      `${text} ${items.slice(0, shown).join(", ")}` +
      (rest ? ` and ${rest} more` : "");
    if (Array.from(line).length <= room) return line;
  }
  return `${text} ${items.length} things`;
}
const outcomes = {
  running: "",
  completed: "",
  failed: "Failed",
  stopped: "Stopped",
  unknown: "No result",
};

/**
 * What an agent did in one turn. One step is a plain line. Several fold into
 * the one that matters most, and a press opens the rest.
 */
export function toolLog(
  message: ObjectValue,
  expanded: boolean,
  id: string,
  scale: Scale,
  /** The turn still runs and says so itself, at its end. */
  live = false,
) {
  const all = (message.tools ?? []) as Call[];
  // The line at the end of the turn already shows the step it is on.
  const calls = live ? all.filter((c) => c.status !== "running") : all;
  if (!calls.length) return;
  const rows = toolRows(calls);
  const omitted = Number(message.toolsOmitted ?? 0);
  const count = calls.length + omitted;
  const failed = calls.filter((c) => c.status === "failed").length;
  const single = rows.length === 1 && !omitted;
  const main =
    rows.filter((row) => effects.has(row.kind ?? "")).pop() ??
    rows[rows.length - 1];
  const open = expanded && !single;
  const list = open ? rows.length + (omitted ? 1 : 0) : 0;
  const { lead } = scale;
  const fold = { from: lead, rows: list };
  const height = lead + list;
  // A line of air before the reply. The lead of a phone already has some.
  const air = lead > 1 && !list ? 0 : 1;

  function paint(
    parts: ObjectValue[],
    ink: Record<string, number[]>,
    x: number,
    width: number,
    y: number,
    step: number,
    start: number,
    end: number,
  ) {
    const { font } = scale;
    const advance = font * 0.54;
    const line = (row: number) => y + row * step;
    const visible = (row: number) => row >= start && row < end;
    const label = (
      text: string,
      left: number,
      row: number,
      color: number[],
    ) => {
      if (text)
        parts.push({
          x: left,
          y: line(row || (lead - 1) / 2),
          label: text,
          color,
          layer: 4,
          size: font,
        });
    };
    const tone = (status: Call["status"]) =>
      status === "failed"
        ? ink.error
        : status === "unknown"
          ? ink.amber
          : ink.neutral;
    // Words on the left, and what is quiet or went wrong on the right.
    const write = (
      row: Row,
      at: number,
      left: number,
      color: number[],
      notes: [string, number[]][] = [
        [
          row.reason || outcomes[row.status] || duration(row.elapsed),
          tone(row.status),
        ],
        [row.count > 1 ? `×${row.count}` : "", ink.neutral],
      ],
    ) => {
      let right = x + width;
      for (const [note, color] of notes) {
        if (!note) continue;
        label(note, right - note.length * advance, at, color);
        right -= (note.length + 2) * advance;
      }
      const room = Math.floor((right - left) / advance);
      label(phrase(row, room), left, at, color);
    };
    const inset = font * 1.5;
    if (visible(0)) {
      if (single) write(main, 0, x, ink.neutral);
      else {
        parts.push({
          x,
          y: line((lead - 1) / 2) + font * 0.08,
          width: font,
          height: font,
          color: failed ? ink.error : ink.accent,
          finish: open ? "collapseIcon" : "expandIcon",
          turns: id,
          layer: 4,
        });
        write(
          open
            ? { ...main, text: `${count} steps`, items: undefined, count: 1 }
            : main,
          0,
          x + inset,
          ink.neutral,
          [
            [failed ? `${failed} failed` : "", ink.error],
            // A phone has no room for both.
            [open || (failed && lead > 1) ? "" : `${count} steps`, ink.neutral],
          ],
        );
      }
    }
    for (let i = 0; i < list; i++) {
      const at = lead + i;
      if (!visible(at)) continue;
      const row = rows[omitted ? i - 1 : i];
      // The rule joins the steps and shows which of them went wrong.
      const color = row ? tone(row.status) : ink.line;
      parts.push({
        x: x + font / 2 - 0.4,
        y: line(at),
        width: row && row.status !== "completed" ? 1.6 : 0.8,
        height: step,
        color: color === ink.neutral ? ink.line : color,
        alpha: 1,
        layer: 2,
      });
      if (row) write(row, at, x + inset, ink.text);
      else
        label(
          `${omitted} earlier ${omitted === 1 ? "step" : "steps"}`,
          x + inset,
          at,
          ink.neutral,
        );
    }
  }
  return { height, air, fold, single, paint };
}
