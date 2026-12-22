import {
  windowHeader,
  windowStack,
  type WindowAction,
  type WindowPanel,
  type WindowStack,
  type WindowScroll,
} from "@ipp/window";
import {
  element,
  type Region,
  type SemanticNode,
} from "@aos/semantic-vocabulary";
import { transcript } from "./transcript";
import type { ObjectValue } from "@aos";
import { type Chat, type ChatModel, pending } from "./model";

export type Scroll = WindowScroll;
export function stackSize(height: number) {
  return height > 6
    ? { behind: 1, headerHeight: 60 }
    : { behind: 2, headerHeight: 36 };
}

function panel(chat: Chat, unread: boolean): WindowPanel {
  const status: WindowPanel["status"] = pending(chat.status)
    ? { label: "Running", tone: "accent" }
    : chat.status === "interrupted"
      ? { label: "Interrupted", tone: "amber" }
      : chat.status === "conflict"
        ? {
            label: chat.mode === "original" ? "Check original" : "Read-only",
            tone: "error",
          }
        : chat.status === "failed" || chat.status === "unavailable"
          ? {
              label: chat.status === "failed" ? "Failed" : "Unavailable",
              tone: "error",
            }
          : chat.status === "unknown"
            ? { label: "Check reply", tone: "amber" }
            : { label: "Ready", tone: "neutral" };
  return {
    id: chat.id,
    title:
      chat.title === "New chat"
        ? chat.title + "  #" + chat.id.slice(0, 6)
        : chat.title,
    action: "open:" + chat.id,
    status:
      unread && !pending(chat.status)
        ? {
            label: status?.tone === "error" ? "Failed !" : "Unread",
            tone: "amber",
          }
        : status,
  };
}
function shorten(label: string, n: number) {
  const chars = Array.from(label);
  return chars.length > n ? chars.slice(0, n - 3).join("") + "..." : label;
}
function setting(value: string) {
  return value === "default" ? "Provider default" : value;
}
export function chatLayout(
  state: ChatModel,
  height: number,
  ink: Record<string, number[]>,
  scroll?: Scroll,
  metadata?: ObjectValue,
  comparison = false,
) {
  const parts: ObjectValue[] = [],
    controls: ObjectValue[] = [];
  // What the window means, next to how it is painted. IDs come from the
  // conversation, so an element keeps its number while the list scrolls.
  const elements: SemanticNode[] = [];
  const pressable = (action: string, label: string, at: Region) =>
    elements.push(element("button", action, label, { at }));
  let stack: WindowStack | undefined;
  const bottom = height * 60;
  const portrait = height > 6;
  const surface = {
    parts,
    controls,
    ink,
    width: 480,
    height: bottom,
    compact: portrait,
  };
  const toChats: WindowAction = {
    action: "chats",
    label: "All chats",
    icon: "backIcon",
  };
  const write: WindowAction = {
    action: "new",
    label: "New chat",
    icon: "writeIcon",
  };
  const box = (
    x: number,
    y: number,
    width: number,
    h: number,
    color: number[],
    layer = 1,
    finish = "",
  ) =>
    parts.push({
      x,
      y,
      width,
      height: h,
      color,
      layer,
      ...(finish ? { finish } : {}),
    });
  function text(
    x: number,
    y: number,
    label: string,
    size = 14,
    color = ink.text,
    bold = false,
  ) {
    if (label)
      parts.push({ x, y, label, size, color, layer: 4, ...(bold && { bold }) });
  }
  function actionBar(action: string, label: string, y: number) {
    const h = portrait ? 72 : 42;
    const size = portrait ? 24 : 16;
    const icon = portrait ? 34 : 21;
    const facet = h * 1.35;
    controls.push({ action, x: 24, y, width: 432, height: h });
    pressable(action, label, { x: 24, y, width: 432, height: h });
    box(24, y, 432, h, ink.surface, 1, "composer");
    box(456 - facet, y, facet, h, ink.focus, 2, "sendFacet");
    text(24 + size, y + (h - size * 1.1) / 2, label, size, ink.accent, true);
    box(
      456 - h * 0.54 - icon / 2,
      y + (h - icon) / 2,
      icon,
      icon,
      ink.text,
      4,
      "sendIcon",
    );
  }
  function button(
    action: string,
    label: string,
    x: number,
    y: number,
    width: number,
    tone = ink.accent,
  ) {
    const h = portrait ? 54 : 30;
    controls.push({ x, y, width, height: h, action });
    pressable(action, label, { x, y, width, height: h });
    box(x, y, width, h, ink.surface, 2, "key");
    const size = Math.min(
      portrait ? 21 : 14,
      (width - 8) / (label.length * 0.54),
    );
    text(
      x + (width - size * 0.54 * label.length) / 2,
      y + (h - 1 - size * 1.1) / 2,
      label,
      size,
      tone,
    );
  }
  box(0, 0, 480, bottom, ink.page, 0, "page");
  function divider(y: number) {
    box(16, y, 448, 1, ink.line);
  }
  function right(
    y: number,
    label: string,
    size = 13,
    tone = ink.neutral,
    x = 464,
  ) {
    text(x - size * 0.54 * label.length, y, label, size, tone);
  }
  function position(id: string, from: number, max: number) {
    const value =
      scroll?.id === id ? (scroll.position ?? from) + scroll.delta : from;
    return Math.max(0, Math.min(max, value));
  }
  function scrollbar(
    id: string,
    y: number,
    pixels: number,
    rows: number,
    capacity: number,
    offset: number,
  ) {
    const max = rows - capacity;
    if (max <= 0) return;
    const track = capacity * pixels;
    const thumb = Math.max(20, (track * capacity) / rows);
    const top = y + ((track - thumb) * offset) / max;
    box(468, y, 4, track, ink.line);
    box(467, top, 6, thumb, ink.accent, 2);
    const range = { id, position: offset, max, step: pixels };
    controls.push({
      action: "scrollbar",
      x: 458,
      y,
      width: 22,
      height: track,
      scroll: { ...range, thumb },
    });
    return range;
  }
  function rows(count: number, size: number, top = 60, footer = 0) {
    const list = state.view === "chats";
    const capacity = Math.floor((bottom - top - footer - 8) / size);
    const offset = position(
      state.view,
      list ? state.listRow : state.pickRow,
      Math.max(0, count - capacity),
    );
    if (list) state.listRow = offset;
    else state.pickRow = offset;
    const range = scrollbar(state.view, top, size, count, capacity, offset);
    const first = Math.round(offset);
    return {
      first,
      end: first + capacity,
      row(action: string, index: number, width = 438) {
        const y = top + (index - first) * size;
        controls.push({
          action,
          x: 12,
          y,
          width,
          height: size,
          ...(range && { scroll: { ...range, click: true } }),
        });
        return y;
      },
    };
  }
  function chats() {
    const matches = state.matches;
    const count = matches.length;
    windowHeader(surface, {
      title: state.query ? "Search · " + state.query : "Chats",
      actions: state.chats.length
        ? [
            ...(state.canExplore
              ? [
                  {
                    action: "library",
                    label: "Provider history",
                    icon: "historyIcon" as const,
                  },
                ]
              : []),
            state.query
              ? { action: "clear", label: "Clear search", icon: "closeIcon" }
              : {
                  action: "chats",
                  label: "Refresh chats",
                  icon: "refreshIcon",
                },
            write,
          ]
        : [],
    });
    if (!state.providers.length) {
      text(16, 86, "No providers configured", 18, ink.amber);
      text(16, 119, "Enable a chat bundle on the AOS server.", 15, ink.neutral);
      return;
    }
    if (!count && state.query) {
      text(24, 90, "No matching chats", 20, ink.neutral);
      actionBar("clear", "Show all chats", 140);
      return;
    }
    if (!count) {
      const y =
        bottom / 2 -
        (portrait ? 82 : 50) -
        (state.canExplore ? (portrait ? 52 : 32) : 0);
      text(24, y, "No conversations yet", portrait ? 30 : 21, ink.text, true);
      text(
        24,
        y + (portrait ? 50 : 34),
        "Choose a provider to get started.",
        portrait ? 21 : 15,
        ink.neutral,
      );
      actionBar("new", "New chat", y + (portrait ? 120 : 83));
      if (state.canExplore)
        actionBar("library", "Provider history", y + (portrait ? 210 : 137));
      return;
    }
    const size = portrait ? 82 : 58;
    const list = rows(count, size);
    matches.slice(list.first, list.end).forEach((chat, i) => {
      const y = 60 + i * size;
      const agent = state.agent(chat);
      box(
        12,
        y + 1,
        445,
        size - 5,
        state.cursor === list.first + i ? ink.focus : ink.surface,
        1,
        "row",
      );
      if (state.confirm === chat.id) {
        text(16, y + 6, "Delete this conversation?", 16, ink.amber);
        text(16, y + 29, "This ends the session.", 13, ink.neutral);
        button("cancel", "Keep", 277, y + 13, 76);
        button("delete:" + chat.id, "Delete", 361, y + 13, 86, ink.amber);
      } else {
        list.row("open:" + chat.id, i + list.first, 394);
        const waiting = pending(chat.status);
        const unread = state.unread.has(chat.id);
        elements.push(
          element("item", "chat:" + chat.id, chat.title || "New chat", {
            kind: "conversation",
            at: { x: 12, y, width: 445, height: size },
            state: {
              selected: state.cursor === list.first + i,
              attention: unread,
              status: waiting ? "running" : unread ? "unread" : "",
              detail: `${agent.label}, ${chat.count} ${chat.count === 1 ? "turn" : "turns"}`,
            },
          }),
        );
        box(
          16,
          y + 11,
          3,
          size - 22,
          waiting || unread ? ink.amber : ink.accent,
        );
        text(
          29,
          y + 7,
          shorten(
            chat.count ? chat.title : "New chat  #" + chat.id.slice(0, 6),
            portrait ? 28 : 34,
          ),
          portrait ? 19 : 16,
        );
        const details =
          (chat.mode === "original"
            ? "Original · "
            : chat.mode === "copy"
              ? "AOS copy · "
              : "") +
          agent.label +
          "  /  " +
          (chat.model === "default" ? "Default" : chat.model) +
          (chat.effort === "default" ? "" : "  /  " + chat.effort);
        text(
          29,
          y + (portrait ? 38 : 30),
          shorten(details, portrait ? 38 : 44),
          portrait ? 16 : 14,
          ink.neutral,
        );
        right(
          y + 9,
          unread
            ? "UNREAD"
            : waiting
              ? "BUSY"
              : chat.count + " " + (chat.count === 1 ? "turn" : "turns"),
          13,
          waiting || unread ? ink.amber : ink.neutral,
          400,
        );
        controls.push({
          action: "remove:" + chat.id,
          x: 409,
          y: y + 5,
          width: 42,
          height: size - 10,
        });
        box(420, y + size / 2 - 12, 19, 19, ink.neutral, 3, "closeIcon");
      }
    });
  }
  function picker() {
    const provider = state.provider;
    const selected =
      state.view === "provider"
        ? provider.id
        : state.view === "model"
          ? state.model
          : state.effort;
    const choices =
      state.view === "provider"
        ? state.providers
        : (state.view === "model"
            ? state.models.map((m) => m.id)
            : state.efforts
          ).map((id) => ({ id, label: id }));
    windowHeader(surface, {
      title: "Choose " + state.view,
      back: { ...toChats, action: "back", label: "New chat" },
    });
    const size = portrait ? 70 : 45;
    elements.push(
      element("choice", "pick:" + state.view, "Choose " + state.view, {
        at: { x: 0, y: 60, width: 480, height: bottom - 60 },
        state: {
          selected: choices.find((c) => c.id === selected)?.label,
          options: choices.map((c) => c.label).join(", "),
        },
      }),
    );
    const list = rows(choices.length, size);
    choices.slice(list.first, list.end).forEach(({ id, label }, i) => {
      const y = list.row(state.view + ":" + id, list.first + i);
      if (id === selected) box(16, y + 6, 3, size - 12, ink.accent);
      text(
        30,
        y + 10,
        shorten(
          label,
          id === selected ? (portrait ? 25 : 33) : portrait ? 34 : 41,
        ),
        portrait ? 22 : 18,
        id === selected ? ink.accent : ink.text,
      );
      if (id === selected)
        box(420, y + (size - 22) / 2, 22, 22, ink.accent, 3, "checkIcon");
      else if (state.view === "provider")
        right(
          y + 12,
          state.providers[list.first + i].persistent ? "" : "SINGLE TURN",
          13,
          ink.neutral,
          445,
        );
      divider(y + size - 1);
    });
  }
  function library() {
    const {
      library: items,
      libraryOffset: offset,
      libraryTotal: total,
      libraryQuery: query,
    } = state;
    windowHeader(surface, {
      title: query ? "Search · " + query : "Provider history",
      back: toChats,
      actions: [
        query
          ? { icon: "closeIcon", label: "Clear search", action: "library" }
          : { icon: "refreshIcon", label: "Refresh history", action: "reload" },
      ],
    });
    const top = portrait ? 128 : 94;
    const h = portrait ? 64 : 44;
    const width = 456 / state.providers.length;
    state.providers.forEach((p, i) => {
      const x = 12 + i * width;
      const active = state.provider === p;
      const label = shorten(
        portrait && p.label.length > 10 && p.id.length < 8
          ? p.id.toUpperCase()
          : p.label,
        13,
      );
      const size = Math.min(
        portrait ? 20 : 15,
        (width - 8) / (label.length * 0.54),
      );
      if (active) {
        box(x, top - h, width, h, ink.focus);
        box(x, top - 2, width, 2, ink.accent, 2);
      }
      text(
        x + (width - size * 0.54 * label.length) / 2,
        top - (h + size * 1.1) / 2,
        label,
        size,
        active ? ink.accent : ink.neutral,
        active,
      );
      controls.push({
        x,
        y: top - h,
        width,
        height: h,
        action: "libraryAgent:" + p.id,
      });
    });
    const footer = portrait ? 72 : 46;
    const size = portrait ? 80 : 52;
    const list = rows(items.length, size, top + 3, footer);
    if (!items.length && !state.notice)
      text(
        24,
        top + 42,
        state.libraryLoading
          ? "Reading history…"
          : query
            ? "No matching sessions"
            : "No saved sessions",
        portrait ? 22 : 16,
        ink.neutral,
      );
    items.slice(list.first, list.end).forEach((item, i) => {
      const y = list.row("select:" + item.id, list.first + i);
      elements.push(
        element("item", "session:" + item.id, item.title || "Untitled", {
          kind: "saved session",
          at: { x: 12, y, width: 445, height: size },
          state: {
            detail: [item.workspace, item.model].filter(Boolean).join(", "),
          },
        }),
      );
      const date = item.updated
        ? new Date(item.updated).toLocaleDateString("en-GB", {
            month: "short",
            day: "numeric",
            year: "2-digit",
          })
        : "";
      text(
        20,
        y + (portrait ? 12 : 6),
        shorten(item.title, portrait ? 35 : 48),
        portrait ? 21 : 16,
        ink.text,
        true,
      );
      const details =
        [
          item.archived ? "Archive" : item.previewOnly ? "Preview" : "",
          item.workspace,
          item.model,
        ]
          .filter(Boolean)
          .join(" · ") || item.id.slice(0, 12);
      text(
        20,
        y + (portrait ? 43 : 28),
        shorten(details, portrait ? 30 : 42),
        portrait ? 18 : 13,
        ink.neutral,
      );
      right(
        y + (portrait ? 43 : 28),
        date,
        portrait ? 17 : 13,
        ink.neutral,
        442,
      );
      if (list.first + i + 1 < Math.min(items.length, list.end))
        divider(y + size - 1);
    });
    if (!state.libraryLoading && (total || offset)) {
      const y = bottom - footer;
      divider(y);
      if (offset) button("newer", "Newer", 16, y + 8, 108);
      if (total > offset + items.length)
        button("older", "Older", 356, y + 8, 108);
      const label =
        total > 24
          ? offset + 1 + "–" + (offset + items.length) + " of " + total
          : total + " session" + (total === 1 ? "" : "s");
      const font = portrait ? 17 : 13;
      text(
        240 - label.length * font * 0.27,
        y + (footer - font * 1.1) / 2,
        label,
        font,
        ink.neutral,
      );
    }
  }
  function resume() {
    const item = state.source;
    if (!item) return;
    windowHeader(surface, {
      title: "Continue session",
      back: { ...toChats, action: "saved", label: "Provider history" },
    });
    const small = portrait ? 18 : 13;
    const top = portrait ? 100 : 64;
    const details = [state.provider.label, item.workspace, item.model]
      .filter(Boolean)
      .join(" · ");
    elements.push(
      element("item", "session:" + item.id, item.title || "Untitled", {
        kind: "saved session",
        at: { x: 24, y: 60, width: 432, height: portrait ? 158 : 72 },
        state: { detail: details },
      }),
    );
    const title = shorten(item.title, portrait ? 64 : 44);
    const wrap = portrait && title.length > 32;
    text(
      24,
      top - (wrap ? 19 : 0),
      wrap ? title.slice(0, 32) : title,
      portrait ? 24 : 18,
      ink.text,
      true,
    );
    if (wrap) text(24, top + 9, title.slice(32), 24, ink.text, true);
    text(
      24,
      top + (portrait ? 45 : 27),
      shorten(details, portrait ? 41 : 55),
      small,
      ink.accent,
    );
    text(24, top + (portrait ? 76 : 47), item.id, small, ink.neutral);
    divider(portrait ? 218 : 132);
    const y = portrait ? 252 : 146;
    text(
      24,
      y,
      item.previewOnly
        ? "Only a preview is available."
        : "Use recent messages as context.",
      small,
      ink.neutral,
    );
    text(
      24,
      y + (portrait ? 30 : 18),
      "Your original session stays unchanged.",
      small,
      ink.neutral,
    );
    actionBar(
      "copy",
      state.existing("copy") ? "Reopen AOS copy" : "Continue in AOS",
      y + (portrait ? 78 : 45),
    );
    const lower = portrait ? 466 : 250;
    if (item.original) {
      text(
        24,
        lower,
        "New turns will update the original.",
        small,
        ink.amber,
        true,
      );
      text(
        24,
        lower + (portrait ? 30 : 18),
        "Close this chat in other clients first.",
        small,
        ink.neutral,
      );
      actionBar(
        "original",
        state.existing("original") ? "Reopen original" : "Use original",
        lower + (portrait ? 78 : 45),
      );
    } else {
      text(
        24,
        lower,
        item.archived
          ? "Archived session · Copy only"
          : "Original is read-only in AOS",
        small,
        ink.amber,
      );
    }
  }
  function create() {
    const agent = state.provider;
    const info = state.options;
    const { y: start } = windowHeader(surface, {
      title: state.source ? shorten(state.source.title, 36) : "New chat",
      back: state.source
        ? { ...toChats, action: "destination", label: "Change destination" }
        : toChats,
      actions:
        agent.discover && info
          ? [
              {
                action: "refresh",
                label: "Refresh account and models",
                icon: "refreshIcon",
              },
            ]
          : [],
    });
    const inset = 24;
    const width = 480 - inset * 2;
    const small = portrait ? 20 : 13;
    const large = portrait ? 28 : 18;
    const arrow = portrait ? 28 : 18;
    const providerEnd = portrait ? 248 : 135;
    const modelEnd = portrait ? 382 : 201;
    const submit = bottom - (portrait ? 100 : 56);
    // Each setting has one full-width hit area. A fixed value stays readable
    // in the same position, without a disclosure arrow.
    function disclosure(key: string, top: number, end: number) {
      controls.push({
        x: 8,
        y: top,
        width: 464,
        height: end - top,
        action: "pick:" + key,
      });
      box(
        480 - inset - arrow,
        (top + end - arrow) / 2,
        arrow,
        arrow,
        ink.accent,
        3,
        "nextIcon",
      );
    }
    function rule(y: number) {
      box(inset, y, width, 0.8, ink.line);
    }
    const labelY = start + (portrait ? 25 : 8);
    const nameY = labelY + (portrait ? 36 : 17);
    text(inset, labelY, "Provider", small, ink.neutral);
    const version = info?.version ? "v" + info.version : "";
    const name = shorten(agent.label, portrait ? 14 : 22);
    text(inset, nameY, name, large, ink.text, true);
    const afterName = inset + name.length * large * 0.54 + 14;
    if (version)
      text(
        afterName,
        nameY + large - small,
        shorten(
          version,
          Math.floor((width - afterName - arrow) / (small * 0.54)),
        ),
        small,
        ink.neutral,
      );
    if (!state.source && state.providers.length > 1)
      disclosure("provider", start, providerEnd);
    const noteY = nameY + (portrait ? 44 : 24);
    if (!info) {
      text(inset, noteY, "Loading settings…", small, ink.neutral);
      return;
    }
    if (info.status !== "ready") {
      const problem =
        info.status === "signed-out"
          ? "Sign in to ChatGPT on the server."
          : info.status === "unsupported"
            ? "This CLI version is unsupported."
            : "Could not load settings.";
      text(inset, noteY, problem, small, ink.amber);
      rule(providerEnd);
      if (agent.discover)
        text(
          inset,
          providerEnd + 22,
          "Use refresh above to try again.",
          small,
          ink.neutral,
        );
      return;
    }
    const plan = info.plan
      ? " " + info.plan[0].toUpperCase() + info.plan.slice(1)
      : "";
    const detail = agent.discover
      ? ["ChatGPT" + plan, info.account].filter(Boolean).join(" · ")
      : agent.persistent
        ? "Shared session across messages"
        : "Each message starts a new session";
    text(inset, noteY, shorten(detail, portrait ? 39 : 59), small, ink.neutral);
    for (const [id, label, selected, options, y, end] of [
      [
        "provider",
        "Provider",
        agent.label,
        state.providers.map((p) => p.label),
        start,
        providerEnd,
      ],
      [
        "model",
        "Model",
        setting(state.model),
        state.models.map((m) => setting(m.id)),
        providerEnd,
        modelEnd,
      ],
      [
        "effort",
        "Reasoning effort",
        setting(state.effort),
        state.efforts.map(setting),
        modelEnd,
        submit - 8,
      ],
    ] as const)
      elements.push(
        element("choice", id, label, {
          at: { x: 8, y, width: 464, height: end - y },
          state: {
            selected,
            options:
              options.length <= 12
                ? options.join(", ")
                : `${options.length} options`,
          },
        }),
      );
    rule(providerEnd);
    text(
      inset,
      providerEnd + (portrait ? 27 : 10),
      "Model",
      small,
      ink.neutral,
    );
    text(
      inset,
      providerEnd + (portrait ? 62 : 29),
      shorten(setting(state.model), portrait ? 26 : 40),
      large,
    );
    if (state.models.length > 1) disclosure("model", providerEnd, modelEnd);
    rule(modelEnd);

    text(
      inset,
      modelEnd + (portrait ? 30 : 10),
      "Reasoning effort",
      small,
      ink.neutral,
    );
    const top = modelEnd + (portrait ? 70 : 31);
    const values = state.efforts;
    const size = portrait ? 20 : 13;
    const labels = values.map((value) =>
      value === "xhigh" ? "XHigh" : value[0].toUpperCase() + value.slice(1),
    );
    // Balance long provider lists over two rows. Unusually long or numerous
    // options use the same scrolling picker as the model list.
    const perRow =
      values.length > 4 ? Math.ceil(values.length / 2) : values.length;
    const rowCount = values.length > 4 ? 2 : 1;
    const fits =
      values.length <= 8 &&
      labels.every((label, i) => {
        const count = i < perRow ? perRow : values.length - perRow;
        return label.length * size * 0.54 + 12 <= width / count;
      });
    if (values.length < 2 || !fits) {
      text(
        inset,
        top,
        shorten(setting(state.effort), portrait ? 26 : 40),
        large,
      );
      if (values.length > 1) disclosure("effort", modelEnd, submit - 8);
    } else {
      const h = portrait ? 64 : 30;
      for (let row = 0; row < rowCount; row++) {
        const first = row * perRow;
        const group = labels.slice(first, first + perRow);
        const w = width / group.length;
        const y = top + row * h;
        box(inset, y, width, h, ink.surface);
        group.forEach((label, i) => {
          const value = values[first + i];
          const x = inset + w * i;
          const selected = value === state.effort;
          if (selected) {
            box(x, y, w, h, ink.focus, 2);
            box(x, y + h - 2, w, 2, ink.accent, 3);
          } else if (i && values[first + i - 1] !== state.effort) {
            box(x, y + h * 0.25, 1, h * 0.5, ink.line, 2);
          }
          text(
            x + (w - label.length * size * 0.54) / 2,
            y + (h - size * 1.1) / 2,
            label,
            size,
            selected ? ink.accent : ink.neutral,
            selected,
          );
          controls.push({
            action: "effort:" + value,
            x,
            y,
            width: w,
            height: h,
          });
        });
      }
    }
    actionBar(
      "create",
      state.source
        ? state.mode === "original"
          ? "Continue original"
          : "Open AOS copy"
        : "Start chat",
      submit,
    );
  }
  function thread() {
    const chat = state.active;
    if (!chat) return;
    const agent = state.agent(chat);
    const chrome = windowStack(
      surface,
      {
        windows: state.stack.map((c) => panel(c, state.unread.has(c.id))),
        front: chat.id,
        ...stackSize(height),
        position: state.stackPosition,
        scrollId: "stack:" + chat.id,
        sidebar: comparison
          ? [{ action: "return", icon: "closeIcon", label: "Return to stack" }]
          : [
              toChats,
              {
                action: "history",
                icon: "historyIcon",
                label: "Stack and comparisons",
              },
              write,
              {
                action: "close",
                icon: "closeIcon",
                label: "Close view · keep session",
              },
              ...(state.companion
                ? [
                    {
                      action: portrait ? "switch" : "return",
                      icon: "historyIcon" as const,
                      label: portrait ? "Switch view" : "Return to stack",
                    },
                  ]
                : []),
            ],
        context: comparison
          ? {
              label: portrait ? "Switch to chat" : "Return to stack",
              action: portrait ? "switch" : "return",
              expanded: false,
            }
          : {
              label:
                (chat.mode === "original"
                  ? "Original · "
                  : chat.mode === "copy"
                    ? "AOS copy · "
                    : "") +
                (chat.partial ? "Partial · " : "") +
                (state.stack.length > 1
                  ? state.stack.length + " views · "
                  : "") +
                agent.label +
                " · " +
                setting(chat.model),
              action: "details",
              expanded: state.panel === "details",
            },
      },
      scroll,
    );
    stack = chrome.stack;
    const { content } = chrome;
    const { headerHeight } = stackSize(height);
    elements.push(
      element("item", "chat:" + chat.id, chat.title || "New chat", {
        kind: "conversation",
        at: { x: 0, y: 0, width: 480, height: headerHeight },
        state: {
          status: pending(chat.status) ? "running" : chat.status,
          detail: `${agent.label} ${setting(chat.model)}, ${chat.count} ${chat.count === 1 ? "turn" : "turns"}`,
        },
      }),
    );
    let y = content.y;
    const inset = content.x + 16;
    if (state.panel === "history") {
      const row = portrait ? 70 : 42;
      const title = portrait ? 19 : 14;
      text(inset, y, "Stack · " + state.stack.length, title, ink.accent);
      const pinX = portrait ? 280 : 318;
      text(pinX, y, "Move to first", title, ink.accent);
      controls.push({
        x: pinX - 6,
        y,
        width: 470 - pinX,
        height: portrait ? 40 : 25,
        action: "first",
      });
      const start = y + (portrait ? 40 : 25);
      const capacity = Math.floor((bottom - start - row) / row);
      const members = [
        ...state.stack,
        ...state.artifacts.map((item, index) => ({ ...item, index })),
      ];
      const offset = position(
        "members",
        state.memberRow,
        Math.max(0, members.length - capacity),
      );
      state.memberRow = offset;
      const range = scrollbar(
        "members",
        start,
        row,
        members.length,
        capacity,
        offset,
      );
      const recent = members.slice(
        Math.round(offset),
        Math.round(offset) + capacity,
      );
      recent.forEach((item, i) => {
        const top = start + i * row;
        if ("index" in item) {
          const x = portrait ? 305 : 333;
          text(inset, top + (row - title) / 2, item.title, title, ink.neutral);
          text(x, top + (row - title) / 2, "Show beside", title, ink.accent);
          controls.push({
            x: inset - 6,
            y: top,
            width: 452 - inset,
            height: row,
            action: "artifact:" + item.index,
            ...(range && { scroll: { ...range, click: true } }),
          });
          return;
        }
        const active = item.address === chat.address;
        if (active) box(inset - 6, top, 470 - inset, row, ink.focus);
        text(
          inset,
          top + 5,
          shorten(item.title, portrait ? 25 : 33),
          title,
          active ? ink.accent : ink.text,
        );
        text(
          inset,
          top + (portrait ? 33 : 22),
          (state.unread.has(item.id) ? "Unread · " : "") +
            state.agent(item).label +
            "  /  " +
            item.count +
            (item.count === 1 ? " turn" : " turns"),
          portrait ? 16 : 11,
          ink.neutral,
        );
        controls.push({
          x: inset - 6,
          y: top,
          width: 452 - inset,
          height: row,
          action:
            active && !state.unread.has(item.id)
              ? "history"
              : "open:" + item.id,
          ...(range && { scroll: { ...range, click: true } }),
        });
        if (!active) {
          const x = portrait ? 305 : 333;
          text(x, top + (row - title) / 2, "Show beside", title, ink.accent);
          controls.push({
            x: x - 10,
            y: top,
            width: 458 - x,
            height: row,
            action: "beside:" + item.id,
            ...(range && { scroll: { ...range, click: true } }),
          });
        }
      });
      const top = start + recent.length * row;
      text(inset, top + 9, "All chats · Ctrl K", title, ink.accent);
      controls.push({
        x: inset,
        y: top,
        width: 200,
        height: row,
        action: "chats",
      });
      return;
    }
    if (state.panel === "details") {
      const size = portrait ? 17 : 12,
        step = portrait ? 26 : 18;
      text(
        inset,
        y,
        shorten("Model   " + setting(chat.model), portrait ? 46 : 60),
        size,
      );
      text(inset, y + step, "Effort  " + setting(chat.effort), size);
      text(inset, y + step * 2, chat.address, size, ink.neutral);
      y += step * 3;
      const permitted = state.indicator === "allowed",
        waiting = state.indicator === "pending";
      const label = permitted
        ? "Unread dot · Enabled in Shell"
        : waiting
          ? "Unread dot · Review in Access"
          : state.indicator === "denied"
            ? "Denied · Request unread dot again"
            : "Request unread dot in Shell";
      text(
        inset,
        y + 4,
        label,
        size,
        permitted ? ink.neutral : waiting ? ink.amber : ink.accent,
      );
      if (!permitted && !waiting)
        controls.push({
          x: inset,
          y,
          width: 456 - inset,
          height: step + 10,
          action: "attention",
          tip: "Request an app indicator",
        });
      y += step + 10;
      if (!agent.persistent) {
        text(inset, y, "Single turn", size, ink.amber);
        y += step;
      }
    }
    if (!state.messages.length) {
      const top = (bottom + y) / 2 - 36;
      text(
        inset,
        top,
        comparison ? "No messages" : "Talk to " + agent.label,
        portrait ? 26 : 20,
      );
      text(
        inset,
        top + 35,
        comparison
          ? "Read-only comparison"
          : portrait
            ? "Type a message below to begin."
            : "Enter sends. Shift + Enter adds a line.",
        portrait ? 20 : 14,
        ink.neutral,
      );
      return;
    }
    const { total, step, paint } = transcript(
      state.messages,
      portrait,
      agent.label,
      state.expandedTools,
    );
    // Keep room for the speaker on a phone when scrolling through a long reply.
    const available = Math.floor((bottom - y - 12) / step);
    const capacity = portrait && total > available ? available - 1 : available;
    const max = Math.max(0, total - capacity);
    const offset = position(chat.id, state.first ?? max, max);
    state.first = Math.round(offset) === max ? null : offset;
    const start = Math.round(offset);
    state.visibleStart = start;
    const hits = paint(parts, ink, y, start, capacity, metadata);
    for (const hit of hits) {
      const message = state.messages[hit.index];
      const mine = typeof message.prompt === "string";
      const said = String((mine ? message.prompt : message.text) ?? "");
      elements.push(
        element(
          "item",
          `message:${chat.id}:${hit.index}`,
          said || "(no text)",
          {
            kind: mine ? "message from the user" : `reply from ${agent.label}`,
            at: {
              x: content.x,
              y: hit.y,
              width: 457 - content.x,
              height: hit.height,
            },
            state: {
              status:
                mine || typeof message.text === "string"
                  ? ""
                  : String(message.status ?? ""),
            },
          },
        ),
      );
    }
    const range = scrollbar(chat.id, y, step, total, capacity, offset);
    controls.push({
      action: "transcript",
      x: content.x,
      y,
      width: 457 - content.x,
      height: bottom - y,
      ...(range && { scroll: range }),
      hover: hits.flatMap((hit) => {
        const msg = state.messages[hit.index];
        return typeof msg.timestamp === "number"
          ? [
              {
                id: String(hit.index),
                inline: hit.inline === true,
                top: hit.y - y,
                height: hit.height,
              },
            ]
          : [];
      }),
    });
    for (const hit of hits) {
      if (hit.tools)
        controls.push({
          ...hit.tools,
          action: "tools:" + hit.index,
          ...(range && { scroll: { ...range, click: true } }),
        });
    }
    if (range && start < max) {
      const x = (480 + content.x) / 2 - 16,
        top = bottom - 46;
      controls.push({
        action: "latest",
        x: x - 4,
        y: top - 4,
        width: 40,
        height: 40,
        tip: "Latest message",
      });
      box(x, top, 32, 32, ink.surface, 5, "floating");
      box(x + 5, top + 5, 22, 22, ink.accent, 7, "downIcon");
    }
  }
  if (state.view === "chats") chats();
  else if (state.view === "library") library();
  else if (state.view === "resume") resume();
  else if (state.view === "create") create();
  else if (state.view === "thread") thread();
  else picker();
  // Icon buttons carry their meaning in a tip.
  for (const {
    action,
    tip,
    x,
    y,
    width,
    height: h,
  } of controls as unknown as ({
    action: string;
    tip?: string;
  } & Region)[])
    if (tip && !elements.some((e) => e.id === action))
      pressable(action, tip, { x, y, width, height: h });
  if (state.notice) {
    const noticeY =
      state.view === "create"
        ? bottom - (portrait ? 136 : 90)
        : bottom - (portrait ? 120 : 88);
    elements.push(
      element("text", "notice", state.notice, {
        at: { x: 12, y: noticeY, width: 456, height: 26 },
        state: { attention: true },
      }),
    );
    box(12, noticeY, 456, 26, ink.page, 5);
    parts.push({
      x: 16,
      y: noticeY + 4,
      label: state.notice,
      size: 14,
      color: ink.amber,
      layer: 6,
    });
  }
  if (comparison) {
    for (const c of controls) {
      if (c.action !== "return" && c.action !== "switch")
        c.action = "other:" + c.action;
    }
    for (const e of elements) e.id = "other:" + e.id;
  }
  return { parts, controls, elements, height, stack };
}
