import type { ObjectValue } from "@aos";

export type Provider = {
  id: string;
  label: string;
  persistent: boolean;
  discover: boolean;
};
type Model = {
  id: string;
  efforts: string[];
  defaultEffort: string;
  isDefault?: boolean;
};
type Options = {
  status: string;
  models?: Model[];
  account?: string;
  version?: string;
  plan?: string;
};
export type SavedSession = {
  id: string;
  title: string;
  workspace: string;
  model: string;
  updated: number;
  archived: boolean;
  original: boolean;
  previewOnly?: boolean;
};
export type Chat = {
  mode?: "original" | "copy";
  source?: string;
  partial?: boolean;
  request?: string;
  id: string;
  address: string;
  provider: string;
  title: string;
  model: string;
  effort: string;
  count: number;
  status: string;
};
export function pending(status: string) {
  return ["sending", "accepted", "streaming"].includes(status);
}

export class ChatModel {
  view:
    | "library"
    | "resume"
    | "chats"
    | "create"
    | "provider"
    | "model"
    | "effort"
    | "thread" = "chats";
  canExplore = false;
  library: SavedSession[] = [];
  libraryLoading = false;
  libraryTotal = 0;
  libraryOffset = 0;
  libraryQuery = "";
  source?: SavedSession;
  mode: "copy" | "original" = "copy";
  existing(mode: "original" | "copy") {
    if (!this.source) return;
    return this.chats.find(
      (chat) =>
        chat.provider === this.provider.id &&
        chat.source === this.source?.id &&
        chat.mode === mode,
    );
  }
  browse(offset = 0, query = this.libraryQuery) {
    this.view = "library";
    this.active = undefined;
    this.source = undefined;
    this.libraryOffset = Math.max(0, offset);
    this.libraryQuery = query;
    this.pickRow = 0;
    this.library = [];
    this.libraryTotal = 0;
    this.libraryLoading = true;
    this.notice = "";
    return {
      action: "library",
      provider: this.provider.id,
      offset: this.libraryOffset,
      query,
    };
  }
  active?: Chat;
  panel?: "history" | "details";
  messages: ObjectValue[] = [];
  // Null follows new messages. An explicit row stays put during streaming.
  private offsets = new Map<string, number>();
  get first() {
    return this.active ? (this.offsets.get(this.active.id) ?? null) : null;
  }
  set first(value: number | null) {
    if (!this.active) return;
    if (value === null) this.offsets.delete(this.active.id);
    else this.offsets.set(this.active.id, value);
  }
  expandedTools?: number;
  visibleStart = 0;
  stackPosition = 0;
  memberRow = 0;
  listRow = 0;
  pickRow = 0;
  confirm = "";
  notice = "";
  provider: Provider;
  options?: Options;
  model = "";
  effort = "";
  private order: string[] = [];
  private known = new Set<string>();
  private bindings = new Map<string, string>();
  readonly unread = new Set<string>();
  indicator = "local";
  query = "";
  cursor = 0;
  // Fenced code and diffs are read-only snapshots, never remote handles.
  get artifacts() {
    const items: { title: string; text: string }[] = [];
    for (const { text } of this.messages) {
      if (typeof text !== "string") continue;
      let fence = "",
        start = 0,
        title = "";
      const lines = text.split("\n");
      for (const [index, line] of lines.entries()) {
        const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
        if (!match) continue;
        if (!fence) {
          start = index;
          fence = match[1];
          title = (match[2].trim().split(/\s+/)[0] || "Code").slice(0, 20);
        } else if (match[1].startsWith(fence) && !match[2].trim()) {
          items.push({
            title: title + " · " + (items.length + 1),
            text: lines.slice(start, index + 1).join("\n"),
          });
          fence = "";
        }
      }
    }
    return items.reverse();
  }
  companion?: ChatModel;
  alternate = false;
  private savedPosition = 0;
  foreground = true;
  get stack() {
    return this.order.flatMap((id) => {
      const chat = this.chats.find((c) => c.id === id);
      return chat && id !== this.companion?.active?.id ? [chat] : [];
    });
  }
  get matches() {
    const term = this.query.toLowerCase();
    return this.chats.filter((c) =>
      [c.title, c.model, c.provider, c.id, this.agent(c).label].some((t) =>
        t.toLowerCase().includes(term),
      ),
    );
  }
  binding(chat: Chat) {
    const key = this.bindings.get(chat.id) ?? "view-" + this.bindings.size;
    this.bindings.set(chat.id, key);
    return key;
  }
  private include(id: string) {
    this.known.add(id);
    if (!this.order.includes(id)) this.order.push(id);
  }
  private restore() {
    if (!this.companion) return;
    this.stackPosition = this.savedPosition;
    this.alternate = false;
    this.companion = undefined;
  }
  hover(id: string) {
    const index = Number(id);
    const time = this.messages[index]?.timestamp;
    if (typeof time !== "number") return;
    const instant = new Date(time);
    return {
      index,
      time,
      date: instant.toLocaleDateString("en-GB", {
        month: "short",
        day: "numeric",
        year: "numeric",
      }),
      clock: instant.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    };
  }

  constructor(
    readonly providers: Provider[],
    public chats: Chat[],
  ) {
    this.provider = providers[0];
    for (const chat of chats) this.include(chat.id);
  }
  // Only actor-relative navigation state belongs in the view checkpoint.
  // Titles, messages and permission to reach each child come from a fresh list.
  checkpoint(): ObjectValue {
    const live = this.chats.map((chat) => chat.id);
    return {
      format: 1,
      known: live,
      order: this.order.filter((id) => live.includes(id)),
      active: this.active?.id ?? null,
      beside: this.companion?.active?.id ?? null,
      alternate: this.alternate,
      position: this.stackPosition,
      savedPosition: this.savedPosition,
      offsets: Object.fromEntries(
        [...this.offsets].filter(([id]) => live.includes(id)),
      ),
      companionOffset: this.companion?.first ?? null,
      unread: [...this.unread],
    };
  }
  async resume(
    saved: ObjectValue | undefined,
    open: (address: string, beside: boolean) => Promise<void>,
  ) {
    if (
      saved?.format !== 1 ||
      !Array.isArray(saved.order) ||
      !Array.isArray(saved.known)
    )
      return;
    const known = new Set(saved.known);
    const order = saved.order.filter(
      (id): id is string => typeof id === "string" && this.known.has(id),
    );
    this.order = [
      ...new Set([...order, ...this.order.filter((id) => !known.has(id))]),
    ];
    const find = (id: unknown) =>
      this.chats.find((c) => c.id === id && this.order.includes(c.id));
    const front = find(saved.active);
    const second = find(saved.beside);
    if (front) {
      await open(front.address, false);
      if (this.active && second && second !== front)
        await open(second.address, true);
      if (
        this.active &&
        typeof saved.beside === "string" &&
        /^snippet-[0-9]+$/.test(saved.beside)
      )
        this.press("artifact:" + saved.beside.slice(8));
    }
    const position = (v: unknown) =>
      typeof v === "number" && v >= 0 && Number.isFinite(v) ? v : 0;
    this.stackPosition = position(saved.position);
    this.savedPosition = position(saved.savedPosition);
    this.alternate = !!this.companion && saved.alternate === true;
    if (saved.offsets && typeof saved.offsets === "object")
      for (const [id, n] of Object.entries(saved.offsets))
        if (this.known.has(id)) this.offsets.set(id, position(n));
    if (this.companion && typeof saved.companionOffset === "number")
      this.companion.first = position(saved.companionOffset);
    if (Array.isArray(saved.unread))
      for (const id of saved.unread)
        if (typeof id === "string" && this.known.has(id)) this.unread.add(id);
  }
  get models() {
    return this.options?.models ?? [];
  }
  get efforts() {
    return this.models.find((m) => m.id === this.model)?.efforts ?? [];
  }
  private load(provider: Provider, refresh = false) {
    this.view = "create";
    if (this.provider !== provider) this.model = this.effort = "";
    this.provider = provider;
    this.options = undefined;
    return { action: "options", provider: provider.id, refresh };
  }
  private choose(model?: Model) {
    if (!model) return;
    if (model.id !== this.model || !model.efforts.includes(this.effort))
      this.effort = model.defaultEffort;
    this.model = model.id;
  }
  agent(chat: Chat) {
    const provider = this.providers.find((p) => p.id === chat.provider);
    if (!provider) throw Error("Provider missing from the server catalog");
    return provider;
  }
  prompt(payload: ObjectValue): ObjectValue | null {
    const chat = this.active;
    const prompt = String(payload.prompt).trim();
    if (
      !chat ||
      chat.address !== payload.address ||
      pending(chat.status) ||
      !prompt ||
      prompt.length > 8192
    )
      return null;
    this.notice = "";
    this.panel = undefined;
    this.expandedTools = undefined;
    chat.status = "sending";
    if (!chat.count)
      chat.title = Array.from(prompt.replace(/\s+/g, " "))
        .slice(0, 64)
        .join("");
    this.messages.push({ prompt }, { status: "sending" });
    this.first = null;
    return {
      action: "send",
      address: chat.address,
      prompt,
      ...(chat.mode === "original" && chat.source
        ? { writeTo: chat.source }
        : {}),
    };
  }
  press(action: string): ObjectValue | null {
    if (action.startsWith("front:")) {
      if (this.active && action === "front:" + this.active.id)
        this.unread.delete(this.active.id);
      return null;
    }
    this.notice = "";
    const [key, value] = action.split(":");
    const panel = this.panel;
    this.panel = undefined;
    const deletion = this.confirm;
    this.confirm = "";
    switch (key) {
      case "tools": {
        const i = Number(value);
        if (this.active && this.messages[i]?.tools) {
          this.expandedTools = this.expandedTools === i ? undefined : i;
          // Hold the disclosure in place when a long tool list grows below it.
          if (this.expandedTools !== undefined && this.first === null)
            this.first = this.visibleStart;
        }
        break;
      }
      case "details":
      case "history":
        if (this.active && panel !== key) {
          this.panel = key;
          if (key === "history") return { action: "list" };
        }
        break;
      case "previous":
      case "next":
        this.cursor = Math.max(
          0,
          Math.min(
            this.matches.length - 1,
            this.cursor + (key === "next" ? 1 : -1),
          ),
        );
        this.listRow = this.cursor;
        break;
      case "choose": {
        const chat = this.matches[this.cursor];
        if (chat) return this.press("open:" + chat.id);
        break;
      }
      case "artifact": {
        const item = this.artifacts[Number(value)];
        if (this.active && item) {
          if (!this.companion) this.savedPosition = this.stackPosition;
          const chat = {
            ...this.active,
            id: "snippet-" + value,
            title: item.title,
            status: "ready",
            address: "",
          };
          const other = new ChatModel(this.providers, [chat]);
          other.active = chat;
          other.view = "thread";
          other.messages = [{ text: item.text }];
          this.companion = other;
        }
        break;
      }
      case "clear":
        this.cursor = 0;
        this.query = "";
        this.listRow = 0;
        break;
      case "first":
        if (this.active) {
          this.order = [
            this.active.id,
            ...this.order.filter((id) => id !== this.active?.id),
          ];
          this.stackPosition = 0;
        }
        break;
      case "close":
        if (this.active) {
          this.restore();
          const i = this.order.indexOf(this.active.id);
          this.order.splice(i, 1);
          const next = this.order[Math.min(i, this.order.length - 1)];
          if (next) return this.press("open:" + next);
          return this.press("chats");
        }
        break;
      case "return":
        this.restore();
        break;
      case "switch":
        if (this.companion) this.alternate = !this.alternate;
        break;
      case "beside": {
        const chat = this.chats.find((c) => c.id === value);
        if (this.active && chat && chat.id !== this.active.id) {
          return { action: "open", address: chat.address, beside: true };
        }
        break;
      }
      case "library":
        if (this.canExplore) return this.browse(0, "");
        break;
      case "libraryAgent": {
        const provider = this.providers.find((p) => p.id === value);
        if (this.view === "library" && provider) {
          this.provider = provider;
          this.model = this.effort = "";
          return this.browse();
        }
        break;
      }
      case "older":
      case "newer":
        if (this.view === "library")
          return this.browse(this.libraryOffset + (key === "older" ? 24 : -24));
        break;
      case "reload":
        if (this.view === "library") return this.browse(this.libraryOffset);
        break;
      case "saved":
        if (this.view === "resume") {
          this.source = undefined;
          this.view = "library";
        }
        break;
      case "select":
        this.source = this.library.find((s) => s.id === value);
        if (this.source) this.view = "resume";
        break;
      case "copy":
      case "original":
        if (this.source && (key === "copy" || this.source.original)) {
          const existing = this.existing(key);
          if (existing) return this.press("open:" + existing.id);
          this.mode = key;
          this.model = this.source.model;
          this.effort = "";
          return this.load(this.provider);
        }
        break;
      case "destination":
        if (this.source) this.view = "resume";
        break;
      case "new":
        this.source = undefined;
        this.restore();
        this.active = undefined;
        return this.load(this.provider);
      case "refresh":
        return this.load(this.provider, true);
      case "back":
        this.view = "create";
        break;
      case "chats":
        this.source = undefined;
        this.library = [];
        this.libraryQuery = "";
        this.restore();
        this.cursor = 0;
        this.query = "";
        this.listRow = 0;
        this.view = "chats";
        this.active = undefined;
        this.messages = [];
        return { action: "list" };
      case "pick":
        if (this.source && value === "provider") break;
        if (value === "provider" || value === "model" || value === "effort") {
          this.view = value;
          this.pickRow = 0;
        }
        break;
      case "provider": {
        if (this.source) break;
        const agent = this.providers.find((p) => p.id === value);
        if (agent && this.provider !== agent) return this.load(agent);
        this.view = "create";
        break;
      }
      case "model":
        this.choose(this.models.find((m) => m.id === value));
        this.view = "create";
        break;
      case "effort":
        if (this.efforts.includes(value)) this.effort = value;
        this.view = "create";
        break;
      case "create":
        if (!this.efforts.includes(this.effort)) return null;
        return {
          action: this.source ? "resume" : "create",
          ...(this.source ? { id: this.source.id, mode: this.mode } : {}),
          provider: this.provider.id,
          model: this.model,
          effort: this.effort,
        };
      case "open": {
        const chat = this.chats.find((c) => c.id === value);
        if (chat) {
          return { action: "open", address: chat.address };
        }
        break;
      }
      case "remove":
        this.confirm = value;
        break;
      case "delete": {
        const chat = this.chats.find((c) => c.id === value);
        if (chat && deletion === value)
          return { action: "delete", address: chat.address };
        break;
      }
      case "latest":
        if (this.active) this.unread.delete(this.active.id);
        this.first = null;
        break;
    }
    return null;
  }

  result(payload: ObjectValue) {
    const status = String(payload.status);
    if (status === "library") {
      if (
        this.view !== "library" ||
        payload.provider !== this.provider.id ||
        payload.query !== this.libraryQuery ||
        payload.offset !== this.libraryOffset
      )
        return;
      this.libraryLoading = false;
      if (!Array.isArray(payload.items))
        this.notice = "Could not read server history. Try refresh.";
      else {
        this.library = payload.items as SavedSession[];
        this.libraryTotal = Number(payload.total);
      }
    } else if (status === "options") {
      if (payload.provider !== this.provider.id) return;
      this.options = payload.options as Options;
      this.choose(
        this.models.find((m) => m.id === this.model) ??
          this.models.find((m) => m.isDefault) ??
          this.models[0],
      );
    } else if (status === "listed") {
      this.chats = payload.chats as Chat[];
      const live = new Set(this.chats.map((c) => c.id));
      for (const id of this.unread) if (!live.has(id)) this.unread.delete(id);
      this.order = this.order.filter(
        (id) => live.has(id) || id === this.active?.id,
      );
      for (const chat of this.chats)
        if (!this.known.has(chat.id)) this.include(chat.id);
      // Keep the live reference while the recent-chat panel is open.
      if (this.active) {
        const active = this.active;
        this.chats = [
          active,
          ...this.chats.filter((c) => c.address !== active.address),
        ];
      }
    } else if (status === "deleted") {
      const deleted = this.chats.find((c) => c.address === payload.address);
      if (deleted) {
        this.offsets.delete(deleted.id);
        this.unread.delete(deleted.id);
        this.order = this.order.filter((id) => id !== deleted.id);
      }
      this.chats = this.chats.filter((c) => c.address !== payload.address);
    } else if (status === "history") {
      const chat = payload.chat as Chat;
      const messages = payload.messages as ObjectValue[];
      if (payload.created) this.listRow = 0;
      this.include(chat.id);
      this.unread.delete(chat.id);
      if (payload.beside === true) {
        if (!this.companion) this.savedPosition = this.stackPosition;
        const other = new ChatModel(this.providers, [chat]);
        other.active = chat;
        other.view = "thread";
        other.messages = messages;
        this.companion = other;
        this.chats = this.chats.map((c) => (c.id === chat.id ? chat : c));
        return;
      }
      if (this.companion?.active?.id === chat.id) this.restore();
      this.messages = messages;
      this.source = undefined;
      this.library = [];
      this.active = chat;
      this.expandedTools = undefined;
      if (payload.created) this.stackPosition = 0;
      this.view = "thread";
      this.chats = [
        chat,
        ...this.chats.filter((c) => c.address !== chat.address),
      ];
      this.notice = "";
    } else if (status === "limit") {
      this.notice = "Chat limit reached. Delete a chat to free space.";
    } else if (
      this.view === "create" &&
      (status === "invalid" || status === "unavailable")
    ) {
      this.notice = this.source
        ? this.mode === "original"
          ? "Original unavailable or in use. Try an AOS copy."
          : "No readable history. Refresh and try again."
        : this.provider.discover
          ? "Settings unavailable. Refresh and try again."
          : "Could not start chat. Try again.";
    } else {
      const chat = this.chats.find((c) => c.address === payload.address);
      if (!chat || (status === "unavailable" && this.view !== "thread")) {
        this.notice = "Chat unavailable. Refresh the list and try again.";
        return;
      }
      if (payload.chat) Object.assign(chat, payload.chat);
      else if (status === "accepted" && chat.status === "sending")
        chat.count = Math.min(64, chat.count + 1);
      chat.status = status;
      if (this.companion?.active?.address === chat.address) {
        this.companion.result(payload);
      }
      if (
        !pending(status) &&
        (!this.foreground ||
          this.active !== chat ||
          this.panel === "history" ||
          this.alternate ||
          this.first !== null)
      )
        this.unread.add(chat.id);
      if (this.active === chat && Array.isArray(payload.entries))
        this.messages = payload.entries as ObjectValue[];
      else if (this.active === chat && this.messages.length) {
        if (typeof payload.acceptedAt === "number" && this.messages.length >= 2)
          this.messages[this.messages.length - 2].timestamp =
            payload.acceptedAt;
        this.messages[this.messages.length - 1] = payload;
        if (status === "accepted" && this.messages.length > 128)
          this.messages.splice(0, 2);
      }
    }
  }
}
