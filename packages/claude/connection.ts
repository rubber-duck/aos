import type { Json, ObjectValue } from "@aos";
import type { FramedProcess } from "@aos/process";

/** Claude CLI stream-json events and the sandbox bridge's independent MCP requests. */
export class ClaudeConnection {
  private stopped = false;
  constructor(readonly process: FramedProcess) {}

  write(message: Json): Promise<void> {
    return this.process.write(message);
  }

  pump(
    receive: (frame: ObjectValue) => Promise<void>,
    mcp: (request: ObjectValue) => Promise<ObjectValue>,
    failure: (error: Error) => void,
  ): void {
    const fail = (error: Error) => {
      if (!this.stopped) failure(error);
    };
    const run = async () => {
      while (!this.stopped) {
        const next = await this.process.read();
        if (next.pending) continue;
        if (!next.frame)
          throw new Error("Claude process exited before session shutdown");
        const frame = next.frame as ObjectValue;
        if (frame.method === "_aos/mcp") {
          void mcp(frame.params as ObjectValue)
            .then((response) =>
              this.write({ jsonrpc: "2.0", id: frame.id, ...response }),
            )
            .catch(fail);
        } else if (frame.type === "control_request") {
          throw new Error("Unexpected Claude control request");
        } else {
          await receive(frame);
        }
      }
    };
    void run().catch(fail);
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.process.close();
  }
}
