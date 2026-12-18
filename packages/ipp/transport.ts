import type { Context, ObjectValue } from "@aos";

/** Structurally compatible with IPP MessageTransport. IPP owns the wire format. */
export interface TransportEvents {
  ready(): void;
  message(bytes: Uint8Array<ArrayBuffer>): void;
  error(error: Error): void;
  closed(): void;
}
export interface MessageTransport {
  start(events: TransportEvents): void;
  send(bytes: Uint8Array<ArrayBuffer>): Promise<void> | void;
  close(): Promise<void>;
}
/** Frames stay in named byte streams, including when the socket is on another AOS host. */
export class ActorSocketTransport implements MessageTransport {
  private events?: TransportEvents;
  private closing?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private stopped = false;
  private reading?: Promise<void>;
  private buffer = new Uint8Array(0);
  private constructor(
    readonly ctx: Context,
    readonly connection: ObjectValue,
  ) {}
  static async open(
    ctx: Context,
    service: string,
    url: string,
  ): Promise<ActorSocketTransport> {
    const connection = await ctx.call(service, "socket.open", { url });
    if (connection.framing !== "u32le")
      throw new Error("Unsupported socket framing");
    return new ActorSocketTransport(ctx, connection);
  }
  start(events: TransportEvents): void {
    if (this.events) throw new Error("Transport already started");
    this.events = events;
    events.ready();
    this.reading = this.read().catch((error) => {
      if (!this.stopped)
        events.error(error instanceof Error ? error : new Error(String(error)));
    });
  }
  private async read(): Promise<void> {
    const name = (this.connection.output as ObjectValue).name as string;
    while (!this.stopped) {
      const reply = await this.ctx.readBytes(name, { wait: true });
      if (reply.eof) {
        if (this.buffer.length) throw new Error("Socket ended inside a frame");
        this.events?.closed();
        return;
      }
      if (!reply.bytes) continue;
      const bytes = new Uint8Array(reply.bytes as number[]);
      const joined = new Uint8Array(this.buffer.length + bytes.length);
      joined.set(this.buffer);
      joined.set(bytes, this.buffer.length);
      this.buffer = joined;
      while (this.buffer.length >= 4) {
        const size = new DataView(
          this.buffer.buffer,
          this.buffer.byteOffset,
          4,
        ).getUint32(0, true);
        if (size > Number(this.connection.maxMessageBytes))
          throw new Error("Socket frame exceeds negotiated maximum");
        if (this.buffer.length < size + 4) break;
        const frame = this.buffer.slice(4, size + 4);
        this.buffer = this.buffer.slice(size + 4);
        this.events?.message(frame);
      }
    }
  }
  send(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("Transport closed"));
    if (bytes.length > Number(this.connection.maxMessageBytes))
      return Promise.reject(new Error("Socket frame too large"));
    const frame = new Uint8Array(bytes.length + 4);
    new DataView(frame.buffer).setUint32(0, bytes.length, true);
    frame.set(bytes, 4);
    const name = (this.connection.input as ObjectValue).name as string;
    const sent = this.writes.then(async () => {
      for (let i = 0; i < frame.length; i += 32768)
        await this.ctx.writeBytes(
          name,
          Array.from(frame.subarray(i, i + 32768)),
        );
    });
    this.writes = sent;
    return sent;
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.stopped = true;
      try {
        await this.ctx.call(this.connection.address as string, "socket.close");
      } finally {
        await this.reading;
        this.events?.closed();
      }
    })();
    return this.closing;
  }
}
