import type { Context, ObjectValue } from "@aos";
import { FramedProcess, JsonRpc } from "@aos/process";
import type { Review } from "./review";

export type Input = { type: string; text: string; image?: string };
export type Driver = {
  start(input: Input[]): Promise<void>;
  interrupt?(): Promise<void>;
};
export type Connect = (session: Session) => Promise<Driver>;
type Result = { stopReason: "end_turn" | "cancelled"; details: ObjectValue };

type Hooks = {
  failed(error: Error): void;
  chunk(text: string): Promise<void>;
  tool(request: ObjectValue): Promise<ObjectValue>;
  evidence(entry: ObjectValue): Promise<void>;
};

// Each provider owns its wire protocol. A turn lasts until its native terminal
// event, independently of dispatch acknowledgements and concurrent tool calls.
export class Session {
  id = "";
  private rpc?: JsonRpc;
  private driver?: Driver;
  private closed = false;
  private turn?: { resolve(value: Result): void; reject(error: Error): void };
  private requests = new Set<Promise<void>>();
  receive: (frame: ObjectValue) => Promise<void> = async () => {};
  toolsReady = true;
  constructor(
    readonly root: Context,
    readonly review: Review,
    readonly hooks: Hooks,
  ) {}
  get resumeId(): string | undefined {
    const id =
      this.root.options.resumeId ??
      (this.root.options.nativeStorage
        ? this.root.state.nativeSession
        : undefined);
    if (id == null) return undefined;
    if (typeof id !== "string" || !id) throw Error("Invalid native session ID");
    return id;
  }
  private identifying?: Promise<void>;
  identify(id: string, path?: string) {
    if (
      typeof id !== "string" ||
      !id ||
      (this.resumeId && id !== this.resumeId)
    )
      throw Error("Provider did not resume the requested session");
    this.id = id;
    // A process address is transient. Save only an ID reported by the provider.
    if (this.root.options.nativeStorage && !this.root.state.nativeSession)
      this.identifying = this.root.update((s) => {
        s.nativeSession = id;
        if (path) s.nativePath = path;
      });
    return this.identifying;
  }
  async open(connect: Connect) {
    this.driver = await connect(this);
    if (!this.rpc || this.closed) throw Error("Session closed during startup");
  }
  async connect(profile: string, args: string[] = [], jsonRpc = false) {
    if (this.closed) throw Error("Provider session closed");
    const process = await FramedProcess.open(
      this.root,
      this.root.options.processService as string,
      profile,
      args,
    );
    if (this.closed) {
      await process.close();
      throw Error("Session closed during launch");
    }
    const channel = new JsonRpc(process, {
      timeoutMs: 60000,
      ...(jsonRpc ? { version: "2.0" as const } : {}),
    });
    this.rpc = channel;
    this.id = process.address;
    channel.receive = async (frame) => {
      // The RPC pump delivers notifications concurrently. A result or tool
      // request can immediately follow init, before its checkpoint commits.
      if (this.identifying) await this.identifying;
      if (this.rpc !== channel) return;
      if (frame.id === undefined) return this.receive(frame);
      if (this.requests.size >= 64)
        throw Error("Too many pending provider requests");
      const work =
        frame.method === "_aos/mcp"
          ? this.bridge(channel, frame)
          : this.receive(frame);
      this.requests.add(work);
      try {
        await work;
      } finally {
        this.requests.delete(work);
        this.wake?.();
      }
    };
    channel.failure = (error) => {
      if (this.rpc !== channel) return;
      this.turn?.reject(error);
      this.hooks.failed(error);
    };
    void channel.pump();
    return channel;
  }
  private async bridge(channel: JsonRpc, frame: ObjectValue) {
    const inner = frame.params as ObjectValue;
    let response: ObjectValue;
    try {
      if (inner.method === "tools/call" && !this.toolsReady)
        throw Error("Provider session not verified");
      if (
        !["initialize", "ping", "tools/list", "tools/call"].includes(
          String(inner.method),
        )
      )
        response = {
          error: { code: -32601, message: "Unsupported MCP request" },
        };
      else response = { result: await this.hooks.tool(inner) };
    } catch (error) {
      response = {
        error: { code: -32602, message: String(error).slice(0, 1000) },
      };
    }
    await channel.process.write({ jsonrpc: "2.0", id: frame.id, ...response });
  }
  wake?: () => void;
  get busy() {
    return this.requests.size > 0;
  }
  prompt(inputs: Input[]): Promise<Result> {
    if (!this.driver || this.closed || this.turn)
      throw Error("Provider session unavailable");
    const driver = this.driver;
    return new Promise((resolve, reject) => {
      this.turn = { resolve, reject };
      void driver.start(inputs).catch(reject);
    });
  }
  get canInterrupt() {
    return !!this.driver?.interrupt;
  }
  async interrupt() {
    if (this.turn) await this.driver?.interrupt?.();
  }
  finish(cancelled: boolean, details: ObjectValue = {}) {
    const current = this.turn;
    this.turn = undefined;
    current?.resolve({
      stopReason: cancelled ? "cancelled" : "end_turn",
      details,
    });
  }
  async disconnect() {
    const channel = this.rpc;
    this.rpc = undefined;
    await channel?.close();
  }
  async close() {
    this.closed = true;
    this.turn?.reject(Error("Provider session closed"));
    this.turn = undefined;
    await this.disconnect();
    await Promise.allSettled([...this.requests]);
  }
}
