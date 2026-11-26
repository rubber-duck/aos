import type { Context, ObjectValue } from "@aos";
export class Filesystem {
  constructor(
    readonly ctx: Context,
    readonly address: string,
  ) {}
  async temporary(): Promise<Filesystem> {
    const result = await this.ctx.call(this.address, "tmp");
    return new Filesystem(this.ctx, result.address as string);
  }
  async closeTemporary(): Promise<void> {
    await this.ctx.call(this.address, "tmp.close");
  }
  async call(type: string, payload: ObjectValue): Promise<ObjectValue> {
    const result = await this.ctx.call(this.address, type, payload);
    if (result.stream) {
      const content = await this.ctx.readText(
        (result.stream as ObjectValue).name as string,
      );
      delete result.stream;
      result.text = content.text;
    }
    return result;
  }
  async write(
    type: "write" | "edit-lines",
    payload: ObjectValue,
    text: string,
  ): Promise<ObjectValue> {
    const host = `/${this.address.split("/")[1]}`;
    return this.call(type, {
      ...payload,
      stream: await this.ctx.uploadText(host, text),
    });
  }
}
