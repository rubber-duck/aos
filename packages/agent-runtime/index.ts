import { agentVoice, voiceControls } from "./realtime";
import {
  defineActor,
  message,
  type Context,
  type Message,
  type ObjectValue,
} from "@aos";
import { utf8Length } from "@aos/agent-tools";
import { Session, type Connect } from "./session";
export type { Connect, Driver, Session } from "./session";
import { Review, type Provider } from "./review";

type Task = { request: Message; ctx: Context };
export function nativeAgent(provider: Provider, connect: Connect) {
  let voice: ReturnType<typeof agentVoice> | undefined;
  const review = new Review(provider);
  const inbox = review.inbox;
  const queue: Task[] = [];
  let running: Promise<void> | undefined,
    root: Context,
    stopping = false;
  let active: Task | undefined,
    session: Session | undefined,
    failure: Error | undefined;
  let wake: (() => void) | undefined;
  let generation = 0,
    accepting = false,
    text = "",
    bytes = 0;

  function failed(error: Error) {
    failure = error;
    wake?.();
  }
  async function closeSession() {
    const current = session;
    session = undefined;
    accepting = false;
    await current?.close();
  }
  let outputBuffer = "";
  let flushScheduled = false;
  async function flush(task: Task) {
    if (active !== task || !outputBuffer) return;
    const value = outputBuffer;
    outputBuffer = "";
    await task.ctx.emit(
      provider + ".output",
      "Public assistant output appended",
      { text: value },
    );
  }
  async function append(task: Task, value: string) {
    outputBuffer += value;
    if (outputBuffer.length >= 1024) await flush(task);
    else if (!flushScheduled) {
      flushScheduled = true;
      void task.ctx
        .sleep(100)
        .then(async () => {
          if (active === task) {
            flushScheduled = false;
            await flush(task);
          }
        })
        .catch(() => {});
    }
  }
  async function mcp(frame: ObjectValue): Promise<ObjectValue> {
    switch (frame.method) {
      case "initialize": {
        const requested = (frame.params as ObjectValue)?.protocolVersion;
        return {
          protocolVersion: [
            "2024-11-05",
            "2025-03-26",
            "2025-06-18",
            "2025-11-25",
          ].includes(String(requested))
            ? requested
            : "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "aos", version: "1.0.0" },
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: review.menu.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        };
      case "tools/call": {
        const params = frame.params as ObjectValue,
          name = params.name as string;
        const task = active,
          origin = generation;
        if (
          !task ||
          !accepting ||
          !review.menu.some((t) => t.name === name) ||
          (await task.ctx.cancellation.requested()) ||
          !accepting ||
          origin !== generation
        )
          throw Error("Unpermitted AOS tool call");
        return review.call(
          task.ctx,
          task.request.id,
          name,
          (params.arguments ?? {}) as ObjectValue,
          frame.id ?? null,
        );
      }
      default:
        throw Error("Unsupported MCP request");
    }
  }
  async function openSession() {
    failure = undefined;
    if (stopping) throw Error("Provider stopped");
    const channel = new Session(root, review, {
      failed(error) {
        if (session === channel) failed(error);
      },
      tool: mcp,
      async chunk(value) {
        if (!active || !accepting || session !== channel || !value) return;
        bytes += utf8Length(value);
        if (bytes > 131072 && provider !== "claude")
          throw Error("Provider output exceeds 128 KiB");
        text = (text + value).slice(-131072);
        await append(active, value);
      },
      async evidence(entry) {
        if (!active || session !== channel) return;
        review.record(entry);
        if (["usage", "progress", "session"].includes(String(entry.kind)))
          await active.ctx.emit(
            provider + "." + entry.kind,
            "Provider " + entry.kind,
            entry,
          );
      },
    });
    session = channel;
    channel.wake = () => wake?.();
    await channel.open(connect);
  }
  async function turn(task: Task) {
    const { ctx, request } = task;
    // Revocation also covers a silent provider during session setup or idle waiting.
    void ctx.cancellation
      .wait()
      .then(async () => {
        if (active === task) {
          failed(Error("AOS revoked the running task"));
          await closeSession();
        }
      })
      .catch(() => {});
    if (failure && session) await closeSession();
    if (!session) await openSession();
    if (stopping || failure || (await ctx.cancellation.requested()))
      throw failure ?? Error("Task cancelled");
    const channel = session as Session,
      sessionId = channel.id;
    if (review.persistent)
      await ctx.update((s) => {
        s.phase = "running";
        s.turn = request.id;
        s.queued = queue.length;
        s.session = sessionId;
      });
    await ctx.emit(provider + ".turn-started", "Provider turn started", {
      request: request.id,
    });
    let inputs = [
      { type: "text", text: request.message.payload.prompt as string },
    ];
    for (;;) {
      if (stopping || failure || (await ctx.cancellation.requested()))
        throw failure ?? Error("Task cancelled");
      generation++;
      text = "";
      bytes = 0;
      accepting = true;
      let cancelWrite: Promise<void> | undefined;
      const resultPromise = channel.prompt(inputs);
      const changed = () => {
        if (accepting && channel.canInterrupt && inbox.hasUrgent) {
          accepting = false;
          cancelWrite = channel.interrupt().catch(async (error) => {
            failed(error);
            await closeSession();
          });
        }
        wake?.();
      };
      inbox.onChange(changed);
      changed();
      const result = await resultPromise;
      accepting = false;
      await flush(task);
      await cancelWrite;
      if (
        result.stopReason !== "end_turn" &&
        !(cancelWrite && result.stopReason === "cancelled")
      )
        throw Error("Provider turn stopped: " + result.stopReason);
      const { details } = result;
      Object.assign(review.result, details);
      if (details.error)
        throw Error(
          typeof details.error === "string"
            ? details.error
            : JSON.stringify(details.error),
        );
      if (typeof details.text === "string") {
        if (!text && details.text)
          await ctx.emit(provider + ".output", "Public assistant output", {
            text: details.text,
          });
        text = details.text;
      }
      let waiting = false;
      for (;;) {
        if (failure || stopping) throw failure ?? Error("Task cancelled");
        inputs = inbox.take();
        if (inputs.length) break;
        if (!inbox.hasPending && !channel.busy) {
          if (!text.trim())
            throw Error("Provider ended the turn without public output");
          return text;
        }
        const arrived = new Promise<void>((resolve) => {
          wake = resolve;
        });
        if (!waiting && inbox.hasPending) {
          waiting = true;
          await ctx.emit(provider + ".waiting", "Waiting for delegated work", {
            request: request.id,
          });
        }
        await arrived;
        wake = undefined;
      }
      for (const block of inputs)
        review.record({
          kind: "inbox_message",
          envelope: JSON.parse(block.text),
        });
      await ctx.emit(
        provider + ".resumed",
        "Continuing the review with queued actor messages",
        {
          request: request.id,
          previousStopReason: result.stopReason,
          interruptRequested: Boolean(cancelWrite),
          messages: inputs.length,
        },
      );
    }
  }
  async function drain() {
    while (queue.length && !stopping) {
      const task = queue.shift() as Task,
        { ctx, request } = task;
      active = task;
      outputBuffer = "";
      flushScheduled = false;
      review.begin(ctx, request.message.payload.prompt as string);
      let status: "completed" | "failed" | "cancelled" | "interrupted" =
          "completed",
        answer = "",
        error: string | null = null;
      try {
        await ctx.work.start(request.id);
        void voice?.contextualize();
        if (await ctx.cancellation.requested()) throw Error("Task cancelled");
        answer = await turn(task);
      } catch (cause) {
        status = stopping
          ? "interrupted"
          : (await ctx.cancellation.requested().catch(() => false))
            ? "cancelled"
            : "failed";
        error = stopping
          ? "Review not completed before actor shutdown"
          : String(cause).slice(0, 1000);
      } finally {
        accepting = false;
        wake = undefined;
        if (status !== "completed" || !review.persistent)
          await closeSession().catch(() => {});

        inbox.end();
        active = undefined;
      }
      try {
        const sender = status === "cancelled" || stopping ? root : ctx;
        review.result = {
          ...review.result,
          status,
          text: answer || review.result.text || "",
          error,
        };
        if (review.persistent)
          await sender.update((s) => {
            s.phase = status === "completed" ? "idle" : status;
            s.turn = null;
            s.queued = queue.length;
            s.turnsCompleted = Number(s.turnsCompleted ?? 0) + 1;
            s.lastError = error;
          });
        await sender.work.finish(request.id, status, {
          text: answer,
          error: error ?? undefined,
        });
        void voice?.contextualize();
        await sender.emit(
          provider + "." + status,
          "Provider review " + status,
          { request: request.id, status },
        );
        await sender.send(request.from.address, "review-complete", {
          request: request.id,
          status,
          text: answer.slice(0, 8000),
          truncated: answer.length > 8000,
          error,
        });
      } catch (cause) {
        await root.emit(
          provider + ".delivery-failed",
          "Unable to deliver task outcome",
          { request: request.id, error: String(cause).slice(0, 512) },
        );
      } finally {
        await ctx.release();
      }
    }
  }
  return defineActor({
    work: {},
    initialState: (review.persistent
      ? {
          phase: "starting",
          session: null,
          turn: null,
          queued: 0,
          turnsCompleted: 0,
          tools: 0,
          bytesRead: 0,
          lastError: null,
        }
      : {}) as ObjectValue,
    description: {
      actorType: provider,
      description:
        "Sandboxed " + provider + " text agent with native provider transport",
      messages: {
        ...voiceControls,
        "voice.status": message(
          ["incoming"],
          "Read optional voice and text task state",
          { type: "object", additionalProperties: false },
        ),
        review: message(["incoming"], "Queue a task", {
          type: "object",
          properties: {
            prompt: { type: "string", minLength: 1, maxLength: 8192 },
          },
          required: ["prompt"],
          additionalProperties: false,
        }),
        "review-accepted": message(
          ["incoming", "outgoing"],
          "Task accepted in memory",
        ),
        "review-complete": message(
          ["incoming", "outgoing"],
          "Terminal outcome for an accepted task",
        ),
        ...(review.persistent
          ? {
              "session-report": message(
                ["incoming"],
                "Read the latest review, configuration and paginated trace",
                {
                  type: "object",
                  properties: { offset: { type: "integer", minimum: 0 } },
                  additionalProperties: false,
                },
              ),
              "session-report.result": message(
                ["outgoing"],
                "Named JSON stream containing session evidence",
              ),
            }
          : {}),
      },
    },
    async start(ctx) {
      root = ctx;
      try {
        if (ctx.options.voice) {
          voice = agentVoice(ctx, ctx.options.voice as ObjectValue);
          await ctx.update((s) => {
            s.voice = {
              phase: "idle",
              threadId: null,
              media: null,
              error: null,
            };
          });
        }
        await review.open(ctx);
        if (review.persistent) {
          await openSession();
          await ctx.update((s) => {
            s.phase = "idle";
            s.session = session?.id ?? null;
            s.turn = null;
            s.queued = 0;
            s.lastError = null;
            s.model = review.config.model;
            s.effort = review.config.effort;
          });
          await ctx.emit(provider + ".ready", "Native session ready", {
            model: review.config.model,
            effort: review.config.effort,
          });
        }
      } catch (error) {
        await closeSession().catch(() => {});
        await review.close();
        throw error;
      }
    },
    async receive(request, ctx) {
      const type = request.message.type;
      if (type === "voice.status" || Object.hasOwn(voiceControls, type)) {
        if (!voice) throw Error("Voice is disabled for this agent");
        if (type !== "voice.status")
          await voice.control(type, request.message.payload, ctx);
        await ctx.reply(
          request,
          "voice.result",
          type === "voice.status" ? await voice.status() : { accepted: true },
        );
        return;
      }
      if (
        voice &&
        request.from.address === root.address &&
        (type === "review-accepted" || type === "review-complete")
      ) {
        void voice.contextualize();
        return;
      }

      if (review.persistent && request.message.type === "session-report") {
        const page = review.page(Number(request.message.payload.offset ?? 0));
        await ctx.reply(request, "session-report.result", {
          stream: await ctx.publishText(JSON.stringify(page)),
        });
        return;
      }
      if (request.message.type !== "review") {
        if (inbox.receive(request))
          await ctx.emit(
            provider + ".inbox-queued",
            "Received an actor message",
            {
              id: request.id,
              sender: request.from.address,
              replyTo: request.reply_to ?? null,
            },
          );
        return;
      }
      if (stopping || queue.length >= 4) throw Error("Agent queue unavailable");
      await ctx.work.accept(
        request.id,
        request.message.payload.prompt as string,
      );
      await ctx.retain();
      try {
        await ctx.reply(request, "review-accepted", {
          request: request.id,
          queued: queue.length + 1,
        });
      } catch (error) {
        try {
          await root.work.finish(request.id, "failed", {
            error: "Task acceptance reply failed",
          });
        } finally {
          await ctx.release();
        }
        throw error;
      }
      queue.push({ ctx, request });
      try {
        if (review.persistent)
          await root.update((s) => {
            s.queued = queue.length;
          });
      } finally {
        running ??= drain().finally(() => {
          running = undefined;
        });
      }
    },
    async stop() {
      stopping = true;
      failed(Error("Native session stopped"));
      await closeSession();
      await voice?.stop();
      await running;
      await review.close();
      for (const { ctx, request } of queue.splice(0)) {
        const error = "Review not completed before actor shutdown";
        try {
          await root.work.finish(request.id, "interrupted", { error });
          await root.send(request.from.address, "review-complete", {
            request: request.id,
            status: "interrupted",
            error,
          });
        } catch {
          // A disconnected requester cannot prevent cleanup of later deliveries.
        } finally {
          await ctx.release();
        }
      }
    },
  });
}

export * from "./codex-policy";
export { realtime, voiceControls } from "./realtime";
