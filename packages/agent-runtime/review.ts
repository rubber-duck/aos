import {
  type Context,
  type Json,
  type ObjectValue,
  workInstructions,
  workProgressTool,
} from "@aos";
import {
  actorTools,
  FileTools,
  filesystemTools,
  imageData,
  LanguageTools,
  ProcessTools,
  processTools,
  selectTools,
  utf8Length,
} from "@aos/agent-tools";
import { ReplyInbox, inboxTools } from "./inbox";

export type Provider = "agy" | "muse" | "codex" | "claude";
const metrics = () => ({
  toolCalls: 0,
  toolErrors: 0,
  operationErrors: 0,
  nativeHelperCalls: 0,
  toolMs: 0,
  resultBytes: 0,
  byTool: {} as Record<string, number>,
});

export class Review {
  readonly inbox = new ReplyInbox();
  readonly persistent: boolean;
  menu: ObjectValue[] = [];
  config: ObjectValue = {};
  result: ObjectValue = {};
  private languages: LanguageTools[] = [];
  private processes?: ProcessTools;
  private fileNames = new Set<string>();
  private binding?: string;
  private readOnly = true;
  private capture = false;
  private trace: ObjectValue[] = [];
  private bytes = 0;
  private dropped = 0;
  private metrics = metrics();
  constructor(readonly provider: Provider) {
    this.persistent = provider === "codex" || provider === "claude";
  }
  async open(ctx: Context) {
    this.binding = ctx.options.filesystem as string | undefined;
    this.readOnly = ctx.options.readOnly !== false;
    this.capture = ctx.options.captureTrace === true;
    const files = this.binding
      ? filesystemTools(this.binding, { readOnly: this.readOnly })
      : [];
    this.fileNames = new Set(files.map((t) => t.name));
    this.menu = [...inboxTools(this.provider !== "agy"), ...files];
    if (!this.persistent) return;
    this.processes = new ProcessTools(
      ctx,
      ctx.options.processService as string,
    );
    this.menu.push(
      ...actorTools.filter((t) => t.name === "aos_view_image"),
      ...processTools,
    );
    for (const spec of (ctx.options.languages ?? []) as ObjectValue[]) {
      const language = await LanguageTools.open(
        ctx,
        spec.language as string,
        spec.factory as string,
        (spec.project ?? ".") as string,
        this.readOnly,
      );
      this.languages.push(language);
      this.menu.push(...language.definitions);
    }
    this.menu = [
      ...selectTools(this.menu, ctx.options.toolProfile),
      workProgressTool,
    ];
    const model =
      ctx.options.model ??
      (this.provider === "codex" ? "gpt-6.1-sol" : "claude-opus-5-5");
    const instructions = `You are a software engineering agent running in AOS. Use the available AOS tools and actors to complete the user's task. File tool paths are relative to the project root. Read and follow the project's contributor instructions. ${this.readOnly ? "Do not modify the project's source files." : "You may edit the project's files to carry out the task."} Verify your work and report results accurately. Stop processes you start once they are no longer needed. ${workInstructions} Actor replies arrive in the conversation as sender/message envelopes. You may stop generating while waiting for dispatched work.`;
    this.config = {
      model,
      effort: "high",
      tools: this.menu,
      readOnly: this.readOnly,
      captureTrace: this.capture,
      toolProfile: ctx.options.toolProfile ?? "full",
      instructions,
      transport: this.provider === "codex" ? "app-server" : "stream-json",
    };
  }
  begin(ctx: Context, prompt: string) {
    this.inbox.begin(ctx);
    this.trace = [];
    this.bytes = 0;
    this.dropped = 0;
    this.metrics = metrics();
    this.result = { status: "running" };
    this.record({ kind: "prompt", text: prompt });
  }
  record(value: ObjectValue) {
    if (value.kind === "native_helper" && value.method === "item/started")
      this.metrics.nativeHelperCalls++;
    if (!this.capture) return;
    const entry = { at: Date.now(), ...value },
      size = utf8Length(JSON.stringify(entry));
    if (this.dropped || this.bytes + size > 16 * 1024 * 1024) {
      this.dropped++;
      return;
    }
    this.bytes += size;
    this.trace.push(entry);
  }
  page(offset: number) {
    const end = Math.min(offset + 8, this.trace.length);
    return {
      ...this.result,
      config: offset === 0 ? this.config : null,
      trace: this.trace.slice(offset, end),
      nextOffset: end < this.trace.length ? end : null,
      traceBytes: this.bytes,
      traceDropped: this.dropped,
      toolCalls: this.metrics.toolCalls,
      toolMetrics: this.metrics,
    };
  }
  async call(
    ctx: Context,
    workId: string,
    name: string,
    args: ObjectValue,
    callId: Json,
  ): Promise<ObjectValue> {
    const started = Date.now();
    this.record({ kind: "tool_request", tool: name, callId, arguments: args });
    let result: Json,
      image: ObjectValue | undefined,
      success = true;
    const track = this.persistent && name !== "aos_update_work";
    try {
      if (track) await ctx.work.operation(workId, name, callId, "running");
      await ctx.emit(this.provider + ".tool-request", "Requested " + name, {
        tool: name,
        callId,
      });
      const lang = this.languages.find((l) => l.operations.has(name));
      if (name === "aos_update_work") {
        await ctx.work.progress(workId, args);
        result = { updated: true, workId };
      } else if (name === "aos_view_image") {
        const { bytes } = await ctx.readBinary(args.name as string);
        const data = imageData(bytes as number[]);
        image = {
          type: "image",
          mimeType: data.mediaType,
          data: data.imageUrl.split(",")[1],
        };
        result = {
          name: args.name,
          bytes: (bytes as number[]).length,
          mediaType: data.mediaType,
        };
      } else if (lang) result = await lang.call(name, args);
      else if (this.binding && this.fileNames.has(name))
        result = await new FileTools(ctx, this.binding, this.readOnly).call(
          name,
          args,
        );
      else if (this.processes && processTools.some((t) => t.name === name))
        result = await this.processes.call(name, args);
      else result = await this.inbox.call(ctx, name, args);
      if (!this.persistent && utf8Length(JSON.stringify(result)) > 1024 * 1024)
        throw Error("Tool result exceeds 1 MiB");
    } catch (error) {
      success = false;
      result = { error: String(error) };
    }
    const bad =
      !success ||
      (result as ObjectValue)?.status === "error" ||
      (result as ObjectValue)?.type === "error" ||
      (result as ObjectValue)?.isError === true;
    if (track)
      await ctx.work.operation(
        workId,
        name,
        callId,
        bad ? "failed" : "succeeded",
        bad ? JSON.stringify(result).slice(0, 256) : undefined,
      );
    const text = JSON.stringify(result),
      resultBytes =
        utf8Length(text) + (image ? utf8Length(image.data as string) : 0),
      elapsedMs = Date.now() - started;
    this.metrics.toolCalls++;
    this.metrics.toolErrors += success ? 0 : 1;
    this.metrics.operationErrors += bad ? 1 : 0;
    this.metrics.toolMs += elapsedMs;
    this.metrics.resultBytes += resultBytes;
    this.metrics.byTool[name] = (this.metrics.byTool[name] ?? 0) + 1;
    this.record({
      kind: "tool_result",
      tool: name,
      callId,
      success,
      elapsedMs,
      result,
      resultBytes,
      ...(image ? { imageBytes: (result as ObjectValue).bytes } : {}),
    });
    if (this.persistent) {
      await ctx.update((s) => {
        s.tools = Number(s.tools ?? 0) + 1;
        if (name === "aos_read_stream" && success)
          s.bytesRead =
            Number(s.bytesRead ?? 0) +
            Number((result as ObjectValue).bytes ?? 0);
      });
      await ctx.emit(
        this.provider + ".tool-result",
        name + (success ? " completed" : " failed"),
        { tool: name, callId, workId, success },
      );
    }
    return {
      isError: !success,
      content: [{ type: "text", text }, ...(image ? [image] : [])],
    };
  }
  async close() {
    await this.processes?.close();
    for (const language of this.languages) await language.close();
  }
}
