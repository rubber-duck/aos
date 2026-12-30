import type { Context, ObjectValue } from "@aos";
import { Filesystem } from "@aos/filesystem";
import { Process } from "@aos/process";
import { sha256 } from "./hash";
import type { ChangeEntry } from "./protocol";
import type { Saved } from "./review";
import { splitLines } from "./diff";

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean });
  decode(bytes: Uint8Array): string;
}

export type Base = { ref: string; commit: string };
export type Found = {
  file: string;
  line: number;
  column: number;
  text: string;
};

/** Only looking: no lock on the index, no program that watches or shows a file,
 * and a path is only a path. Filters that the repository is configured with do
 * run, which is why nobody can change that configuration here. */
const quiet = [
  "--no-optional-locks",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
];
const plain = ["--no-ext-diff", "--no-textconv", "--no-color"];

/** The files of the project, and what git knows about them. */
export class Project {
  readonly fs: Filesystem;
  git = false;
  private readonly directory: string;
  constructor(
    readonly ctx: Context,
    private readonly options: {
      filesystem: string;
      /** The process service, and the name of its profile that runs git. */
      process?: string;
      profile?: string;
      directory?: string;
    },
  ) {
    this.fs = new Filesystem(ctx, options.filesystem);
    const directory = options.directory ?? "";
    this.directory = directory === "." ? "" : directory;
  }
  private entry(file: string): string {
    return this.directory ? `${this.directory}/${file}` : file;
  }
  private inside(entry: string): string {
    return this.directory ? entry.slice(this.directory.length + 1) : entry;
  }

  /** What git prints, or nothing if it fails. */
  private async run(args: string[]): Promise<string | undefined> {
    const { process: service, profile = "git" } = this.options;
    if (!service) return;
    const process = await Process.open(
      this.ctx,
      service,
      profile,
      [...quiet, ...args],
      this.directory || undefined,
    );
    try {
      const read = async (output: "stdout" | "stderr") => {
        const parts: number[][] = [];
        for (;;) {
          const { bytes, eof } = await process.read(output, { wait: true });
          if (bytes) parts.push(bytes as number[]);
          if (eof) return parts;
        }
      };
      const [parts] = await Promise.all([read("stdout"), read("stderr")]);
      const { exit } = await process.wait();
      if ((exit as ObjectValue | null)?.success !== true) return;
      const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const part of parts) {
        bytes.set(part, at);
        at += part.length;
      }
      return new TextDecoder().decode(bytes);
    } finally {
      await process.close();
    }
  }
  private async list(args: string[]): Promise<string[] | undefined> {
    const text = await this.run(args);
    return text?.split("\0").filter(Boolean);
  }

  /** Whether git knows this folder, and on which branch it is. */
  async branch(): Promise<string | null> {
    this.git =
      (await this.run(["rev-parse", "--is-inside-work-tree"]).catch(
        () => undefined,
      )) !== undefined;
    if (!this.git) return null;
    const name = await this.run(["symbolic-ref", "--short", "-q", "HEAD"]);
    return name?.trim() || null;
  }
  /** Where the work on HEAD left a revision. For HEAD that is HEAD itself. */
  async base(ref: string): Promise<Base | undefined> {
    const commit = (
      await this.run([
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${ref}^{commit}`,
      ])
    )?.trim();
    // Something like ^HEAD leaves a revision out and does not name one.
    if (!commit || !/^[0-9a-f]+$/.test(commit)) return;
    const fork = (await this.run(["merge-base", commit, "HEAD"]))?.trim();
    return { ref, commit: fork || commit };
  }
  async files(): Promise<string[]> {
    const known = await this.list([
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--deduplicate",
    ]);
    if (known) return known.sort(order);
    const { files } = await this.fs.files("glob", {
      pattern: "**/*",
      directory: this.directory,
    });
    return files.map((file) => this.inside(file)).sort(order);
  }
  /** The files that differ from a commit, with those that git does not follow. */
  async changes(base: Base | null): Promise<Map<string, ChangeEntry>> {
    const result = new Map<string, ChangeEntry>();
    if (!this.git) return result;
    const compare = (format: string) =>
      base
        ? this.run([
            "diff",
            ...plain,
            format,
            "-z",
            "-M",
            "--relative",
            base.commit,
            "--",
          ])
        : undefined;
    const [names, counts, untracked] = await Promise.all([
      compare("--name-status"),
      compare("--numstat"),
      this.list(["ls-files", "-z", "--others", "--exclude-standard"]),
    ]);
    const fields = (names ?? "").split("\0");
    for (let i = 0; fields[i]; ) {
      const kind = fields[i++][0];
      const was = kind === "R" || kind === "C" ? fields[i++] : undefined;
      result.set(fields[i++], {
        status:
          kind === "A" || kind === "C"
            ? "added"
            : kind === "D"
              ? "deleted"
              : kind === "R"
                ? "renamed"
                : "modified",
        added: 0,
        removed: 0,
        ...(was && { was }),
      });
    }
    const numbers = (counts ?? "").split("\0");
    for (let i = 0; numbers[i]; i++) {
      const [added, removed, path] = numbers[i].split("\t");
      let file = path;
      if (!file) {
        file = numbers[i + 2];
        i += 2;
      }
      const change = result.get(file);
      if (!change) continue;
      change.added = Number(added) || 0;
      change.removed = Number(removed) || 0;
    }
    // Each is read once for its length, several at a time.
    const added = [...(untracked ?? [])];
    const count = async () => {
      for (let file = added.pop(); file; file = added.pop()) {
        const page: ObjectValue = await this.fs
          .call("read-lines", { entry: this.entry(file), limit: 1 })
          .catch(() => ({}));
        result.set(file, {
          status: "untracked",
          added: Number(page.totalLines ?? 0),
          removed: 0,
        });
      }
    };
    await Promise.all(Array.from({ length: 8 }, count));
    return result;
  }
  /** A file as it was in a commit. */
  async before(base: Base, file: string): Promise<string | null> {
    const text = await this.run([
      "cat-file",
      "blob",
      `${base.commit}:./${file}`,
    ]);
    return text === undefined ? null : normal(text).text;
  }
  /** The file on the disk, or null if there is none. */
  async read(file: string): Promise<Saved | null> {
    try {
      const { name } = await this.fs.ctx.call(this.fs.address, "open", {
        entry: this.entry(file),
      });
      const raw = String((await this.ctx.readText(String(name))).text);
      if (raw.includes("\0")) throw new Error(`${file} is not a text file`);
      return { ...normal(raw), hash: sha256(raw) };
    } catch (error) {
      const text = String(error);
      if (/No such file|not found/i.test(text)) return null;
      if (/utf-8/i.test(text)) throw new Error(`${file} is not a text file`);
      if (/byte budget/.test(text))
        throw new Error(`${file} is over 2 MiB, which is too large to open`);
      throw error;
    }
  }
  /** Write a file, if it is still what `over` says. Null is a new file. */
  async write(file: string, text: string, over: Saved | null): Promise<Saved> {
    const raw = over?.crlf ? text.replaceAll("\n", "\r\n") : text;
    if (!over && file.includes("/"))
      await this.fs.call("mkdir", {
        entry: this.entry(file.slice(0, file.lastIndexOf("/"))),
        parents: true,
      });
    const { sha256: hash } = await this.fs
      .write(
        "write",
        {
          entry: this.entry(file),
          ...(over && { overwrite: true, expectedSha256: over.hash }),
        },
        raw,
      )
      .catch((error) => {
        if (!/exceeds 2 MiB/.test(String(error))) throw error;
        throw new Error(`${file} is over 2 MiB, which is too large to save`);
      });
    return { text, hash: String(hash), ...(over?.crlf && { crlf: true }) };
  }
  async search(query: string, folder: string): Promise<Found[]> {
    if (!this.git) {
      const { text } = await this.fs.call("grep", {
        pattern: query,
        directory: folder ? this.entry(folder) : this.directory,
        limit: 500,
      });
      return splitLines(String(text ?? "")).flatMap((hit) => {
        const found = /^(.*?):(\d+):(.*)$/.exec(hit);
        if (!found) return [];
        const [, entry, line, content] = found;
        return [
          {
            file: this.inside(entry),
            line: Number(line),
            column: 1,
            text: content,
          },
        ];
      });
    }
    const text = await this.run([
      "grep",
      "-nIzE",
      "--column",
      "--untracked",
      "--no-color",
      "-e",
      query,
      "--",
      ...(folder ? [folder] : []),
    ]);
    // git ends with a failure also where it only found nothing.
    return splitLines(text ?? "").flatMap((hit) => {
      const [file, line, column, ...rest] = hit.split("\0");
      return rest.length
        ? [
            {
              file,
              line: Number(line),
              column: Number(column),
              text: rest.join("\0"),
            },
          ]
        : [];
    });
  }
}

/** Folders before the files beside them, as a tree shows them. */
export function order(a: string, b: string): number {
  const left = a.split("/"),
    right = b.split("/");
  for (let i = 0; ; i++) {
    const last = i === left.length - 1,
      end = i === right.length - 1;
    if (left[i] !== right[i]) {
      if (last !== end) return last ? 1 : -1;
      return left[i] < right[i] ? -1 : 1;
    }
    if (last || end) return left.length - right.length;
  }
}
/** Lines that all end in `\r\n` are edited without it, and get it back. */
function normal(raw: string): { text: string; crlf?: boolean } {
  if (!raw.includes("\r\n") || /(?:^|[^\r])\n/.test(raw)) return { text: raw };
  return { text: raw.replaceAll("\r\n", "\n"), crlf: true };
}
