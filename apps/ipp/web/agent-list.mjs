import { palette } from "./cyber-glass.mjs";
import { roles } from "./language.mjs";
import { cut, widthOf } from "./semantics.mjs";

const { text: ink, neutral, line } = palette;
/** What is said about a state has its light too, if it asks or failed. */
const said = { attention: roles.waits.text, error: roles.failed.text };
const heights = { heading: 30, agent: 54, window: 38, views: 58, rule: 13 };
const reach = 44;
/** The buttons of the bar on top, and what stands beside their words. */
const key = { size: 15, face: "label" };
const plain = { size: 16 };
const small = { size: 14 };
const heading = { size: 12, face: "label" };
const option = { size: 13, face: "label" };
const title = { size: 15, face: "name" };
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
    parts.push([end, label, key, ink]);
    end += widthOf(label, key) + 12;
  }
  let tile;
  if (state) {
    tile = end;
    end += 30;
    if (!compact) {
      parts.push([end, state.text, plain, neutral]);
      end += widthOf(state.text, plain) + 6;
    }
  }
  const w = Math.ceil(end - x) + 28;
  pen.ground(x, y + 2, w, h - 4, open ? "selected" : "key");
  pen.raise();
  pen.box(x + 10, y + 9, 26, 26, ink, 1, "logo");
  for (const [at, text, letters, color] of parts)
    pen.middle(at, y, h, text, letters, color);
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
  const w = Math.ceil(widthOf(text, key)) + 72;
  const x = right - w;
  pen.ground(x, y + 2, w, h - 4, open ? "selected" : "attention");
  pen.raise();
  pen.mark("attention", x + 10, y + h / 2, "waiting");
  pen.middle(x + 38, y, h, text, key, ink);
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
    if (kind === "heading")
      pen.middle(x + pad, at, h, item.label, heading, neutral);
    else if (kind === "rule")
      pen.box(x + pad, at + h / 2, w - 2 * pad, 1, line);
    else if (kind === "agent") {
      const { id, name, tone, broken, step, time, current } = item.agent;
      const { queued, held } = item.agent;
      row(current, h, `agent:${id}`);
      pen.mark(broken ? "error" : tone, x + pad - 2, at + 17, id, broken);
      if (queued) pen.pile(queued, held, x + pad, at + 42);
      const left = x + pad + indent;
      const end = x + w - pad;
      const clock = widthOf(time, small);
      const space = end - left - clock - 12;
      const by = ` · ${name}`;
      const room = space - widthOf(by, plain);
      const label = cut(item.agent.title, title, room);
      const calm = pen.still(`agent:${id}`);
      const line = [at + 7, 20];
      pen.middle(left, ...line, label, title, calm ? neutral : ink);
      pen.middle(left + widthOf(label, title), ...line, by, plain, neutral);
      pen.middle(end - clock, ...line, time, small, neutral);
      const now = cut(step, small, end - left);
      pen.text(left, at + 30, now, small, said[tone] ?? neutral);
    } else if (kind === "window") {
      const { address, active, attention } = item.window;
      const left = x + pad + indent;
      row(active, h, `window:${address}`, 38);
      pen.box(left, at + (h - 16) / 2, 16, 16, neutral, 1, "viewsIcon");
      const room = x + w - pad - 40 - left - 24;
      const label = cut(item.window.title, title, room);
      pen.middle(left + 24, at, h, label, title, ink);
      if (attention) pen.mark("attention", x + w - 62, at + h / 2, address);
      pen.box(x + w - 36, at + (h - 16) / 2, 16, 16, neutral, 1, "closeIcon");
      pen.press(`close:${address}`, x + w - 44, at, 38, h);
    } else if (kind === "views") {
      pen.middle(x + pad, at + 2, 16, "Views", heading, neutral);
      const each = (w - 2 * pad + 8) / Math.max(3, views.length);
      views.forEach(({ id, label }, i) => {
        const left = x + pad + i * each;
        pen.ground(left, at + 22, each - 8, 32, "key");
        const text = cut(label, option, each - 16);
        const free = each - 8 - widthOf(text, option);
        pen.middle(left + free / 2, at + 22, 32, text, option, ink);
        pen.press(`viewpoint:${id}`, left, at + 18, each - 8, 40);
      });
    } else {
      const { icon, label, name } = item;
      const color = pen.still(name) ? line : ink;
      row(false, h, name);
      pen.box(x + pad, at + (h - 20) / 2, 20, 20, color, 1, `${icon}Icon`);
      pen.middle(x + pad + 32, at, h, label, key, color);
      if (item.key)
        pen.middle(
          x + w - pad - 4 - widthOf(item.key, heading),
          ...[at, h, item.key, heading, neutral],
        );
    }
    at += h;
  }
}
