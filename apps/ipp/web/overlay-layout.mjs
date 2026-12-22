// Screen coordinates in CSS pixels. Paint and pointer targets are produced
// together so they stay aligned across window sizes and camera changes.
import { palette } from "./cyber-glass.mjs";
const { page: surface, text: ink, accent: cyan, amber, line } = palette;
export function overlayLayout(
  { widgets, dialog, revision, active, menu, shortcuts },
  { width, height },
) {
  const parts = [],
    controls = [];
  let layer = 1;
  function box(x, y, w, h, color, alpha = 1, finish) {
    if (w > 0 && h > 0)
      parts.push({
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
    parts.push({ x, y, label, size, color, layer: layer + 3 });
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
        current
          ? cyan
          : action && (primary || selected)
            ? surface
            : tone === "amber" || anchor === "top-center"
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
  function dot(x, y, d, color) {
    parts.push({ x, y, w: d, h: d, radius: d / 2, color, layer, alpha: 1 });
  }
  function icon(x, y, views) {
    box(
      x - 3,
      y - 3,
      24,
      24,
      views ? amber : cyan,
      1,
      views ? "viewsIcon" : "appsIcon",
    );
  }
  function chevron(x, y, open) {
    box(x - 4, y - 6, 17, 17, ink, 1, open ? "collapseIcon" : "expandIcon");
  }
  const input = widgets.find((w) => w.layout === "input");
  let nextMenu = pad,
    popup;
  let left = pad,
    right = width - pad;
  for (const widget of widgets.filter((w) => w.layout === "menu")) {
    const { anchor, owner, items } = widget;
    const [trigger, ...choices] = items;
    const views = trigger.action === "menu:views";
    const folded = compact && views;
    const iconOnly = folded && input && width < 480;
    const glyph = views || !compact;
    const x = folded ? pad : nextMenu;
    const y = folded ? bottom : top;
    const title = truncate(
      trigger.text,
      compact ? Math.max(45, width - 250) : 180,
    );
    let at = x;
    if (views && !compact) box(x - 15, y + 13, 1, 18, line);
    if (glyph) {
      icon(at + (iconOnly ? 10 : 0), y + 13, views);
      at += 32;
    }
    if (!iconOnly) {
      text(
        at,
        y + (h - fontSize) / 2 - 1,
        title,
        fontSize,
        views ? amber : cyan,
      );
      at += length(title);
      if (!folded) {
        chevron(Math.round(at + 12), y + 19, choices.length > 0);
        at += 24;
      }
    }
    const w = Math.max(h, Math.ceil(at - x) + 6);
    if (trigger.attention) dot(x + w - 4, y + 6, 6, amber);
    target(anchor, owner, trigger.action, x, y, w, h);
    if (folded) left = x + w + 4;
    else nextMenu = x + w + 30;
    if (choices.length) popup = { anchor, owner, choices, x, y, folded };
  }

  // Icons always reserve one touch target. Changing the count must not
  // displace adjacent controls, even when it crosses the 9+ threshold.
  function trayIcon(owner, { icon, text: title, action, badge, tone }, x, y) {
    const count = typeof badge === "number" && badge > 0;
    const color = tone === "amber" ? amber : cyan;
    const lit = badge || ["amber", "accent"].includes(tone);
    box(x + 9, y + 10, 24, 24, lit ? color : ink, 1, icon + "Icon");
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
          radius: 8,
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

  // Pack the trusted status row first, then other tray contributions.
  // Notices and settings start below the last occupied tray row.
  const rightWidgets = widgets.filter((w) => w.anchor === "top-right");
  const status = rightWidgets.find((w) => w.layout === "status");
  let trayX = width - pad,
    trayY = top;
  if (status) {
    const items = status.items.filter((item) => !item.icon);
    const more = items.at(-1);
    if (more.text === "...") {
      for (let i = 0; i < 3; i++) dot(trayX - 21 + i * 9, top + 21, 3, ink);
    } else box(trayX - 22, top + 12, 20, 20, cyan, 1, "closeIcon");
    trayX -= 38;
    for (const { text: label } of items.slice(0, -1).reverse()) {
      if (label === "Online" || label === "Offline") {
        trayX -= 9;
        dot(
          trayX,
          top + 18,
          9,
          label === "Online" ? palette.online : palette.error,
        );
      } else {
        trayX -= length(label, 16);
        text(trayX, top + 13, label, 16, ink);
      }
      trayX -= 14;
    }
    trayX = Math.min(trayX, width - pad - h);
    target(
      "top-right",
      status.owner,
      more.action,
      trayX,
      top,
      width - pad - trayX,
      h,
    );
  }
  const trays = rightWidgets.filter((w) => w.layout === "tray");
  if (status) trays.unshift(status);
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
  let stack = trays.length ? trayY + h + 5 : top;
  for (const widget of rightWidgets) {
    const { anchor, items, owner, layout } = widget;
    if (layout === "status" || layout === "tray") continue;
    const y = stack;
    if (y + h > bottom - 6) break;
    stack += h + 5;
    const w = Math.min(available, layout === "message" ? 322 : 278);
    const x = width - pad - w;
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
  }

  // The six logical anchors remain available to actors. Reserve the outer
  // corners first, then tuck centre contributions beside them or one row up.
  let upperY = top + h + 6;
  const bottomRows = widgets.filter((w) => w.anchor.startsWith("bottom-"));
  const progress = bottomRows.find((w) => w.progress != null);
  const order = ["bottom-right", "bottom-left", "bottom-center"];
  let above = bottom - h - 4;
  for (const w of widgets) {
    if (
      !w.anchor.startsWith("top-") ||
      w.layout === "menu" ||
      w.anchor === "top-right"
    )
      continue;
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
      box(pad, top + 40, 80, 2, line);
      box(pad, top + 40, 80 * widget.progress, 2, cyan);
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
        ? Math.min(60, Math.max(44, Math.floor(room)))
        : height < 460
          ? 44
          : 60;
      const y = (stack ? bottom - 6 : bottom + h) - bar;
      const clip = field.attach ? (compact ? h : 56) : 10;
      const send = compact
        ? Math.min(54, Math.max(h, span - clip - minEditor))
        : 68;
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
      target(anchor, owner, "compose", x + clip, y, span - clip - send, bar);
      Object.assign(controls.at(-1), { editor: field, editorLayer: layer + 2 });
      if (!field.disabled) {
        box(end - send - 8, y, send + 8, bar, cyan, 1, "sendFacet");
        layer++;
        box(
          end - send / 2 - 10,
          y + (bar - 25) / 2,
          25,
          25,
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
      box(x, y + h - 3, span, 3, line);
      box(x, y + h - 3, span * widget.progress, 3, cyan);
    }
    layer += 4;
  }
  if (popup) {
    const { anchor, owner, choices, x, y, folded } = popup;
    const w = Math.min(
      available,
      Math.max(156, ...choices.map((i) => length(i.text, 16) + 42)),
    );
    const menuHeight = choices.length * h + 8;
    const at = folded ? y - menuHeight - 4 : y + h + 4;
    panel(x, at, w, menuHeight, "dialog");
    target(anchor, owner, "", x, at, w, menuHeight);
    choices.forEach(({ text: label, action, tone, attention }, i) => {
      const rowY = at + 4 + i * h;
      if (tone === "selected") box(x + 5, rowY, w - 10, h, cyan, 1, "current");
      text(
        x + 16,
        rowY + 13,
        truncate(label, w - 32, 16),
        16,
        tone === "selected" ? cyan : ink,
      );
      if (attention) dot(x + w - 17, rowY + 19, 6, amber);
      target(anchor, owner, action, x, rowY, w, h);
    });
    layer += 4;
  }
  if (dialog) {
    controls.length = 0;
    const { owner, rows, title } = dialog;
    box(0, 0, width, height, palette.veil, 0.6);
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
