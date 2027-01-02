// The panel at the left edge of the flat Shell. The application in front says
// what is in it, as lines with a meaning, and the Shell draws them, takes the
// presses and describes the lines to agents. So every such panel looks and works
// the same, and an application never paints on the Shell.
import { palette } from "./cyber-glass.mjs";
import { icons } from "./icons.mjs";
import { roles } from "./language.mjs";
import { cut, widthOf } from "./semantics.mjs";

const { text: ink, neutral, line: rule, error } = palette;
const tones = {
  normal: ink,
  strong: ink,
  quiet: neutral,
  accent: roles.you.text,
  agent: roles.agent.text,
  attention: roles.waits.text,
  error,
};
/** Only the Shell's own actors can say that somebody listens or reads. */
const system = new Set(["mic", "muted", "eye", "shield"]);
/** What a line can be written with, see packages/ipp/letters.ts. */
const faces = new Set(["name", "label"]);
/** Capitals look larger than they are. */
const caps = (size) => ({ size: Math.round(size * 0.78), face: "label" });
const pad = 14;
/** Between two blocks, with the line that parts them. */
const apart = 9;
/** How many blocks there is room for lines between. */
const most = 4;

/**
 * Where the panel stands, and how many lines fit in it. On a wide screen it
 * takes a part of the width, and everything else is framed beside it. On others
 * it lies over the World until something is chosen.
 */
export function sideRoom({ width, height }) {
  const compact = width < 680;
  const docked = width >= 1000;
  const edge = compact ? 12 : Math.min(28, Math.round(width * 0.021));
  const inset = height < 460 ? 3 : compact ? 8 : 12;
  const y = inset + 44 + 8;
  const w = docked
    ? Math.round(Math.max(300, Math.min(400, width * 0.24)))
    : Math.min(width - 2 * edge, 440);
  // Beside the input line, or above it.
  const line = docked ? 0 : (compact ? 50 : 0) + 52 + 8;
  const h = Math.max(160, height - inset - line - y);
  const [row, size, bar] = docked ? [28, 15, 42] : [40, 16, 48];
  const free = h - bar - 14 - (most - 1) * apart;
  return {
    ...{ x: edge, y, width: w, height: h, row, size, bar, docked },
    rows: Math.max(1, Math.floor(free / row)),
    /** How long a line without an icon is, in sizes of its letters. */
    space: (w - 2 * pad - 4) / size,
    /** How much of the screen it takes from everything else. */
    covers: docked ? edge + w + 14 : 0,
  };
}

// What an application sends is only as good as that application.
const fail = (what) => {
  throw Error(`Invalid side panel: ${what}`);
};
function words(value, what) {
  if (value === undefined) return;
  if (typeof value !== "string") fail(what);
  return value.replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]+/gu, " ");
}
/** What only names something. It can have a path in it, with any letter. */
function name(value, what) {
  if (typeof value !== "string" || !value) fail(what);
  return value;
}
function icon(value) {
  if (value === undefined) return;
  if (!Object.hasOwn(icons, `${value}Icon`) || system.has(value)) fail("icon");
  return `${value}Icon`;
}
function tone(value = "normal") {
  if (!Object.hasOwn(tones, value)) fail("tone");
  return value;
}
const list = (value, what) =>
  value === undefined ? [] : Array.isArray(value) ? value : fail(what);
function face(value) {
  if (value !== undefined && !faces.has(value)) fail("face");
  return value;
}
const flag = (value) => value === true;
const count = (value, what) =>
  value === undefined || (Number.isFinite(value) && value >= 0)
    ? value
    : fail(what);
function button(one) {
  const { action, text, on, off, primary, keeps, badge } = one ?? {};
  return {
    action: name(action, "action"),
    text: name(words(text, "text"), "text"),
    icon: icon(one.icon),
    tip: words(one.tip, "tip"),
    ...(on !== undefined && { on: flag(on) }),
    ...{ off: flag(off), primary: flag(primary), keeps: flag(keeps) },
    badge: count(badge, "badge"),
    tone: tone(one.tone),
  };
}
function row(one) {
  const { about, action, toggle, open, depth, on, keeps } = one ?? {};
  return {
    ...(about && {
      about: {
        id: name(about.id, "id"),
        label: words(about.label, "label"),
        kind: words(about.kind, "kind"),
        state: about.state,
      },
    }),
    text: words(one.text, "text") ?? "",
    note: words(one.note, "note"),
    end: words(one.end, "end"),
    tip: words(one.tip, "tip"),
    icon: icon(one.icon),
    tone: tone(one.tone),
    depth: count(depth, "depth") ?? 0,
    ...(action !== undefined && { action: name(action, "action") }),
    ...(toggle !== undefined && { toggle: name(toggle, "toggle") }),
    ...(open !== undefined && { open: flag(open) }),
    ...{ on: flag(on), keeps: flag(keeps), face: face(one.face) },
    buttons: list(one.buttons, "buttons").map(button),
    tools: list(one.tools, "tools").map(button),
  };
}
/** The panel of an application as the Shell uses it, or an error. */
export function checkedSide(owner, value) {
  const { anchor, toggle, open, waits } = value;
  if (anchor !== "top-left") fail("anchor");
  const blocks = list(value.blocks, "blocks").map((block) => {
    const rows = list(block?.rows, "rows").map(row);
    const total = Math.max(rows.length, count(block.total, "total") ?? 0);
    const position = count(block.position, "position") ?? 0;
    return {
      ...{ id: name(block.id, "id"), rows, total },
      position: Math.min(position, total - rows.length),
      ...{ tree: flag(block.tree), end: flag(block.end) },
    };
  });
  if (new Set(blocks.map(({ id }) => id)).size !== blocks.length) fail("id");
  const tabs = list(value.tabs, "tabs").map(button);
  const said = [
    ...tabs,
    ...blocks.flatMap(({ rows }) =>
      rows.flatMap(({ action, toggle, buttons, tools }) => [
        { action },
        { action: toggle },
        ...buttons,
        ...tools,
      ]),
    ),
  ];
  return {
    ...{ owner, anchor, layout: "side", tabs, blocks },
    title: name(words(value.title, "title"), "title"),
    icon: icon(value.icon),
    toggle: name(toggle, "toggle"),
    open: flag(open),
    waits: count(waits, "waits") ?? 0,
    // A press has to be one of these.
    items: [{ action: toggle }, ...said].filter(({ action }) => action),
  };
}

/** The button beside that of the agents. It answers with its width. */
export function sideButton(pen, side, { x, y, h, compact, room }) {
  const { title, open, waits, owner } = side;
  // A project keeps the letters of its name.
  const letters = { size: 16, face: "name" };
  const label = compact
    ? ""
    : cut(title, letters, Math.min(200, Math.max(0, room - 150)));
  const badge = waits && !open ? String(waits) : "";
  let end = x + 12 + 22;
  const at = end + 10;
  if (label) end = at + widthOf(label, letters);
  const mark = end + 10;
  if (badge) end = mark + 26 + widthOf(badge, letters);
  const w = Math.ceil(end - x) + 36;
  pen.ground(
    x,
    y + 2,
    w,
    h - 4,
    open ? "selected" : badge ? "attention" : "key",
  );
  pen.raise();
  pen.box(x + 12, y + (h - 22) / 2, 22, 22, ink, 1, side.icon);
  if (label) pen.middle(at, y, h, label, letters, ink);
  if (badge) {
    pen.mark("attention", mark, y + h / 2, "side");
    pen.middle(mark + 26, y, h, badge, letters, ink);
  }
  const way = open ? "collapseIcon" : "expandIcon";
  pen.box(x + w - 28, y + (h - 18) / 2, 18, 18, ink, 1, way);
  const tip = `${open ? "Hide" : "Show"} ${title}`;
  pen.side(owner, side.toggle, x, y, w, h, { tip, keeps: true });
  return w;
}

/**
 * The panel itself. It answers with what its lines mean, in the vocabulary of
 * @aos/semantic-vocabulary. `still` shows it while nothing in it can work.
 */
export function sidePanel(pen, side, room, still) {
  const { x, y, width, height, bar, size } = room;
  const { owner, tabs, blocks } = side;
  /** The letters of a line, of what stands beside it, and of its buttons. */
  const plain = { size };
  const small = { size: size - 2 };
  const keys = caps(size);
  /** What the lines of every block mean. */
  const drawn = [];
  const nodes = [];
  const right = x + width;
  const color = (name) => (still ? rule : tones[name]);
  /** Nothing outside of the panel belongs to the application. */
  const press = (action, left, top, w, h, more) => {
    const inside =
      left >= x - 1 &&
      top >= y - 1 &&
      left + w <= right + 1 &&
      top + h <= y + height + 1;
    if (!still && w > 0 && inside)
      pen.side(owner, action, left, top, w, h, more);
  };
  const say = (label, x, y, h, letters, color) => {
    if (label.trim()) pen.middle(x, y, h, label, letters, color);
  };
  const glyph = (name, x, y, h, size, color) =>
    pen.box(x, y + (h - size) / 2, size, size, color, 1, name);
  pen.panel(x, y, width, height);
  // The panel itself takes presses, so none reach what is behind it.
  pen.side(owner, "", x, y, width, height);

  // What can be listed. The one that is has its name beside its icon.
  const numberOf = ({ badge }) =>
    !badge ? "" : badge > 99 ? "99+" : String(Math.ceil(badge));
  const natural = (tab) =>
    tab.on ? 0 : 42 + (tab.badge ? widthOf(numberOf(tab), small) + 5 : 0);
  const rest = width - 12 - tabs.reduce((sum, tab) => sum + natural(tab), 0);
  let left = x + 6;
  for (const tab of tabs) {
    const w = natural(tab) || Math.max(42, rest);
    if (left + w > right) break;
    const number = numberOf(tab);
    const label = tab.on ? cut(tab.text, keys, w - 48) : "";
    const inner =
      18 +
      (label ? 8 + widthOf(label, keys) : 0) +
      (number ? 6 + widthOf(number, small) : 0);
    let at = left + (w - inner) / 2;
    if (tab.on) pen.ground(left + 2, y + 6, w - 4, bar - 10, "current");
    const shade = still ? rule : tab.on ? ink : neutral;
    glyph(tab.icon, at, y + 1, bar, 18, shade);
    at += 18;
    if (label) {
      say(label, at + 8, y + 1, bar, keys, shade);
      at += 8 + widthOf(label, keys);
    }
    if (number) say(number, at + 6, y + 1, bar, small, color(tab.tone));
    press(tab.action, left, y + 2, w, bar - 2, {
      tip: tab.on ? undefined : `${tab.text}${number && ` (${number})`}`,
      keeps: true,
    });
    left += w;
  }
  if (tabs.length)
    nodes.push({
      ...{ id: "list/tabs", role: "choice", label: "What to list" },
      at: { x: x + 6, y: y + 2, width: width - 12, height: bar - 2 },
      state: {
        selected: tabs.find((tab) => tab.on)?.text ?? "",
        options: tabs.map((tab) => tab.text).join(", "),
      },
      actions: ["choose"],
    });
  pen.box(x + 1, y + bar + 1, width - 2, 1, rule);

  const keyWidth = ({ icon, text }, h) =>
    icon ? h + 4 : Math.ceil(widthOf(text, keys)) + 20;
  function buttons(all, at, y, h, tell) {
    for (const one of all) {
      const label = one.icon ? "" : one.text;
      const w = keyWidth(one, h);
      const place = { x: at, y: y + 2, width: w, height: h - 4 };
      if (at + w > right) break;
      const finish = one.primary ? "primary" : one.on ? "selected" : "key";
      if (label) pen.ground(at, y + 2, w, h - 4, finish);
      else if (one.on) pen.ground(at, y + 2, w, h - 4, "selected");
      pen.raise();
      const shade = one.off || still ? rule : color(one.tone);
      if (label) say(label, at + 10, y, h, keys, shade);
      else glyph(one.icon, at + (w - 18) / 2, y, h, 18, shade);
      pen.lower();
      if (!one.off) {
        const { x, y, width, height } = place;
        const tip = one.tip ?? (label ? undefined : one.text);
        press(one.action, x, y, width, height, { tip, keeps: one.keeps });
        tell({
          ...{ id: `list/button/${one.action}`, role: "button" },
          ...{ label: one.tip ?? one.text, at: place, actions: ["press"] },
          ...(one.on && { state: { selected: true } }),
        });
      }
      at += w + 6;
    }
    return at;
  }
  function draw(block, top) {
    const nodes = [];
    drawn.push({ top, nodes });
    const { rows, id, position, total, tree } = block;
    const step = room.row;
    const more = total > rows.length;
    const scroll = more && {
      id,
      position,
      max: total - rows.length,
      step,
    };
    if (scroll)
      press(`scroll:${id}`, x, top, width, rows.length * step, { scroll });
    // The names in a deep tree need room too.
    const deepest = Math.max(1, ...rows.map(({ depth }) => depth));
    const indent = Math.min(16, (width * 0.4) / deepest);
    let about;
    rows.forEach((one, i) => {
      const y = top + i * step;
      const at = { x: x + 6, y, width: width - 12, height: step };
      const { action, toggle, keeps } = one;
      if (one.about) {
        about = { ...one.about, role: "item", at: { ...at }, children: [] };
        about.id = `list/${about.id}`;
        about.label ||= one.text;
        if (action) about.actions = ["open"];
        nodes.push(about);
      } else if (!one.text && !one.buttons.length) about = undefined;
      else if (about) about.at.height = y + step - about.at.y;
      else if (one.text)
        nodes.push({
          ...{ id: `list/${id}/${i}`, role: "text", label: one.text, at },
        });
      if (one.on) pen.ground(at.x, y + 1, at.width, step - 2, "current");
      if (action)
        press(action, at.x, y, at.width, step, {
          ...{ tip: one.tip, keeps },
          ...(scroll && { scroll: { ...scroll, click: true } }),
        });
      pen.raise();
      let left = x + pad + one.depth * indent;
      if (tree) {
        if (one.open !== undefined)
          glyph(
            one.open ? "expandIcon" : "nextIcon",
            ...[left - 4, y, step, 11],
            still ? rule : neutral,
          );
        if (toggle && toggle !== action)
          press(toggle, left - 12, y, 28, step, {
            tip: one.open ? "Fold" : "Unfold",
            keeps: true,
            ...(scroll && { scroll: { ...scroll, click: true } }),
          });
        left += 13;
      }
      const shade = color(one.tone);
      const letters =
        one.face === "label" ? keys : { ...plain, face: one.face };
      if (one.icon) {
        const dim = ["quiet", "normal"].includes(one.tone) && !one.on;
        glyph(
          one.icon,
          left,
          y,
          step,
          18,
          still ? rule : dim ? neutral : shade,
        );
        left += 26;
      }
      if (one.buttons.length)
        left = buttons(one.buttons, left, y, step, (node) =>
          (about?.children ?? nodes).push(node),
        );
      let end = right - pad;
      const tools = [];
      let used = 0;
      // Behind buttons is a gap already.
      const free = end - left + (one.buttons.length ? 6 : 0);
      for (const tool of one.tools) {
        // The sign of the last one ends where the words above it do.
        const over = tool.icon ? (step - 14) / 2 : 0;
        const all = tools.reduce((n, t) => n + keyWidth(t, step) + 6, 0);
        const wanted = all + keyWidth(tool, step) - over;
        if (wanted > free) break;
        tools.push(tool);
        used = wanted;
      }
      if (tools.length) {
        end -= used;
        buttons(tools, end, y, step, (node) =>
          (about?.children ?? nodes).push(node),
        );
        end -= 8;
      }
      if (one.end) {
        // The text comes first, but not all of a long one.
        const free = end - left - 8;
        const kept = Math.min(widthOf(one.text, letters), free * 0.6);
        const last = cut(one.end, small, free - kept);
        end -= widthOf(last, small);
        say(last, end, y, step, small, still ? rule : neutral);
        end -= 8;
      }
      const label = cut(one.text, letters, end - left);
      say(label, left, y, step, letters, shade);
      left += widthOf(label, letters) + 8;
      if (one.note && end - left > 40)
        say(
          cut(one.note, small, end - left),
          left,
          y,
          step,
          small,
          still ? rule : neutral,
        );
      pen.lower();
    });
    if (!scroll) return;
    const track = rows.length * step;
    const thumb = Math.max(24, (track * rows.length) / total);
    const down = ((track - thumb) * position) / scroll.max;
    pen.box(right - 7, top + down, 3, thumb, neutral, 0.45);
    press(`scrollbar:${id}`, right - 14, top, 14, track, {
      scroll: { ...scroll, thumb },
    });
  }
  let top = y + bar + 7;
  let bottom = y + height - 6;
  for (const block of blocks.filter(({ end }) => end).toReversed()) {
    const fit = Math.max(0, Math.floor((bottom - top) / room.row));
    const rows = block.rows.slice(0, fit);
    if (!rows.length) continue;
    bottom -= rows.length * room.row;
    draw({ ...block, rows }, bottom);
    bottom -= apart;
    pen.box(x + pad, bottom + 4, width - 2 * pad, 1, rule);
  }
  blocks
    .filter(({ end, rows }) => !end && rows.length)
    .forEach((block, i) => {
      if (i) pen.box(x + pad, top - apart + 4, width - 2 * pad, 1, rule);
      const fit = Math.max(0, Math.floor((bottom - top) / room.row));
      draw({ ...block, rows: block.rows.slice(0, fit) }, top);
      top += Math.min(fit, block.rows.length) * room.row + apart;
    });
  return [
    {
      ...{ id: "list", role: "group", label: side.title },
      at: { x, y, width, height },
      // In the order in which they stand.
      children: nodes.concat(
        drawn.sort((a, b) => a.top - b.top).flatMap(({ nodes }) => nodes),
      ),
    },
  ];
}
