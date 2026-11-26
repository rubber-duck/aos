import type { Context, Json, ObjectValue } from "@aos";
export type Stream = { name: string };
export class Process {
  private closing?: Promise<void>;
  constructor(
    readonly ctx: Context,
    readonly address: string,
    readonly stdin: Stream,
    readonly stdout: Stream,
    readonly stderr: Stream,
  ) {}
  static async open(
    ctx: Context,
    service: string,
    profile: string,
    args: string[] = [],
    directory?: string,
    timeoutMs?: number,
  ): Promise<Process> {
    const options: ObjectValue = { profile, args };
    if (directory !== undefined) options.directory = directory;
    if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
    const result = await ctx.call(service, "process.open", options);
    return new Process(
      ctx,
      result.address as string,
      result.stdin as Stream,
      result.stdout as Stream,
      result.stderr as Stream,
    );
  }
  async write(bytes: number[]): Promise<void> {
    for (let i = 0; i < bytes.length; i += 32768)
      await this.ctx.writeBytes(this.stdin.name, bytes.slice(i, i + 32768));
  }
  async closeInput(): Promise<void> {
    await this.ctx.closeStream(this.stdin.name);
  }
  async read(output: "stdout" | "stderr" = "stdout"): Promise<ObjectValue> {
    return this.ctx.readBytes(this[output].name);
  }
  async status(): Promise<ObjectValue> {
    return this.ctx.call(this.address, "process.status");
  }
  async wait(): Promise<ObjectValue> {
    let result: ObjectValue;
    do {
      result = await this.ctx.call(this.address, "process.wait");
    } while (result.running);
    return result;
  }
  async terminate(): Promise<ObjectValue> {
    return this.ctx.call(this.address, "process.terminate");
  }
  async close(): Promise<void> {
    this.closing ??= this.ctx
      .call(this.address, "process.close")
      .then(() => {});
    await this.closing;
  }
}
// Plain JS UTF-8 helpers; neither Node nor engine-specific globals are required.
export function encodeText(text: string): number[] {
  const encoded = encodeURIComponent(text);
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === "%") {
      bytes.push(Number.parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(encoded.charCodeAt(i));
    }
  }
  return bytes;
}
export function decodeText(bytes: number[]): string {
  return decodeURIComponent(
    bytes.map((b) => `%${b.toString(16).padStart(2, "0")}`).join(""),
  );
}
/** JSONL and Content-Length live above raw process streams. Stderr is drained
 * independently and retained as a bounded byte tail for diagnostics. */
export class FramedProcess {
  private buffer: number[] = [];
  private ended = false;
  private stopped = false;
  stderr: number[] = [];
  stderrError: string | null = null;
  private writes: Promise<void> = Promise.resolve();
  constructor(
    readonly raw: Process,
    readonly framing: "jsonl" | "lsp",
  ) {
    void this.drainErrors();
  }
  get ctx(): Context {
    return this.raw.ctx;
  }
  get address(): string {
    return this.raw.address;
  }
  static async open(
    ctx: Context,
    service: string,
    profile: string,
    args: string[] = [],
    directory?: string,
    framing: "jsonl" | "lsp" = "jsonl",
  ): Promise<FramedProcess> {
    return new FramedProcess(
      await Process.open(ctx, service, profile, args, directory),
      framing,
    );
  }
  private async drainErrors(): Promise<void> {
    try {
      while (!this.stopped) {
        const value = await this.raw.read("stderr");
        if (value.bytes)
          this.stderr = this.stderr
            .concat(value.bytes as number[])
            .slice(-65536);
        if (value.eof) break;
      }
    } catch (error) {
      if (!this.stopped) this.stderrError = String(error);
    }
  }
  async write(frame: Json): Promise<void> {
    const bytes = encodeText(JSON.stringify(frame));
    if (bytes.length > 2097152) throw new Error("process frame exceeds 2 MiB");
    const data =
      this.framing === "lsp"
        ? encodeText(`Content-Length: ${bytes.length}\r\n\r\n`).concat(bytes)
        : bytes.concat(10);
    const write = this.writes.then(() => this.raw.write(data));
    this.writes = write;
    await write;
  }
  private extract(): ObjectValue | undefined {
    let start = 0,
      end = -1;
    if (this.framing === "jsonl") {
      end = this.buffer.indexOf(10);
    } else {
      for (let i = 0; i < this.buffer.length - 3; i++)
        if (
          this.buffer[i] === 13 &&
          this.buffer[i + 1] === 10 &&
          this.buffer[i + 2] === 13 &&
          this.buffer[i + 3] === 10
        ) {
          start = i + 4;
          break;
        }
      if (!start) {
        if (this.buffer.length > 8192)
          throw new Error("LSP header exceeds limit");
        return;
      }
      if (start > 8192) throw new Error("LSP header exceeds limit");
      const matches = [
        ...decodeText(this.buffer.slice(0, start)).matchAll(
          /^Content-Length: *([0-9]+)\r?$/gim,
        ),
      ];
      if (matches.length !== 1)
        throw new Error("one LSP Content-Length required");
      const length = Number(matches[0][1]);
      if (length > 2097152) throw new Error("process frame exceeds 2 MiB");
      if (this.buffer.length < start + length) return;
      end = start + length;
    }
    if (end < 0) return;
    if (end - start > 2097152) throw new Error("process frame exceeds 2 MiB");
    const bytes = this.buffer.slice(start, end);
    this.buffer = this.buffer.slice(end + (this.framing === "jsonl" ? 1 : 0));
    return { frame: JSON.parse(decodeText(bytes)) };
  }
  async read(): Promise<ObjectValue> {
    const ready = this.extract();
    if (ready) return ready;
    if (this.ended) {
      if (this.buffer.length) throw new Error("truncated process frame");
      const status = await this.raw.status();
      return status.exit ? { exit: status.exit } : { closed: true };
    }
    const value = await this.raw.read();
    if (value.bytes) {
      this.buffer = this.buffer.concat(value.bytes as number[]);
      const ready = this.extract();
      if (ready) return ready;
      if (this.buffer.length > 2097152 + 8192)
        throw new Error("process frame exceeds 2 MiB");
    }
    if (value.eof) {
      this.ended = true;
      return this.read();
    }
    return { pending: true };
  }
  async close(): Promise<void> {
    this.stopped = true;
    await this.raw.close();
  }
}
export class JsonRpc {
  private next = 0;
  private pending = new Map<
    string | number,
    {
      resolve(value: ObjectValue): void;
      reject(error: Error): void;
      deadline: number;
      method: string;
    }
  >();
  private stopped = false;
  receive: (frame: ObjectValue) => Promise<void> = async () => {};
  failure: (error: Error) => void = () => {};
  constructor(
    readonly process: FramedProcess,
    readonly options: { version?: "2.0"; timeoutMs?: number } = {},
  ) {}
  async request(method: string, params: Json = {}): Promise<ObjectValue> {
    if (this.stopped) throw new Error("RPC session closed");
    if (this.pending.size >= 128) throw new Error("RPC pending request limit");
    const id = ++this.next;
    const result = new Promise<ObjectValue>((resolve, reject) =>
      this.pending.set(id, {
        resolve,
        reject,
        deadline: Date.now() + (this.options.timeoutMs ?? 20000),
        method,
      }),
    );
    try {
      await this.process.write({
        ...(this.options.version ? { jsonrpc: this.options.version } : {}),
        id,
        method,
        params,
      });
    } catch (error) {
      this.pending.get(id)?.reject(error as Error);
      this.pending.delete(id);
    }
    return result;
  }
  async pump(): Promise<void> {
    try {
      while (!this.stopped) {
        // process.read polls with a bounded wait. Sweep only live requests here;
        // completed requests leave no host timers or outstanding bridge calls.
        for (const [id, waiter] of this.pending) {
          if (Date.now() >= waiter.deadline) {
            this.pending.delete(id);
            waiter.reject(new Error(`RPC timeout: ${waiter.method}`));
          }
        }
        const value = await this.process.read();
        if (value.exit)
          throw new Error(`Process exited: ${JSON.stringify(value.exit)}`);
        if (value.closed) throw new Error("Process stdout closed");
        if (!value.frame) {
          await this.process.ctx.sleep(5);
          continue;
        }
        const frame = value.frame as ObjectValue;
        const waiter = this.pending.get(frame.id as string | number);
        if (waiter && !frame.method) {
          this.pending.delete(frame.id as string | number);
          if (frame.error)
            waiter.reject(new Error(JSON.stringify(frame.error)));
          else waiter.resolve(frame.result as ObjectValue);
        } else {
          // A server request may call back into RPC. Do not block the pipe reader.
          this.receive(frame).catch((error) => this.fail(error));
        }
      }
    } catch (error) {
      if (!this.stopped) this.fail(error as Error);
    }
  }
  private fail(error: Error): void {
    this.stopped = true;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    this.failure(error);
  }
  async close(): Promise<void> {
    this.stopped = true;
    for (const waiter of this.pending.values())
      waiter.reject(new Error("RPC session closed"));
    this.pending.clear();
    await this.process.close();
  }
}
