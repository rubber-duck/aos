import type { Json, ObjectValue } from "./index";

export type WorkStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";
export type WorkRecord = ObjectValue & {
  id: string;
  objective: string;
  status: WorkStatus;
  activity: string;
  summary: string;
  summaryTruncated: boolean;
  summarySource: "harness" | "agent" | "provider-output";
  summaryUpdatedAt: string;
  next: string | null;
  needsInput: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  error: string | null;
  lastOperation: ObjectValue | null;
};
export type WorkStore = ObjectValue & {
  version: 1;
  current: string | null;
  records: WorkRecord[];
  pruned: number;
};
export interface WorkOptions {
  retained?: number;
}
export const workInitial = (): WorkStore => ({
  version: 1,
  current: null,
  records: [],
  pruned: 0,
});
const terminal = (work: WorkRecord) =>
  !["queued", "running"].includes(work.status);
const now = () => new Date().toISOString();
export const workText = (text: string, limit = 1600): string => {
  const chars = Array.from(text.trim());
  return chars.length > limit
    ? `${chars.slice(0, limit - 1).join("")}…`
    : chars.join("");
};
function string(value: unknown, field: string, limit: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    Array.from(value).length > limit
  )
    throw new Error(
      `Work ${field} must be a nonempty string of at most ${limit} characters`,
    );
  return value.trim();
}
function bytes(value: Json): number {
  let count = 0;
  for (const char of JSON.stringify(value)) {
    const n = char.codePointAt(0) as number;
    count += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4;
  }
  return count;
}
export function workRetain(store: WorkStore, options: WorkOptions): void {
  const limit = options.retained ?? 32;
  if (!Number.isInteger(limit) || limit < 1 || limit > 64)
    throw new Error(
      "Work retention must be between 1 and 64 completed records",
    );
  while (
    store.records.filter(terminal).length > limit ||
    bytes(store) > 512 * 1024
  ) {
    const index = store.records.findIndex(
      (r) => terminal(r) && r.id !== store.current,
    );
    if (index < 0)
      throw new Error("Active work exceeds managed history capacity");
    store.records.splice(index, 1);
    store.pruned++;
  }
}
export function workView(store: WorkStore, options: WorkOptions): ObjectValue {
  return {
    work: store.records.find((record) => record.id === store.current) ?? null,
    workHistory: {
      retained: store.records.length,
      pruned: store.pruned,
      completedLimit: options.retained ?? 32,
      active: store.records.filter((r) => !terminal(r)).length,
    },
  };
}

/** Optional agent-level work tracking, stored atomically alongside managed state. */
export class Work {
  constructor(
    private read: () => WorkStore,
    private save: (change: (store: WorkStore) => void) => Promise<void>,
    private emit: (
      phase: string,
      detail: string,
      data: ObjectValue,
    ) => Promise<void>,
  ) {}
  private async change(
    id: string,
    event: string,
    update: (record: WorkRecord) => undefined | false,
  ): Promise<void> {
    let changed = false;
    await this.save((store) => {
      const record = store.records.find((r) => r.id === id);
      if (!record) throw new Error("Unknown or no longer retained work ID");
      if (update(record) === false) return;
      record.updatedAt = now();
      changed = true;
    });
    if (changed)
      await this.emit(`work.${event}`, `Work ${event}`, { workId: id });
  }
  async accept(id: string, objective: string): Promise<void> {
    id = string(id, "id", 256);
    objective = string(workText(objective, 512), "objective", 512);
    await this.save((store) => {
      if (store.records.some((r) => r.id === id))
        throw new Error("Work ID already exists");
      if (store.records.filter((r) => !terminal(r)).length >= 8)
        throw new Error("Active work capacity reached");
      const at = now();
      store.records.push({
        id,
        objective,
        status: "queued",
        activity: "Waiting to start",
        summary: "Accepted; work has not started.",
        summaryTruncated: false,
        summarySource: "harness",
        summaryUpdatedAt: at,
        next: null,
        needsInput: null,
        createdAt: at,
        updatedAt: at,
        completedAt: null,
        error: null,
        lastOperation: null,
      });
      const current = store.records.find((r) => r.id === store.current);
      if (!current || terminal(current)) store.current = id;
    });
    await this.emit("work.accepted", "Work accepted", { workId: id });
  }
  async start(id: string): Promise<void> {
    await this.save((store) => {
      const record = store.records.find((r) => r.id === id);
      if (record?.status !== "queued") throw new Error("Work is not queued");
      if (store.records.some((r) => r.status === "running"))
        throw new Error("Another work item is running");
      store.current = id;
      Object.assign(record, {
        status: "running",
        activity: "Working on the task",
        summary: "Work started; no progress summary reported yet.",
        summaryUpdatedAt: now(),
        updatedAt: now(),
      });
    });
    await this.emit("work.started", "Work started", { workId: id });
  }
  async progress(id: string, value: ObjectValue): Promise<void> {
    for (const key of Object.keys(value))
      if (!["summary", "next", "needsInput"].includes(key))
        throw new Error(`Unsupported work progress field: ${key}`);
    const summary = string(value.summary, "summary", 1600);
    const next = value.next == null ? null : string(value.next, "next", 512);
    const needsInput =
      value.needsInput == null
        ? null
        : string(value.needsInput, "needsInput", 512);
    await this.change(id, "progress", (record) => {
      if (record.status !== "running") throw new Error("Work is not running");
      Object.assign(record, {
        summary,
        summaryTruncated: false,
        summarySource: "agent",
        summaryUpdatedAt: now(),
        next,
        needsInput,
      });
    });
  }
  async operation(
    id: string,
    tool: string,
    callId: Json,
    status: "running" | "succeeded" | "failed",
    error?: string,
  ): Promise<void> {
    // Late provider notifications cannot rewrite completed work or a newer task.
    await this.save((store) => {
      const record = store.records.find((r) => r.id === id);
      if (record?.status !== "running") return;
      const at = now();
      record.activity = workText(
        status === "running"
          ? `Using ${tool}`
          : `Last tool result: ${tool} ${status}`,
        256,
      );
      record.lastOperation = {
        tool: workText(tool, 128),
        callId: workText(String(callId ?? ""), 128),
        status,
        error: error ? workText(error, 256) : null,
        at,
      };
      record.updatedAt = at;
    });
  }
  async finish(
    id: string,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: { text?: string; error?: string } = {},
  ): Promise<void> {
    await this.change(id, status, (record) => {
      if (terminal(record)) return false;
      const at = now();
      Object.assign(record, {
        status,
        activity: `Work ${status}`,
        completedAt: at,
        needsInput: null,
        next: null,
        error: result.error ? workText(result.error, 512) : null,
      });
      if (result.text?.trim()) {
        record.summary = workText(result.text);
        record.summaryTruncated = Array.from(result.text.trim()).length > 1600;
        record.summarySource = "provider-output";
        record.summaryUpdatedAt = at;
      }
    });
  }
  async interrupt(
    reason = "Actor restarted; the previous session and pending tasks were not resumed.",
  ): Promise<void> {
    const unfinished = this.read().records.filter((r) => !terminal(r));
    if (!unfinished.length) return;
    await this.save((store) => {
      const at = now();
      for (const record of store.records.filter((r) => !terminal(r)))
        Object.assign(record, {
          status: "interrupted",
          activity: "Work interrupted",
          error: workText(reason, 512),
          next: null,
          needsInput: null,
          updatedAt: at,
          completedAt: at,
        });
    });
    await this.emit("work.interrupted", "Unfinished work interrupted", {
      count: unfinished.length,
    });
  }
  /** Same selection as the current work record in the inspection view. */
  current(): WorkRecord | null {
    const store = this.read();
    return store.records.find((record) => record.id === store.current) ?? null;
  }
  get(id: string): WorkRecord {
    const record = this.read().records.find((r) => r.id === id);
    if (!record) throw new Error("Unknown or no longer retained work ID");
    return record;
  }
  list(offset = 0, limit = 8): ObjectValue {
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 8
    )
      throw new Error("Invalid work history page");
    const store = this.read(),
      records = [...store.records].reverse();
    return {
      items: records
        .slice(offset, offset + limit)
        .map(({ id, objective, status, updatedAt }) => ({
          id,
          objective,
          status,
          updatedAt,
        })),
      nextOffset: offset + limit < records.length ? offset + limit : null,
      retained: records.length,
      pruned: store.pruned,
    };
  }
}

export const workProgressTool: ObjectValue = {
  type: "function",
  name: "aos_update_work",
  description:
    "Maintain your brief public work summary for the user and other agents. Call at meaningful milestones or when you need user input, not for every tool call. Report accomplishments and remaining work accurately; this does not pause execution or mark the task complete.",
  inputSchema: {
    type: "object",
    properties: {
      summary: { type: "string", minLength: 1, maxLength: 1600 },
      next: { type: ["string", "null"], maxLength: 512 },
      needsInput: { type: ["string", "null"], maxLength: 512 },
    },
    required: ["summary"],
    additionalProperties: false,
  },
};
export const workInstructions =
  "Keep a short public summary of your work with aos_update_work at meaningful milestones and when you need user input. State what you have accomplished and what remains; distinguish verified results from your interpretation. Do not include private reasoning or secrets. Tool activity is tracked automatically, so do not call it for every operation.";
