import { palette } from "./cyber-glass.mjs";
import { roles } from "./language.mjs";

const { text: ink, neutral, line } = palette;
/** What is said about a state has its light too, if it asks or failed. */
const said = { attention: roles.waits.text, error: roles.failed.text };
const heights = { heading: 30, agent: 54, window: 38, views: 58, rule: 13 };
const reach = 44;
/** Titles stand behind the marks of 20 pixels. */
const indent = 28;

/** What the button says. The most pressing state is the one it shows. */
function summary({ count }) {
  for (const [tone, word] of [
    ["error", "failed"],
    ["done", "finished"],
    ["busy", "working"],
  ])
    if (count(tone)) return { tone, text: `${count(tone)} ${word}` };
}

/** The button at the top left. It holds the mark the loading screen lands on. */
export function agentsButton(pen, list, { x, y, h, open, compact }) {
  const state = summary(list);
  const label = list.available ? "Agents" : "Windows";
  let end = x + 46;
  const parts = [];
  if (!compact) {
    parts.push([end, label, 18, ink]);
    end += pen.length(label, 18) + 12;
  }
  let tile;
  if (state) {
    tile = end;
    end += 30;
    if (!compact) {
      parts.push([end, state.text, 16, neutral]);
      end += pen.length(state.text, 16) + 6;
    }
  }
  const w = Math.ceil(end - x) + 28;
  pen.ground(x, y + 2, w, h - 4, open ? "selected" : "key");
  pen.raise();
  pen.box(x + 10, y + 9, 26, 26, ink, 1, "logo");
  for (const [at, text, size, color] of parts)
    pen.text(at, y + (h - size) / 2 - 1, text, size, color);
  if (state) pen.mark(state.tone, tile, y + h / 2, "all");
  pen.box(
    end + 2,
    y + (h - 18) / 2,
    18,
    18,
    ink,
    1,
    open ? "collapseIcon" : "expandIcon",
  );
  pen.press("menu:agents", x, y, w, h, compact ? label : undefined);
  return w;
}

/** The button at the top right. It is there only while something waits. */
export function waitingButton(pen, { count, open }, { right, y, h, compact }) {
  const text = compact ? String(count) : `${count} waiting`;
  const w = Math.ceil(pen.length(text, 18)) + 72;
  const x = right - w;
  pen.ground(x, y + 2, w, h - 4, open ? "selected" : "attention");
  pen.raise();
  pen.mark("attention", x + 10, y + h / 2, "waiting");
  pen.text(x + 38, y + (h - 18) / 2 - 1, text, 18, ink);
  pen.box(
    x + w - 28,
    y + (h - 18) / 2,
    18,
    18,
    ink,
    1,
    open ? "collapseIcon" : "expandIcon",
  );
  pen.press("menu:waiting", x, y, w, h, compact ? "Waits for you" : undefined);
  return w;
}

/** All agents with their windows, then what else the Shell can do. */
export function agentsPanel(pen, list, { x, y, w, bottom, views, page }) {
  const lines = [];
  const add = (kind, value) =>
    lines.push({ kind, h: heights[kind] ?? reach, ...value });
  for (const agent of list.agents) {
    add("agent", { agent });
    for (const window of agent.windows) add("window", { window });
  }
  if (list.windows.length) {
    if (list.agents.length) add("heading", { label: "Other windows" });
    for (const window of list.windows) add("window", { window });
  }
  if (!lines.length)
    add("heading", {
      label: list.available ? "No agents yet" : "Nothing is open",
    });
  const last = [];
  if (views.length) last.push({ kind: "views", h: heights.views });
  last.push({ kind: "rule", h: heights.rule });
  const action = (icon, label, name, key) =>
    last.push({ kind: "action", h: reach, icon, label, name, key });
  if (list.available) {
    action("write", "New agent", "agents:new", "N");
    action("history", "All chats", "agents:all");
  }
  action("shield", "Access control", "agents:access", "A");

  // Split into pages only when it does not fit.
  const total = (some) => some.reduce((sum, item) => sum + item.h, 0);
  const room = bottom - y - 12 - total(last);
  const pages = [[]];
  if (total(lines) <= room) pages[0] = lines;
  else
    for (const item of lines) {
      const now = pages.at(-1);
      if (now.length && total(now) + item.h > room - reach) pages.push([]);
      pages.at(-1).push(item);
    }
  const shown = [...pages[page % pages.length]];
  if (pages.length > 1)
    shown.push({
      kind: "action",
      h: reach,
      icon: "down",
      label: `More (${(page % pages.length) + 1} of ${pages.length})`,
      name: "agents:more",
    });
  shown.push(...last);

  const pad = 14;
  pen.panel(x, y, w, total(shown) + 12, "dialog");
  // The panel itself takes presses, so none reach what is behind it.
  pen.press("", x, y, w, total(shown) + 12);
  let at = y + 6;
  const row = (current, h, action, right = 0) => {
    if (current) pen.ground(x + 6, at + 2, w - 12, h - 4, "current");
    pen.press(action, x + 6, at, w - 12 - right, h);
  };
  for (const item of shown) {
    const { kind, h } = item;
    if (kind === "heading") pen.text(x + pad, at + 9, item.label, 14, neutral);
    else if (kind === "rule")
      pen.box(x + pad, at + h / 2, w - 2 * pad, 1, line);
    else if (kind === "agent") {
      const { id, title, name, tone, broken, step, time, current } = item.agent;
      row(current, h, `agent:${id}`);
      pen.mark(broken ? "error" : tone, x + pad - 2, at + 17, id, broken);
      const left = x + pad + indent;
      const end = x + w - pad;
      const clock = pen.length(time, 14);
      const space = end - left - clock - 12;
      const by = ` · ${name}`;
      const label = pen.truncate(title, space - pen.length(by, 16), 16);
      const calm = pen.still(`agent:${id}`);
      pen.text(left, at + 8, label, 16, calm ? neutral : ink);
      pen.text(left + pen.length(label, 16), at + 8, by, 16, neutral);
      pen.text(end - clock, at + 9, time, 14, neutral);
      pen.text(
        left,
        at + 30,
        pen.truncate(step, end - left, 14),
        14,
        said[tone] ?? neutral,
      );
    } else if (kind === "window") {
      const { address, title, active, attention } = item.window;
      const left = x + pad + indent;
      row(active, h, `window:${address}`, 38);
      pen.box(left, at + (h - 16) / 2, 16, 16, neutral, 1, "viewsIcon");
      pen.text(
        left + 24,
        at + (h - 16) / 2 - 1,
        pen.truncate(title, x + w - pad - 40 - left - 24, 16),
        16,
        ink,
      );
      if (attention) pen.mark("attention", x + w - 62, at + h / 2, address);
      pen.box(x + w - 36, at + (h - 16) / 2, 16, 16, neutral, 1, "closeIcon");
      pen.press(`close:${address}`, x + w - 44, at, 38, h);
    } else if (kind === "views") {
      pen.text(x + pad, at + 2, "Views", 14, neutral);
      const each = (w - 2 * pad + 8) / Math.max(3, views.length);
      views.forEach(({ id, label }, i) => {
        const left = x + pad + i * each;
        pen.ground(left, at + 22, each - 8, 32, "key");
        const text = pen.truncate(label, each - 16, 15);
        pen.text(
          left + (each - 8 - pen.length(text, 15)) / 2,
          at + 30,
          text,
          15,
          ink,
        );
        pen.press(`viewpoint:${id}`, left, at + 18, each - 8, 40);
      });
    } else {
      const { icon, label, name, key } = item;
      const color = pen.still(name) ? line : ink;
      row(false, h, name);
      pen.box(x + pad, at + (h - 20) / 2, 20, 20, color, 1, `${icon}Icon`);
      pen.text(x + pad + 32, at + (h - 16) / 2 - 1, label, 16, color);
      if (key) pen.text(x + w - pad - 9, at + (h - 14) / 2, key, 14, neutral);
    }
    at += h;
  }
}
