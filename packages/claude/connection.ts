import type { Json, ObjectValue } from "@aos";
import type { FramedProcess } from "@aos/process";

/** Native Claude's JSONL control protocol. SDK MCP requests use these same
 * pipes; no additional process, TCP listener or SDK dependency is involved. */
export class ClaudeConnection {
  private serial = 0;
  private stopped = false;
  private pending = new Map<
    string,
    {
      resolve(value: ObjectValue): void;
      reject(error: Error): void;
      deadline: number;
    }
  >();
  private events: Promise<void> = Promise.resolve();
  private requests = 0;
  receive: (frame: ObjectValue) => Promise<void> = async () => {};
  control: (request: ObjectValue) => Promise<ObjectValue> = async () => {
    throw new Error("Unexpected control request");
  };
  failure: (error: Error) => void = () => {};
  constructor(readonly process: FramedProcess) {}

  async request(request: ObjectValue): Promise<ObjectValue> {
    if (this.stopped) throw new Error("Claude connection closed");
    const id = `aos-${++this.serial}`;
    const result = new Promise<ObjectValue>((resolve, reject) =>
      this.pending.set(id, { resolve, reject, deadline: Date.now() + 60000 }),
    );
    try {
      await this.process.write({
        type: "control_request",
        request_id: id,
        request,
      });
    } catch (error) {
      this.pending.delete(id);
      throw error;
    }
    return result;
  }
  async write(message: Json): Promise<void> {
    await this.process.write(message);
  }
  pump(): void {
    void this.run().catch((error) => {
      if (!this.stopped) this.fail(error);
    });
  }
  private fail(error: Error): void {
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    this.failure(error);
  }
  private async handleControl(frame: ObjectValue): Promise<void> {
    this.requests++;
    try {
      if (this.requests > 128)
        throw new Error("Claude control queue exceeded 128 pending requests");
      const response = await this.control(frame.request as ObjectValue);
      await this.write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: frame.request_id,
          response,
        },
      });
    } catch (error) {
      if (!this.stopped) {
        await this.write({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: frame.request_id,
            error: String(error),
          },
        });
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.requests--;
    }
  }
  private async run(): Promise<void> {
    while (!this.stopped) {
      for (const [id, item] of this.pending)
        if (Date.now() > item.deadline) {
          this.pending.delete(id);
          item.reject(new Error("Claude control request timed out"));
        }
      const next = await this.process.read();
      if (next.pending) continue;
      if (!next.frame) {
        await this.events;
        if (!this.stopped)
          throw new Error("Claude process exited before session shutdown");
        break;
      }
      const frame = next.frame as ObjectValue;
      if (frame.type === "control_response") {
        const response = frame.response as ObjectValue;
        const item = this.pending.get(response.request_id as string);
        if (!item) continue;
        this.pending.delete(response.request_id as string);
        if (response.subtype === "error")
          item.reject(new Error(String(response.error)));
        else item.resolve((response.response ?? {}) as ObjectValue);
      } else if (frame.type === "control_request") {
        // Concurrent tool calls cannot prevent delivery of control responses.
        void this.handleControl(frame).catch((error) => this.fail(error));
      } else if (
        frame.type !== "control_cancel_request" &&
        frame.type !== "keep_alive"
      ) {
        this.events = this.events.then(() => this.receive(frame));
        void this.events.catch((error) => {
          if (!this.stopped) this.fail(error);
        });
      }
    }
  }
  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const item of this.pending.values())
      item.reject(new Error("Claude connection closed"));
    this.pending.clear();
    await this.process.close();
  }
}
