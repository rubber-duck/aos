// Screen coordinates in CSS pixels. Paint and pointer targets are produced
// together so they stay aligned across window sizes and camera changes.
import { agentsButton, agentsPanel, waitingButton } from "./agent-list.mjs";
import { palette } from "./cyber-glass.mjs";
import { pile, roles } from "./language.mjs";
import { lightButton, lightPanel } from "./light-panel.mjs";
import { cut, widthOf } from "./semantics.mjs";
import { sideButton, sidePanel, sideRoom } from "./side-panel.mjs";

const { page: surface, text: ink, neutral, line } = palette;
const you = roles.you.text,
  agent = roles.agent.text,
  waits = roles.waits.text;
/** What the Shell itself offers that only the server can do. */
export const needsServer = (action) =>
  /^(voice:|agent:|agents:(new|all)$)/.test(action);

/** Who reads this screen, with as many names as `fits` has room for. */
function readers(names, fits = () => true) {
  const verb = (count) => (count > 1 ? "are" : "is");
  for (let shown = names.length; shown > 0; shown--) {
    const rest = names.length - shown;
    const some = names.slice(0, shown);
    const last = rest ? `${rest} more` : some.length > 1 && some.pop();
    const who = some.join(", ") + (last ? ` and ${last}` : "");
    const text = `${who} ${verb(names.length)} reading your screen`;
    if (fits(text)) return text;
  }
  const count = names.length > 1 ? `${names.length} agents` : "An agent";
  return `${count} ${verb(names.length)} reading`;
}
export function overlayLayout(
  {
    widgets: all,
    dialog,
    revision,
    active,
    menu,
    shortcuts,
    owner: shell,
    agents,
    waiting,
    views,
    page,
    lost,
    light,
  },
  { width, height },
) {
  // Without the server these cannot work, so they do not look as if they did.
  const still = (action) => !!lost && needsServer(action);
  // The panel of the application in front has a place of its own.
  const side = all.find((w) => w.layout === "side");
  const widgets = all.filter((w) => w !== side);
  const parts = [],
    controls = [];
  let layer = 1;
  // Parts of the same group come and go together, next to the rectangle that
  // they come `from`. See grid/motion.tsx.
  let group, from;
  const add = (part) =>
    parts.push(group ? { ...part, group, ...(from && { from }) } : part);
  function box(x, y, w, h, color, alpha = 1, finish) {
    if (w > 0 && h > 0)
      add({
        x,
        y,
        w,
        h,
        color,
        alpha,
        layer,
        ...(finish ? { finish } : {}),
      });
  }
  /** What a control stands on. `press` says what became of a press on it. */
  function ground(x, y, w, h, finish, { press, done, total, running } = {}) {
    if (w > 0 && h > 0)
      add({
        ...{ x, y, w, h, finish, layer, alpha: 1 },
        ...(press && { press, done, total, running }),
      });
  }
  function text(x, y, label, letters, color) {
    add({ x, y, label, ...letters, color, layer: layer + 3 });
  }
  /** A line of text in the middle of what has this height. */
  const middle = (x, y, h, label, letters, color) =>
    text(x, y + (h - letters.size * 1.12) / 2, label, letters, color);
  // Progress in the cells of a floor. An actor only says how far it is.
  function bar(x, y, w, h, value) {
    const done = Math.max(0, Math.min(1, value));
    const cells = { done, total: 1, running: value < 1, claimed: true };
    add({ x, y, w, h, finish: "cells", layer, alpha: 1, ...cells });
  }
  function panel(x, y, w, h, finish = "dialog") {
    box(x, y, w, h, surface, 1, finish);
    layer++;
  }
  function target(anchor, owner, action, x, y, w, h) {
    controls.push({
      x,
      y,
      width: w,
      height: h,
      action,
      overlay: true,
      anchor,
      owner: owner.address,
      revision,
    });
  }
  const compact = width < 680;
  // What can be pressed is written as all buttons of AOS are.
  const lettersOf = ({ action }) =>
    action
      ? { size: compact ? 13 : 15, face: "label" }
      : { size: compact ? 16 : 18 };
  const span = (item) =>
    Math.max(
      item.action ? 44 : 0,
      widthOf(item.text, lettersOf(item)) + (item.action ? 25 : 8),
    );
  const measure = (items) => items.reduce((n, item) => n + span(item), 0);
  function row(items, anchor, owner, x, y, w, h) {
    const total = measure(items);
    const buttons = items.every((item) => item.action);
    let at = x;
    for (const item of items) {
      const { action, tone, text: label } = item;
      const size =
        buttons && total < 0.72 * w
          ? w / items.length
          : (w * span(item)) / total;
      const primary = tone === "primary",
        selected = tone === "selected";
      if (action) {
        const finish = selected
          ? anchor === "dialog"
            ? "selected"
            : "current"
          : primary
            ? "primary"
            : anchor === "dialog"
              ? "key"
              : item.press && "touch";
        if (finish) ground(at + 2, y + 4, size - 4, h - 8, finish, item);
        target(anchor, owner, action, at, y, size, h);
      }
      // The same with larger letters is as much wider.
      const wanted = lettersOf(item);
      const most = (size - 8) / widthOf(label || " ", { ...wanted, size: 1 });
      const letters = { ...wanted, size: Math.min(wanted.size, most) };
      const left =
        !action && anchor === "dialog" && items.length > 1 && item === items[0];
      const right =
        !action && anchor === "dialog" && item === items.at(-1) && !left;
      const free = size - widthOf(label, letters);
      middle(
        at + (left ? 0 : right ? free : free / 2),
        y,
        h,
        label,
        letters,
        tone === "amber" ? waits : tone === "accent" ? you : ink,
      );
      at += size;
    }
  }
  // Keep the visual weight at the edges. Hit regions include the empty
  // space around each glyph, independent of the visible stroke or key.
  const pad = compact ? 12 : Math.min(28, Math.round(width * 0.021));
  const top = height < 460 ? 3 : compact ? 8 : 12;
  const h = 44,
    bottom = height - top - h;
  const available = width - pad * 2;
  const input = widgets.find((w) => w.layout === "input");
  let left = pad,
    right = width - pad;
  // What the Shell itself draws. A press names what it is for, so a list that
  // changes under the pointer cannot turn it into something else.
  const pen = {
    box,
    ground,
    text,
    middle,
    panel,
    /** What an agent does, around the height `y`. `key` tells whose it is. */
    mark: (state, x, y, key, seen = false) =>
      add({
        ...{ x, y: y - 4, w: 20, h: 8, layer },
        ...{ finish: "mark", state, seen, key },
      }),
    /** The messages that wait for an agent, which can be counted up to nine. */
    pile(count, held, x, bottom) {
      const color = held ? waits : you;
      if (count > pile.most)
        return text(
          x - 1,
          bottom - 15,
          String(count),
          { size: 13, face: "name" },
          color,
        );
      for (let i = 0; i < count; i++)
        box(
          x + 6 * (i % pile.across),
          bottom - 4 - 6 * Math.floor(i / pile.across),
          ...[4, 4, color],
        );
    },
    raise: () => layer++,
    lower: () => layer--,
    still,
    /** A share from 0 to 1 that the user set, with the block to take it by. */
    slider(part, x, y, w, h) {
      const thumb = 14;
      const at = Math.round(part * (w - thumb));
      const run = (w, finish) =>
        add({ x, y: y + h / 2 - 4, w, h: 8, finish, layer, alpha: 1 });
      run(w, "track");
      if (at > 0) run(at + thumb / 2, "level");
      layer++;
      ground(x + at, y, thumb, h, "primary");
      parts.at(-1).handle = true;
      layer--;
    },
    /** The line around what the keys move. */
    focus: (x, y, w, h, of) =>
      add({ x, y, w, h, of, finish: "focus", layer: layer + 4 }),
    /** A press that the page itself answers, see `light` in light-panel.mjs. */
    light(change, x, y, w, h) {
      target("shell", shell, `light:${JSON.stringify(change)}`, x, y, w, h);
      Object.assign(controls.at(-1), { tray: shell.id, light: change });
    },
    press(action, x, y, w, h, tip) {
      if (still(action)) return;
      target("shell", shell, action, x, y, w, h);
      Object.assign(controls.at(-1), { tray: shell.id, ...(tip && { tip }) });
    },
    /** A press that the application in front gets, also one that scrolls. */
    side(owner, action, x, y, w, h, { tip, keeps, scroll } = {}) {
      target("top-left", owner, action, x, y, w, h);
      Object.assign(controls.at(-1), {
        ...{ address: active, application: owner.address },
        ...(tip && { tip }),
        ...(keeps && { keeps }),
        ...(scroll && { scroll }),
      });
    },
  };
  let nextMenu =
    pad +
    agentsButton(pen, agents, {
      x: pad,
      y: top,
      h,
      open: menu === "agents",
      compact,
    }) +
    30;
  layer += 4;
  let elements,
    covers = 0,
    over = 0;
  if (side) {
    const { owner } = side;
    const x = nextMenu - 22;
    nextMenu = x + 30;
    nextMenu += sideButton(pen, side, {
      ...{ x, y: top, h, compact, room: width / 2 - x },
    });
    layer += 4;
    if (side.open) {
      const room = sideRoom({ width, height });
      covers = room.covers;
      group = `side:${owner.address}`;
      from = { y: top, h };
      elements = sidePanel(pen, side, room, !!lost?.side);
      group = from = undefined;
      // What an agent points at in it has its frame above it, see
      // screen-marks.mjs.
      over = layer += 4;
      layer += 2;
    }
  }

  // Icons always reserve one touch target. Changing the count must not
  // displace adjacent controls, even when it crosses the 9+ threshold.
  function trayIcon(owner, item, x, y) {
    const { icon, text: title, action, badge, tone, names = [], meters } = item;
    if (still(action))
      return box(x + 10, y + 10, 24, 24, line, 1, icon + "Icon");
    const count = typeof badge === "number" && badge > 0;
    const color = { amber: waits, accent: you }[tone] ?? ink;
    box(x + 10, y + 10, 24, 24, color, 1, icon + "Icon");
    if (meters)
      for (const [voice, at] of [
        ["you", x + 2],
        ["agent", x + 37],
      ])
        add({
          ...{ x: at, y: y + 6, w: 5, h: 33, voice, layer, alpha: 1 },
          finish: voice === "you" ? "ownVoice" : "agentVoice",
        });
    // The same small tile as beside what they have read.
    if (names.length) {
      layer++;
      box(x + 30, y + 5, 7, 7, agent);
      layer += 4;
    }
    if (badge) {
      layer++;
      if (count) {
        const value = badge > 9 ? "9+" : String(badge);
        const w = value.length === 2 ? 20 : 16;
        parts.push({
          x: x + 34 - w / 2,
          y: y + 1,
          w,
          h: 16,
          color: ink,
          alpha: 1,
          layer,
        });
        const letters = { size: 14 };
        const left = x + 34 - widthOf(value, letters) / 2;
        middle(left, y + 1, 16, value, letters, surface);
      } else box(x + 30, y + 5, 7, 7, ink);
      layer += 4;
    }
    target("top-right", owner, action, x, y, h, h);
    controls.at(-1).tray = owner.id;
    controls.at(-1).tip = names.length
      ? readers(names)
      : count
        ? `${title} (${badge})`
        : title;
  }

  // What waits for the user has the corner, then come the tray icons. Notices
  // start below the last occupied tray row.
  const rightWidgets = widgets.filter((w) => w.anchor === "top-right");
  let trayX = width - pad,
    trayY = top;
  if (waiting.count) {
    trayX -=
      waitingButton(pen, waiting, { right: trayX, y: top, h, compact }) + 6;
    controls.at(-1).anchor = "top-right";
    layer += 4;
  }
  const trays = rightWidgets.filter((w) => w.layout === "tray");
  // The light of AOS comes first, so nothing that an application adds moves it.
  if (light) {
    trayX -= h;
    lightButton(pen, light, { x: trayX, y: top, h });
    controls.at(-1).anchor = "top-right";
  }
  for (const { items, owner } of trays) {
    for (const item of items) {
      if (!item.icon) continue;
      if (trayX - h < (trayY === top ? Math.max(pad, nextMenu - 26) : pad)) {
        trayY += h + 5;
        trayX = width - pad;
      }
      if (trayY + h > bottom - 6) break;
      trayX -= h;
      trayIcon(owner, item, trayX, trayY);
    }
  }
  let stack = trays.length || waiting.count || light ? trayY + h + 5 : top;
  // Who reads can always be seen, so the names have a line that nothing else
  // may use. It is there without names too, and nothing jumps when they come.
  const sign = trays.flatMap((w) => w.items).find((i) => i.names);
  let signs = 0;
  if (sign) {
    const letters = { size: 14 };
    // The button of what waits is higher than an icon.
    const y = trayY + h - (waiting.count && trayY === top ? -1 : 7);
    signs = y + 15;
    stack = Math.max(stack, signs + 4);
    const taken = Math.max(
      menu === "agents" ? Math.min(available, 366) + 12 : 0,
      side ? nextMenu - pad - 18 : 0,
    );
    const fits = (text) => widthOf(text, letters) <= available - taken;
    const label = sign.names.length && readers(sign.names, fits);
    if (label)
      text(width - pad - widthOf(label, letters), y, label, letters, ink);
  }
  for (const widget of rightWidgets) {
    const { anchor, items, owner, layout } = widget;
    if (layout === "tray") continue;
    const y = stack;
    if (y + h > bottom - 6) break;
    stack += h + 5;
    const w = Math.min(available, layout === "message" ? 322 : 278);
    const x = width - pad - w;
    group = `notice:${owner.address}/${items[0]?.text}`;
    // It comes out of the tray.
    from = { y: top, h };
    panel(x, y, w, h);
    target(anchor, owner, "", x, y, w, h);
    if (layout === "message") {
      const [source, message, close] = items;
      const plain = { size: 16 };
      text(x + 12, y + 3, source.text, { size: 14 }, neutral);
      text(x + 12, y + 21, cut(message.text, plain, w - 58), plain, ink);
      if (close.text === "x")
        box(x + w - 32, y + 12, 20, 20, ink, 1, "closeIcon");
      else text(x + w - 26, y + 11, close.text, { size: 18 }, ink);
      target(anchor, owner, close.action, x + w - h, y, h, h);
    } else row(items, anchor, owner, x + 5, y, w - 10, h);
    layer += 4;
    group = from = undefined;
  }

  // What has a place at the bottom stands beside the panel.
  if (covers) left = covers;
  // The six logical anchors remain available to actors. Reserve the outer
  // corners first, then tuck centre contributions beside them or one row up.
  let upperY = top + h + 6;
  const bottomRows = widgets.filter((w) => w.anchor.startsWith("bottom-"));
  const progress = bottomRows.find((w) => w.progress != null);
  const order = ["bottom-right", "bottom-left", "bottom-center"];
  let above = bottom - h - 4;
  for (const w of widgets) {
    if (!w.anchor.startsWith("top-") || w.anchor === "top-right") continue;
    const span = Math.min(available, measure(w.items));
    // Extra contributions must not overlap a notice or a settings row.
    if (
      controls.some(
        (c) =>
          c.anchor === "top-right" &&
          c.y >= upperY - 1 &&
          c.x < left + span + 6,
      )
    )
      upperY = stack;
    if (upperY + h > height / 2) continue;
    row(w.items, w.anchor, w.owner, left, upperY, span, h);
    upperY += h + 5;
  }
  for (const widget of bottomRows.sort(
    (a, b) => order.indexOf(a.anchor) - order.indexOf(b.anchor),
  )) {
    const { anchor, items, owner, layout } = widget;
    const primary = anchor === "bottom-right";
    const start = anchor === "bottom-left";
    if (compact && widget === progress && !items.some((i) => i.action)) {
      bar(pad, top + 40, 80, 4, widget.progress);
      continue;
    }
    const gap = right - left;
    if (layout === "input") {
      const field = widget.input;
      const pane = Math.min(available * 0.92, height * 0.92);
      const room = height * 0.18 - (height - bottom) - 10;
      const minEditor = 160;
      const stack = compact && (room >= h || gap < minEditor + 2 * h);
      const span = Math.min(
        stack ? available : gap,
        Math.max(Math.min(300, available), Math.min(960, pane)),
      );
      const x = stack
        ? (width - span) / 2
        : Math.max(left, Math.min(right - span, (covers + width - span) / 2));
      const bar = stack
        ? Math.min(52, Math.max(44, Math.floor(room)))
        : height < 460
          ? 44
          : 52;
      const y = (stack ? bottom - 6 : bottom + h) - bar;
      const clip = field.attach ? (compact ? h : 52) : 10;
      const send = compact
        ? Math.min(54, Math.max(h, span - clip - minEditor))
        : 60;
      // What runs now can be ended from here, next to the way to send.
      const halt = field.stop && !lost?.input ? send - 6 : 0;
      const end = x + span;
      panel(x, y, span, bar, "composer");
      if (field.attach) {
        box(
          x + (clip - 24) / 2,
          y + (bar - 24) / 2,
          24,
          24,
          ink,
          1,
          "attachIcon",
        );
        target(anchor, owner, "attach", x, y, clip, bar);
        Object.assign(controls.at(-1), {
          inputAction: "attach",
          tip: "Insert a text file",
        });
      }
      target(
        anchor,
        owner,
        "compose",
        x + clip,
        y,
        span - clip - halt - send,
        bar,
      );
      Object.assign(controls.at(-1), {
        editor: field,
        editorLayer: layer + 2,
        // The line around what has the keyboard goes around all of it.
        around: { x, y, w: span, h: bar },
      });
      if (halt) {
        const at = end - send - halt;
        const { action, label, busy } = field.stop;
        // Until it has stopped, the press is held.
        ground(at + 6, y + 7, halt - 6, bar - 14, "key", {
          press: busy && "held",
        });
        layer++;
        const icon = { x: at + 3 + halt / 2 - 11, y: y + (bar - 22) / 2 };
        box(icon.x, icon.y, 22, 22, ink, 1, "stopIcon");
        if (!busy) {
          target(anchor, owner, action, at, y, halt, bar);
          controls.at(-1).tip = label;
        }
        layer--;
      }
      // The tile lies inside the bar. A press anywhere around it counts. It
      // stays down until the last message has been taken. Without the server
      // what is written here stays and goes out when that is back.
      const off = !!lost?.input;
      const finish = off ? "key" : "primary";
      ground(end - send + 7, y + 7, send - 14, bar - 14, finish, {
        press: field.disabled && !off && "held",
      });
      layer++;
      box(
        end - send / 2 - 12,
        y + (bar - 24) / 2,
        24,
        24,
        off ? line : ink,
        1,
        "sendIcon",
      );
      if (!field.disabled && !off) {
        target(anchor, owner, field.submit, end - send, y, send, bar);
        Object.assign(controls.at(-1), {
          inputAction: "submit",
          tip: field.label,
        });
      }
      layer += 4;
      continue;
    }
    const desired = measure(items);
    const wrap =
      desired > gap || (compact && start && !input && right < width - pad);
    const span = Math.min(wrap ? available : gap, desired);
    const y = wrap ? above : bottom;
    if (y < height / 2 || span <= 0) continue;
    const x = wrap ? width - pad - span : start ? left : right - span;
    if (wrap) above -= h + 4;
    else if (start) left = x + span + 14;
    else right = x - 14;
    if (!start && !primary && !wrap && x + span < width - pad)
      box(x + span + 6, y + 12, 1, 20, line);
    row(items, anchor, owner, x, y, span, h);
    if (widget.progress != null) {
      bar(x, y + h - 4, span, 4, widget.progress);
    }
    layer += 4;
  }
  if (lost) {
    const letters = { size: 16 };
    const at = new Date(lost.since).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
    const label = [
      `Connection lost. What you see is from ${at}.`,
      `Connection lost at ${at}`,
    ].find((text, i) => i || widthOf(text, letters) + 24 < available);
    const w = widthOf(label, letters) + 24;
    const composer = controls.find((c) => c.editor);
    const x = composer
      ? Math.max(pad, composer.x + composer.width / 2 - w / 2)
      : (width - w) / 2;
    const y = Math.min(above + h, composer?.y ?? height) - 36;
    group = "notice:lost";
    box(x, y, w, 30, surface, 1, "tip");
    middle(x + 12, y, 30, label, letters, ink);
    layer += 4;
    group = undefined;
  }
  if (menu === "agents") {
    group = "menu:agents";
    from = { y: top, h };
    agentsPanel(pen, agents, {
      x: pad,
      y: top + h + 4,
      w: Math.min(available, 366),
      bottom: height - top,
      views,
      page,
    });
    layer += 4;
    group = from = undefined;
  }
  if (menu === "light" && light) {
    group = "menu:light";
    from = { y: top, h };
    lightPanel(pen, light, {
      right: width - pad,
      y: top + h + 4,
      room: available,
    });
    layer += 6;
    group = from = undefined;
  }
  if (dialog) {
    const { owner, rows, title } = dialog;
    // It opens from its icon in the tray, if it has one.
    const icon = controls.find((c) => c.tray && c.owner === owner.address);
    controls.length = 0;
    group = "veil:dialog";
    box(0, 0, width, height, palette.veil, 0.6);
    group = `dialog:${owner.address}`;
    from = icon && { y: icon.y, h: icon.height };
    layer++;
    const w = Math.min(444, width - 2 * pad);
    const step = Math.min(54, (height - 112 - 2 * pad) / rows.length);
    const h = 112 + rows.length * step;
    const x = (width - w) / 2,
      y = (height - h) / 2;
    const inside = w - 40;
    panel(x, y, w, h, "dialog");
    const small = { size: 14 };
    text(x + 20, y + 13, cut(owner.address, small, w - 82), small, neutral);
    box(x + w - 34, y + 12, 20, 20, ink, 1, "closeIcon");
    target("dialog", owner, "dismiss", x + w - 48, y, 48, 44);
    box(x + 20, y + 43, inside, 1, line);
    const most = inside / widthOf(title || " ", { size: 1, face: "name" });
    const size = Math.min(23, most);
    middle(x + 20, y + 52, 36, title, { size, face: "name" }, ink);
    rows.forEach((items, i) => {
      row(items, "dialog", owner, x + 20, y + 96 + i * step, inside, step - 9);
    });
  }
  return {
    parts,
    controls,
    revision,
    active,
    menu,
    shortcuts,
    lost,
    // Cards start below this.
    signs,
    side: side && { owner: side.owner.address, covers, elements, over },
    modal: !!dialog,
  };
}
