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
import { cut, type Face, type Letters, widthOf, wrap } from "@ipp/letters";
import { type Fold, transcript } from "./transcript";
import type { ObjectValue } from "@aos";
import {
  broken,
  type Chat,
  type ChatModel,
  pending,
  type Waiting,
} from "./model";
import { scaleOf } from "./scale";

export type Scroll = WindowScroll;
export function stackSize(height: number) {
  const { behind, header } = scaleOf(height > 6);
  return { behind, headerHeight: header };
}

function panel(chat: Chat, unread: boolean): WindowPanel {
  const label = {
    interrupted: "Interrupted",
    failed: "Failed",
    unavailable: "Unavailable",
    unknown: "Check reply",
    stopped: "Stopped",
    conflict: chat.mode === "original" ? "Check original" : "Read-only",
  }[chat.status];
  const status: WindowPanel["status"] = pending(chat.status)
    ? { label: chat.stopping ? "Stopping" : "Running", state: "busy" }
    : chat.held
      ? { label: chat.queued + " waiting", state: "attention" }
      : {
          label: label ?? "Ready",
          ...(broken(chat.status) && { state: "error" }),
        };
  return {
    id: chat.id,
    title:
      chat.title === "New chat"
        ? chat.title + "  #" + chat.id.slice(0, 6)
        : chat.title,
    action: "open:" + chat.id,
    status:
      unread && !pending(chat.status)
        ? status?.state === "error"
          ? { ...status, label: status.label + " !" }
          : { label: "Unread", state: "done" }
        : status?.state === "error"
          ? { ...status, seen: true }
          : status,
  };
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
  // What can open on this page. The parts from `flowing` on make way for it.
  let flow: { top: number; end: number; folds: Fold[] } | undefined;
  const flowing = (start: number) => {
    for (const part of parts.slice(start)) part.flow = true;
  };
  // What the window means, next to how it is painted. IDs come from the
  // conversation, so an element keeps its number while the list scrolls.
  const elements: SemanticNode[] = [];
  const pressable = (action: string, label: string, at: Region) =>
    elements.push(element("button", action, label, { at }));
  let stack: WindowStack | undefined;
  // A notice stands above the messages that wait.
  let noticed = height * 60;
  const bottom = height * 60;
  const portrait = height > 6;
  const scale = scaleOf(portrait);
  // The arrows of settings and the forms are larger than a list.
  const surface = {
    parts,
    controls,
    ink,
    width: 480,
    height: bottom,
    compact: portrait,
    dense: true,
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
    face?: Face,
  ) {
    if (label)
      parts.push({ x, y, label, size, color, layer: 4, ...(face && { face }) });
  }
  /** Words in the middle of a control, as large as it has space for them. */
  function centered(
    at: Region,
    label: string,
    most: number,
    face: Face,
    color = ink.text,
  ) {
    const wide = widthOf(label, { size: 1, face });
    const size = Math.min(most, (at.width - 8) / wide);
    text(
      at.x + (at.width - size * wide) / 2,
      at.y + (at.height - size * 1.1) / 2,
      label,
      size,
      color,
      face,
    );
  }
  function actionBar(
    action: string,
    label: string,
    y: number,
    finish = "primary",
  ) {
    const h = portrait ? 72 : 32;
    const size = portrait ? 24 : 12;
    const icon = portrait ? 34 : 16;
    controls.push({ action, x: 24, y, width: 432, height: h });
    pressable(action, label, { x: 24, y, width: 432, height: h });
    box(24, y, 432, h, ink.surface, 1, finish);
    text(24 + size, y + (h - size * 1.1) / 2, label, size, ink.text, "label");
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
  ) {
    const h = portrait ? 54 : 22;
    controls.push({ x, y, width, height: h, action });
    pressable(action, label, { x, y, width, height: h });
    box(x, y, width, h, ink.surface, 2, "key");
    centered({ x, y, width, height: h - 1 }, label, portrait ? 19 : 9, "label");
  }
  /**
   * Words that can be pressed. A thin line says so, and they get a ground when
   * the pointer is over them.
   */
  function words(x: number, y: number, label: string, size: number) {
    text(x, y, label, size);
    box(x, y + size * 1.22, widthOf(label, { size }), 0.8, ink.neutral, 3);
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
    text(x - widthOf(label, { size }), y, label, size, tone);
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
    parts.push({
      ...{ x: 467, y: top, width: 6, height: thumb },
      color: ink.neutral,
      alpha: 0.4,
      layer: 2,
    });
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
  function rows(count: number, size: number, top: number, footer = 0) {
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
    const { y: under } = windowHeader(surface, {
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
    const large = portrait ? 30 : 16;
    const small = portrait ? 21 : 11;
    if (!state.providers.length) {
      text(16, under + 18, "No providers configured", large, ink.text, "name");
      text(
        16,
        under + 18 + large * 1.7,
        "Enable a chat bundle on the AOS server.",
        small,
        ink.neutral,
      );
      return;
    }
    if (!count && state.query) {
      text(24, under + 30, "No matching chats", large, ink.neutral, "name");
      actionBar("clear", "Show all chats", under + 30 + large * 2.4);
      return;
    }
    if (!count) {
      const y =
        bottom / 2 -
        (portrait ? 82 : 44) -
        (state.canExplore ? (portrait ? 52 : 22) : 0);
      text(24, y, "No conversations yet", large, ink.text, "name");
      text(
        24,
        y + (portrait ? 50 : 26),
        "Choose a provider to get started.",
        small,
        ink.neutral,
      );
      actionBar("new", "New chat", y + (portrait ? 120 : 60));
      if (state.canExplore)
        actionBar(
          "library",
          "Provider history",
          y + (portrait ? 210 : 100),
          "key",
        );
      return;
    }
    const { row: size, title, detail, icon } = scale;
    const first = under + (portrait ? 0 : 4);
    const list = rows(count, size, first);
    const gap = portrait ? 5 : 3;
    matches.slice(list.first, list.end).forEach((chat, i) => {
      const y = first + i * size;
      const agent = state.agent(chat);
      box(12, y + 1, 445, size - gap, ink.surface, 1, "row");
      if (state.cursor === list.first + i)
        parts.push({
          ...{ x: 12, y: y + 1, width: 445, height: size - gap, layer: 7 },
          finish: "focus",
          of: chat.id,
        });
      if (state.confirm === chat.id) {
        const top = y + size * 0.12;
        text(20, top, "Delete this conversation?", title, ink.waits);
        text(
          20,
          top + size * 0.42,
          "This ends the session.",
          detail,
          ink.neutral,
        );
        const wide = portrait ? 80 : 56;
        const at = y + (size - gap - (portrait ? 54 : 22)) / 2 + 1;
        button("cancel", "Keep", 449 - 2 * wide - 8, at, wide);
        button("delete:" + chat.id, "Delete", 449 - wide, at, wide);
        return;
      }
      const close = portrait ? 60 : 34;
      list.row("open:" + chat.id, i + list.first, 445 - close);
      const waiting = pending(chat.status);
      const unread = state.unread.has(chat.id);
      const held = !waiting && !!chat.held;
      elements.push(
        element("item", "chat:" + chat.id, chat.title || "New chat", {
          kind: "conversation",
          at: { x: 12, y, width: 445, height: size },
          state: {
            selected: state.cursor === list.first + i,
            attention: unread || held,
            status: waiting ? "running" : unread ? "unread" : "",
            detail:
              `${agent.label}, ${chat.count} ${chat.count === 1 ? "turn" : "turns"}` +
              (chat.queued ? `, ${chat.queued} waiting` : ""),
          },
        }),
      );
      const doing = waiting
        ? "busy"
        : held
          ? "attention"
          : broken(chat.status)
            ? "error"
            : unread
              ? "done"
              : undefined;
      const mark = portrait ? 22 : 12;
      const top = y + (size - gap - title * 1.1 - detail * 1.5) / 2;
      const turns = unread
        ? "Unread"
        : waiting
          ? "Working"
          : held
            ? chat.queued + " waiting"
            : chat.count + " " + (chat.count === 1 ? "turn" : "turns");
      const end = 445 - close + 4;
      const from = 20 + mark + (portrait ? 12 : 8);
      parts.push({
        ...{ x: 20, y: top + title * 0.6 - mark * 0.2 },
        ...{ width: mark, height: mark * 0.4, finish: "mark", layer: 3 },
        key: chat.id,
        ...(doing && { state: doing }),
        // A failure stays after you have looked, but it is calm.
        ...(doing === "error" && !unread && { seen: true }),
      });
      text(
        from,
        top,
        cut(
          chat.count ? chat.title : "New chat  #" + chat.id.slice(0, 6),
          { size: title, face: "name" },
          end - from - widthOf(turns, { size: detail }) - detail,
        ),
        title,
        ink.text,
        "name",
      );
      const details =
        (chat.mode === "original"
          ? "Original · "
          : chat.mode === "copy"
            ? "AOS copy · "
            : "") +
        agent.label +
        " · " +
        (chat.model === "default" ? "Default" : chat.model) +
        (chat.effort === "default" ? "" : " · " + chat.effort);
      text(
        from,
        top + title * 1.1 + detail * 0.4,
        cut(details, { size: detail }, end - from),
        detail,
        ink.neutral,
      );
      right(
        top + (title - detail) * 0.8,
        turns,
        detail,
        doing === "attention"
          ? ink.waits
          : doing === "error"
            ? ink.error
            : doing
              ? ink.agent
              : ink.neutral,
        end,
      );
      controls.push({
        action: "remove:" + chat.id,
        x: 457 - close,
        y: y + 1,
        width: close,
        height: size - gap,
      });
      box(
        457 - close / 2 - icon / 2,
        y + (size - gap - icon) / 2 + 1,
        icon,
        icon,
        ink.neutral,
        3,
        "closeIcon",
      );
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
    const { y: under } = windowHeader(surface, {
      title: "Choose " + state.view,
      back: { ...toChats, action: "back", label: "New chat" },
    });
    const size = portrait ? 70 : 32;
    const font = portrait ? 22 : 12;
    const check = portrait ? 22 : 15;
    elements.push(
      element("choice", "pick:" + state.view, "Choose " + state.view, {
        at: { x: 0, y: under, width: 480, height: bottom - under },
        state: {
          selected: choices.find((c) => c.id === selected)?.label,
          options: choices.map((c) => c.label).join(", "),
        },
      }),
    );
    const list = rows(choices.length, size, under);
    choices.slice(list.first, list.end).forEach(({ id, label }, i) => {
      const y = list.row(state.view + ":" + id, list.first + i);
      if (id === selected)
        box(12, y + 2, 456, size - 5, ink.focus, 1, "current");
      text(
        30,
        y + (size - 1 - font * 1.1) / 2,
        cut(label, { size: font }, id === selected ? 370 : 405),
        font,
        ink.text,
      );
      if (id === selected)
        box(
          440 - check,
          y + (size - 1 - check) / 2,
          check,
          check,
          ink.text,
          3,
          "checkIcon",
        );
      else if (state.view === "provider")
        right(
          y + (size - 1 - scale.detail * 1.1) / 2,
          state.providers[list.first + i].persistent ? "" : "Single turn",
          scale.detail,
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
    const top = portrait ? 128 : 66;
    const h = portrait ? 64 : 27;
    const width = 456 / state.providers.length;
    box(12, top - 1, 456, 1, ink.line);
    state.providers.forEach((p, i) => {
      const x = 12 + i * width;
      const active = state.provider === p;
      const label =
        portrait && p.label.length > 10 && p.id.length < 8
          ? p.id.toUpperCase()
          : p.label;
      if (active) box(x, top - h, width, h, ink.focus, 1, "current");
      centered(
        { x, y: top - h, width, height: h },
        cut(label, { size: 1, face: "name" }, 7.5),
        portrait ? 20 : 10.5,
        "name",
        active ? ink.text : ink.neutral,
      );
      controls.push({
        x,
        y: top - h,
        width,
        height: h,
        action: "libraryAgent:" + p.id,
      });
    });
    const footer = portrait ? 72 : 32;
    const size = portrait ? 80 : 36;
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
        portrait ? 22 : 12,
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
      const title: Letters = { size: portrait ? 21 : 11.5, face: "name" };
      text(
        20,
        y + (portrait ? 12 : 5),
        cut(item.title, title, 422),
        title.size,
        ink.text,
        "name",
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
        y + (portrait ? 43 : 20),
        cut(
          details,
          { size: portrait ? 18 : 9.5 },
          410 - widthOf(date, { size: portrait ? 17 : 9.5 }),
        ),
        portrait ? 18 : 9.5,
        ink.neutral,
      );
      right(
        y + (portrait ? 43 : 20),
        date,
        portrait ? 17 : 9.5,
        ink.neutral,
        442,
      );
      if (list.first + i + 1 < Math.min(items.length, list.end))
        divider(y + size - 1);
    });
    if (!state.libraryLoading && (total || offset)) {
      const y = bottom - footer;
      divider(y);
      const wide = portrait ? 108 : 66;
      const at = y + (portrait ? 8 : 5);
      if (offset) button("newer", "Newer", 16, at, wide);
      if (total > offset + items.length)
        button("older", "Older", 464 - wide, at, wide);
      const label =
        total > 24
          ? offset + 1 + "–" + (offset + items.length) + " of " + total
          : total + " session" + (total === 1 ? "" : "s");
      const font = portrait ? 17 : 9.5;
      text(
        240 - widthOf(label, { size: font }) / 2,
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
    const small = portrait ? 18 : 10.5;
    const top = portrait ? 100 : 54;
    const details = [state.provider.label, item.workspace, item.model]
      .filter(Boolean)
      .join(" · ");
    elements.push(
      element("item", "session:" + item.id, item.title || "Untitled", {
        kind: "saved session",
        at: { x: 24, y: top, width: 432, height: portrait ? 118 : 56 },
        state: { detail: details },
      }),
    );
    const title: Letters = { size: portrait ? 24 : 13.5, face: "name" };
    const [line, ...more] = portrait
      ? wrap(item.title, title, 432)
      : [item.title];
    const second = cut(more.join(" "), title, 432);
    for (const [i, part] of [cut(line, title, 432), second].entries())
      text(
        24,
        top - (second ? 19 : 0) + i * 28,
        part,
        title.size,
        ink.text,
        "name",
      );
    text(
      24,
      top + (portrait ? 45 : 21),
      cut(details, { size: small }, 432),
      small,
    );
    text(24, top + (portrait ? 76 : 37), item.id, small, ink.neutral);
    divider(portrait ? 218 : 118);
    const y = portrait ? 252 : 134;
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
      y + (portrait ? 30 : 15),
      "Your original session stays unchanged.",
      small,
      ink.neutral,
    );
    actionBar(
      "copy",
      state.existing("copy") ? "Reopen AOS copy" : "Continue in AOS",
      y + (portrait ? 78 : 38),
    );
    const lower = portrait ? 466 : 234;
    if (item.original) {
      text(
        24,
        lower,
        "New turns will update the original.",
        small,
        ink.text,
        "name",
      );
      text(
        24,
        lower + (portrait ? 30 : 15),
        "Close this chat in other clients first.",
        small,
        ink.neutral,
      );
      actionBar(
        "original",
        state.existing("original") ? "Reopen original" : "Use original",
        lower + (portrait ? 78 : 38),
        "key",
      );
    } else {
      text(
        24,
        lower,
        item.archived
          ? "Archived session · Copy only"
          : "Original is read-only in AOS",
        small,
      );
    }
  }
  function create() {
    const agent = state.provider;
    const info = state.options;
    const { y: start } = windowHeader(surface, {
      title: state.source?.title ?? "New chat",
      back: state.source
        ? { ...toChats, action: "destination", label: "Change destination" }
        : toChats,
      actions:
        agent.discover && info
          ? [
              {
                action: "refresh",
                label:
                  info.account === undefined
                    ? "Refresh models"
                    : "Refresh account and models",
                icon: "refreshIcon",
              },
            ]
          : [],
    });
    const inset = 24;
    const width = 480 - inset * 2;
    const small = portrait ? 20 : 10.5;
    const large = portrait ? 28 : 14;
    // Capitals look larger than other letters of their size.
    const caption = small * 0.84;
    const shown: Letters = { size: large, face: "name" };
    const arrow = portrait ? 28 : 15;
    const providerEnd = portrait ? 248 : 108;
    const modelEnd = portrait ? 382 : 162;
    const submit = bottom - (portrait ? 100 : 46);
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
        ink.text,
        3,
        "nextIcon",
      );
    }
    function rule(y: number) {
      box(inset, y, width, 0.8, ink.line);
    }
    const labelY = start + (portrait ? 25 : 8);
    const nameY = labelY + (portrait ? 36 : 14);
    text(inset, labelY, "Provider", caption, ink.neutral, "label");
    const version = info?.version ? "v" + info.version : "";
    const name = cut(agent.label, shown, width * 0.6);
    text(inset, nameY, name, large, ink.text, "name");
    const afterName = inset + widthOf(name, shown) + 14;
    if (version)
      text(
        afterName,
        nameY + large - small,
        cut(version, { size: small }, width - afterName - arrow),
        small,
        ink.neutral,
      );
    if (!state.source && state.providers.length > 1)
      disclosure("provider", start, providerEnd);
    const noteY = nameY + (portrait ? 44 : 20);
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
      text(inset, noteY, problem, small, ink.text);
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
    const detail =
      info.listed === false
        ? "Could not load models. Refresh to try again."
        : info.account !== undefined
          ? ["ChatGPT" + plan, info.account].filter(Boolean).join(" · ")
          : agent.persistent
            ? "Shared session across messages"
            : "Each message starts a new session";
    text(
      inset,
      noteY,
      cut(detail, { size: small }, width - arrow),
      small,
      info.listed === false ? ink.text : ink.neutral,
    );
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
      providerEnd + (portrait ? 27 : 9),
      "Model",
      caption,
      ink.neutral,
      "label",
    );
    text(
      inset,
      providerEnd + (portrait ? 62 : 25),
      cut(setting(state.model), shown, width - 2 * arrow),
      large,
      ink.text,
      "name",
    );
    if (state.models.length > 1) disclosure("model", providerEnd, modelEnd);
    rule(modelEnd);

    text(
      inset,
      modelEnd + (portrait ? 30 : 9),
      "Reasoning effort",
      caption,
      ink.neutral,
      "label",
    );
    const top = modelEnd + (portrait ? 70 : 27);
    const values = state.efforts;
    const size = portrait ? 20 : 10.5;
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
        return widthOf(label, { size, face: "name" }) + 12 <= width / count;
      });
    if (values.length < 2 || !fits) {
      text(
        inset,
        top,
        cut(setting(state.effort), shown, width - 2 * arrow),
        large,
        ink.text,
        "name",
      );
      if (values.length > 1) disclosure("effort", modelEnd, submit - 8);
    } else {
      const h = portrait ? 64 : 25;
      for (let row = 0; row < rowCount; row++) {
        const first = row * perRow;
        const group = labels.slice(first, first + perRow);
        const w = width / group.length;
        const y = top + row * h;
        box(inset, y, width, h, ink.surface, 1, "field");
        group.forEach((label, i) => {
          const value = values[first + i];
          const x = inset + w * i;
          const selected = value === state.effort;
          if (selected) {
            box(x, y, w, h, ink.focus, 2, "current");
          } else if (i && values[first + i - 1] !== state.effort) {
            box(x, y + h * 0.25, 1, h * 0.5, ink.line, 2);
          }
          centered(
            { x, y, width: w, height: h },
            label,
            size,
            "name",
            selected ? ink.text : ink.neutral,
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
  // Messages that wait, below the turn that runs and above the input line.
  // Returns where they begin.
  function waiting(chat: Chat, left: number) {
    const { waiting: queue } = state;
    if (!queue.length) return bottom;
    const { font, waiting: size, icon } = scale;
    const small = portrait ? scale.detail : 9;
    const reasons = new Set(queue.map((item) => item.held).filter(Boolean));
    const release = ["stopped", "failed", "restarted"].some((why) =>
      reasons.has(why as Waiting["held"]),
    );
    // On a phone "Continue" is as high as every other control.
    const head = portrait ? (release ? 56 : 46) : 19;
    const most = portrait ? 3 : 4;
    const capacity = Math.min(most, queue.length);
    const top = bottom - head - capacity * size - (portrait ? 8 : 5);
    noticed = top;
    box(left + 1, top, 479 - left - 1, 1, ink.line, 2);
    const inset = left + (portrait ? 16 : 10);
    // A long queue arrives in parts. This says how many there are.
    const count = Math.max(queue.length, chat.queued ?? 0);
    const why = reasons.has("restarted")
      ? "The server restarted. "
      : reasons.has("failed")
        ? "The last turn failed. "
        : "";
    const caption = release
      ? `${why}${count} ${count === 1 ? "message waits" : "messages wait"} for you`
      : reasons.size
        ? `${count} ${count === 1 ? "message needs" : "messages need"} your OK`
        : `${count} ${count === 1 ? "message goes" : "messages go"} next`;
    const end = 464;
    const rowY = (h: number, from: number, letter: number) =>
      from + (h - letter * 1.1) / 2;
    text(
      inset,
      rowY(head, top + 1, small),
      caption,
      small,
      reasons.size ? ink.waits : ink.neutral,
    );
    elements.push(
      element("text", "queue", caption, {
        at: { x: left, y: top, width: 480 - left, height: head },
        state: { attention: !!reasons.size },
      }),
    );
    const command = (
      action: string,
      label: string,
      name: string,
      to: number,
      y: number,
      h: number,
      letter = small,
    ) => {
      const width = widthOf(label, { size: letter }) + (portrait ? 20 : 12);
      words(
        to - width + (portrait ? 10 : 6),
        rowY(h, y, letter),
        label,
        letter,
      );
      const at = { x: to - width, y, width, height: h };
      controls.push({ action, ...at });
      pressable(action, name, at);
      return to - width;
    };
    if (release)
      command(
        "continue",
        "Continue",
        "Send the waiting messages",
        end,
        top,
        head,
      );
    const max = count - capacity;
    const offset = position("queue", state.queueRow, max);
    state.queueRow = offset;
    const start = Math.round(offset);
    const list = top + head;
    const range = scrollbar("queue", list, size, count, capacity, offset);
    if (range)
      controls.push({
        action: "queue",
        x: left,
        y: list,
        width: 457 - left,
        height: capacity * size,
        scroll: range,
      });
    // Without a way to stop, nothing can go before the turn has ended.
    const now = !pending(chat.status) || !!chat.stop;
    queue.slice(start, start + capacity).forEach((item, i) => {
      const y = list + i * size;
      const mine = state.editing?.id === item.id;
      const number = start + i + 1;
      if (mine)
        box(
          left + 2,
          y,
          (range ? 460 : 476) - left,
          size - 2,
          ink.focus,
          1,
          "current",
        );
      let edge = range ? 456 : end;
      if (mine)
        edge = command(
          "keep",
          "Cancel",
          "Leave the message as it was",
          edge,
          y,
          size,
        );
      else {
        const each = portrait ? size : 21;
        for (const [action, name, symbol] of [
          ["drop:", "Remove", "closeIcon"],
          ["edit:", "Edit", "writeIcon"],
        ]) {
          edge -= each;
          const at = { x: edge, y, width: each, height: size };
          const label = `${name} waiting message ${number}`;
          controls.push({ action: action + item.id, tip: name, ...at });
          pressable(action + item.id, label, at);
          box(
            edge + (each - icon) / 2,
            y + (size - icon) / 2,
            icon,
            icon,
            ink.neutral,
            3,
            symbol,
          );
        }
        if (now && !item.next)
          edge = command(
            "now:" + item.id,
            "Send now",
            `Send waiting message ${number} now`,
            edge,
            y,
            size,
          );
      }
      const note = mine
        ? state.editing?.gone
          ? "Gone. Send adds it again"
          : "Editing"
        : item.next
          ? "Goes next"
          : item.editing
            ? "Open on another screen"
            : item.held === "unsure"
              ? "May have been sent"
              : item.held === "confirm"
                ? "Needs your OK"
                : "";
      const noted = !!note && !portrait;
      const noteWidth = widthOf(note, { size: small });
      const room = edge - inset - (noted ? noteWidth + 14 : 6);
      const two = !!note && portrait;
      text(
        inset,
        two ? y + size * 0.12 : rowY(size, y, font),
        cut(
          (item.answer ? "Answer: " : item.spoken ? "Spoken: " : "") +
            item.text,
          { size: font },
          room,
        ),
        font,
      );
      if (note)
        text(
          noted ? edge - noteWidth - 6 : inset,
          two ? y + size * 0.53 : rowY(size, y, small),
          note,
          small,
          item.held === "unsure" || item.held === "confirm"
            ? ink.waits
            : ink.neutral,
        );
      elements.push(
        element("item", "waiting:" + item.id, item.text || "(empty)", {
          kind: "message that waits",
          at: { x: left, y, width: edge - left, height: size },
          state: {
            selected: mine,
            attention: !!item.held,
            status: note || (item.held ? "waits for the user" : "goes in turn"),
          },
        }),
      );
    });
    return top;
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
    let y = content.y + (portrait ? 0 : 2);
    const inset = content.x + (portrait ? 16 : 10);
    if (state.panel === "history") {
      const row = portrait ? 70 : 31;
      const title = portrait ? 19 : 10.5;
      text(inset, y, "Stack · " + state.stack.length, title, ink.text, "name");
      const pinX = portrait ? 280 : 380;
      words(pinX, y, "Move to first", title);
      controls.push({
        x: pinX - 6,
        y,
        width: 470 - pinX,
        height: portrait ? 40 : 19,
        action: "first",
      });
      const start = y + (portrait ? 40 : 19);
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
      const beside = portrait ? 305 : 388;
      const fitted = (label: string) =>
        cut(label, { size: title, face: "name" }, beside - inset - 12);
      recent.forEach((item, i) => {
        const top = start + i * row;
        if ("index" in item) {
          text(
            inset,
            top + (row - title) / 2,
            fitted(item.title),
            title,
            ink.neutral,
            "name",
          );
          words(beside, top + (row - title) / 2, "Show beside", title);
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
        if (active)
          box(inset - 6, top, 470 - inset, row, ink.focus, 1, "current");
        text(
          inset,
          top + (portrait ? 5 : 4),
          fitted(item.title),
          title,
          ink.text,
          "name",
        );
        text(
          inset,
          top + (portrait ? 33 : 17),
          (state.unread.has(item.id) ? "Unread · " : "") +
            state.agent(item).label +
            " · " +
            item.count +
            (item.count === 1 ? " turn" : " turns"),
          portrait ? 16 : 9,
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
          words(beside, top + (row - title) / 2, "Show beside", title);
          controls.push({
            x: beside - 10,
            y: top,
            width: 458 - beside,
            height: row,
            action: "beside:" + item.id,
            ...(range && { scroll: { ...range, click: true } }),
          });
        }
      });
      const top = start + recent.length * row;
      words(inset, top + (row - title * 1.1) / 2, "All chats · Ctrl K", title);
      controls.push({
        x: inset,
        y: top,
        width: 200,
        height: row,
        action: "chats",
      });
      return;
    }
    const top = y;
    const floor = comparison ? bottom : waiting(chat, content.x);
    const first = parts.length;
    if (state.panel === "details") {
      const size = portrait ? 17 : 9.2,
        step = portrait ? 26 : 13;
      const values = inset + widthOf("Effort", { size }) + size;
      for (const [i, [label, value]] of [
        ["Model", setting(chat.model)],
        ["Effort", setting(chat.effort)],
      ].entries()) {
        text(inset, y + i * step, label, size, ink.neutral);
        text(
          values,
          y + i * step,
          cut(value, { size }, 456 - values),
          size,
          ink.text,
        );
      }
      text(inset, y + step * 2, chat.address, size, ink.neutral);
      y += step * 3;
      if (!agent.persistent) {
        text(inset, y, "Single turn", size);
        y += step;
      }
    }
    const details: Fold = {
      id: "details",
      open: state.panel === "details",
      y: top,
      height: y - top,
    };
    flow = { top, end: floor - (portrait ? 8 : 5), folds: [details] };
    if (!state.messages.length) {
      const top = (floor + y) / 2 - (portrait ? 36 : 22);
      details.next = top;
      text(
        inset,
        top,
        comparison ? "No messages" : "Talk to " + agent.label,
        portrait ? 26 : 14,
        ink.text,
        "name",
      );
      text(
        inset,
        top + (portrait ? 35 : 23),
        comparison
          ? "Read-only comparison"
          : portrait
            ? "Type a message below to begin."
            : "Enter sends. Shift + Enter adds a line.",
        portrait ? 20 : 10,
        ink.neutral,
      );
      flowing(first);
      return;
    }
    const { total, step, paint } = transcript(
      state.messages,
      portrait,
      agent.label,
      state.expandedTools,
      state.live,
      state.unread.has(chat.id),
    );
    // Keep room for the speaker on a phone when scrolling through a long reply.
    const available = Math.floor((floor - y - (portrait ? 12 : 6)) / step);
    const capacity = portrait && total > available ? available - 1 : available;
    const max = Math.max(0, total - capacity);
    const offset = position(chat.id, state.first ?? max, max);
    state.first = Math.round(offset) === max ? null : offset;
    const start = Math.round(offset);
    state.visibleStart = start;
    // When something opens, what it pushes out of view or covers still shows
    // for a moment.
    const { turned } = state;
    state.turned = "";
    const covered = turned === "details" ? details.height : 0;
    const added = state.expandedTools.has(Number(turned.split(":")[1]))
      ? floor - y
      : covered;
    const { hits, folds, origin, now } = paint(
      parts,
      ink,
      y,
      start,
      capacity,
      metadata,
      { above: Math.ceil(covered / step), below: Math.ceil(added / step) },
    );
    details.next = origin;
    flow?.folds.push(...folds);
    flowing(first);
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
            kind: mine
              ? message.spoken
                ? "message from the user, spoken"
                : "message from the user"
              : `reply from ${agent.label}`,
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
    if (now !== undefined)
      elements.push(
        element("item", "now", state.live, {
          kind: "current step",
          at: { x: content.x, y: now, width: 457 - content.x, height: step },
          state: {
            status: "running",
            detail: chat.stop ? "Stop is in the input line, or Ctrl + ." : "",
          },
        }),
      );
    const range = scrollbar(chat.id, y, step, total, capacity, offset);
    controls.push({
      action: "transcript",
      x: content.x,
      y,
      width: 457 - content.x,
      height: floor - y,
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
      const size = portrait ? 44 : 22;
      const reach = portrait ? 8 : 4;
      // Beside the text, not over it. A phone has no room beside it.
      const x = (portrait ? (480 + content.x) / 2 : 22) - size / 2,
        top = floor - size - (portrait ? 14 : 9);
      controls.push({
        action: "latest",
        x: x - reach,
        y: top - reach,
        width: size + 2 * reach,
        height: size + 2 * reach,
        tip: "Latest message",
      });
      const pad = size * 0.16;
      box(x, top, size, size, ink.surface, 5, "key");
      box(
        x + pad,
        top + pad,
        size - 2 * pad,
        size - 2 * pad,
        ink.text,
        7,
        "downIcon",
      );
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
    const size = portrait ? 17 : 10.5;
    const h = portrait ? 30 : 18;
    const noticeY =
      state.view === "create"
        ? bottom - (portrait ? 136 : 68)
        : noticed - h - (portrait ? 8 : 5);
    elements.push(
      element("text", "notice", state.notice, {
        at: { x: 12, y: noticeY, width: 456, height: h },
        state: { attention: true },
      }),
    );
    const left = state.view === "thread" && !portrait ? 44 : 12;
    box(left, noticeY, 468 - left, h, ink.page, 8);
    parts.push({
      x: left + 6,
      y: noticeY + (h - size * 1.1) / 2,
      label: cut(state.notice, { size }, 456 - left),
      size,
      color: ink.text,
      layer: 9,
    });
  }
  if (comparison) {
    for (const c of controls) {
      if (c.action !== "return" && c.action !== "switch")
        c.action = "other:" + c.action;
    }
    for (const e of elements) e.id = "other:" + e.id;
    for (const fold of flow?.folds ?? []) fold.id = "other:" + fold.id;
    for (const part of parts)
      if (part.turns) part.turns = "other:" + part.turns;
  }
  // The details open above the conversation and do not replace it.
  const instead = state.panel === "details" ? undefined : state.panel;
  const page = [state.view, state.active?.id, instead].join("/");
  return { parts, controls, elements, height, stack, page, flow };
}
