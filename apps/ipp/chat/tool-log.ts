import type { ObjectValue } from "@aos";

type ToolCall = {
  name: string;
  status: "running" | "completed" | "failed" | "unknown";
  elapsedMs?: number;
  resultBytes?: number;
};

function duration(ms: number) {
  return ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
}

function volume(bytes: number) {
  return bytes < 1024 ? bytes + " B" : (bytes / 1024).toFixed(1) + " KiB";
}

export function toolLog(message: ObjectValue, expanded: boolean) {
  const calls = (message.tools ?? []) as ToolCall[];
  if (!calls.length) return;
  const running = calls.filter((c) => c.status === "running").length;
  const failed = calls.filter((c) => c.status === "failed").length;
  const missing = calls.filter((c) => c.status === "unknown").length;
  const summary = running
    ? running + " running"
    : failed
      ? failed + " failed"
      : missing
        ? missing + " unknown"
        : "Completed";
  const count = calls.length + (message.toolsTruncated ? "+" : "");
  const title = calls.length === 1 ? calls[0].name : count + " tool calls";
  // Logical transcript rows include the disclosure, details and breathing room.
  const height = 2 + (expanded ? calls.length * 2 : 0);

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
    const font = step * 0.76;
    const inset = step * 0.6;
    const rect = (
      left: number,
      top: number,
      w: number,
      h: number,
      color: number[],
      alpha = 1,
    ) =>
      parts.push({
        x: left,
        y: top,
        width: w,
        height: h,
        color,
        layer: 2,
        alpha,
      });
    const label = (
      text: string,
      left: number,
      top: number,
      color: number[],
      size = font,
    ) => parts.push({ x: left, y: top, label: text, color, layer: 4, size });
    const right = (text: string, size = font) =>
      x + width - inset - text.length * size * 0.54;
    const fit = (text: string, room: number) => {
      const n = Math.max(3, Math.floor(room / (font * 0.54)));
      return text.length > n ? text.slice(0, n - 3) + "..." : text;
    };
    const tone = failed ? ink.error : missing ? ink.amber : ink.accent;
    const line = (row: number) => y + row * step;
    const visible = (row: number) => row >= start && row < end;
    const bottom = Math.min(end, height - 0.25);
    if (bottom > start)
      rect(x, line(start), width, (bottom - start) * step, ink.surface, 0.84);
    if (visible(0)) {
      const top = line(0.32);
      parts.push({
        x: x + inset,
        y: top,
        width: font,
        height: font,
        color: tone,
        finish: expanded ? "collapseIcon" : "expandIcon",
        layer: 4,
      });
      const left = x + inset * 2 + font;
      label(fit(title, right(summary) - left - inset), left, top, ink.text);
      label(summary, right(summary), top, tone);
    }
    if (!expanded) return;
    for (const [i, call] of calls.entries()) {
      const row = 2 + i * 2;
      if (row >= end) break;
      if (row + 2 <= start) continue;
      const color =
        call.status === "failed"
          ? ink.error
          : call.status === "completed"
            ? ink.accent
            : ink.amber;
      const status =
        call.status === "completed"
          ? "Done"
          : call.status === "running"
            ? "Running"
            : call.status === "failed"
              ? "Failed"
              : "Unknown";
      const top = Math.max(row, start);
      rect(
        x + inset,
        line(top),
        1.5,
        (Math.min(row + 1.6, bottom) - top) * step,
        color,
      );
      const left = x + 2 * inset;
      if (visible(row)) {
        label(
          fit(call.name, right(status) - left - inset),
          left,
          line(row),
          ink.text,
        );
        label(status, right(status), line(row), color);
      }
      if (visible(row + 1)) {
        const metrics = [
          call.elapsedMs !== undefined ? duration(call.elapsedMs) : "",
          call.resultBytes !== undefined
            ? volume(call.resultBytes) + " returned"
            : "",
        ].filter(Boolean);
        label(
          metrics.join("  ·  ") ||
            (call.status === "running"
              ? "Awaiting result"
              : "No result reported"),
          left,
          line(row + 0.9),
          ink.neutral,
          font * 0.91,
        );
      }
    }
  }
  return { height, paint };
}
