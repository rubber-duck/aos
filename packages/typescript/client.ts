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
      (ctx.options.profile as string) || "typescript-language-server",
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
    return section === "formattingOptions"
      ? { tabSize: 2, insertSpaces: true }
      : {};
  }
  initializationOptions(): ObjectValue {
    return {
      hostInfo: "aos",
      disableAutomaticTypingAcquisition: true,
      preferences: {
        includeInlayParameterNameHints: "all",
        excludeLibrarySymbolsInNavTo: true,
      },
      tsserver: { useSyntaxServer: "never" },
    };
  }
  async diagnostics(doc: Document): Promise<ObjectValue[]> {
    const items: ObjectValue[] = [];
    for (const method of [
      "syntacticDiagnosticsSync",
      "semanticDiagnosticsSync",
    ]) {
      const report = object(
        await this.request("workspace/executeCommand", {
          command: "typescript.tsserverRequest",
          arguments: [
            method,
            { file: doc.uri, includeLinePosition: true },
            { executionTarget: 0, expectsResult: true, isAsync: false },
          ],
        }),
      );
      if (
        report.type !== "response" ||
        report.success !== true ||
        !Array.isArray(report.body)
      )
        throw new Error("Incomplete TypeScript diagnostic response");
      for (const d of array(report.body)) {
        const start = object(d.startLocation ?? d.start),
          end = object(d.endLocation ?? d.end);
        if (!start.line || !end.line)
          throw new Error("Unsupported TypeScript diagnostic coordinates");
        items.push({
          range: {
            start: {
              line: Number(start.line) - 1,
              character: Number(start.offset) - 1,
            },
            end: {
              line: Number(end.line) - 1,
              character: Number(end.offset) - 1,
            },
          },
          severity:
            d.category === "error" ? 1 : d.category === "warning" ? 2 : 3,
          code: d.code ?? null,
          message: d.message ?? d.text ?? "",
          source: "typescript",
        });
      }
    }
    return items;
  }

  async workspaceSymbols(
    doc: Document,
    query: string,
    currentFileOnly = false,
  ): Promise<ObjectValue[]> {
    // LSP workspace/symbol in this server does not forward a result bound.
    // Its supported tsserver bridge does; cap before serialization/transport.
    const report = object(
      await this.request("workspace/executeCommand", {
        command: "typescript.tsserverRequest",
        arguments: [
          "navto",
          {
            file: doc.uri,
            searchValue: query,
            maxResultCount: 200,
            currentFileOnly,
          },
          { executionTarget: 0, expectsResult: true, isAsync: false },
        ],
      }),
    );
    if (report.success !== true || !Array.isArray(report.body))
      throw new Error("Incomplete TypeScript symbol response");
    const kinds: Record<string, number> = {
      class: 5,
      interface: 11,
      function: 12,
      method: 6,
      property: 7,
      enum: 10,
      "enum member": 22,
      module: 2,
      const: 14,
      var: 13,
      let: 13,
      type: 26,
      alias: 13,
    };
    return array(report.body).map((item) => {
      const start = object(item.start),
        end = object(item.end);
      return {
        name: item.name,
        kind: kinds[String(item.kind)] ?? 13,
        uri: `file://${String(item.file).split("/").map(encodeURIComponent).join("/")}`,
        range: {
          start: {
            line: Number(start.line) - 1,
            character: Number(start.offset) - 1,
          },
          end: {
            line: Number(end.line) - 1,
            character: Number(end.offset) - 1,
          },
        },
      };
    });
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
