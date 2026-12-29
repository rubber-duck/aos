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
  /** Search for whole files, following every page. Names what could not be read. */
  async files(
    type: "glob" | "grep",
    payload: ObjectValue,
  ): Promise<{ files: string[]; skipped: Map<string, string> }> {
    const files: string[] = [];
    const skipped = new Map<string, string>();
    let after: string | null = null;
    do {
      const page: ObjectValue = await this.call(type, {
        ...payload,
        limit: 500,
        ...(after === null ? {} : { after }),
      });
      for (const file of String(page.text ?? "").split("\n"))
        if (file) files.push(file);
      for (const item of (page.skipped ?? []) as ObjectValue[])
        skipped.set(String(item.entry), String(item.error));
      after = (page.next ?? null) as string | null;
      if (page.truncated && after === null)
        throw new Error("This filesystem host cannot continue a long search");
    } while (after !== null);
    return { files, skipped };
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
