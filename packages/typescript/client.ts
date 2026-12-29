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
      "lsp-stream",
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
  /** The path tsserver uses for a project file. */
  native(file: string): string {
    return decodeURIComponent(this.rootUri.slice("file://".length)) + file;
  }
  async tsserver(command: string, args: ObjectValue): Promise<ObjectValue> {
    const report = object(
      await this.request("workspace/executeCommand", {
        command: "typescript.tsserverRequest",
        arguments: [
          command,
          args,
          { executionTarget: 0, expectsResult: true, isAsync: false },
        ],
      }),
    );
    if (report.success !== true)
      throw new Error(`Incomplete TypeScript ${command} response`);
    return object(report.body);
  }
  /** The project tsserver uses for a document, or that of a configuration file. */
  async project(
    doc: Document,
    config?: string,
  ): Promise<{ configured: boolean; files: Set<string> }> {
    const info = await this.tsserver("projectInfo", {
      file: doc.uri,
      needFileNameList: true,
      ...(config ? { projectFileName: this.native(config) } : {}),
    });
    return {
      configured: /[jt]sconfig\.json$/.test(String(info.configFileName)),
      files: new Set((info.fileNames ?? []) as string[]),
    };
  }
  private readonly projects = new Set<string>();
  /** Load files, or the projects of configuration files, until closeProjects. */
  async openProject(name: string, files: string[]): Promise<void> {
    const projectFileName = this.native(`.aos-${name}`);
    this.projects.add(projectFileName);
    await this.tsserver("openExternalProject", {
      projectFileName,
      rootFiles: files.map((file) => ({ fileName: this.native(file) })),
      // As the language server sets for files without a configuration.
      options: {
        module: "preserve",
        moduleResolution: "bundler",
        target: "es2022",
        jsx: "react-jsx",
        allowJs: true,
        allowImportingTsExtensions: true,
        allowNonTsExtensions: true,
        allowSyntheticDefaultImports: true,
        resolveJsonModule: true,
        noEmit: true,
        disableSizeLimit: true,
      },
      typeAcquisition: { enable: false },
    });
  }
  async closeProjects(): Promise<void> {
    const projects = [...this.projects];
    this.projects.clear();
    await Promise.all(
      projects.map((projectFileName) =>
        this.tsserver("closeExternalProject", { projectFileName }),
      ),
    );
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
      const { exit } = await this.process.raw.wait(1500);
      forced = object(exit).success !== true;
    } catch {
      forced = true;
    }
    await this.rpc.close();
    return { forced };
  }
}
