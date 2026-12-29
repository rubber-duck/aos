import type { Context, ObjectValue } from "@aos";
import { pending, type Chat, type Provider } from "./model";

// Provider identities, history and live turns never leave the application
// as surface state. The browser service only delegates scoped calls.
export function sessions(ctx: Context, agents: Provider[]) {
  const alias = String(ctx.options.server);
  const service = String(ctx.options.services);
  function call(address: string, action: string, data: ObjectValue) {
    if (!address.startsWith(alias + "/")) throw Error("Unknown server");
    return ctx.call(service, "app.call", {
      path: address.slice(alias.length + 1),
      action,
      data,
    });
  }
  let stopped = false;
  function repaint() {
    if (!stopped) void ctx.call(service, "app.invalidate").catch(() => {});
  }
  const providers = new Map(agents.map((a) => [a.id, alias + "/" + a.id]));
  const known = new Set();
  type View = {
    chat: Chat;
    messages: ObjectValue[];
    queue: ObjectValue[];
    cursor: string;
  };
  const views = new Map<string, View>();
  const changed = new Set<string>();
  const updates: ObjectValue[] = [];
  let optionsRequest: ObjectValue | undefined;
  function attach(chat: Chat) {
    const parent = providers.get(chat.provider);
    if (!parent || !/^[0-9a-f]{16}$/.test(chat.id)) throw Error("Invalid chat");
    const address = parent + "/" + chat.id;
    known.add(address);
    return { ...chat, address };
  }
  let canExplore = false;
  let libraryRequest: ObjectValue | undefined;
  async function list() {
    if (!agents.length) return [];
    const { chats, library } = await call(alias + "/session", "chat.list", {});
    canExplore = library === true;
    const items = (chats as Chat[]).map(attach);
    for (const chat of items) {
      if (pending(chat.status) && !views.has(chat.address))
        await subscribe(chat.address);
    }
    return items;
  }

  // Every entry point attaches to the same conversation feed. A retained
  // cursor resumes it. A first visit or expired cursor includes a snapshot.
  async function subscribe(address: string, fresh = false): Promise<View> {
    const cached = fresh ? undefined : views.get(address);
    let page = await call(
      address,
      "chat.subscribe",
      cached ? { after: cached.cursor } : {},
    );
    if (cached && page.status === "resumed") return cached;
    const chat = attach(page.chat as Chat);
    const cursor = String(page.cursor);
    const queue = (page.queue as ObjectValue[]) ?? [];
    const messages: ObjectValue[] = [];
    for (;;) {
      const rows = page.messages as ObjectValue[];
      const before = Number(page.before);
      if ((page.chat as Chat).request !== chat.request) {
        if (!fresh) return subscribe(address, true);
        throw Error("History changed");
      }
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        while (typeof row.next === "number") {
          const offset = row.next,
            end = before + i + 1;
          const part = await call(address, "chat.history", {
            before: end,
            offset,
          });
          if (
            !fresh &&
            (part.chat as Chat).status !== chat.status &&
            pending(chat.status)
          )
            return subscribe(address, true);
          const more = (part.messages as ObjectValue[]).at(-1);
          if (
            (part.chat as Chat).request !== chat.request ||
            typeof more?.text !== "string" ||
            (typeof more.next === "number" && more.next <= offset)
          )
            throw Error("History changed");
          row.text = String(row.text) + more.text;
          if (more.next && row.text.length < Number(row.units))
            row.next = more.next;
          else {
            row.text = row.text.slice(0, Number(row.units));
            delete row.next;
            delete row.units;
          }
        }
      }
      messages.unshift(...rows);
      if (!before) break;
      page = await call(address, "chat.history", { before });
      if (Number(page.before) >= before) throw Error("Invalid history cursor");
    }
    const view = { chat, messages, queue, cursor };
    views.set(address, view);
    changed.delete(address);
    return view;
  }
  async function event(path: string, data: ObjectValue) {
    const address = alias + "/" + path;
    const view = views.get(address);
    if (!view || stopped) return;
    if (data.cursor === view.cursor) return;
    // The link to the server was lost. Nothing is new if it resumes from here.
    if (data.resume) {
      if ((await subscribe(address)) === view) return;
    } else if (data.reset || data.previous !== view.cursor) {
      await subscribe(address, true);
    } else {
      const { messages } = view;
      const reply = data.reply as ObjectValue | undefined;
      if (Array.isArray(data.queue)) view.queue = data.queue as ObjectValue[];
      if (!reply) {
        // Only the queue or the state of the turn has changed.
      } else if (data.user) messages.push(data.user as ObjectValue, reply);
      else {
        const last = messages.length - 1;
        if (data.append)
          reply.text =
            String(messages[last]?.text ?? "") + String(reply.text ?? "");
        messages[last] = reply;
      }
      if (messages.length > Number(data.length))
        messages.splice(0, messages.length - Number(data.length));
      view.chat = attach(data.chat as Chat);
      view.cursor = String(data.cursor);
    }
    if (!changed.has(address)) {
      changed.add(address);
      repaint();
    }
  }
  // The server remembers the key of a message for a while. So asking again
  // after a lost answer cannot send it twice.
  async function send(command: ObjectValue): Promise<ObjectValue> {
    const { address, prompt, writeTo, now } = command;
    const request = {
      prompt,
      key: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      ...(writeTo ? { writeTo } : {}),
    };
    const once = () => call(String(address), "chat.send", request);
    const ack = await once()
      .catch(once)
      .catch((): ObjectValue => ({ status: "unknown" }));
    // It may already have gone out by itself. Then there is nothing to do.
    if (now && ack.status === "queued")
      void steer({
        type: "chat.queue.now",
        address,
        id: ack.id,
        ...(writeTo ? { writeTo } : {}),
      });
    return ack;
  }
  /** Stop, or change what waits. The feed shows what came of it. */
  async function steer(command: ObjectValue) {
    const { type, action, address, back, ...data } = command;
    const at = String(address);
    if (back) await call(at, "chat.queue.change", { id: back }).catch(() => {});
    const { status, ...result } = await call(at, String(type), data).catch(
      (): ObjectValue => ({ status: "unknown" }),
    );
    return {
      ...data,
      ...result,
      address,
      type,
      status: "steered",
      outcome: status,
    } as ObjectValue;
  }
  async function execute(
    command: ObjectValue,
    apply: (payload: ObjectValue) => void,
  ) {
    const { action, model, effort } = command;
    const provider = String(command.provider);
    let address = String(command.address ?? "");
    const factory = providers.get(provider);
    try {
      if (action === "library" && factory && canExplore) {
        libraryRequest = command;
        const { offset, query } = command;
        call(factory, "chat.library", { offset, query })
          .catch(() => ({}))
          .then((reply) => {
            if (libraryRequest !== command || stopped) return;
            updates.push({
              ...reply,
              status: "library",
              provider,
              query,
              offset,
            });
            repaint();
          });
        return;
      }
      if (action === "options" && factory) {
        // A cold provider lookup can take seconds. Keep camera and provider
        // selection responsive and discard late replies after a switch.
        optionsRequest = command;
        call(factory, "chat.options", {
          refresh: command.refresh === true,
        })
          .catch(() => ({ status: "unavailable" }))
          .then((options) => {
            if (optionsRequest !== command) return;
            updates.push({ status: "options", provider, options });
            repaint();
          });
        return;
      }
      if (action === "list")
        return apply({ status: "listed", chats: await list() });
      // Creating and importing resolve the actor address. Everything after
      // address resolution is shared with selecting an existing conversation.
      if ((action === "create" || action === "resume") && factory) {
        if (action === "resume" && !canExplore)
          throw Error("History unavailable");
        const reply = await call(factory, "chat." + action, {
          model,
          effort,
          ...(action === "resume"
            ? { id: command.id, mode: command.mode }
            : {}),
        });
        if (!reply.chat) return apply(reply);
        address = attach(reply.chat as Chat).address;
      }
      if (!known.has(address)) throw Error("Unknown conversation");
      if (action === "delete") {
        const reply = await call(address, "chat.delete", {});
        if (reply.status === "deleted") {
          views.delete(address);
          changed.delete(address);
          known.delete(address);
        }
        return apply({ ...reply, address });
      }
      if (action === "open" || action === "create" || action === "resume") {
        const view = await subscribe(address);
        apply({
          status: "history",
          created: action === "create",
          beside: command.beside === true,
          chat: { ...view.chat },
          messages: view.messages.slice(),
          queue: view.queue,
        });
      }
    } catch {
      apply({ status: "unavailable", address: address ?? "" });
    }
  }
  return {
    get canExplore() {
      return canExplore;
    },
    list,
    execute,
    event,
    /** Send in the background. The feed shows the accepted prompt. */
    run(command: ObjectValue) {
      const { address } = command;
      if (!views.has(String(address))) return;
      void send(command).then((ack) => {
        if (stopped || ack.status === "accepted" || ack.status === "queued")
          return;
        updates.push({ ...ack, address });
        repaint();
      });
    },
    /** Wait for the answer, so that a refused message stays in the line. */
    async queue(command: ObjectValue): Promise<ObjectValue> {
      const { address } = command;
      if (!views.has(String(address))) return { status: "unknown" };
      const { status } = await send(command);
      return { type: "chat.send", address, status: "steered", outcome: status };
    },
    steer,
    /** The same, without waiting. A stop can take a moment. */
    act(command: ObjectValue) {
      if (!views.has(String(command.address))) return;
      void steer(command).then((result) => {
        if (stopped) return;
        updates.push(result);
        repaint();
      });
    },
    take() {
      for (const address of changed) {
        const view = views.get(address);
        if (view)
          updates.push({
            address,
            status: view.chat.status,
            chat: { ...view.chat },
            entries: view.messages.slice(),
            queue: view.queue,
          });
      }
      changed.clear();
      return updates.splice(0);
    },
    async close() {
      stopped = true;
      libraryRequest = undefined;
      optionsRequest = undefined;
      updates.length = 0;
      known.clear();
      changed.clear();
      await Promise.all(
        Array.from(views.keys(), (address) =>
          call(address, "chat.unsubscribe", {}).catch(() => {}),
        ),
      );
      views.clear();
    },
  };
}
