import type { ActorRef, Context, Json, Message, ObjectValue } from "@aos";
import { ActorTools, actorTools } from "@aos/agent-tools";

export function inboxTools(interruptible: boolean) {
  return actorTools
    .filter(
      (tool) => tool.name !== "aos_receive" && tool.name !== "aos_view_image",
    )
    .map((tool) => {
      if (tool.name === "aos_accept_messages")
        return {
          ...tool,
          description:
            "Register another actor's advertised message types for unsolicited notifications. Incoming messages are queued for the conversation.",
        };
      if (tool.name !== "aos_send") return tool;
      return {
        ...tool,
        description:
          "Dispatch an AOS message and immediately return {enqueued,messageId}. Replies arrive as separate sender/message inputs at the next turn boundary. Set priority to urgent " +
          (interruptible
            ? "if the reply should interrupt active generation."
            : "to deliver that reply first when generation ends. This provider never interrupts an active turn.") +
          " Exact sends expect one direct reply by default. A review waits for review-complete. Set replyType for a custom terminal event, or expectReply false for a one-way send.",
        inputSchema: {
          ...tool.inputSchema,
          required: ["to", "type", "payload"],
          properties: {
            ...tool.inputSchema.properties,
            replyType: { type: "string", minLength: 1 },
            priority: { type: "string", enum: ["normal", "urgent"] },
          },
        },
      };
    });
}

type Job = { to: string; terminal?: string; urgent: boolean };
type Work = {
  ctx: Context;
  pending: Map<string, Job>;
  sending: Set<Job>;
  contracts: Map<string, Promise<Json>>;
  overflow?: boolean;
  changed?: () => void;
};

function matches(
  m: Message,
  jobs: Map<string, Job> | undefined,
  terminalOnly = true,
): string | undefined {
  // An observation carries the opening request and may name the command
  // that caused it. Neither relationship makes it a terminal reply.
  if (!jobs?.size || m.message.type === "_observation") return;
  for (const id of [m.reply_to, m.causation, m.message.payload.request]) {
    if (typeof id !== "string") continue;
    const job = jobs.get(id);
    if (!job) continue;
    const direct = m.reply_to === id;
    // Only the host can send this type. No reply will follow.
    if (direct && m.message.type === "_ended") return id;
    if (
      m.message.type === "error" &&
      direct &&
      m.message.payload.origin === "host" &&
      m.from.address === `/${job.to.split("/")[1]}/_registry`
    )
      return id;
    if (
      m.from.address === job.to &&
      (!terminalOnly ||
        m.message.type === "error" ||
        (job.terminal ? m.message.type === job.terminal : direct))
    )
      return id;
  }
}

// Only the current review owns obligations to wait. Ordinary registered messages
// remain in the actor mailbox, and a short history absorbs late terminal replies.
export class ReplyInbox {
  private helpers = new ActorTools();
  private queue: Message[] = [];
  private dropped = 0;
  private retired = new Map<string, Job>();
  private work?: Work;

  begin(ctx: Context) {
    this.work = {
      ctx,
      pending: new Map(),
      sending: new Set(),
      contracts: new Map(),
    };
  }
  end() {
    if (this.work)
      for (const [id, job] of this.work.pending) this.retire(id, job);
    this.queue = this.queue.filter((m) => !matches(m, this.retired, false));
    this.work = undefined;
  }
  private retire(id: string, job: Job) {
    this.retired.set(id, job);
    const oldest = this.retired.keys().next();
    if (this.retired.size > 128 && !oldest.done)
      this.retired.delete(oldest.value);
  }
  onChange(callback: () => void) {
    if (this.work) this.work.changed = callback;
  }
  get hasPending(): boolean {
    return (
      !!this.work && (this.work.pending.size > 0 || this.work.sending.size > 0)
    );
  }
  private urgent(m: Message): boolean {
    const id = matches(m, this.work?.pending);
    return Boolean(id && this.work?.pending.get(id)?.urgent);
  }
  get hasUrgent(): boolean {
    return this.queue.some((m) => this.urgent(m));
  }
  private eligible(m: Message): boolean {
    // A reply can beat the sending actor's receipt. Wait for its ID before
    // assigning the reply to a turn or consuming its pending job.
    if (matches(m, this.work?.pending)) return true;
    if (
      this.work &&
      (m.reply_to ||
        m.causation ||
        typeof m.message.payload.request === "string")
    )
      for (const job of this.work.sending) {
        if (
          (m.from.address === job.to &&
            (m.message.type === "error" ||
              (job.terminal ? m.message.type === job.terminal : m.reply_to))) ||
          (m.message.type === "error" &&
            m.reply_to &&
            m.message.payload.origin === "host")
        )
          return false;
      }
    return true;
  }
  receive(m: Message) {
    if (matches(m, this.retired, false)) return;
    const id = matches(m, this.work?.pending);
    if (
      id &&
      this.queue.some((other) => matches(other, this.work?.pending) === id)
    )
      return;
    if (this.queue.length >= 128) {
      const evict = this.queue.findIndex(
        (other) => !matches(other, this.work?.pending) && this.eligible(other),
      );
      this.dropped++;
      if (evict < 0) {
        // Every slot may already hold a completion whose receipt is in flight.
        // Never park forever after losing a possible terminal reply.
        if (this.work && (id || !this.eligible(m))) {
          this.work.overflow = true;
          this.work.changed?.();
        }
        return;
      }
      this.queue.splice(evict, 1);
    }
    this.queue.push(m);
    this.work?.changed?.();
    return true;
  }
  take(): { type: string; text: string }[] {
    if (this.work?.overflow)
      throw Error("Reply inbox overflowed during dispatch");
    const available = this.queue.filter((m) => this.eligible(m));
    const selected = [
      ...available.filter((m) => this.urgent(m)),
      ...available.filter((m) => !this.urgent(m)),
    ].slice(0, 8);
    this.queue = this.queue.filter((m) => !selected.includes(m));
    return selected.map((m, i) => {
      const priority = this.urgent(m) ? "urgent" : "normal";
      const id = matches(m, this.work?.pending);
      const job = id && this.work?.pending.get(id);
      if (id && job) {
        this.retire(id, job);
        this.work?.pending.delete(id);
      }
      const { from, message, ...metadata } = m;
      const dropped = i === 0 ? this.dropped : 0;
      if (i === 0) this.dropped = 0;
      return {
        type: "text",
        text: JSON.stringify({
          sender: from,
          message,
          ...metadata,
          priority,
          ...(dropped ? { inboxDropped: dropped } : {}),
        }),
      };
    });
  }

  private register(work: Work, to: string): Promise<Json> {
    const existing = work.contracts.get(to);
    if (existing) return existing;
    const added = this.helpers
      .call(work.ctx, "aos_accept_messages", { address: to })
      .catch((error) => {
        work.contracts.delete(to);
        throw error;
      });
    work.contracts.set(to, added);
    return added;
  }
  async call(ctx: Context, name: string, args: ObjectValue): Promise<Json> {
    const work = this.work;
    if (!work || work.ctx !== ctx) throw new Error("No active review");
    if (name === "aos_accept_messages")
      return this.register(work, args.address as string);
    if (name !== "aos_send") return this.helpers.call(ctx, name, args);
    const to = args.to as string,
      type = args.type as string;
    const exact = !to.includes("*");
    const terminal =
      type === "review" && exact ? "review-complete" : args.replyType;
    if (terminal !== undefined && (typeof terminal !== "string" || !terminal))
      throw new Error("Invalid terminal reply type");
    if (
      args.priority !== undefined &&
      args.priority !== "normal" &&
      args.priority !== "urgent"
    )
      throw new Error("Invalid reply priority");
    if (args.expectReply !== undefined && typeof args.expectReply !== "boolean")
      throw new Error("Invalid expectReply flag");
    const expect =
      terminal !== undefined ||
      (args.expectReply === undefined ? exact : args.expectReply === true);
    if ((!exact && expect) || (!expect && args.priority === "urgent"))
      throw new Error("A tracked reply requires an exact destination");
    if (type === "review" && to === ctx.address)
      throw new Error("Cannot delegate a review to the same serial worker");
    if (!expect)
      return {
        enqueued: true,
        messageId: await ctx.sendTracked(to, type, args.payload as ObjectValue),
      };
    if (work.pending.size + work.sending.size >= 128)
      throw new Error("Too many outstanding sends");
    const job: Job = { to, terminal, urgent: args.priority === "urgent" };
    work.sending.add(job);
    try {
      const control = type.startsWith("_observe.") || type === "_unobserve";
      if (type !== "review" && !control) await this.register(work, to);
      const id = control
        ? await ctx.dispatch(
            (await ctx.describe(to)).actor as ActorRef,
            type,
            args.payload as ObjectValue,
          )
        : await ctx.sendTracked(to, type, args.payload as ObjectValue);
      if (this.work === work) {
        work.pending.set(id, job);
        // Correlation becomes possible only now for replies that beat the receipt.
        let received = false;
        this.queue = this.queue.filter((m) => {
          if (matches(m, work.pending) !== id) return true;
          if (received) return false;
          received = true;
          return true;
        });
      } else this.retire(id, job);
      return { enqueued: true, messageId: id };
    } finally {
      work.sending.delete(job);
      work.changed?.();
    }
  }
}
