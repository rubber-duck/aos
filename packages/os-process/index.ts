import type { Context, Json, ObjectValue } from "@aos";
declare function setTimeout(callback: () => void, delay: number): number;
declare function clearTimeout(timer: number): void;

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
  async read(
    output: "stdout" | "stderr" = "stdout",
    options: { wait?: boolean } = {},
  ): Promise<ObjectValue> {
    return this.ctx.readBytes(this[output].name, options);
  }
  async status(): Promise<ObjectValue> {
    return this.ctx.call(this.address, "process.status");
  }
  /** One cancellable wait. Leave room for delivery of the terminal reply. */
  async wait(timeoutMs = 86400000): Promise<ObjectValue> {
    return this.ctx.call(
      this.address,
      "process.wait",
      { timeoutMs },
      { timeoutMs: timeoutMs + 10000 },
    );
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
  private active?: { lastRead: number };
  get incomingFrame(): Readonly<{ lastRead: number }> | undefined {
    return this.active;
  }
  stderr: number[] = [];
  stderrError: string | null = null;
  private writes: Promise<void> = Promise.resolve();
  constructor(
    readonly raw: Process,
    readonly framing: "jsonl" | "lsp" | "lsp-stream",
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
    framing: "jsonl" | "lsp" | "lsp-stream" = "jsonl",
  ): Promise<FramedProcess> {
    return new FramedProcess(
      await Process.open(ctx, service, profile, args, directory),
      framing,
    );
  }
  private async drainErrors(): Promise<void> {
    try {
      while (!this.stopped) {
        const value = await this.raw.read("stderr", { wait: true });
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
  /** Several frames go to the process together, which saves a call for each. */
  async write(...frames: Json[]): Promise<void> {
    const data = frames.flatMap((frame) => {
      const bytes = encodeText(JSON.stringify(frame));
      if (bytes.length > 2097152)
        throw new Error("process frame exceeds 2 MiB");
      return this.framing !== "jsonl"
        ? encodeText(`Content-Length: ${bytes.length}\r\n\r\n`).concat(bytes)
        : bytes.concat(10);
    });
    const write = this.writes.then(() => this.raw.write(data));
    this.writes = write;
    await write;
  }
  private async more(): Promise<void> {
    if (this.ended) throw new Error("truncated process frame");
    const value = await this.raw.read("stdout", { wait: true });
    if (value.bytes) this.buffer = this.buffer.concat(value.bytes as number[]);
    if (value.eof) this.ended = true;
  }
  // Each pipe read is bounded and may end inside a UTF-8 scalar or contain
  // the next frame. Never reserve memory based on the peer's declared size.
  private async body(
    remaining: number,
    progress: { lastRead: number },
  ): Promise<ObjectValue> {
    const parts: string[] = [];
    while (remaining > 0) {
      if (!this.buffer.length) await this.more();
      let end = Math.min(remaining, this.buffer.length);
      if (end < remaining && end) {
        let start = end - 1;
        while (start > 0 && (this.buffer[start] & 0xc0) === 0x80) start--;
        const lead = this.buffer[start];
        const width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
        if (end - start < width) end = start;
      }
      if (!end) {
        await this.more();
        continue;
      }
      const bytes = this.buffer.slice(0, end);
      parts.push(
        bytes.every((b) => b < 128)
          ? String.fromCharCode(...bytes)
          : decodeText(bytes),
      );
      this.buffer = this.buffer.slice(end);
      remaining -= end;
      progress.lastRead = Date.now();
    }
    return { frame: JSON.parse(parts.join("")) };
  }
  private extract(): ObjectValue | Promise<ObjectValue> | undefined {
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
      if (!Number.isSafeInteger(length))
        throw new Error("Invalid LSP Content-Length");
      if (this.framing === "lsp-stream") {
        this.buffer = this.buffer.slice(start);
        this.active = { lastRead: 0 };
        return this.body(length, this.active).finally(() => {
          this.active = undefined;
        });
      }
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
    for (;;) {
      const ready = this.extract();
      if (ready) return ready;
      if (this.buffer.length > 2097152 + 8192)
        throw new Error("process frame exceeds 2 MiB");
      if (this.ended) {
        if (this.buffer.length) throw new Error("truncated process frame");
        return { closed: true };
      }
      await this.more();
    }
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
    // A quiet server may never produce another byte. Time requests from
    // submission independently of the reader, including backpressured writes.
    let timer: number | undefined;
    try {
      return await new Promise<ObjectValue>((resolve, reject) => {
        const timeout = this.options.timeoutMs ?? 20000;
        // A streamed reply has no usable request ID until the JSON is complete.
        // At the deadline allow only this frame to finish, while it makes
        // progress. Unrelated later messages cannot extend the wait.
        let draining: FramedProcess["incomingFrame"];
        const expire = () => {
          const frame = this.process.incomingFrame;
          if (frame && (!draining || frame === draining)) {
            const remaining = frame.lastRead + timeout - Date.now();
            if (remaining > 0) {
              draining = frame;
              timer = setTimeout(expire, remaining);
              return;
            }
          }
          reject(new Error(`RPC timeout: ${method}`));
        };
        timer = setTimeout(expire, timeout);
        this.pending.set(id, { resolve, reject });
        this.process
          .write({
            ...(this.options.version ? { jsonrpc: this.options.version } : {}),
            id,
            method,
            params,
          })
          .catch(reject);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.pending.delete(id);
    }
  }
  async pump(): Promise<void> {
    try {
      while (!this.stopped) {
        const value = await this.process.read();
        if (value.closed) throw new Error("Process stdout closed");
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
