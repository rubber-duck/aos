// Screen coordinates in CSS pixels. Paint and pointer targets are produced
// together so they stay aligned across window sizes and camera changes.
import { agentsButton, agentsPanel, waitingButton } from "./agent-list.mjs";
import { palette } from "./cyber-glass.mjs";

const { page: surface, text: ink, accent: cyan, amber, line } = palette;
export function overlayLayout(
  {
    widgets,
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
  },
  { width, height },
) {
  const parts = [],
    controls = [];
  let layer = 1;
  // Parts of the same group come and go together, see grid/motion.jsx.
  let group;
  const add = (part) => parts.push(group ? { ...part, group } : part);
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
  function text(x, y, label, size, color) {
    add({ x, y, label, size, color, layer: layer + 3 });
  }
  // Progress is a row of tiles. A light runs along them until it is done.
  function bar(x, y, w, h, value) {
    const done = w * Math.max(0, Math.min(1, value));
    box(x, y, w, h, line, 1, "track");
    box(x, y, done, h, cyan, 1, "run");
    if (value < 1) box(x, y, done, h, ink, 1, "glint");
  }
  function panel(x, y, w, h, finish = "sheet") {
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
  const fontSize = compact ? 16 : 18;
  const length = (label, size = fontSize) => label.length * size * 0.54;
  const span = (item) =>
    Math.max(item.action ? 44 : 0, length(item.text) + (item.action ? 25 : 8));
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
      const current = selected && anchor !== "dialog";
      if (action) {
        if (primary || selected || anchor === "dialog")
          box(
            at + 2,
            y + 4,
            size - 4,
            h - 8,
            cyan,
            1,
            current
              ? "current"
              : primary && anchor === "dialog"
                ? "primary"
                : primary || selected
                  ? "selected"
                  : "key",
          );
        target(anchor, owner, action, at, y, size, h);
      }
      const font = Math.min(
        anchor === "dialog" ? 18 : fontSize,
        (size - 8) / (0.54 * label.length),
      );
      const left =
        !action && anchor === "dialog" && items.length > 1 && item === items[0];
      const right =
        !action && anchor === "dialog" && item === items.at(-1) && !left;
      const free = size - label.length * font * 0.54;
      text(
        at + (left ? 0 : right ? free : free / 2),
        y + (h - font) / 2 - 1,
        label,
        font,
        action && (primary || selected)
          ? ink
          : tone === "amber"
            ? amber
            : selected || tone === "accent"
              ? cyan
              : ink,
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
  const truncate = (label, pixels, size = fontSize) => {
    const n = Math.floor(pixels / (size * 0.54));
    return label.length <= n
      ? label
      : label.slice(0, Math.max(1, n - 3)) + "...";
  };
  // A single lit tile.
  function dot(x, y, d, color) {
    add({ x, y, w: d, h: d, color, layer, alpha: 1 });
  }
  const input = widgets.find((w) => w.layout === "input");
  let left = pad,
    right = width - pad;
  // What the Shell itself draws. A press names what it is for, so a list that
  // changes under the pointer cannot turn it into something else.
  const pen = {
    box,
    text,
    dot,
    panel,
    length,
    truncate,
    raise: () => layer++,
    press(action, x, y, w, h, tip) {
      target("shell", shell, action, x, y, w, h);
      Object.assign(controls.at(-1), { tray: shell.id, ...(tip && { tip }) });
    },
  };
  const nextMenu =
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

  // Icons always reserve one touch target. Changing the count must not
  // displace adjacent controls, even when it crosses the 9+ threshold.
  function trayIcon(owner, { icon, text: title, action, badge, tone }, x, y) {
    const count = typeof badge === "number" && badge > 0;
    const color = tone === "amber" ? amber : cyan;
    const lit = badge || ["amber", "accent"].includes(tone);
    box(x + 10, y + 10, 24, 24, lit ? color : ink, 1, icon + "Icon");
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
          color: amber,
          alpha: 1,
          layer,
        });
        text(x + 34 - length(value, 14) / 2, y + 1, value, 14, surface);
      } else dot(x + 30, y + 5, 7, amber);
      layer += 4;
    }
    target("top-right", owner, action, x, y, h, h);
    controls.at(-1).tray = owner.id;
    controls.at(-1).tip = count ? `${title} (${badge})` : title;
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
  let stack = trays.length || waiting.count ? trayY + h + 5 : top;
  for (const widget of rightWidgets) {
    const { anchor, items, owner, layout } = widget;
    if (layout === "tray") continue;
    const y = stack;
    if (y + h > bottom - 6) break;
    stack += h + 5;
    const w = Math.min(available, layout === "message" ? 322 : 278);
    const x = width - pad - w;
    group = `notice:${owner.address}/${items[0]?.text}`;
    panel(x, y, w, h);
    target(anchor, owner, "", x, y, w, h);
    if (layout === "message") {
      const [source, message, close] = items;
      text(x + 12, y + 3, source.text, 14, amber);
      text(x + 12, y + 21, truncate(message.text, w - 58, 16), 16, ink);
      if (close.text === "x")
        box(x + w - 32, y + 12, 20, 20, ink, 1, "closeIcon");
      else text(x + w - 26, y + 11, close.text, 18, ink);
      target(anchor, owner, close.action, x + w - h, y, h, h);
    } else row(items, anchor, owner, x + 5, y, w - 10, h);
    layer += 4;
    group = undefined;
  }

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
          c.anchor === "top-right" && c.y >= upperY - 1 && c.x < pad + span + 6,
      )
    )
      upperY = stack;
    if (upperY + h > height / 2) continue;
    row(w.items, w.anchor, w.owner, pad, upperY, span, h);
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
        : Math.max(left, Math.min(right - span, (width - span) / 2));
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
      const halt = field.stop ? send - 6 : 0;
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
      Object.assign(controls.at(-1), { editor: field, editorLayer: layer + 2 });
      if (halt) {
        const at = end - send - halt;
        const { action, label, busy } = field.stop;
        if (busy)
          for (let i = 0; i < 3; i++)
            dot(at + halt / 2 - 10 + i * 8, y + bar / 2 - 2, 4, ink);
        else {
          box(at + 6, y + 7, halt - 6, bar - 14, cyan, 1, "key");
          layer++;
          box(
            at + 3 + halt / 2 - 11,
            y + (bar - 22) / 2,
            22,
            22,
            ink,
            1,
            "stopIcon",
          );
          target(anchor, owner, action, at, y, halt, bar);
          controls.at(-1).tip = label;
          layer--;
        }
      }
      if (!field.disabled) {
        // The tile lies inside the bar. A press anywhere around it counts.
        box(end - send + 7, y + 7, send - 14, bar - 14, cyan, 1, "send");
        layer++;
        box(
          end - send / 2 - 12,
          y + (bar - 24) / 2,
          24,
          24,
          ink,
          1,
          "sendIcon",
        );
        target(anchor, owner, field.submit, end - send, y, send, bar);
        Object.assign(controls.at(-1), {
          inputAction: "submit",
          tip: field.label,
        });
      } else {
        for (let i = 0; i < 3; i++)
          dot(end - send / 2 - 10 + i * 8, y + bar / 2 - 2, 4, amber);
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
  if (menu === "agents") {
    group = "menu:agents";
    agentsPanel(pen, agents, {
      x: pad,
      y: top + h + 4,
      w: Math.min(available, 366),
      bottom: height - top,
      views,
      page,
    });
    layer += 4;
    group = undefined;
  }
  if (dialog) {
    controls.length = 0;
    const { owner, rows, title } = dialog;
    group = "veil:dialog";
    box(0, 0, width, height, palette.veil, 0.6);
    group = `dialog:${owner.address}`;
    layer++;
    const w = Math.min(444, width - 2 * pad);
    const step = Math.min(54, (height - 112 - 2 * pad) / rows.length);
    const h = 112 + rows.length * step;
    const x = (width - w) / 2,
      y = (height - h) / 2;
    const inside = w - 40;
    panel(x, y, w, h, "dialog");
    text(
      x + 20,
      y + 13,
      owner.address.slice(0, Math.floor((w - 82) / 8)),
      14,
      cyan,
    );
    box(x + w - 34, y + 12, 20, 20, ink, 1, "closeIcon");
    target("dialog", owner, "dismiss", x + w - 48, y, 48, 44);
    box(x + 20, y + 43, inside, 1, line);
    text(
      x + 20,
      y + 55,
      title,
      Math.min(27, inside / (title.length * 0.54)),
      ink,
    );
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
    modal: !!dialog,
  };
}
