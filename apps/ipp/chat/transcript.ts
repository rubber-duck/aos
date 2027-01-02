import type { ObjectValue } from "@aos";
import { ascent, cut, type Letters, widthOf } from "@ipp/letters";
import { lettersOf, type Line, markdown, pad } from "./markdown";
import { pending } from "./model";
import { scaleOf } from "./scale";
import { hadEffects, toolLog } from "./tool-log";

type Row = { line: Line; start: number; height: number; note?: boolean };
type Flow = { space: number; portrait: boolean; rows: Row[]; height: number };

// ChatModel replaces the last reply object when new output arrives. Earlier
// messages keep their identity, so scrolling never has to parse them again.
const cache = new WeakMap<ObjectValue, Flow>();

function layout(
  message: ObjectValue,
  /** The width of a line, in sizes of its letters. */
  space: number,
  portrait: boolean,
): Flow {
  const saved = cache.get(message);
  if (saved?.space === space && saved.portrait === portrait) return saved;
  let lines: Line[] = [];
  // A comfortable line for reading, however wide the window is.
  const measure = portrait ? space : Math.min(space, 36);
  if (typeof message.prompt === "string")
    lines = markdown(message.prompt, measure, true);
  else if (typeof message.text === "string") {
    lines = markdown(
      message.text || (pending(String(message.status)) ? "" : "(Empty reply)"),
      space,
      false,
      measure,
    );
    if (message.truncated)
      lines.push(...markdown("[Reply truncated]", space, true));
  } else if (!pending(String(message.status))) {
    const detail =
      message.status === "interrupted"
        ? "AOS restarted before the result was confirmed. The prompt was not resent. Check for changes before retrying."
        : message.status === "unavailable"
          ? "Cannot start this provider. Check the server sign-in."
          : message.status === "failed"
            ? "The provider could not complete this turn."
            : message.status === "stopped"
              ? ""
              : "Could not confirm the response. Reopen this chat to check.";
    if (detail) lines = markdown(detail, space, true);
  }
  let notes = 0;
  if (message.status === "stopped") {
    if (!message.text) lines = [];
    const note =
      "Stopped by you." +
      (hadEffects(message) ? " What it already did stays done." : "");
    const added = markdown(note, space, true);
    notes = added.length;
    lines.push(...added);
  }
  if (message.status === "conflict")
    lines = markdown(
      "Could not confirm write to original. Check provider history before continuing.",
      space,
      true,
    );
  // Body lines and scrolling use a common unit. Table cells get additional
  // leading and horizontal rules. Resume whole-line scrolling after a table.
  let height = 0;
  const rows = lines.map((line, i) => {
    const table = !!line.tableWidth;
    if (!table) height = Math.ceil(height);
    else if (i && !lines[i - 1].tableWidth && lines[i - 1].runs.length)
      height += 0.5;
    const row = {
      line,
      start: height,
      height: table ? 1.5 : 1,
      note: i >= lines.length - notes,
    };
    height += row.height;
    return row;
  });
  const result = { space, portrait, rows, height: Math.ceil(height) };
  cache.set(message, result);
  return result;
}

// Find the first intersecting row without walking a long reply from the start.
function firstRow(rows: Row[], offset: number) {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].start + rows[mid].height <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Something that opens inside a page, by the action that opens it. Its content
 * takes `height` from `y` on. `next` is a point of what follows that shows how
 * far that moves, and otherwise it starts right after the content.
 */
export type Fold = {
  id: string;
  open: boolean;
  y: number;
  height: number;
  next?: number;
};

/**
 * What became of the last message, in the words of a pressed control. It stays
 * down while it is on its way and while the agent works on it, and shows the
 * finished steps from the moment that it was accepted.
 */
function sentAs(reply: ObjectValue, unread: boolean): ObjectValue {
  const status = String(reply.status ?? "");
  if (status === "sending") return { press: "held" };
  if (pending(status)) {
    const steps = (reply.tools ?? []) as { status: string }[];
    return {
      press: "held",
      done:
        steps.filter((step) => step.status !== "running").length +
        Number(reply.toolsOmitted ?? 0),
      running: status === "streaming",
    };
  }
  if (status === "failed" || status === "unavailable")
    return { press: "failed" };
  if (["interrupted", "conflict", "unknown"].includes(status))
    return { press: "unknown" };
  return unread ? { press: "done" } : {};
}

export function transcript(
  messages: ObjectValue[],
  portrait: boolean,
  agentLabel = "Codex",
  expandedTools: ReadonlySet<number> = new Set(),
  /** What the agent does now, for the end of a turn that still runs. */
  live = "",
  /** The last answer has not been looked at yet. */
  unread = false,
) {
  const scale = scaleOf(portrait);
  const { step, font } = scale;
  const speaks: Letters = { size: font, face: "name" };
  const agent = cut(agentLabel, speaks, 7.5 * font);
  const speaker = portrait ? 26 : 50;
  const left = portrait
    ? 26
    : Math.max(100, Math.ceil(speaker + 18 + widthOf(agent, speaks)));
  const width = 460 - left;
  let total = 0;
  const blocks: {
    index: number;
    start: number;
    body: number;
    end: number;
    rows: Row[];
    error: boolean;
    prompt: boolean;
    tools: ReturnType<typeof toolLog>;
    live: boolean;
  }[] = [];
  for (const [index, message] of messages.entries()) {
    const { rows, height } = layout(message, width / font, portrait);
    const expanded = expandedTools.has(index);
    const runs =
      !!live &&
      index === messages.length - 1 &&
      pending(String(message.status));
    const tools = toolLog(message, expanded, "tools:" + index, scale, runs);
    if (!rows.length && !tools && !runs) continue;
    const start = total ? total + 1 : 0;
    const body = start + (portrait ? 1 : 0);
    // The line of air after the steps is for what follows them.
    total =
      body +
      (tools ? tools.height + (height || runs ? tools.air : 0) : 0) +
      height +
      (runs ? (height ? 2 : 1) : 0);
    const prompt = typeof message.prompt === "string";
    const error =
      !prompt &&
      typeof message.text !== "string" &&
      message.status !== "stopped" &&
      !pending(String(message.status));
    blocks.push({
      index,
      start,
      body,
      end: total,
      rows,
      error,
      prompt,
      tools,
      live: runs,
    });
  }

  function paint(
    parts: ObjectValue[],
    ink: Record<string, number[]>,
    top: number,
    first: number,
    count: number,
    metadata?: ObjectValue,
    // Rows to paint beyond the edges, for a page that is about to move.
    spare = { above: 0, below: 0 },
  ) {
    const hits: {
      index: number;
      y: number;
      height: number;
      tools?: { x: number; y: number; width: number; height: number };
      inline?: boolean;
    }[] = [];
    const last = first + count;
    const from = Math.max(0, first - spare.above),
      to = last + spare.below;
    const folds: Fold[] = [];
    // Where the line about the current step is, while it shows.
    let now: number | undefined;
    const continued =
      portrait &&
      blocks.some((block) => block.start < first && first < block.end);
    const yAt = (row: number) =>
      top + (row - first + (continued ? 1 : 0)) * step;
    const rect = (
      x: number,
      y: number,
      width: number,
      height: number,
      color: number[],
      alpha = 1,
    ) => parts.push({ x, y, width, height, color, alpha, layer: 2 });
    for (const block of blocks) {
      if (block.start >= to) break;
      if (block.end <= from) continue;
      const seen = block.start < last && block.end > first;
      const y = seen && block.start < first ? top : yAt(block.start);
      const height = yAt(Math.min(last, block.end)) - y;
      const hit: (typeof hits)[number] = { index: block.index, y, height };
      if (seen) hits.push(hit);
      const tone = block.prompt
        ? ink.accent
        : block.error
          ? ink.error
          : ink.agent;
      // The message that was sent last is a press like any other.
      const sent =
        block.index === messages.length - 2 && block.prompt && !block.tools
          ? sentAs(messages[block.index + 1], unread)
          : undefined;
      if (sent) {
        const start = yAt(Math.max(from, block.body)) - 0.35 * step,
          end = yAt(Math.min(to, block.end)) + 0.8 * step;
        parts.push({
          ...{ x: left - 5, y: start, width: width + 10, height: end - start },
          ...{ finish: "touch", layer: 1, key: "sent" },
          ...sent,
        });
      }
      // Desktop keeps the speaker visible even halfway down a long reply.
      // Phones put it above the content so the body keeps its full width.
      const { tools } = block;
      const opens = tools && block.body + tools.fold.from;
      if (!portrait) {
        const start = yAt(Math.max(from, block.start)) + 1,
          end = yAt(Math.min(to, block.end)) - 1;
        // In pieces, so that it grows together with the list of calls.
        const cuts = opens
          ? [yAt(opens), yAt(opens + tools.fold.rows)].map((cut) =>
              Math.max(start, Math.min(end, cut)),
            )
          : [];
        [start, ...cuts, end].reduce((a, b) => {
          if (b > a) rect(left - 9, a, 0.8, b - a, ink.line);
          return b;
        });
      }
      if (opens)
        folds.push({
          id: "tools:" + block.index,
          open: tools.fold.rows > 0,
          y: yAt(opens),
          height: tools.fold.rows * step,
        });
      const label = block.prompt ? "You" : block.error ? "AOS" : agent;
      const message = messages[block.index];
      const timed =
        metadata?.index === block.index && metadata.time === message.timestamp;
      const small = portrait ? 15 : 8.4;
      // The voice agent wrote these words, from what it heard the user say.
      // Phones have room beside the name. Elsewhere it stands below, where a
      // single line gives the place to its time while the pointer is there.
      const spoken = message.spoken === true;
      const clockRow = spoken && block.end - block.start > 1 ? 2 : 1;
      if (spoken && (portrait || !timed || clockRow > 1))
        parts.push({
          x: speaker + (portrait ? widthOf(label, speaks) : 0),
          y: portrait ? y + 2 : y + step,
          label: portrait ? " · spoken" : "spoken",
          color: tone,
          size: small,
          layer: 4,
        });
      rect(
        speaker - (portrait ? 10 : 6),
        y + step * 0.14,
        portrait ? 3 : 1.8,
        step * 0.62,
        tone,
      );
      parts.push({
        x: speaker,
        y,
        label,
        color: tone,
        ...speaks,
        layer: 4,
      });

      if (metadata && timed) {
        const clock = String(metadata.clock);
        const date = String(metadata.date);
        const size = small;
        const text = portrait ? date + "  " + clock : clock;
        // Both gutters are reserved, so hover never shifts the body.
        parts.push({
          x: portrait ? 456 - widthOf(text, { size }) : speaker,
          y: portrait ? y + 2 : y + clockRow * step,
          label: text,
          size,
          color: ink.neutral,
          layer: 5,
        });
        hit.inline = true;
      }
      const body = block.body + (tools ? tools.height + tools.air : 0);
      if (tools) {
        tools.paint(
          parts,
          ink,
          left,
          width,
          yAt(block.body),
          step,
          Math.max(0, from - block.body),
          to - block.body,
        );
        if (!tools.single && block.body >= first && block.body < last) {
          // A finger needs more than one line.
          const above = portrait ? 0.3 : 0.35;
          hit.tools = {
            x: left,
            y: yAt(block.body - above),
            width,
            height: (scale.lead + (portrait ? 0.4 : 0.5)) * step,
          };
        }
      }
      if (block.live) {
        const row = block.end - 1;
        if (row >= from && row < to) {
          const size = font * 0.5;
          if (row >= first && row < last) now = yAt(row);
          // The place of the next step, as on a floor.
          parts.push({
            x: left + size * 0.4,
            y: yAt(row) + (step - size) / 2 - font * 0.08,
            width: size,
            height: size,
            finish: "cells",
            running: true,
            layer: 2,
            key: "now",
          });
          parts.push({
            x: left + font * 1.5,
            y: yAt(row),
            label: cut(live, { size: font }, width - font * 1.5),
            color: ink.neutral,
            size: font,
            layer: 4,
          });
        }
      }
      const rows = block.rows;
      for (let i = firstRow(rows, from - body); i < rows.length; i++) {
        const row = rows[i];
        const start = body + row.start;
        if (start >= to) break;
        const { runs, kind, tableWidth, end: rule } = row.line;
        const end = start + row.height;
        const textRow = start + (row.height - 1) / 2;
        const lineY = yAt(textRow);
        if (tableWidth) {
          const w = tableWidth * font;
          const a = yAt(Math.max(from, start)),
            b = yAt(Math.min(to, end));
          rect(
            left,
            a,
            w,
            b - a,
            kind === "header" ? ink.focus : ink.surface,
            kind === "header" ? 0.78 : 0.32,
          );
          if (rule && end <= to)
            rect(
              left,
              b - 0.8,
              w,
              0.8,
              kind === "header" ? ink.neutral : ink.line,
              kind === "header" ? 0.56 : 0.9,
            );
        }
        if (textRow < from || textRow + 1 > to) continue;
        if (kind === "code") rect(left, lineY, width, step, ink.surface);
        else if (kind === "quote") rect(left, lineY, 2, step, ink.neutral);
        else if (kind === "rule")
          rect(left, lineY + step / 2, width, 1, ink.line);
        for (const run of runs) {
          const x = left + font * (run.x + (kind === "code" ? pad : 0));
          const w = font * run.width;
          const { size, face } = lettersOf(run);
          const color = block.error
            ? ink.error
            : row.note
              ? ink.neutral
              : kind === "quote" || run.strike
                ? ink.neutral
                : ink.text;
          if (run.code && !tableWidth && kind !== "code")
            rect(x - 1, lineY, w + 2, step, ink.surface);
          if (run.link) rect(x, lineY + step - 2, w, 1, color);
          if (run.strike) rect(x, lineY + step / 2, w, 1, color);
          parts.push({
            x,
            // On the same line as words of another size.
            y: lineY + ascent * font * (1 - size),
            label: run.text,
            color,
            size: font * size,
            ...(face && { face }),
            layer: 4,
            bold: !!run.bold,
            italic: !!run.italic,
          });
        }
      }
    }
    return { hits, folds, origin: yAt(0), now };
  }
  return { total, step, paint };
}
