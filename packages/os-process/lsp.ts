import {
  type Context,
  defineActor,
  type Message,
  message,
  type ObjectValue,
} from "@aos";
import { FramedProcess as Process } from "./index";

let process: Process;
let stopped = false;
let closing = false;
let closed = false;
let failed = false;
let closeOutcome = { forced: false, success: true };
let finishShutdown: ((frame: ObjectValue) => void) | undefined;
let finishExit: ((value: ObjectValue) => void) | undefined;
const shutdownId = "aos-internal-shutdown";
async function closeSession(
  ctx: Context,
): Promise<{ forced: boolean; success: boolean }> {
  if (closed) return closeOutcome;
  closing = true;
  let forced = false;
  let success = false;
  try {
    const shutdown = new Promise<ObjectValue>((resolve) => {
      finishShutdown = resolve;
    });
    const exited = new Promise<ObjectValue>((resolve) => {
      finishExit = resolve;
    });
    await process.write({
      jsonrpc: "2.0",
      id: shutdownId,
      method: "shutdown",
      params: null,
    });
    const response = await Promise.race([
      shutdown,
      ctx.sleep(3000).then(() => {
        throw new Error("shutdown timeout");
      }),
    ]);
    if (response.error) throw new Error("Language server rejected shutdown");
    await process.write({ jsonrpc: "2.0", method: "exit" });
    const status = await Promise.race([
      exited,
      ctx.sleep(1500).then(() => {
        throw new Error("exit timeout");
      }),
    ]);
    success = status.success === true;
  } catch {
    forced = true;
  }
  stopped = true;
  await process.close();
  closed = true;
  closeOutcome = { forced, success: success && !forced };
  for (const request of pending.values()) {
    const source = ctx.forMessage(request);
    const frame = request.message.payload.message as ObjectValue;
    await source.send(ctx.options.owner as string, "lsp.message", {
      message: {
        jsonrpc: "2.0",
        id: frame.id,
        error: { code: -32097, message: "LSP session closed" },
      },
    });
    await source.release();
  }
  pending.clear();
  await ctx.emit("lsp.terminated", "Language server stopped", closeOutcome);
  return closeOutcome;
}
const pending = new Map<string, Message>();
const serverRequests = new Set<string>();
const key = (id: unknown) => JSON.stringify([typeof id, id]);
const utf8Bytes = (text: string) =>
  [...text].reduce((size, c) => {
    const n = c.codePointAt(0) ?? 0;
    return size + (n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4);
  }, 0);
async function failSession(ctx: Context, error: unknown): Promise<void> {
  if (failed) return;
  failed = true;
  stopped = true;
  closeOutcome = { forced: true, success: false };
  try {
    await process.close();
    closed = true;
  } finally {
    // Retire each pending cause even if its owner is gone. Do not let one
    // undeliverable error leave the native process or other requests alive.
    for (const request of pending.values()) {
      const source = ctx.forMessage(request);
      const frame = request.message.payload.message as ObjectValue;
      try {
        await source.send(ctx.options.owner as string, "lsp.message", {
          message: {
            jsonrpc: "2.0",
            id: frame.id,
            error: {
              code: -32097,
              message:
                "Language server session lost; delivery may be uncertain",
            },
          },
        });
      } catch {
        /* The owner may already have disconnected. */
      } finally {
        await source.release();
      }
    }
    pending.clear();
    serverRequests.clear();
    await ctx.update((state) => {
      state.phase = "failed";
      state.pending = 0;
      state.lastError = String(error);
    });
    await ctx.emit("lsp.terminated", "Language server session lost", {
      error: String(error),
    });
  }
}
async function pump(ctx: Context): Promise<void> {
  try {
    while (!stopped) {
      const value = await process.read();
      if (value.exit) {
        finishExit?.(value.exit as ObjectValue);
        if (closing) return;
        throw new Error("Language server exited");
      }
      if (value.closed) {
        if (!closing) throw new Error("Language server stdout closed");
        // EOF may precede process reaping during an orderly shutdown.
        await ctx.sleep(5);
        continue;
      }
      if (!value.frame) {
        await ctx.sleep(5);
        continue;
      }
      const frame = value.frame as ObjectValue;
      if (closing && frame.id === shutdownId && !frame.method) {
        finishShutdown?.(frame);
        continue;
      }
      let source = ctx;
      if (frame.id !== undefined && frame.id !== null) {
        const id = key(frame.id);
        if (frame.method) {
          if (serverRequests.has(id))
            throw new Error("Duplicate server request ID");
          serverRequests.add(id);
        } else {
          const request = pending.get(id);
          if (!request) throw new Error("Unmatched server response");
          source = ctx.forMessage(request);
        }
      }
      const text = JSON.stringify(frame);
      await source.send(
        ctx.options.owner as string,
        "lsp.message",
        text.length > 6144
          ? { stream: await source.publishText(text), bytes: utf8Bytes(text) }
          : { message: frame },
      );
      await source.update((state) => {
        state.received = (state.received as number) + 1;
        state.pending =
          pending.size -
          (frame.id !== undefined && !frame.method && pending.has(key(frame.id))
            ? 1
            : 0);
      });
      await source.emit("lsp.received", "Language server frame received", {
        method: frame.method ?? null,
        id: frame.id ?? null,
      });
      if (
        frame.id !== undefined &&
        !frame.method &&
        pending.delete(key(frame.id))
      )
        await source.release();
    }
  } catch (error) {
    if (!stopped) await failSession(ctx, error);
  }
}
export default defineActor({
  description: {
    actorType: "lsp-session",
    description:
      "Bidirectional LSP JSON-RPC forwarding; TypeScript owns framing and native process actor owns process lifetime",
    messages: {
      "lsp.send": message(["incoming"], "Send a complete JSON-RPC object"),
      "lsp.accepted": message(
        ["outgoing"],
        "Frame written; operation completion arrives later",
      ),
      "lsp.message": message(["outgoing"], "Unmodified server JSON-RPC frame"),
      "project.close": message(["incoming"], "Close the native process"),
      "project.closed": message(["outgoing"], "Process close requested"),
    },
  },
  initialState: {
    phase: "starting",
    sent: 0,
    received: 0,
    pending: 0,
    rootUri: "",
    lastError: null,
  } as ObjectValue,
  async start(ctx) {
    process = await Process.open(
      ctx,
      ctx.options.processService as string,
      ctx.options.profile as string,
      [],
      ctx.options.project as string,
      "lsp",
    );
    const state = (await ctx.call(process.address, "get-state"))
      .state as ObjectValue;
    await ctx.update((value) => {
      value.phase = "running";
      value.pending = 0;
      value.rootUri = state.rootUri;
    });
    pump(ctx);
  },
  async receive(request, ctx) {
    if (
      request.from.id !== ctx.options.ownerId ||
      request.from.address !== ctx.options.owner
    )
      throw new Error("LSP conversation belongs to its opener");
    if (request.message.type === "project.close") {
      const outcome = await closeSession(ctx);
      await ctx.update((state) => {
        state.phase = "closed";
        state.pending = 0;
      });
      await ctx.reply(request, "project.closed", outcome);
      await ctx.stop();
      return;
    }
    if (stopped || closing || failed)
      throw new Error("LSP session is no longer accepting frames");
    const frame = request.message.payload.stream
      ? (JSON.parse(
          (
            await ctx.consumeUpload(
              (request.message.payload.stream as ObjectValue).name as string,
            )
          ).text as string,
        ) as ObjectValue)
      : (request.message.payload.message as ObjectValue);
    if (!frame || Array.isArray(frame) || frame.jsonrpc !== "2.0")
      throw new Error("Expected a JSON-RPC 2.0 object");
    if (frame.method && frame.id === shutdownId)
      throw new Error("Request ID is reserved for lifecycle shutdown");
    if (frame.id !== undefined && frame.id !== null) {
      const id = key(frame.id);
      if (frame.method) {
        if (pending.has(id) || pending.size >= 128)
          throw new Error("Duplicate request ID or pending limit");
        await ctx.retain();
        pending.set(id, {
          ...request,
          message: { ...request.message, payload: { message: frame } },
        });
      } else {
        if (!serverRequests.has(id))
          throw new Error("Unmatched client response");
      }
    }
    try {
      await process.write(frame);
    } catch (error) {
      // A failed write may have partially reached the server. End the session;
      // do not continue with ambiguous request ownership or pretend to retry.
      await failSession(ctx, error);
      throw error;
    }
    if (!frame.method && frame.id !== undefined)
      serverRequests.delete(key(frame.id));
    await ctx.update((state) => {
      state.sent = (state.sent as number) + 1;
      state.pending = pending.size;
    });
    await ctx.emit("lsp.sent", "Client frame written", {
      method: frame.method ?? null,
      id: frame.id ?? null,
    });
    await ctx.reply(request, "lsp.accepted", { queued: true });
  },
  async stop(ctx) {
    if (process && !closed) await closeSession(ctx);
  },
});
