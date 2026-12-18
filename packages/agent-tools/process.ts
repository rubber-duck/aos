import type { Context, ObjectValue } from "@aos";
import { decodeText, encodeText, Process } from "@aos/process";

declare function setTimeout(callback: () => void, delay: number): number;
declare function clearTimeout(timer: number): void;
const object = (properties: ObjectValue, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const text = { type: "string" };
const wait = { type: "integer", minimum: 0, maximum: 10000 };
export const processTools = [
  {
    type: "function",
    name: "process_start",
    description:
      "Start a process through the AOS process actor. Discover executable profile names with aos_describe on the service. Arguments are an array, with no implicit shell. directory is source-root-relative. Returns a session, exit status and bounded output after yield_ms (default 1000, maximum 10000). Background output is drained independently from stdout/stderr; poll to continue. Use a foreground process for persistent services and stop your sessions when done.",
    inputSchema: object(
      {
        service: text,
        profile: text,
        args: { type: "array", items: text },
        directory: text,
        timeout_ms: { type: "integer", minimum: 1, maximum: 86400000 },
        yield_ms: wait,
      },
      ["profile", "args"],
    ),
  },
  {
    type: "function",
    name: "process_poll",
    description:
      "Collect stdout/stderr since the previous poll and current exit status. Wait up to yield_ms (default 1000). Output tails are bounded to 64 KiB per pipe; droppedBytes reports lost output. Redirect large logs to a file if you need their entirety. Exit and output EOF are separate.",
    inputSchema: object({ session: text, yield_ms: wait }, ["session"]),
  },
  {
    type: "function",
    name: "process_write",
    description:
      "Write UTF-8 stdin to a process session, optionally closing stdin afterward to signal EOF. An acknowledged write does not mean the command completed.",
    inputSchema: object({ session: text, text, close: { type: "boolean" } }, [
      "session",
      "text",
    ]),
  },
  {
    type: "function",
    name: "process_stop",
    description:
      "Terminate and reap an owned session, collect remaining bounded output, and release its streams. Descendants that detach from its process group require their own explicit cleanup.",
    inputSchema: object({ session: text }, ["session"]),
  },
];

// Process chunks may split UTF-8 sequences. Retain that suffix until another
// read; invalid sequences and truncated output are displayed as replacements.
function decode(
  bytes: number[],
  final: boolean,
): { text: string; rest: number[] } {
  let text = "",
    i = 0;
  while (i < bytes.length) {
    const first = bytes[i];
    const n =
      first < 128
        ? 1
        : first >= 194 && first < 224
          ? 2
          : first >= 224 && first < 240
            ? 3
            : first >= 240 && first < 245
              ? 4
              : 0;
    if (n && i + n > bytes.length && !final) break;
    try {
      if (!n || i + n > bytes.length) throw new Error("invalid UTF-8");
      text += decodeText(bytes.slice(i, i + n));
      i += n;
    } catch {
      text += "\ufffd";
      i++;
    }
  }
  return { text, rest: bytes.slice(i) };
}
type Output = {
  bytes: number[];
  droppedBytes: number;
  eof: boolean;
  error?: string;
};
type Session = {
  process: Process;
  output: Record<"stdout" | "stderr", Output>;
  drains: Promise<void>[];
  closing: boolean;
};
export class ProcessTools {
  private sessions = new Map<string, Session>();
  constructor(
    readonly ctx: Context,
    readonly service: string,
  ) {}
  private async drain(
    session: Session,
    pipe: "stdout" | "stderr",
  ): Promise<void> {
    const output = session.output[pipe];
    try {
      while (!session.closing) {
        const chunk = await session.process.read(pipe, { wait: true });
        if (chunk.bytes) {
          output.bytes.push(...(chunk.bytes as number[]));
          const excess = Math.max(0, output.bytes.length - 65536);
          output.droppedBytes += excess;
          if (excess) output.bytes.splice(0, excess);
        }
        if (chunk.eof) {
          output.eof = true;
          break;
        }
      }
    } catch (error) {
      if (!session.closing) output.error = String(error);
    }
  }
  private take(output: Output): ObjectValue {
    const value = decode(output.bytes, output.eof || !!output.error);
    output.bytes = value.rest;
    const result = {
      text: value.text,
      droppedBytes: output.droppedBytes,
      eof: output.eof,
      error: output.error ?? null,
    };
    output.droppedBytes = 0;
    return result;
  }
  private async poll(session: Session, ms: number): Promise<ObjectValue> {
    if (!Number.isInteger(ms) || ms < 0 || ms > 10000)
      throw new Error("yield_ms must be 0..10000");
    const until = Date.now() + ms;
    const status = ms
      ? await session.process.wait(ms)
      : await session.process.status();
    // Exit and both EOFs are independent. Wait only for what remains of
    // this yield window, even if a descendant holds a pipe open.
    const left = until - Date.now();
    if (status.exit && left > 0) {
      let timer: number | undefined;
      try {
        await Promise.race([
          Promise.all(session.drains),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, left);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return {
      session: session.process.address,
      ...status,
      stdout: this.take(session.output.stdout),
      stderr: this.take(session.output.stderr),
    };
  }
  async call(name: string, args: ObjectValue): Promise<ObjectValue> {
    if (name === "process_start") {
      const ms = Number(args.yield_ms ?? 1000);
      if (!Number.isInteger(ms) || ms < 0 || ms > 10000)
        throw new Error("yield_ms must be 0..10000");
      const process = await Process.open(
        this.ctx,
        (args.service ?? this.service) as string,
        args.profile as string,
        args.args as string[],
        args.directory as string | undefined,
        args.timeout_ms as number | undefined,
      );
      const session: Session = {
        process,
        output: {
          stdout: { bytes: [], droppedBytes: 0, eof: false },
          stderr: { bytes: [], droppedBytes: 0, eof: false },
        },
        drains: [],
        closing: false,
      };
      this.sessions.set(process.address, session);
      session.drains = [
        this.drain(session, "stdout"),
        this.drain(session, "stderr"),
      ];
      return this.poll(session, ms);
    }
    const session = this.sessions.get(args.session as string);
    if (!session) throw new Error("Unknown process session; use process_start");
    if (name === "process_poll")
      return this.poll(session, Number(args.yield_ms ?? 1000));
    if (name === "process_write") {
      const bytes = encodeText(args.text as string);
      if (bytes.length > 65536) throw new Error("stdin write exceeds 64 KiB");
      await session.process.write(bytes);
      if (args.close) await session.process.closeInput();
      return { written: bytes.length, stdinClosed: args.close === true };
    }
    if (name !== "process_stop") throw new Error("Unknown process operation");
    await session.process.terminate();
    const result = await this.poll(session, 1000);
    session.closing = true;
    await session.process.close();
    await Promise.all(session.drains);
    this.sessions.delete(session.process.address);
    return { ...result, closed: true };
  }
  async close(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map(async (session) => {
        session.closing = true;
        await session.process.close();
        await Promise.all(session.drains);
      }),
    );
    this.sessions.clear();
  }
}
