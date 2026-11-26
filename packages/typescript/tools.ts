import type { Context, ObjectValue } from "@aos";
import { typescriptDescription } from "./protocol";

/** Optional model-tool bindings. All semantic behavior lives in the actor. */
export function typescriptTools() {
  return Object.entries(typescriptDescription.messages)
    .filter(
      ([name, value]) =>
        value.directions.includes("incoming") && name !== "project.close",
    )
    .map(([name, value]) => ({
      name: `typescript_${name.replaceAll("-", "_").replaceAll(".", "_")}`,
      description: value.description,
      inputSchema: value.schema,
    }));
}
export class TypeScriptTools {
  constructor(
    readonly ctx: Context,
    readonly address: string,
  ) {}
  static async open(
    ctx: Context,
    factory: string,
    name: string,
    project = ".",
  ): Promise<TypeScriptTools> {
    const result = await ctx.call(factory, "project.open", { name, project });
    return new TypeScriptTools(ctx, result.address as string);
  }
  async call(tool: string, args: ObjectValue): Promise<ObjectValue> {
    const operation = Object.keys(typescriptDescription.messages).find(
      (name) =>
        `typescript_${name.replaceAll("-", "_").replaceAll(".", "_")}` === tool,
    );
    if (!operation || !typescriptTools().some((t) => t.name === tool))
      throw new Error("Unknown TypeScript tool");
    return this.ctx.call(this.address, operation, args);
  }
  async close(): Promise<void> {
    await this.ctx.call(this.address, "project.close");
  }
}
