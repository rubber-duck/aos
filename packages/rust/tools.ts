import type { Context, ObjectValue } from "@aos";
import { rustDescription } from "./protocol";

/** Optional model-tool bindings. All semantic behavior lives in the actor. */
export function rustTools() {
  return Object.entries(rustDescription.messages)
    .filter(
      ([name, value]) =>
        value.directions.includes("incoming") && name !== "project.close",
    )
    .map(([name, value]) => ({
      name: `rust_${name.replaceAll("-", "_").replaceAll(".", "_")}`,
      description: value.description,
      inputSchema: value.schema,
    }));
}
export class RustTools {
  constructor(
    readonly ctx: Context,
    readonly address: string,
  ) {}
  static async open(
    ctx: Context,
    factory: string,
    name: string,
    project = ".",
  ): Promise<RustTools> {
    const result = await ctx.call(factory, "project.open", { name, project });
    return new RustTools(ctx, result.address as string);
  }
  async call(tool: string, args: ObjectValue): Promise<ObjectValue> {
    const operation = Object.keys(rustDescription.messages).find(
      (name) =>
        `rust_${name.replaceAll("-", "_").replaceAll(".", "_")}` === tool,
    );
    if (!operation || !rustTools().some((t) => t.name === tool))
      throw new Error("Unknown Rust tool");
    return this.ctx.call(this.address, operation, args);
  }
  async close(): Promise<void> {
    await this.ctx.call(this.address, "project.close");
  }
}
