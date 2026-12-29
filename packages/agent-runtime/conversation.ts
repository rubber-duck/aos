import type { ActorRef, Context, Message, ObjectValue } from "@aos";
import { imageData } from "@aos/agent-tools";
import type { Input } from "./session";

declare function setTimeout(callback: () => void, delay: number): number;
declare function clearTimeout(timer: number): void;

export function duration(value: unknown) {
  const match =
    typeof value === "string" && /^([1-9]\d{0,7})(ms|s|m)$/.exec(value);
  if (!match) throw Error("Expected a duration such as 30s");
  const ms =
    Number(match[1]) * (match[2] === "m" ? 60000 : match[2] === "s" ? 1000 : 1);
  if (ms > 3600000) throw Error("Maximum duration is one hour");
  return ms;
}
type Job = {
  origin: string;
  scope?: string;
  target: ActorRef;
  urgent: boolean;
  type: string;
  /** The agent waits for a reply, so it also hears that none will come. */
  awaited: boolean;
  timer?: number;
};
type Entry = { job: Job; envelope: Message; capture?: boolean };
type Watch = {
  key: string;
  id?: string;
  request?: string;
  sequence: number;
  job: Job;
  source: ActorRef;
  event: string;
  once: boolean;
  timer: number;
};
export function same(a: ActorRef, b: ActorRef) {
  return a.id === b.id && a.address === b.address;
}

/** Per-isolate conversation state. A review owns a generation, never a reply
 * lease. Only exact direct replies or explicitly registered events get in. */
export class Conversation {
  private jobs = new Map<string, Job>();
  private early = new Map<string, Message>();
  private sending = 0;
  private queue: Entry[] = [];
  private watches = new Map<string, Watch>();
  private posted = new Set<string>();
  private changed?: () => void;
  private active?: string;
  private scope?: string;
  private serial = 0;
  private dropped = 0;
  private closed = false;
  private refs = new Map<string, ActorRef>();
  private stage?: ObjectValue;
  dispatched = false;
  constructor(
    private root: Context,
    private self: ActorRef,
    private wake: (origin: string, kind: string) => void,
  ) {}
  begin(id: string, resume?: string, scope?: string) {
    this.scope = scope;
    this.active = resume ?? id;
    this.posted.delete(this.active);
    this.dispatched = false;
  }
  end(cancelled = false) {
    if (cancelled)
      for (const watch of this.watches.values())
        if (watch.job.origin === this.active) this.stopWatch(watch);
    this.active = undefined;
    this.scope = undefined;
    this.changed = undefined;
    for (const entry of this.queue) this.signal(entry);
  }
  close() {
    this.closed = true;
    for (const job of this.jobs.values())
      if (job.timer !== undefined) clearTimeout(job.timer);
    for (const watch of this.watches.values()) this.stopWatch(watch);
    this.jobs.clear();
    this.queue = [];
    this.early.clear();
  }
  onChange(fn: () => void) {
    this.changed = fn;
  }
  // A later turn from the same controller can accept an old reply. A turn
  // attached to another tab must never acquire the original tab's context.
  private eligible(job: Job) {
    return (
      this.active === job.origin ||
      (!!this.scope && this.scope === job.scope && !this.posted.has(job.origin))
    );
  }
  /** The turns for which an answer or an event can still arrive. */
  waiting() {
    const jobs = [
      ...this.jobs.values(),
      ...[...this.queue, ...this.watches.values()].map(({ job }) => job),
    ];
    return [...new Set(jobs.map((job) => job.origin))];
  }
  get hasUrgent() {
    return this.queue.some(({ job }) => this.eligible(job) && job.urgent);
  }
  private signal({ job, envelope }: Entry) {
    if (this.closed) return;
    if (this.eligible(job)) {
      this.changed?.();
      return;
    }
    if (this.posted.has(job.origin)) return;
    this.posted.add(job.origin);
    this.wake(job.origin, envelope.message.type.slice(0, 160));
  }
  private put(entry: Entry) {
    if (this.closed) return;
    if (this.queue.length >= 128) {
      this.dropped++;
      // Keep at least one entry for each outstanding wake whenever possible.
      const index = this.queue.findIndex(
        (e, i) =>
          !e.job.urgent &&
          this.queue.some(
            (other, j) => i !== j && other.job.origin === e.job.origin,
          ),
      );
      if (index < 0) return;
      this.queue.splice(index, 1);
    }
    this.queue.push(entry);
    this.signal(entry);
  }
  remember(ref: ActorRef) {
    if (!ref?.id || !ref.address) return;
    this.refs.delete(ref.address);
    this.refs.set(ref.address, ref);
    if (this.refs.size > 64)
      this.refs.delete(this.refs.keys().next().value as string);
  }
  ref(address: string) {
    return this.refs.get(address);
  }
  context() {
    return {
      self: this.self,
      host: "/" + this.self.address.split("/")[1],
      stage: this.stage ?? null,
    };
  }
  event(m: Message) {
    if (m.message.type === "stage.event") {
      const p = m.message.payload;
      this.remember(m.from);
      this.stage = {
        actor: m.from,
        element: p.id,
        revision: p.revision,
        event: p.event,
      };
    }
    const { from, message, ...metadata } = m;
    return { sender: from, message, ...metadata, priority: "normal" };
  }
  receive(m: Message) {
    if (m.message.type !== "_observation") return false;
    const p = m.message.payload;
    const watch = this.watches.get(m.from.id + ":" + p.signal);
    if (
      !watch ||
      !same(watch.source, m.from) ||
      typeof p.request !== "string" ||
      typeof p.watch !== "string" ||
      (watch.id !== undefined && p.watch !== watch.id) ||
      (watch.request !== undefined && p.request !== watch.request) ||
      typeof p.sequence !== "number" ||
      p.sequence <= watch.sequence
    )
      return false;
    const record = p.record as ObjectValue;
    if (
      record.type !== watch.event &&
      !(p.signal === "state" && record.type === "state.resync")
    )
      return false;
    // AOS has already verified the sender, opening request and live watch.
    // The first update can beat the opening reply, even for one-shot watches.
    watch.id = p.watch;
    watch.request = p.request;
    watch.sequence = p.sequence;
    this.put({ job: watch.job, envelope: m });
    if (watch.once) this.stopWatch(watch);
    return true;
  }
  private stopWatch(watch: Watch) {
    this.watches.delete(watch.key);
    clearTimeout(watch.timer);
    if (watch.id)
      void this.root
        .call(watch.source, "_unobserve", { watch: watch.id })
        .catch(() => {});
  }
  /** This entry point is only called by the host's authenticated reply path.
   * Reply types are data, even if they happen to be agent commands. */
  reply(m: Message) {
    const id = m.reply_to;
    if (!id || this.closed) return;
    const job = this.jobs.get(id);
    if (!job) {
      if (this.sending && this.early.size < 256) this.early.set(id, m);
      return;
    }
    // Only the host can send this type. No reply will follow.
    const ended = m.message.type === "_ended";
    const hostError =
      m.message.type === "error" &&
      m.message.payload.origin === "host" &&
      m.from.address === "/" + job.target.address.split("/")[1] + "/_registry";
    if (!ended && !hostError && !same(job.target, m.from)) return;
    this.jobs.delete(id);
    if (job.timer !== undefined) clearTimeout(job.timer);
    // Do not wake the agent for each one-way message that simply completed.
    if (ended && m.message.payload.outcome === "completed" && !job.awaited)
      return;
    if (job.type.startsWith("_observe.")) {
      const key = job.target.id + ":" + job.type.slice(9);
      const w = this.watches.get(key);
      const p = m.message.payload;
      if (
        w?.job === job &&
        m.message.type === "_observed" &&
        p.request === id &&
        p.signal === job.type.slice(9) &&
        (!w.id || w.id === p.watch) &&
        typeof p.watch === "string"
      ) {
        w.id = p.watch;
        w.request = id;
      } else {
        if (w?.job === job) this.stopWatch(w);
        if (m.message.type === "_observed")
          void this.root
            .call(job.target, "_unobserve", { watch: p.watch })
            .catch(() => {});
      }
    } else if (job.type === "_unobserve") {
      for (const w of this.watches.values())
        if (w.id === m.message.payload.watch && same(w.source, m.from)) {
          clearTimeout(w.timer);
          this.watches.delete(w.key);
        }
    }
    this.put({
      job,
      envelope: m,
      capture: job.type === "shell.screen" && m.message.type === "shell.result",
    });
  }
  async dispatch(
    ctx: Context,
    target: ActorRef,
    args: ObjectValue,
    source?: ActorRef,
  ) {
    const deadline =
      args.replyDeadline === undefined
        ? undefined
        : duration(args.replyDeadline);
    if (!this.active || this.closed) throw Error("No live conversation");
    const job: Job = {
      origin: this.active,
      scope: this.scope,
      target,
      urgent: args.priority === "urgent",
      type: args.type as string,
      awaited: deadline !== undefined || args.priority === "urgent",
    };
    const watch = args.watch as ObjectValue | undefined;
    let subscription: Watch | undefined;
    if (source && watch) {
      const key = target.id + ":" + job.type.slice(9);
      if (this.watches.has(key)) throw Error("Watch already active");
      const timer = setTimeout(() => {
        if (subscription) this.stopWatch(subscription);
      }, duration(watch.duration));
      subscription = {
        key,
        sequence: 0,
        job,
        source,
        event: watch.event as string,
        once: watch.once === true,
        timer,
      };
      this.watches.set(key, subscription);
    }
    this.sending++;
    try {
      const messageId = await ctx.dispatch(
        target,
        job.type,
        args.payload as ObjectValue,
      );
      if (!this.closed) {
        this.dispatched = true;
        if (subscription) subscription.request = messageId;
        this.jobs.set(messageId, job);
        if (deadline !== undefined) {
          const dueAt = Date.now() + deadline;
          job.timer = setTimeout(() => {
            if (!this.jobs.has(messageId)) return;
            job.timer = undefined;
            this.put({
              job,
              envelope: {
                id: this.self.id + ":timeout:" + ++this.serial,
                from: this.self,
                to: this.self.address,
                correlation: job.origin,
                causation: messageId,
                message: {
                  type: "reply.timeout",
                  payload: {
                    messageId,
                    target,
                    replyDeadline: args.replyDeadline,
                    dueAt,
                  },
                },
              },
            });
          }, deadline);
        }
        const early = this.early.get(messageId);
        if (early) this.reply(early);
      }
      return { enqueued: true, messageId };
    } catch (error) {
      if (subscription) {
        clearTimeout(subscription.timer);
        this.watches.delete(subscription.key);
      }
      throw error;
    } finally {
      if (!--this.sending) this.early.clear();
    }
  }
  async take(ctx: Context): Promise<Input[]> {
    const selected = this.queue
      .filter((e) => this.eligible(e.job))
      .sort((a, b) => Number(b.job.urgent) - Number(a.job.urgent))
      .slice(0, 8);
    this.queue = this.queue.filter((e) => !selected.includes(e));
    const input: Input[] = [];
    for (const { job, envelope, capture } of selected) {
      const { from, message, ...metadata } = envelope;
      const payload = message.payload;
      if (
        job.type === "stage.open" &&
        message.type === "stage.opened" &&
        from.address === this.context().host + "/stages"
      ) {
        const actor = payload.actor as ActorRef;
        if (actor && actor.address === payload.stage) {
          this.remember(actor);
          this.stage = { actor, revision: payload.base };
        }
      } else if (
        job.type.startsWith("stage.") &&
        this.stage &&
        (this.stage.actor as ActorRef).id === from.id
      ) {
        const revision = payload.base ?? payload.revision;
        if (typeof revision === "number") this.stage.revision = revision;
        if (job.type === "stage.close" && message.type !== "error")
          this.stage = undefined;
      }
      let image: string | undefined;
      let body = message;
      if (capture) {
        try {
          const stream = (payload.stream as ObjectValue)?.name;
          if (
            from.address !== this.context().host + "/shell" ||
            payload.mediaType !== "image/png" ||
            typeof stream !== "string" ||
            !stream.startsWith(this.context().host + "/_streams/private-")
          )
            throw Error("Unexpected screen image source");
          const { bytes } = await ctx.readBinary(stream, {
            maxBytes: 768 * 1024,
          });
          const data = imageData(bytes as number[]);
          if (data.mediaType !== "image/png")
            throw Error("Expected a screen PNG");
          image = data.imageUrl;
          body = {
            type: message.type,
            payload: {
              width: payload.width,
              height: payload.height,
              mediaType: data.mediaType,
              bytes: (bytes as number[]).length,
            },
          };
        } catch (error) {
          body = {
            type: "screen.unavailable",
            payload: { reason: String(error).slice(0, 256) },
          };
        }
      }
      input.push({
        type: "text",
        text: JSON.stringify({
          sender: from,
          message: body,
          ...metadata,
          priority: job.urgent ? "urgent" : "normal",
          ...(this.dropped ? { inboxDropped: this.dropped } : {}),
        }),
      });
      this.dropped = 0;
      if (image) input.push({ type: "image", text: "", image });
    }
    return input;
  }
}
