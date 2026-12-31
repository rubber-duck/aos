import type { Context, Json, ObjectValue } from "@aos";
import type {
  AgentEntry,
  By,
  ChangeEntry,
  CommentEntry,
  FileEntry,
  Happened,
  MarkEntry,
  Problem,
  ProjectEntry,
  ProposalEntry,
  Range,
  Round,
  Row,
  ShowEntry,
  Token,
  UserEntry,
} from "@aos/code-editor";
import { Buffer } from "./buffer";
import type { SideRoom } from "./side";

/** What the user looks at: the code, or first at a list that leads there. */
export type Page = "code" | "list";
export type Side = "review" | "files" | "problems" | "results" | "history";
export type Input = "comment" | "reply" | "find" | "compare" | "create";
export type Item = {
  name: string;
  kind: "file" | "directory";
  files?: number;
  changed?: number;
  status?: ChangeEntry["status"];
};
/** Something that a file declares, and how deep within others. */
export type Declared = {
  name: string;
  kind: string;
  depth: number;
  range: Range;
  /** Where its name is. */
  selection: Range;
};
/** One place in a list of places, or a line that only says something. */
export type Found = {
  file?: string;
  range?: Range;
  text: string;
  detail?: string;
  depth?: number;
};
export type Diff = {
  file: string;
  /** Changes since the base or the disk, or what a proposal would do. */
  of: "base" | "disk" | { proposal: string };
  key: string;
  rows: Row[];
  added: number;
  removed: number;
  /** The colours of each row, once somebody has looked at them. */
  colours?: Token[][];
  fresh?: boolean;
};
export type Notice = {
  text: string;
  bad?: boolean;
  actions?: { action: string; label: string }[];
};
type Reply = ObjectValue & { status?: string; error?: string };

export const nameOf = (by: By) =>
  by.kind === "agent" ? by.name : by.kind === "user" ? "You" : "The disk";
/** What waits while the user types, in words. */
export const offered = ({ by, file, range, note }: ShowEntry): string =>
  by.kind === "user"
    ? `${note ?? file} is laid out`
    : `${nameOf(by)} wants to show you ${file}:${spanOf(range)}${note ? ` · ${note}` : ""}`;
export const lineRange = (from: number, to = from): Range => ({
  start: { line: from, column: 1 },
  end: { line: to, column: 1_000_000 },
});
/** The last line of a range that has something of it. */
export const lastOf = ({ start, end }: Range): number =>
  end.column === 1 && end.line > start.line ? end.line - 1 : end.line;
/** Lines as people write them. */
export const spanOf = (range: Range): string => {
  const { line } = range.start;
  const last = lastOf(range);
  return last > line ? `${line}–${last}` : `${line}`;
};
/** What an agent did last, which stays true when it stops. */
export const did: Record<AgentEntry["doing"], string> = {
  reading: "read",
  showing: "showed",
  commenting: "commented on",
  proposing: "proposed a change at",
  editing: "edited",
};
/** What the language service calls a function that has no name. */
const nameless = /^<|\bcallback$/;
/** Within a symbol only what one can go through on its own is worth a line. */
const within = /^(?:method|constructor|function|class|enum|interface)$/;
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);

/** Whether one cursor of the session is behind another, or from another run. */
function after(cursor: string, other: string): boolean {
  const [epoch, at] = cursor.split("/");
  const [run, since] = other.split("/");
  // Within an entry that comes in pieces, the cursor says so behind a plus.
  return epoch !== run || parseInt(at, 10) > parseInt(since, 10);
}

/**
 * What this screen shows of the shared session. The session's entries, texts
 * and comparisons come from the server. How far something is scrolled and what
 * is unfolded belongs to this screen alone.
 */
export class Editor {
  /** Everything the session told, by its key. */
  readonly entries = new Map<string, unknown>();
  readonly buffers = new Map<string, Buffer>();
  readonly folders = new Map<string, Item[]>();
  readonly unfolded = new Set<string>([""]);
  file: string | null = null;
  /** Sections stand beside each other in place of one text, see board.ts. */
  surface = false;
  /** The section that the user is in. */
  section: string | undefined;
  view: "code" | "changes" = "code";
  /** The comparison in view, and the one that marks changed lines. */
  diff: Diff | undefined;
  changes: Diff | undefined;
  page: Page = "code";
  /** Only the text shows, and one line that names it. */
  bare = false;
  /** How much of the navigator fits, and whether it has a place of its own. */
  room: SideRoom = { rows: 20, columns: 38, docked: true, covers: 0 };
  /** The user has closed the navigator, although it has a place of its own. */
  closed = false;
  /** What the files declare that are unfolded in the tree, or why nobody knows. */
  readonly outlines = new Map<string, Declared[]>();
  readonly unlisted = new Map<string, string>();
  readonly outlined = new Set<string>();
  /** The press that has just unfolded something in the tree. */
  unfolding: string | undefined;
  side: Side = "files";
  listing: "files" | "changed" = "files";
  scroll: Record<string, number> = {};
  input: Input = "comment";
  /** The comment that the input line answers. */
  thread: string | undefined;
  /** Whether the keyboard is in the text. */
  typing = false;
  notice: Notice | undefined;
  /** A place that an agent wants to show while the user types. */
  offer: ShowEntry | undefined;
  /** The place that an agent has just shown. */
  shown: ShowEntry | undefined;
  results: {
    title: string;
    items: Found[];
    busy?: boolean;
    at: number;
    /** What leads to these places, or what they lead to. */
    how?: ObjectValue;
  } = {
    title: "Nothing searched yet",
    items: [],
    at: 0,
  };
  history: Happened[] = [];
  /** Names the project-wide list of problems. */
  problems: Problem[] = [];
  /** The caret can be out of view. */
  covered = false;
  /** The lines that fit, as they were drawn last. */
  span: [number, number] = [1, 1];
  /** What was copied here last, for a screen that has no clipboard to paste. */
  clipboard = "";
  loaded = false;
  /** The files that changed, once somebody has asked for them. */
  private altered: [string, ChangeEntry][] | undefined;
  private cursor = "";
  /** The pieces of an entry that is larger than a message. */
  private pieces = "";
  /** Said while the session does not answer. */
  private silent: Notice | undefined;
  private stopped = false;
  private readonly screen = Math.random().toString(36).slice(2);
  private readonly busy = new Map<string, Promise<void>>();
  private painting = false;
  private unpainted = false;
  private sparing = 0;
  private readonly waiting: { file: string; go: () => void }[] = [];
  /** The files that are in view. They come before all others. */
  seeing: ReadonlySet<string> = new Set();
  /** Texts that may have nothing to do with what this screen has. */
  private readonly stale = new Set<string>();
  private readonly again = new Set<string>();
  /** Not everything has come since the session began anew. */
  private fresh = false;
  private told = "";
  private seenShow = 0;
  private edited = 0;

  constructor(
    private readonly ctx: Context,
    private readonly settled: () => boolean,
  ) {}

  /** Whether the navigator is open. */
  get listed(): boolean {
    // Without the panels of one file, only it can say what became of a press.
    const said = this.surface && !!this.notice;
    const stays = this.room.docked && !this.bare && !this.closed;
    return stays || said || this.page === "list";
  }
  /** The file that shows while there is one text. A comparison can be of one
   * that is gone, and so not of the one that is open. */
  get displayed(): string | null {
    return (this.view === "changes" && this.diff?.file) || this.file;
  }
  get project(): ProjectEntry | undefined {
    return this.entries.get("project") as ProjectEntry | undefined;
  }
  /** Where the session has the user, which this screen can be ahead of. */
  private get user(): UserEntry | undefined {
    return this.entries.get("user") as UserEntry | undefined;
  }
  get buffer(): Buffer | undefined {
    return this.file === null ? undefined : this.buffers.get(this.file);
  }
  state(file: string): FileEntry | undefined {
    return this.entries.get(`file/${file}`) as FileEntry | undefined;
  }
  change(file: string): ChangeEntry | undefined {
    return this.entries.get(`change/${file}`) as ChangeEntry | undefined;
  }
  /** All files that changed, by their path. */
  get changed(): readonly [string, ChangeEntry][] {
    this.altered ??= this.all<ChangeEntry>("change/").sort(([a], [b]) =>
      a < b ? -1 : 1,
    );
    return this.altered;
  }
  all<T>(kind: string): [string, T][] {
    const found: [string, T][] = [];
    for (const [key, value] of this.entries)
      if (key.startsWith(kind))
        found.push([key.slice(kind.length), value as T]);
    return found;
  }
  get tabs(): string[] {
    return this.all<FileEntry>("file/")
      .filter(([, entry]) => entry.tab !== null)
      .sort(([, a], [, b]) => Number(a.tab) - Number(b.tab))
      .map(([file]) => file);
  }
  get proposals(): [string, ProposalEntry][] {
    return this.all<ProposalEntry>("proposal/");
  }
  get comments(): [string, CommentEntry][] {
    return this.all<CommentEntry>("comment/");
  }
  get marks(): [string, MarkEntry][] {
    return this.all<MarkEntry>("mark/");
  }
  get agents(): [string, AgentEntry][] {
    return this.all<AgentEntry>("agent/");
  }

  // The session, through the services of the host.

  private call(action: string, data: ObjectValue): Promise<Reply> {
    return this.ctx.call(String(this.ctx.options.services), "app.call", {
      path: "session",
      action,
      data,
    }) as Promise<Reply>;
  }
  read(data: ObjectValue): Promise<Reply> {
    return this.call("editor.read", data);
  }
  /** Do what the user asked for, and say it if that is not possible. */
  async act(data: ObjectValue): Promise<Reply | undefined> {
    try {
      const reply = await this.call("editor.act", data);
      if (reply.status === "ok") return reply;
      this.notice = { text: String(reply.error ?? reply.status), bad: true };
    } catch (error) {
      this.fail(error);
    }
  }
  private fail(error: unknown): void {
    console.warn("The code editor did not answer", error);
    this.silent = { text: "The server did not answer", bad: true };
    this.notice = this.silent;
  }
  repaint(): void {
    if (this.stopped || !this.settled()) return;
    // One on its way is enough, and one after it for what came meanwhile.
    this.unpainted = this.painting;
    if (this.painting) return;
    this.painting = true;
    void this.ctx
      .call(String(this.ctx.options.services), "app.invalidate", {})
      .catch(() => {})
      .finally(() => {
        this.painting = false;
        if (this.unpainted) this.repaint();
      });
  }
  /**
   * Work that goes on in the background, one at a time for each `name`. When it
   * is asked for again meanwhile, it runs once more.
   */
  later(name: string, work: () => Promise<unknown>): Promise<void> {
    const running = this.busy.get(name);
    if (running) {
      this.again.add(name);
      return running;
    }
    const run = (async () => {
      do {
        this.again.delete(name);
        await work();
      } while (this.again.has(name) && !this.stopped);
    })()
      // Without the server it goes on once that is back.
      .catch((error) => console.warn(`Could not go on with ${name}`, error))
      .finally(() => {
        this.busy.delete(name);
        this.repaint();
      });
    this.busy.set(name, run);
    return run;
  }

  /**
   * Take a turn at something that nobody waits for. There can be as much of it
   * as there are sections, and the host takes only so many requests at once.
   */
  async spare<T>(file: string, work: () => Promise<T>): Promise<T> {
    if (this.sparing < 6) this.sparing++;
    else await new Promise<void>((go) => this.waiting.push({ file, go }));
    try {
      return await work();
    } finally {
      // Whoever comes next has this turn.
      const { waiting } = this;
      const seen = waiting.findIndex((one) => this.seeing.has(one.file));
      const [next] = waiting.splice(Math.max(0, seen), 1);
      if (next) next.go();
      else this.sparing--;
    }
  }

  async start(): Promise<void> {
    await this.follow();
  }
  private follow(): Promise<Reply> {
    return this.call("editor.subscribe", {
      ...(this.cursor && { after: this.cursor }),
    });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await this.call("editor.unsubscribe", {}).catch(() => {});
  }

  /** News of the session, or that the link to it is back. */
  async event(data: ObjectValue): Promise<void> {
    if (data.resume) {
      await this.follow();
      for (const file of this.buffers.keys()) this.renew(file);
      this.refresh();
      return;
    }
    const entries = data.entries as Record<string, unknown>;
    const reset = data.reset === true;
    if (reset) {
      this.entries.clear();
      this.altered = undefined;
      this.folders.clear();
      // What this screen had may be from before the server started again.
      for (const file of this.buffers.keys()) this.stale.add(file);
    }
    const piece = data.piece as
      | { key: string; at: number; text: string; end: boolean }
      | undefined;
    if (piece) {
      if (piece.at === 0) this.pieces = "";
      else if (piece.at !== this.pieces.length) {
        // One is missing, so everything comes again.
        this.cursor = "";
        await this.follow();
        return;
      }
      this.pieces += piece.text;
      if (piece.end) entries[piece.key] = JSON.parse(this.pieces);
    }
    this.cursor = String(data.cursor);
    let changed = reset,
      reviewed = reset;
    for (const [key, value] of Object.entries(entries)) {
      if (value === null) this.entries.delete(key);
      else this.entries.set(key, value);
      const [kind] = key.split("/", 1);
      const name = key.slice(kind.length + 1);
      if (kind === "change" || kind === "project") changed = true;
      if (kind === "change") this.altered = undefined;
      if (kind === "mark" || kind === "comment" || kind === "proposal")
        reviewed = true;
      if (kind === "file") {
        if (this.outlined.has(name)) this.outline(name);
        const buffer = this.buffers.get(name);
        if (value && buffer) this.renew(name);
        else if (buffer && after(this.cursor, buffer.since)) buffer.gone = true;
        if (name === this.file) reviewed = true;
      }
    }
    if (reset) {
      this.told = "";
      this.fresh = true;
    }
    const more = data.more === true;
    if (this.fresh && !more) {
      this.fresh = false;
      for (const [file, buffer] of this.buffers)
        if (!this.state(file)) buffer.gone = true;
    }
    const { user } = this;
    const show = this.entries.get("show") as ShowEntry | undefined;
    if (!this.loaded && !more) {
      this.loaded = true;
      this.seenShow = show?.id ?? 0;
      if (user) await this.arrive(user);
      // With nothing to look at, the list says what there is.
      if (this.file === null) this.page = "list";
    } else if (this.buffer?.gone && !more) {
      // Another screen has closed it.
      if (user && user.file !== this.file) await this.arrive(user);
      else this.file = null;
    } else if (show && show.id !== this.seenShow && !reset) {
      this.seenShow = show.id;
      await this.showing(show);
    }
    if (changed) this.refresh();
    if (reviewed) this.compare();
  }

  /** Read again what the lists show. */
  refresh(): void {
    void this.later("folders", async () => {
      for (const folder of [...this.unfolded]) await this.list(folder);
    });
    for (const file of this.outlined) this.outline(file);
    if (this.side === "problems") this.findProblems();
    if (this.side === "history") this.findHistory();
    this.compare();
  }
  /** List what a file declares, as long as it is unfolded in the tree. */
  outline(file: string): void {
    void this.later(`outline ${file}`, async () => {
      if (!this.outlined.has(file)) return;
      try {
        const { list } = await this.pages({ op: "outline", file });
        const all = list as unknown as Declared[];
        this.outlines.set(
          file,
          all.filter(
            ({ name, kind, depth }) =>
              !nameless.test(name) &&
              (!depth || (depth === 1 && within.test(kind))),
          ),
        );
        this.unlisted.delete(file);
      } catch (error) {
        // It is asked again with the next news, and when the link is back.
        const why = error instanceof Error ? error.message : String(error);
        this.unlisted.set(file, why);
      }
    });
  }
  /** What the caret is in, the smallest one that the tree lists. */
  symbolAt(file: string): Declared | undefined {
    const { buffer } = this;
    if (buffer?.file !== file) return;
    const { line } = buffer.lines.point(buffer.head);
    return this.outlines
      .get(file)
      ?.filter(
        ({ range }) => range.start.line <= line && line <= range.end.line,
      )
      .at(-1);
  }
  async pages(
    data: ObjectValue,
    items = "items",
  ): Promise<{ list: ObjectValue[]; last: Reply }> {
    const list: ObjectValue[] = [];
    let cursor: Json | undefined;
    for (;;) {
      const last = await this.read(
        cursor === undefined ? data : { ...data, cursor },
      );
      if (last.status !== "ok") throw new Error(String(last.error));
      list.push(...(last[items] as ObjectValue[]));
      if (last.next === undefined) return { list, last };
      cursor = last.next;
    }
  }
  private async list(directory: string): Promise<void> {
    const { list } = await this.pages({ op: "tree", directory });
    this.folders.set(directory, list as unknown as Item[]);
  }
  findProblems(): void {
    void this.later("problems", async () => {
      const { list } = await this.pages({ op: "problems" });
      this.problems = list as unknown as Problem[];
    });
  }
  findHistory(): void {
    void this.later("history", async () => {
      const reply = await this.read({ op: "history" });
      this.history = (reply.items ?? []) as unknown as Happened[];
    });
  }

  // Texts.

  /** Send what the user typed, and get what others did. */
  sync(file: string): Promise<void> {
    return this.later(`text ${file}`, async () => {
      const buffer = this.buffers.get(file);
      if (!buffer || buffer.gone) return;
      try {
        await this.exchange(buffer);
      } catch (error) {
        // The letters stay, and go out with the next ones.
        if (!buffer.settled) this.fail(error);
        throw error;
      }
      if (this.notice && this.notice === this.silent) this.notice = undefined;
      await this.check(buffer);
      if (file === this.file) this.compare();
      this.tell();
    });
  }
  /** The text where the user is comes before all others. */
  private renew(file: string): void {
    if (file === this.file) void this.sync(file);
    else void this.spare(file, () => this.sync(file));
  }
  private async exchange(buffer: Buffer): Promise<void> {
    const { file } = buffer;
    // A round on its way says first whether the session has it.
    if (this.stale.delete(file) && buffer.settled) await this.reload(buffer);
    while (!buffer.settled || buffer.busy) {
      const { edits, ...round } = buffer.next();
      const reply = await this.call("editor.act", {
        op: "edit",
        file,
        screen: this.screen,
        ...round,
        edits: edits as unknown as Json,
      });
      // The text went on without this round. Its letters go where they belong
      // now, unless somebody changed the same ones.
      if (reply.status === "stale") await this.reload(buffer, false);
      else if (reply.status !== "ok") {
        buffer.refuse();
        await this.reload(buffer);
        this.notice = {
          text: `Not written: ${reply.error ?? reply.status}`,
          bad: true,
        };
      } else if (reply.reset) await this.reload(buffer);
      else {
        const over = (reply.over ?? []) as unknown as Round[];
        if (!buffer.taken(Number(reply.version), over)) this.collided(file);
      }
    }
    const entry = this.state(file);
    if (entry && entry.version > buffer.version) {
      const after = buffer.version;
      const reply = await this.read({ op: "edits", file, after });
      if (reply.status !== "ok" || reply.reset) await this.reload(buffer);
      else if (!buffer.merge(reply.rounds as unknown as Round[]))
        this.collided(file);
      if (!buffer.settled) this.again.add(`text ${file}`);
    }
  }
  private collided(file: string): void {
    this.notice = {
      text: `${file} was changed at the same place. Your last letters are gone.`,
      bad: true,
    };
  }
  private async text(file: string): Promise<{ text: string; version: number }> {
    for (;;) {
      let reply = await this.read({ op: "text", file });
      if (reply.status !== "ok") throw new Error(String(reply.error));
      const version = Number(reply.version);
      let text = String(reply.text);
      while (reply.next !== undefined) {
        reply = await this.read({ op: "text", file, version, at: reply.next });
        if (reply.status !== "ok") break;
        text += String(reply.text);
      }
      if (reply.status === "ok") return { text, version };
      // Somebody wrote in it meanwhile, so begin again.
      if (reply.status !== "stale") throw new Error(String(reply.error));
    }
  }
  private async reload(buffer: Buffer, has = true): Promise<void> {
    const { text, version } = await this.text(buffer.file);
    if (!buffer.adopt(text, version, has)) this.collided(buffer.file);
  }
  private async check(buffer: Buffer): Promise<void> {
    const { file } = buffer;
    const known = this.state(file)?.problems;
    if (known?.state !== "checked") return;
    const { version, errors, warnings } = known;
    if (version !== buffer.version || version === buffer.checked) return;
    if (!errors && !warnings) {
      buffer.place(version, []);
      return;
    }
    const { list, last } = await this.pages({ op: "problems", file });
    buffer.place(Number(last.version), list as unknown as Problem[]);
  }

  /** Compare what is in view, and mark the lines that changed. */
  compare(): void {
    void this.later("compare", async () => {
      const buffer = this.buffer;
      const { file, view, diff } = this;
      if (file && this.entries.has(`change/${file}`) && this.project?.git) {
        if (!buffer || buffer.settled) {
          const next = await this.difference(file, "base", this.changes);
          if (this.file === file) this.changes = next;
        }
      } else this.changes = undefined;
      if (view !== "changes" || !diff) return;
      const of = diff.of;
      if (
        typeof of === "object" &&
        !this.entries.has(`proposal/${of.proposal}`)
      )
        return;
      const next =
        of === "base" && this.changes?.file === diff.file
          ? this.changes
          : await this.difference(diff.file, of, diff);
      if (this.diff === diff) this.diff = next;
    });
  }
  /** Names a comparison of the texts as they are now. */
  keyOf(file: string, of: Diff["of"]): string {
    return JSON.stringify([
      file,
      of,
      this.state(file)?.version ?? 0,
      of === "base" ? (this.project?.base ?? null) : null,
      of === "disk" ? this.state(file)?.disk : null,
      typeof of === "object"
        ? this.entries.get(`proposal/${of.proposal}`)
        : null,
    ]);
  }
  async difference(
    file: string,
    of: Diff["of"],
    old: Diff | undefined,
  ): Promise<Diff> {
    const key = this.keyOf(file, of);
    if (old?.key === key) return old;
    const { list, last } = await this.pages(
      {
        op: "diff",
        file,
        ...(typeof of === "string" ? { against: of } : of),
      },
      "rows",
    );
    return {
      file,
      of,
      key,
      rows: list as unknown as Row[],
      added: Number(last.added),
      removed: Number(last.removed),
      ...(last.new === true && { fresh: true }),
    };
  }

  // Where the user is.

  /** Tell the session where the user is, once it has the text for it. */
  tell(): void {
    if (this.place()) void this.later("place", () => this.report());
  }
  private place(): ObjectValue | undefined {
    const buffer = this.buffer;
    if (!buffer?.settled || buffer.gone) return;
    const [from, to] = this.span;
    const folded = buffer.folds.blocks
      .filter((block) => block.to > from && block.from < to)
      .map((block) => ({ from: block.from + 1, to: block.to }));
    const place = {
      op: "view",
      file: buffer.file,
      anchor: buffer.lines.point(buffer.anchor),
      head: buffer.lines.point(buffer.head),
      from,
      to,
      folded: this.view === "code" ? folded : [],
      view: this.view,
      typing: this.typing,
      ...(this.section && { section: this.section }),
    };
    return JSON.stringify(place) === this.told
      ? undefined
      : (place as unknown as ObjectValue);
  }
  private async report(): Promise<void> {
    for (let place = this.place(); place; place = this.place()) {
      this.told = JSON.stringify(place);
      await this.call("editor.act", place);
    }
  }
  /** Show a file here. The session knows of it already. */
  async arrive(user: UserEntry, cursor = this.cursor): Promise<void> {
    const { file } = user;
    this.offer = undefined;
    this.section = user.section;
    if (file === null) {
      this.file = null;
      return;
    }
    if (this.buffers.get(file)?.gone ?? true)
      try {
        await this.fetch(file);
      } catch (error) {
        this.notice = {
          text: error instanceof Error ? error.message : String(error),
          bad: true,
        };
        return;
      }
    if (file !== this.file) {
      this.changes = undefined;
      this.shown = undefined;
    }
    this.file = file;
    this.view = "code";
    this.page = "code";
    const buffer = this.buffer as Buffer;
    buffer.since = cursor;
    const at = (point: UserEntry["head"]) => buffer.lines.offset(point);
    buffer.select(at(user.anchor), at(user.head));
    this.uncover();
    void this.sync(file);
    this.reveal(file);
    this.compare();
    for (const [name, { gone }] of this.buffers)
      if (gone && name !== file) this.buffers.delete(name);
  }
  private async fetch(file: string): Promise<void> {
    const { text, version } = await this.text(file);
    this.buffers.set(file, new Buffer(file, text, version));
  }
  /** Have a text that shows without being the one that is open. */
  need(file: string): Buffer | undefined {
    const buffer = this.buffers.get(file);
    if (buffer && !buffer.gone) return buffer;
    if (this.state(file))
      void this.later(`need ${file}`, async () => {
        if (this.buffers.get(file)?.gone ?? true)
          await this.spare(file, () => this.fetch(file));
        // It can have gone on meanwhile, and has its problems still to come.
        this.renew(file);
      });
  }
  /** Bring the caret into view with the next picture, which knows its size. */
  uncover(): void {
    this.covered = true;
  }
  /** Unfold the folders above a file. */
  private reveal(file: string): void {
    let folder = parentOf(file).replace(/\/$/, "");
    let missing = false;
    for (;;) {
      if (!this.unfolded.has(folder)) missing = true;
      this.unfolded.add(folder);
      if (!folder) break;
      folder = parentOf(folder).replace(/\/$/, "");
    }
    this.scroll.reveal = 1;
    if (missing || !this.folders.size) this.refresh();
  }
  /** On the surface `how` says what leads there, or that it comes from a list. */
  async open(
    file: string,
    range?: Range,
    shown = false,
    how?: ObjectValue,
  ): Promise<boolean> {
    // The way back leads to where the user is now.
    void this.report();
    const reply = await this.act({
      op: "open",
      file,
      ...(range && { range: range as unknown as Json }),
      ...(shown && { shown }),
      // What nothing leads to comes from a list.
      ...(this.surface && { surface: how ?? { passing: true } }),
    });
    if (reply) await this.land(reply);
    return !!reply;
  }
  async travel(op: "back" | "forward"): Promise<void> {
    const reply = await this.act({ op, surface: this.surface });
    if (reply?.moved) await this.land(reply);
  }
  /** Go where an answer of the session says. It can be ahead of the news. */
  land({ user, cursor }: Reply): Promise<void> {
    return this.arrive(user as unknown as UserEntry, String(cursor));
  }
  /** An agent shows a place. It never takes the text from under a hand. */
  private async showing(show: ShowEntry): Promise<void> {
    if (this.typing && Date.now() - this.edited < 5000) {
      this.offer = show;
      return;
    }
    await this.goto(show);
  }
  async goto(show: ShowEntry): Promise<void> {
    const { file, range } = show;
    // Only the surface can show how sections belong together.
    if (show.flow) {
      this.surface = true;
      this.side = "review";
    }
    const start = { start: range.start, end: range.start };
    if (await this.open(file, start, true)) {
      const { buffer } = this;
      const [from, to] = [range.start.line, lastOf(range)];
      if (show.alone && !this.surface) buffer?.foldAround(from, to);
      else buffer?.unfold(from, to);
      // A flow says in its sections what they are about.
      this.shown = show.flow ? undefined : show;
      this.uncover();
    }
  }
  /** The user changed the text here. */
  wrote(): void {
    this.edited = Date.now();
    this.notice = undefined;
    this.shown = undefined;
    this.uncover();
    if (this.file) void this.sync(this.file);
  }
  /** Wait until the session has everything that was typed. */
  async flush(file: string): Promise<boolean> {
    const buffer = this.buffers.get(file);
    if (buffer && !buffer.settled) await this.sync(file);
    const settled = buffer?.settled ?? true;
    if (!settled && !this.notice)
      this.notice = {
        text: "The server does not have your last letters yet",
        bad: true,
      };
    return settled;
  }

  /** Ask the language service about the place of the caret. */
  ask(
    op: "definition" | "type" | "references" | "implementations" | "inspect",
  ): void {
    const { buffer } = this;
    if (!buffer) return;
    const { file } = buffer;
    const { line, column } = buffer.lines.point(buffer.head);
    const title = {
      definition: "Definition",
      type: "Type",
      references: "References",
      implementations: "Implementations",
      inspect: "What it is",
    }[op];
    const { section } = this;
    const uses = op === "references" || op === "implementations";
    const how = section && {
      ...(uses ? { to: section } : { from: { section, line } }),
    };
    const work = async () => {
      if (!(await this.flush(file))) throw new Error("No connection");
      const at = { op, file, line, column };
      if (op === "inspect") {
        const reply = await this.read(at);
        if (reply.status !== "ok") throw new Error(String(reply.error));
        return String(reply.documentation)
          .split("\n")
          .filter((text) => !/^\s*(```.*)?$/.test(text))
          .map((text) => ({ text }));
      }
      const { list } = await this.pages(at);
      return list.map(found);
    };
    this.search(title, work, true, how || undefined);
  }
  /** How many searches have gone to the only place that they found. */
  found = 0;
  /** Whether the last search did. */
  opened: Promise<boolean> = Promise.resolve(false);
  /** Fill the list of results. A single place opens at once. */
  search(
    title: string,
    work: () => Promise<Found[]>,
    choose = true,
    how?: ObjectValue,
  ): void {
    const mine = { title, items: [], busy: true, at: 0 };
    this.results = mine;
    this.scroll["side/results"] = 0;
    if (!choose) this.side = "results";
    this.opened = work()
      .then(async (items) => {
        if (this.results !== mine) return false;
        this.results = { title, items, at: 0, ...(how && { how }) };
        const [only] = items;
        if (choose && items.length === 1 && only.file) {
          if (this.input === "find") this.input = "comment";
          const open = await this.open(only.file, only.range, false, how);
          if (open) this.found++;
          return open;
        }
        this.side = "results";
        this.page = "list";
        return false;
      })
      .catch((error) => {
        if (this.results !== mine) return false;
        this.side = "results";
        this.page = "list";
        const text = error instanceof Error ? error.message : String(error);
        this.results = { title, items: [{ text }], at: 0 };
        return false;
      })
      .finally(() => this.repaint());
  }
  find(query: string): boolean {
    const [, line] = /^:(\d+)$/.exec(query) ?? [];
    if (line) {
      if (!this.buffer) return false;
      const at = { line: Number(line), column: 1 };
      this.input = "comment";
      this.opened = this.open(this.buffer.file, { start: at, end: at });
      void this.opened.then(() => this.repaint());
      return true;
    }
    const rest = query.slice(1).trim();
    if (/^[@/]/.test(query) && !rest) return false;
    if (query.startsWith("@"))
      this.search(`Symbols like ${rest}`, async () => {
        const { list } = await this.pages({ op: "symbols", query: rest });
        return list.map(found);
      });
    else if (query.startsWith("/"))
      this.search(
        `Lines with ${rest}`,
        async () => {
          const { list } = await this.pages({ op: "search", query: rest });
          return list.map((item) => ({
            file: String(item.file),
            range: lineRange(Number(item.line)),
            text: String(item.text),
            detail: `${item.file}:${item.line}`,
          }));
        },
        false,
      );
    else {
      // Compilers and people name a place as file:line:column.
      const [, name, row, column] =
        /^(.*?):(\d+)(?::(\d+))?$/.exec(query) ?? [];
      const at = { line: Number(row), column: Number(column ?? 1) };
      this.search(`Files like ${name ?? query}`, async () => {
        const { list } = await this.pages({
          op: "files",
          query: name ?? query,
        });
        return list.map((file) => ({
          file: String(file),
          ...(name && { range: { start: at, end: at } }),
          text: String(file).slice(parentOf(String(file)).length),
          detail: String(file),
        }));
      });
    }
    return true;
  }
}

export function found(item: ObjectValue): Found {
  const range = item.range as unknown as Range;
  // What lies outside of the project cannot open here.
  const place = item.external
    ? {}
    : {
        file: String(item.file),
        range: { start: range.start, end: range.end },
      };
  return {
    ...place,
    text: String(item.text ?? item.name ?? item.file),
    detail: `${item.file}:${range.start.line}`,
  };
}
