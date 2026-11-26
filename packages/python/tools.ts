import type { Context, ObjectValue } from "@aos";
import { pythonDescription } from "./protocol";

/** Optional model-tool bindings. All semantic behavior lives in the actor. */
export function pythonTools() {
  return Object.entries(pythonDescription.messages)
    .filter(
      ([name, value]) =>
        value.directions.includes("incoming") && name !== "project.close",
    )
    .map(([name, value]) => ({
      name: `python_${name.replaceAll("-", "_").replaceAll(".", "_")}`,
      description: value.description,
      inputSchema: value.schema,
    }));
}
export class PythonTools {
  constructor(
    readonly ctx: Context,
    readonly address: string,
  ) {}
  static async open(
    ctx: Context,
    factory: string,
    name: string,
    project = ".",
  ): Promise<PythonTools> {
    const result = await ctx.call(factory, "project.open", { name, project });
    return new PythonTools(ctx, result.address as string);
  }
  async call(tool: string, args: ObjectValue): Promise<ObjectValue> {
    const operation = Object.keys(pythonDescription.messages).find(
      (name) =>
        `python_${name.replaceAll("-", "_").replaceAll(".", "_")}` === tool,
    );
    if (!operation || !pythonTools().some((t) => t.name === tool))
      throw new Error("Unknown Python tool");
    return this.ctx.call(this.address, operation, args);
  }
  async close(): Promise<void> {
    await this.ctx.call(this.address, "project.close");
  }
}
