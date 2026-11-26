import type { Context, ObjectValue } from "@aos";
import { Filesystem } from "@aos/filesystem";

export { filesystemTools } from "./definitions";
export { LanguageTools } from "./language";
export { ProcessTools, processTools } from "./process";
export function utf8Length(text: string): number {
  let n = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    n += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return n;
}
function lines(text: string): string[] {
  const values = text.split("\n");
  if (values.at(-1) === "") values.pop();
  return values.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}
export class FileTools {
  readonly filesystem: Filesystem;
  constructor(
    ctx: Context,
    address: string,
    readonly readOnly = true,
  ) {
    this.filesystem = new Filesystem(ctx, address);
  }
  async call(name: string, args: ObjectValue): Promise<ObjectValue> {
    if (name === "read_files") return this.batch(args);
    const entry = args.file_path;
    const payload: ObjectValue = { entry: entry ?? "" };
    let operation: string;
    switch (name) {
      case "read_file":
        operation = "read-lines";
        Object.assign(payload, {
          offset: args.offset ?? 1,
          limit: args.limit ?? 200,
        });
        break;
      case "glob_file_search":
        operation = "glob";
        delete payload.entry;
        Object.assign(payload, {
          pattern: args.pattern,
          directory: args.path ?? "",
          limit: args.limit ?? 200,
        });
        break;
      case "grep_files":
        operation = "grep";
        delete payload.entry;
        Object.assign(payload, {
          pattern: args.pattern,
          directory: args.path ?? "",
          include: args.include ?? "**/*",
          limit: args.limit ?? 200,
          caseSensitive: args.case_sensitive ?? true,
          contextLines: args.context_lines ?? 0,
          output: args.output ?? "content",
        });
        if (typeof args.path === "string" && args.path.length) {
          const info = await this.filesystem.call("stat", { entry: args.path });
          if (info.kind === "file") {
            payload.entry = args.path;
            delete payload.directory;
          }
        }
        break;
      case "file_info":
        operation = "stat";
        break;
      case "write_file":
        operation = "write";
        payload.overwrite = args.overwrite ?? false;
        break;
      case "edit_file":
        operation = "edit-lines";
        Object.assign(payload, {
          startLine: args.start_line,
          deleteCount: args.delete_count,
          expectedSha256: args.expected_sha256,
        });
        break;
      case "delete_file":
        operation = "delete";
        payload.recursive = args.recursive ?? false;
        break;
      case "make_directory":
        operation = "mkdir";
        payload.parents = args.parents ?? false;
        break;
      case "move_file":
      case "copy_file":
        operation = name === "move_file" ? "move" : "copy";
        Object.assign(payload, {
          destination: args.destination,
          overwrite: args.overwrite ?? false,
        });
        break;
      default:
        throw new Error("Unknown file tool");
    }
    if (
      this.readOnly &&
      !["read-lines", "glob", "grep", "stat"].includes(operation)
    )
      throw new Error("Read-only file tools");
    if (args.expected_sha256) payload.expectedSha256 = args.expected_sha256;
    let result: ObjectValue;
    if (operation === "write" || operation === "edit-lines") {
      const content = args.content as string;
      if (typeof content !== "string" || utf8Length(content) > 48 * 1024)
        throw new Error("Tool text limit is 48 KiB");
      result = await this.filesystem.write(operation, payload, content);
    } else result = await this.filesystem.call(operation, payload);
    if (typeof result.text === "string") {
      if (utf8Length(result.text) > 48 * 1024)
        throw new Error("File tool text exceeds 48 KiB");
      if (name === "read_file")
        result.text = lines(result.text)
          .map((line, i) => `${Number(result.offset ?? 1) + i}: ${line}`)
          .join("\n");
    }
    return result;
  }
  private async batch(args: ObjectValue): Promise<ObjectValue> {
    const reads = args.reads as ObjectValue[];
    if (!Array.isArray(reads) || !reads.length || reads.length > 8)
      throw new Error("reads must contain 1..8 ranges");
    const budget = Number(args.max_bytes ?? 12288);
    if (!Number.isInteger(budget) || budget < 256 || budget > 24576)
      throw new Error("max_bytes must be 256..24576");
    const files = new Map<string, [number, number][]>();
    for (const read of reads) {
      const path = read.file_path as string,
        offset = Number(read.offset ?? 1),
        limit = Number(read.limit ?? 100);
      if (
        typeof path !== "string" ||
        !path.length ||
        path.length > 1024 ||
        !Number.isInteger(offset) ||
        offset < 1 ||
        offset >= 1e9 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500
      )
        throw new Error("Invalid read range");
      const values = files.get(path) ?? [];
      values.push([offset, offset + limit]);
      files.set(path, values);
    }
    const ranges: ObjectValue[] = [];
    for (const [path, intervals] of [...files].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      intervals.sort((a, b) => a[0] - b[0]);
      const merged: [number, number][] = [];
      for (const [start, end] of intervals) {
        const last = merged.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
      }
      for (const [start, end] of merged)
        for (let offset = start; offset < end; offset += 500)
          ranges.push({
            file_path: path,
            offset,
            limit: Math.min(500, end - offset),
          });
    }
    const results: ObjectValue[] = [],
      pending: ObjectValue[] = [];
    let remaining = budget,
      used = 0;
    for (const range of ranges) {
      if (!remaining) {
        pending.push(range);
        continue;
      }
      try {
        const value = await this.call("read_file", range);
        let text = String(value.text ?? "");
        if (utf8Length(text) > remaining) {
          const kept: string[] = [];
          let bytes = 0;
          for (const line of lines(text)) {
            const extra = utf8Length(line) + (kept.length ? 1 : 0);
            if (bytes + extra > remaining) break;
            bytes += extra;
            kept.push(line);
          }
          text = kept.join("\n");
          Object.assign(value, {
            text,
            lines: kept.length,
            truncated: true,
            rangeComplete: false,
            nextOffset: Number(value.offset ?? 1) + kept.length,
            hasMoreAfter: true,
          });
        }
        const bytes = utf8Length(text);
        used += bytes;
        remaining -= bytes;
        if (value.rangeComplete === false) {
          pending.push({
            file_path: range.file_path,
            offset: value.nextOffset,
            limit: Number(range.limit) - Number(value.lines ?? 0),
          });
          remaining = 0;
        }
        results.push(value);
      } catch (error) {
        results.push({
          entry: range.file_path,
          offset: range.offset,
          error: String(error),
        });
      }
    }
    return { results, pending, truncated: pending.length > 0, textBytes: used };
  }
}

export { ActorTools, actorTools } from "./actor";
export { imageData } from "./images";
export { selectTools } from "./profile";
