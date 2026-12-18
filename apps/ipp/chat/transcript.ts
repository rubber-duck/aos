import type { ObjectValue } from "@aos";
import { markdown, type Line } from "./markdown";
import { pending } from "./model";
import { toolLog } from "./tool-log";

type Row = { line: Line; start: number; height: number };
type Flow = { columns: number; portrait: boolean; rows: Row[]; height: number };

// ChatModel replaces the last reply object when new output arrives. Earlier
// messages keep their identity, so scrolling never has to parse them again.
const cache = new WeakMap<ObjectValue, Flow>();

function layout(
  message: ObjectValue,
  columns: number,
  portrait: boolean,
): Flow {
  const saved = cache.get(message);
  if (saved?.columns === columns && saved.portrait === portrait) return saved;
  let lines: Line[] = [];
  if (typeof message.prompt === "string")
    lines = markdown(message.prompt, columns, true);
  else if (typeof message.text === "string") {
    lines = markdown(
      message.text || (pending(String(message.status)) ? "" : "(Empty reply)"),
      columns,
      false,
      portrait ? columns : Math.round(columns * 0.84),
    );
    if (message.truncated)
      lines.push(...markdown("[Reply truncated]", columns, true));
  } else if (!pending(String(message.status))) {
    const detail =
      message.status === "interrupted"
        ? "AOS restarted before the result was confirmed. The prompt was not resent. Check for changes before retrying."
        : message.status === "busy"
          ? "This chat already has a turn in progress."
          : message.status === "unavailable"
            ? "Cannot start this provider. Check the server sign-in."
            : message.status === "failed"
              ? "The provider could not complete this turn."
              : "Could not confirm the response. Reopen this chat to check.";
    lines = markdown(detail, columns, true);
  }
  if (message.status === "conflict")
    lines = markdown(
      "Could not confirm write to original. Check provider history before continuing.",
      columns,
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
    const row = { line, start: height, height: table ? 1.5 : 1 };
    height += row.height;
    return row;
  });
  const result = { columns, portrait, rows, height: Math.ceil(height) };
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

export function transcript(
  messages: ObjectValue[],
  portrait: boolean,
  agentLabel = "Codex",
  expandedTools?: number,
) {
  const step = portrait ? 23 : 15;
  const font = portrait ? 18 : 12;
  const advance = font * 0.54;
  const name = Array.from(agentLabel);
  const agent =
    name.length > 14 ? name.slice(0, 13).join("") + "…" : agentLabel;
  const labelSize = portrait ? font : 11.5;
  const left = portrait
    ? 26
    : Math.max(
        134,
        Math.ceil(86 + Math.min(14, name.length) * labelSize * 0.54),
      );
  const width = 460 - left;
  const columns = Math.floor(width / advance);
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
  }[] = [];
  for (const [index, message] of messages.entries()) {
    const { rows, height } = layout(message, columns, portrait);
    const tools = toolLog(message, expandedTools === index);
    if (!rows.length && !tools) continue;
    const start = total ? total + 1 : 0;
    const body = start + (portrait ? 1 : 0);
    total = body + (tools?.height ?? 0) + height;
    const prompt = typeof message.prompt === "string";
    const error =
      !prompt &&
      typeof message.text !== "string" &&
      !pending(String(message.status));
    blocks.push({ index, start, body, end: total, rows, error, prompt, tools });
  }

  function paint(
    parts: ObjectValue[],
    ink: Record<string, number[]>,
    top: number,
    first: number,
    count: number,
    metadata?: ObjectValue,
  ) {
    const hits: {
      index: number;
      y: number;
      height: number;
      tools?: { x: number; y: number; width: number; height: number };
      inline?: boolean;
    }[] = [];
    const last = first + count;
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
      if (block.start >= last) break;
      if (block.end <= first) continue;
      const y = block.start < first ? top : yAt(block.start);
      const height = yAt(Math.min(last, block.end)) - y;
      const hit: (typeof hits)[number] = { index: block.index, y, height };
      hits.push(hit);
      const tone = block.prompt
        ? ink.amber
        : block.error
          ? ink.error
          : ink.accent;
      // Desktop keeps the speaker visible even halfway down a long reply.
      // Phones put it above the content so the body keeps its full width.
      if (!portrait) rect(left - 14, y + 1, 0.8, height - 2, ink.line);
      const label = block.prompt ? "You" : block.error ? "AOS" : agent;
      rect(
        portrait ? 16 : 58,
        y + step * 0.2,
        portrait ? 3 : 2.2,
        step * 0.62,
        tone,
      );
      parts.push({
        x: portrait ? left : 66,
        y,
        label,
        color: tone,
        size: labelSize,
        bold: true,
        layer: 4,
      });

      if (
        metadata &&
        metadata.index === block.index &&
        metadata.time === messages[block.index].timestamp
      ) {
        const clock = String(metadata.clock);
        const date = String(metadata.date);
        const size = portrait ? 15 : 10.5;
        const text = portrait ? date + "  " + clock : clock;
        // Both gutters are reserved, so hover never shifts the body.
        parts.push({
          x: portrait ? 456 - text.length * size * 0.54 : 66,
          y: portrait ? y + 2 : y + step - 1,
          label: text,
          size,
          color: ink.neutral,
          layer: 5,
        });
        hit.inline = true;
      }
      const body = block.body + (block.tools?.height ?? 0);
      if (block.tools) {
        block.tools.paint(
          parts,
          ink,
          left,
          width,
          yAt(block.body),
          step,
          Math.max(0, first - block.body),
          last - block.body,
        );
        if (block.body >= first && block.body < last) {
          hit.tools = {
            x: left,
            y: yAt(block.body),
            width,
            height: Math.min(2, last - block.body) * step,
          };
        }
      }
      const rows = block.rows;
      for (let i = firstRow(rows, first - body); i < rows.length; i++) {
        const row = rows[i];
        const from = body + row.start;
        if (from >= last) break;
        const { runs, kind, tableWidth, end: rule } = row.line;
        const to = from + row.height;
        const textRow = from + (row.height - 1) / 2;
        const lineY = yAt(textRow);
        if (tableWidth) {
          const w = tableWidth * advance;
          const a = yAt(Math.max(first, from)),
            b = yAt(Math.min(last, to));
          rect(
            left,
            a,
            w,
            b - a,
            kind === "header" ? ink.focus : ink.surface,
            kind === "header" ? 0.78 : 0.32,
          );
          if (rule && to <= last)
            rect(
              left,
              b - 0.8,
              w,
              0.8,
              kind === "header" ? ink.accent : ink.line,
              kind === "header" ? 0.56 : 0.9,
            );
        }
        if (textRow < first || textRow + 1 > last) continue;
        if (kind === "code") rect(left, lineY, width, step, ink.surface);
        else if (kind === "quote") rect(left, lineY, 2, step, ink.accent);
        else if (kind === "rule")
          rect(left, lineY + step / 2, width, 1, ink.line);
        for (const run of runs) {
          const x = left + advance * (run.x + (kind === "code" ? 1 : 0));
          const w = advance * run.width;
          const color = block.error
            ? ink.error
            : run.code || kind === "code"
              ? ink.amber
              : run.link || kind === "heading" || kind === "header"
                ? ink.accent
                : kind === "quote" || run.strike
                  ? ink.neutral
                  : ink.text;
          if (run.code && !tableWidth)
            rect(x - 1, lineY, w + 2, step, ink.surface);
          if (run.link) rect(x, lineY + step - 2, w, 1, color);
          if (run.strike) rect(x, lineY + step / 2, w, 1, color);
          parts.push({
            x,
            y: lineY,
            label: run.text,
            color,
            size: font,
            layer: 4,
            bold: !!run.bold,
            italic: !!run.italic,
          });
        }
      }
    }
    return hits;
  }
  return { total, step, paint };
}
