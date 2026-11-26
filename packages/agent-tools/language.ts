import type { Context, ObjectValue } from "@aos";

/** Bind a language project owned by this actor, using its advertised schemas. */
export class LanguageTools {
  readonly operations = new Map<string, string>();
  readonly definitions: ObjectValue[] = [];
  private constructor(
    readonly ctx: Context,
    readonly address: string,
  ) {}

  static async open(
    ctx: Context,
    language: string,
    factory: string,
    project: string,
    readOnly: boolean,
  ): Promise<LanguageTools> {
    if (!["rust", "python", "typescript"].includes(language))
      throw new Error("Unsupported language binding");
    const opened = await ctx.call(factory, "project.open", {
      name: `codex-${ctx.address.split("/").at(-1)}`,
      project,
    });
    const binding = new LanguageTools(
      ctx,
      opened.version === 2 ? factory : (opened.address as string),
    );
    const description = (await ctx.describe(binding.address))
      .description as ObjectValue;
    const readOperations = new Set([
      "list-modules",
      "read-module",
      "emit-module",
      "project-files",
      "project-info",
      "restart-project",
      "outline",
      "find-symbol",
      "inspect-symbol",
      "find-definition",
      "find-references",
      "find-implementations",
      "find-calls",
      "expand-macro",
      "diagnostics",
      "sync",
    ]);
    const editOperations = new Set([
      "edit-declaration",
      "ensure-import",
      "preview-edit",
      "create-module",
      "insert-declaration",
      "rename",
      "code-actions",
      "select-node",
      "replace-function",
      "replace-expression",
      "apply-edit",
    ]);
    for (const [operation, value] of Object.entries(
      description.messages as ObjectValue,
    )) {
      const spec = value as ObjectValue;
      if (
        !(spec.directions as string[]).includes("incoming") ||
        (!readOperations.has(operation) &&
          (readOnly || !editOperations.has(operation)))
      )
        continue;
      const name = `${language}_${operation.replaceAll("-", "_")}`;
      binding.operations.set(name, operation);
      binding.definitions.push({
        type: "function",
        name,
        description:
          operation === "diagnostics" &&
          description.actorType !== "typescript-module-editor"
            ? `${spec.description} After editing several files, sync(files) once then call diagnostics without file to check all synchronized files together. Recheck only after further changes.`
            : spec.description,
        inputSchema: spec.schema,
      });
    }
    return binding;
  }

  async call(name: string, args: ObjectValue): Promise<ObjectValue> {
    const operation = this.operations.get(name);
    if (!operation) throw new Error("Unknown language tool");
    const result = await this.ctx.call(this.address, operation, args);
    // Unwrap transport envelopes, while preserving intentional edit-proposal
    // stream references alongside their edit/validation metadata.
    if (
      result.stream &&
      Object.keys(result).every((key) =>
        ["status", "analysis", "stream"].includes(key),
      )
    ) {
      const data = await this.ctx.readText(
        (result.stream as ObjectValue).name as string,
      );
      return JSON.parse(String(data.text)) as ObjectValue;
    }
    return result;
  }

  async close(): Promise<void> {
    await this.ctx.call(this.address, "project.close");
  }
}
