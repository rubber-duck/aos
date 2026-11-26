import type { Context, Json, ObjectValue } from "@aos";
import type { Document } from "./documents";
import { FramedProcess, JsonRpc } from "@aos/process";
export const object = (value: Json | undefined): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
export const array = (value: Json | undefined): ObjectValue[] =>
  Array.isArray(value) ? value.map(object) : [];
export class LspClient {
  readonly rpc: JsonRpc;
  capabilities: ObjectValue = {};
  constructor(
    readonly process: FramedProcess,
    readonly rootUri: string,
  ) {
    this.rpc = new JsonRpc(process, { version: "2.0", timeoutMs: 8000 });
  }
  static async open(ctx: Context): Promise<LspClient> {
    const process = await FramedProcess.open(
      ctx,
      ctx.options.processService as string,
      (ctx.options.profile as string) || "pyright",
      [],
      (ctx.options.project as string) || ".",
      "lsp",
    );
    const state = object((await ctx.call(process.address, "get-state")).state);
    return new LspClient(
      process,
      `${String(state.rootUri).replace(/\/$/, "")}/`,
    );
  }

  configuration(section: string): ObjectValue {
    const analysis = {
      diagnosticMode: "openFilesOnly",
      typeCheckingMode: "basic",
      autoSearchPaths: true,
      useLibraryCodeForTypes: true,
    };
    if (section === "python.analysis") return analysis;
    if (section === "python") return { analysis };
    if (section === "") return { python: { analysis } };
    return {};
  }
  initializationOptions(): ObjectValue {
    return {};
  }
  async diagnostics(doc: Document): Promise<ObjectValue[]> {
    const report = object(
      await this.request("textDocument/diagnostic", {
        textDocument: { uri: doc.uri },
      }),
    );
    if (report.kind !== "full")
      throw new Error("Incomplete Pyright diagnostic report");
    return array(report.items);
  }

  async notify(method: string, params: Json = {}): Promise<void> {
    await this.process.write({ jsonrpc: "2.0", method, params });
  }
  async request(method: string, params: Json = {}): Promise<Json> {
    return this.rpc.request(method, params);
  }
  async answer(
    frame: ObjectValue,
    result: Json,
    error?: ObjectValue,
  ): Promise<void> {
    await this.process.write({
      jsonrpc: "2.0",
      id: frame.id,
      ...(error ? { error } : { result }),
    });
  }
  async close(): Promise<{ forced: boolean }> {
    let forced = false;
    try {
      await this.request("shutdown", null);
      await this.notify("exit");
      const deadline = Date.now() + 1500;
      for (;;) {
        const status = await this.process.ctx.call(
          this.process.address,
          "process.wait",
        );
        if (status.exit) {
          forced = object(status.exit).success !== true;
          break;
        }
        if (Date.now() > deadline) {
          forced = true;
          break;
        }
      }
    } catch {
      forced = true;
    }
    await this.rpc.close();
    return { forced };
  }
}
