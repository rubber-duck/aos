import type { Json, ObjectValue } from "@aos";
import { compare, revision, splitLines } from "./diff";
import type {
  By,
  ChangeState,
  Entries,
  Happened,
  ProposalEntry,
  Round,
  Topic,
  UserEntry,
} from "./protocol";
import { languageOf } from "./syntax";
import {
  applyEdits,
  type Edit,
  fitting,
  invert,
  Lines,
  moved,
  ordered,
  type Range,
  rebase,
  whole,
} from "./text";

/** A request that cannot be done as it is. The status tells a program why. */
export class Refused extends Error {
  constructor(
    readonly status: "stale" | "conflict" | "missing" | "refused",
    message: string,
  ) {
    super(message);
  }
}

/** A text on the disk. Its lines end in `\n` here, also where the file has
 * `\r\n` everywhere. The hash is the one of the file. */
export type Saved = { text: string; hash: string; crlf?: boolean };

/** A place that stays with its code while the text around it changes. */
type Anchor = { file: string; start: number; end: number; quote: string };
type Step = { edits: Edit[]; group: string };
export type Doc = {
  file: string;
  text: string;
  lines: Lines;
  /** It never stands for two different texts of a file, also in a later run. */
  version: number;
  /** The text on the disk that this one goes on from. A new file has none. */
  saved: Saved | null;
  /** What another program wrote there since, while this text had changes of its
   * own. With null it deleted the file. */
  theirs?: Saved | null;
  /** Who has changed something that is not saved. */
  writers: Set<string>;
  tab: number | null;
  rounds: Round[];
  /** The first version whose rounds are still here. */
  since: number;
  undo: Map<string, Step[]>;
  redo: Map<string, Step[]>;
  /** The newest edit of each screen, by the screen's own count. */
  last: Map<string, { round: number; version: number }>;
};
export type Mark = Anchor & { id: string; by: By; note: string; lost: boolean };
export type Comment = Anchor & {
  id: string;
  by: By;
  text: string;
  thread: string | null;
  resolved: boolean;
  at: number;
  lost: boolean;
};
type Change = {
  edit: Edit;
  quote: string;
  state: ChangeState["state"];
  /** The text before and behind it, while the file is not loaded. */
  around?: [string, string];
};
/** How much of it. */
const near = 200;
export type Proposal = {
  id: string;
  by: By;
  title: string;
  note?: string;
  state: ProposalEntry["state"];
  checks: ProposalEntry["checks"];
  files: { file: string; changes: Change[] }[];
};
export type Agent = {
  id: string;
  name: string;
  address: string;
  file: string | null;
  from: number;
  to: number;
  doing: "reading" | "showing" | "commenting" | "proposing" | "editing";
  at: number;
  follows: Topic[];
};
export type Place = { file: string; start: number; end: number };

/** Whoever has places in the texts, besides marks and comments. */
export interface Follower {
  /** Whether it needs the text of a file. */
  needs(file: string): boolean;
  loaded(doc: Doc): void;
  moved(doc: Doc, edits: Edit[]): void;
  /** Tell readers where its places are now. */
  shown(doc: Doc): void;
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
export const author = (by: By) => (by.kind === "agent" ? by.address : by.kind);
export const authorName = (by: By) =>
  by.kind === "agent"
    ? by.name
    : by.kind === "user"
      ? "You"
      : "Another program";

/** The shared state of one review. It does no input or output of its own. */
export class Review {
  readonly docs = new Map<string, Doc>();
  readonly marks = new Map<string, Mark>();
  readonly comments = new Map<string, Comment>();
  readonly proposals = new Map<string, Proposal>();
  readonly agents = new Map<string, Agent>();
  readonly happened: Happened[] = [];
  readonly followers: Follower[] = [];
  user: Place & {
    /** The section of the surface that the user is in, see surface.ts. */
    section?: string;
    from: number;
    to: number;
    folded: UserEntry["folded"];
    view: "code" | "changes";
    typing: boolean;
  } = {
    file: "",
    start: 0,
    end: 0,
    from: 1,
    to: 1,
    folded: [],
    view: "code",
    typing: false,
  };
  private readonly entries = new Map<
    string,
    { revision: number; value: Json }
  >();
  private serial = 0;
  private back: Place[] = [];
  private forward: Place[] = [];
  /** What a file was when it was let go of. The same text is the same version. */
  private readonly left = new Map<
    string,
    Pick<Doc, "version" | "last"> & { hash: string }
  >();
  /** The newest version of any text, also in earlier runs. */
  newest = 0;
  revision = 0;

  constructor(
    /** Names this run. A cursor of another run starts from the beginning. */
    readonly epoch: string,
    private readonly changed: () => void = () => {},
  ) {}

  id(): string {
    return String(++this.serial);
  }

  // What readers see.

  set<K extends keyof Entries & string>(
    key: K,
    value: Entries[K] | null,
  ): void {
    const old = this.entries.get(key);
    if (old ? same(old.value, value) : value === null) return;
    this.entries.set(key, {
      revision: ++this.revision,
      value: value as unknown as Json,
    });
    this.changed();
  }
  get<K extends keyof Entries & string>(key: K): Entries[K] | undefined {
    return (this.entries.get(key)?.value ?? undefined) as
      | Entries[K]
      | undefined;
  }
  /** The keys that begin with `prefix` and still have something. */
  keys(prefix: string): string[] {
    return [...this.entries]
      .filter(([key, { value }]) => value !== null && key.startsWith(prefix))
      .map(([key]) => key);
  }
  get cursor(): string {
    return `${this.epoch}/${this.revision}`;
  }
  /** What changed after a cursor, in the order of the changes, as much as fits
   * one message. `reset` tells a reader to forget what it had. */
  since(
    after: string | undefined,
    room: number,
    measure: (value: unknown) => number,
  ): ObjectValue {
    const [, epoch, at, half, done] =
      /^(.*)\/(\d+)(?:\+(\d+)\.(\d+))?$/.exec(after ?? "") ?? [];
    const known = epoch === this.epoch && Number(at) <= this.revision;
    let last = known ? Number(at) : 0;
    const entries: ObjectValue = {};
    let used = 0,
      more = false;
    const later = [...this.entries]
      .filter(([, e]) => e.revision > last && (known || e.value !== null))
      .sort((a, b) => a[1].revision - b[1].revision);
    for (const [key, { revision, value }] of later) {
      const size = measure({ [key]: value });
      if (used && used + size > room) {
        more = true;
        break;
      }
      if (size > room) {
        // One entry can be larger than a message. It goes in pieces, and the
        // cursor says how far. If it changes meanwhile, it begins again.
        const text = JSON.stringify(value);
        const from = known && Number(half) === revision ? Number(done) : 0;
        const to = fitting(text, from, text.length, room);
        const end = to === text.length;
        return {
          cursor: `${this.epoch}/${end ? revision : `${last}+${revision}.${to}`}`,
          entries,
          piece: { key, at: from, text: text.slice(from, to), end },
          ...((!end || later.at(-1)?.[0] !== key) && { more: true }),
          ...(!known && { reset: true }),
        };
      }
      entries[key] = value;
      used += size;
      last = revision;
    }
    return {
      cursor: `${this.epoch}/${more ? last : this.revision}`,
      entries,
      ...(more && { more }),
      ...(!known && { reset: true }),
    };
  }
  log(
    by: By,
    what: Happened["what"],
    place: Pick<Happened, "file" | "line" | "detail"> = {},
  ) {
    const last = this.happened.at(-1);
    // Typing is one thing that happened, not one for each letter.
    if (
      last &&
      what === "edited" &&
      last.what === what &&
      last.file === place.file &&
      same(last.by, by)
    ) {
      last.at = Date.now();
      last.line = place.line;
      return;
    }
    this.happened.push({
      id: this.happened.length + 1,
      at: Date.now(),
      by,
      what,
      ...place,
    });
  }

  // Text.

  doc(file: string): Doc {
    const doc = this.docs.get(file);
    if (!doc) throw new Refused("missing", `${file} is not open`);
    return doc;
  }
  /** Take a text from the disk, or `null` for a file that is only here yet. */
  load(
    file: string,
    saved: Doc["saved"],
    text = saved?.text ?? "",
    last: Doc["last"] = new Map(),
  ): Doc {
    const left = this.left.get(file);
    const same = !!left && left.hash === saved?.hash && saved.text === text;
    const version = same ? left.version : ++this.newest;
    const doc: Doc = {
      file,
      text,
      lines: new Lines(text),
      version,
      saved,
      writers: new Set(),
      tab: null,
      rounds: [],
      since: version,
      undo: new Map(),
      redo: new Map(),
      last: left ? left.last : last,
    };
    this.docs.set(file, doc);
    for (const anchor of [...this.marks.values(), ...this.comments.values()])
      if (anchor.file === file) anchor.lost = !this.find(doc, anchor);
    for (const proposal of this.proposals.values())
      for (const part of proposal.files)
        if (part.file === file) {
          this.fit(doc, part.changes);
          this.settle(proposal);
        }
    for (const follower of this.followers) follower.loaded(doc);
    this.show(doc);
    return doc;
  }
  /** Find the open changes of a proposal again by the text around them. One
   * that has no certain place must not be accepted at another. */
  private fit(doc: Doc, changes: Change[]): void {
    let last = 0;
    for (const change of changes) {
      const { edit, quote, around } = change;
      if (change.state !== "open" || !around) continue;
      delete change.around;
      const context = around[0] + quote + around[1];
      let at = edit.start - around[0].length;
      if (at < 0 || !doc.text.startsWith(context, at)) {
        at = doc.text.indexOf(context);
        if (at !== -1 && doc.text.indexOf(context, at + 1) !== -1) at = -1;
      }
      const start = at + around[0].length;
      if (at === -1 || start < last) {
        change.state = "outdated";
        continue;
      }
      change.edit = { ...edit, start, end: start + quote.length };
      last = change.edit.end;
    }
  }
  /** The open changes with what is around them, to find them again later. */
  private kept(file: string, changes: Change[]): Change[] {
    const text = this.docs.get(file)?.text;
    if (text === undefined) return changes;
    return changes.map((change) => {
      if (change.state !== "open") return change;
      const { start, end } = change.edit;
      const from = Math.max(0, start - near);
      const around: Change["around"] = [
        text.slice(whole(text, from), start),
        text.slice(end, whole(text, Math.min(text.length, end + near))),
      ];
      return { ...change, around };
    });
  }
  /** The file is gone, so nobody can accept what was proposed for it. */
  outdate(file: string): void {
    for (const proposal of this.proposals.values()) {
      if (proposal.state !== "open") continue;
      for (const part of proposal.files)
        if (part.file === file)
          for (const change of part.changes)
            if (change.state === "open") change.state = "outdated";
      this.settle(proposal);
      this.showProposal(proposal);
    }
  }
  /** Find the code of an anchor in a text that may be another one by now. */
  private find(doc: Doc, anchor: Anchor): boolean {
    const { quote } = anchor;
    if (doc.text.slice(anchor.start, anchor.start + quote.length) !== quote) {
      const before = doc.text.lastIndexOf(quote, anchor.start);
      const after = doc.text.indexOf(quote, anchor.start);
      const near =
        before === -1 ||
        (after !== -1 && after - anchor.start < anchor.start - before)
          ? after
          : before;
      if (near === -1 || !quote.trim()) {
        const at = Math.min(anchor.start, doc.text.length);
        anchor.start = anchor.end = at;
        return false;
      }
      anchor.start = near;
    }
    anchor.end = anchor.start + quote.length;
    return true;
  }
  unsaved(doc: Doc): boolean {
    return doc.saved === null || doc.text !== doc.saved.text;
  }
  /** Whether anything still needs this text here. */
  needed(doc: Doc): boolean {
    return (
      doc.tab !== null ||
      this.unsaved(doc) ||
      [...this.proposals.values()].some(
        (p) => p.state === "open" && p.files.some((f) => f.file === doc.file),
      ) ||
      this.followers.some((follower) => follower.needs(doc.file))
    );
  }
  unload(doc: Doc): void {
    const { file, version, saved, last } = doc;
    for (const { files } of this.proposals.values())
      for (const part of files)
        if (part.file === file) part.changes = this.kept(file, part.changes);
    if (saved && !this.unsaved(doc))
      this.left.set(file, { version, last, hash: saved.hash });
    else this.left.delete(file);
    this.docs.delete(file);
    this.set(`file/${file}`, null);
  }
  /** Publish what is known of a file, and of all that is anchored in it. */
  show(doc: Doc): void {
    const key = `file/${doc.file}` as const;
    const old = this.get(key);
    // Nobody has to know of a text that an agent only reads.
    if (!this.needed(doc) && this.user.file !== doc.file) this.set(key, null);
    else
      this.set(key, {
        version: doc.version,
        language: languageOf(doc.file),
        lines: doc.lines.count,
        length: doc.text.length,
        unsaved: this.unsaved(doc),
        conflict: doc.theirs !== undefined,
        disk: (doc.theirs === undefined ? doc.saved : doc.theirs)?.hash ?? null,
        tab: doc.tab,
        problems: old?.problems ?? {
          state: "none",
          version: 0,
          errors: 0,
          warnings: 0,
        },
      });
    for (const mark of this.marks.values())
      if (mark.file === doc.file) this.showMark(mark);
    for (const comment of this.comments.values())
      if (comment.file === doc.file) this.showComment(comment);
    for (const proposal of this.proposals.values())
      if (proposal.files.some((f) => f.file === doc.file))
        this.showProposal(proposal);
    for (const follower of this.followers) follower.shown(doc);
    if (this.user.file === doc.file) this.showUser();
  }

  /**
   * Change a text. The edits were made for `version`. What others did since
   * moves them, and they are refused if both touched the same characters.
   */
  edit(
    doc: Doc,
    by: By,
    version: number,
    edits: readonly Edit[],
    group = this.id(),
    /** The proposal that this comes from. */
    accepted?: string,
  ): Edit[] {
    const known = this.known(doc, version);
    let result = ordered(
      edits,
      version === doc.version ? doc.text.length : Number.MAX_SAFE_INTEGER,
    );
    for (const round of known) {
      const next = rebase(result, round.edits);
      if (!next)
        throw new Refused(
          "stale",
          `${doc.file} changed there since version ${version}. It is version ${doc.version} now.`,
        );
      result = next;
    }
    result = ordered(result, doc.text.length).filter(
      (e) => doc.text.slice(e.start, e.end) !== e.text,
    );
    if (!result.length) return [];
    const inverse = invert(doc.text, result);
    this.apply(doc, by, result);
    const own = author(by);
    const steps = doc.undo.get(own) ?? [];
    steps.push({ edits: inverse, group });
    doc.undo.set(own, steps);
    doc.redo.delete(own);
    this.log(by, accepted === undefined ? "edited" : "accepted", {
      file: doc.file,
      line: doc.lines.point(result[0].start).line,
      ...(accepted !== undefined && { detail: accepted }),
    });
    return result;
  }
  /** The rounds after a version. */
  known(doc: Doc, version: number): Round[] {
    if (version > doc.version || version < doc.since)
      throw new Refused(
        "stale",
        `Version ${version} of ${doc.file} is not known here. It is version ${doc.version} now.`,
      );
    return doc.rounds.slice(version - doc.since);
  }
  private apply(doc: Doc, by: By, edits: Edit[]): void {
    const own = author(by);
    for (const stacks of [doc.undo, doc.redo])
      for (const [other, steps] of stacks)
        if (other !== own) this.carry(steps, edits);
    doc.text = applyEdits(doc.text, edits);
    doc.lines = new Lines(doc.text);
    doc.version++;
    this.newest = Math.max(this.newest, doc.version);
    doc.rounds.push({ version: doc.version, by, edits });
    if (!this.unsaved(doc)) doc.writers.clear();
    else if (by.kind !== "disk") doc.writers.add(own);
    for (const anchor of [...this.marks.values(), ...this.comments.values()]) {
      if (anchor.file !== doc.file) continue;
      if (anchor.lost) {
        this.retrieve(anchor, edits);
        continue;
      }
      const empty = anchor.start === anchor.end;
      const start = moved(anchor.start, edits, true);
      const end = Math.max(start, moved(anchor.end, edits));
      const quote = doc.text.slice(start, end);
      anchor.start = start;
      anchor.end = end;
      // One that is lost still knows what it was about.
      if (!empty && !quote.trim()) {
        anchor.lost = true;
        anchor.end = start;
      } else anchor.quote = quote;
    }
    for (const proposal of this.proposals.values()) {
      if (proposal.state !== "open") continue;
      for (const { file, changes } of proposal.files) {
        if (file !== doc.file) continue;
        for (const change of changes) {
          if (change.state !== "open") continue;
          const next = rebase([change.edit], edits);
          if (next) change.edit = next[0];
          else change.state = "outdated";
        }
      }
      this.settle(proposal);
    }
    if (this.user.file === doc.file) {
      this.user.start = moved(this.user.start, edits, by.kind === "user");
      this.user.end = moved(this.user.end, edits, by.kind === "user");
    }
    for (const places of [this.back, this.forward])
      for (const place of places)
        if (place.file === doc.file) {
          place.start = moved(place.start, edits);
          place.end = moved(place.end, edits);
        }
    for (const follower of this.followers) follower.moved(doc, edits);
    this.show(doc);
  }
  /** Somebody can put the code back that a comment was about. */
  private retrieve(anchor: Mark | Comment, edits: Edit[]): void {
    const { quote } = anchor;
    let shift = 0;
    for (const { start, end, text } of edits) {
      const at = quote.trim() ? text.indexOf(quote) : -1;
      if (at !== -1) {
        anchor.start = start + shift + at;
        anchor.end = anchor.start + quote.length;
        anchor.lost = false;
        return;
      }
      shift += text.length - (end - start);
    }
    anchor.start = anchor.end = moved(anchor.start, edits, true);
  }
  /** Keep the steps of one author valid after somebody else's edits. The last
   * step fits the text now, and each one before it the text it leads to. */
  private carry(steps: Step[], edits: Edit[]): void {
    let over: Edit[] | undefined = edits;
    for (let i = steps.length - 1; i >= 0; i--) {
      const own = steps[i].edits;
      const next: Edit[] | undefined = over && rebase(own, over);
      if (!next || !over) {
        steps.splice(0, i + 1);
        return;
      }
      over = rebase(over, own, true);
      steps[i] = { ...steps[i], edits: next };
    }
  }
  /** Take back, or do again, the last thing this author did here. */
  step(doc: Doc, by: By, which: "undo" | "redo"): Edit[] | undefined {
    const own = author(by);
    const [from, to] =
      which === "undo" ? [doc.undo, doc.redo] : [doc.redo, doc.undo];
    const steps = from.get(own) ?? [];
    const group = steps.at(-1)?.group;
    if (!group) return;
    let last: Edit[] | undefined;
    while (steps.at(-1)?.group === group) {
      const { edits } = steps.pop() as Step;
      const back = invert(doc.text, edits);
      this.apply(doc, by, edits);
      const others = to.get(own) ?? [];
      others.push({ edits: back, group });
      to.set(own, others);
      last = edits;
    }
    this.log(by, "edited", { file: doc.file, detail: which });
    return last;
  }
  /** This is on the disk now. An unsaved text stays, and so does the one that it
   * goes on from: only the user decides between theirs and the other. */
  disk(doc: Doc, now: Saved | null): void {
    if (doc.saved?.hash === now?.hash) {
      if (doc.theirs === undefined) return;
      doc.saved = now;
      doc.theirs = undefined;
    } else if (now && (!this.unsaved(doc) || now.text === doc.text)) {
      const edits = revision(doc.text, now.text);
      doc.saved = now;
      doc.theirs = undefined;
      doc.writers.clear();
      if (edits.length) this.apply(doc, { kind: "disk" }, edits);
    } else {
      if (doc.theirs !== undefined && doc.theirs?.hash === now?.hash) return;
      doc.theirs = now;
    }
    this.show(doc);
  }
  /** It was written, or thrown away for what is on the disk. */
  written(doc: Doc, saved: Saved): void {
    doc.saved = saved;
    doc.theirs = undefined;
    if (!this.unsaved(doc)) doc.writers.clear();
    this.show(doc);
  }

  // Places.

  /** The code between two lines, both included, or the whole of one line. */
  lines(doc: Doc, from: number, to = from): Place {
    if (from < 1 || from > doc.lines.count || to < from)
      throw new Refused(
        "missing",
        `${doc.file} has ${doc.lines.count} lines, not ${from} to ${to}`,
      );
    const line = doc.lines.line(from);
    return {
      file: doc.file,
      start: doc.lines.start(from) + (line.length - line.trimStart().length),
      end: doc.lines.end(Math.min(to, doc.lines.count)),
    };
  }
  anchor(doc: Doc, { start, end }: Place): Anchor {
    return { file: doc.file, start, end, quote: doc.text.slice(start, end) };
  }
  range({ file, start, end }: Place): Range {
    const doc = this.docs.get(file);
    if (doc) return doc.lines.range(start, end);
    return { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } };
  }
  /** Move the user, and remember where they were unless it is just as near. */
  go(next: Partial<Review["user"]>, remember = false): void {
    const { user } = this;
    if (remember && user.file && this.docs.has(user.file)) {
      this.back.push({ file: user.file, start: user.start, end: user.end });
      this.forward = [];
    }
    // What is folded in another file says nothing about this one.
    if (next.file !== undefined && next.file !== user.file) user.folded = [];
    Object.assign(user, next);
    this.showUser();
  }
  /** One place back or forward, if there is one. */
  travel(which: "back" | "forward"): Place | undefined {
    const [from, to] =
      which === "back" ? [this.back, this.forward] : [this.forward, this.back];
    const place = from.pop();
    if (!place) return;
    const { file, start, end } = this.user;
    if (file) to.push({ file, start, end });
    return place;
  }
  showUser(): void {
    const { file, start, end, from, to, folded, view, typing } = this.user;
    const { section } = this.user;
    const doc = this.docs.get(file);
    const point = (at: number) =>
      doc
        ? doc.lines.point(Math.min(at, doc.text.length))
        : { line: 1, column: 1 };
    this.set("user", {
      file: file || null,
      anchor: point(start),
      head: point(end),
      from,
      to,
      folded,
      view,
      typing,
      ...(section && { section }),
    });
    const project = this.get("project");
    if (project)
      this.set("project", {
        ...project,
        back: this.back.length,
        forward: this.forward.length,
      });
  }

  // Marks, comments and proposals.

  showMark(mark: Mark): void {
    this.set(`mark/${mark.id}`, {
      by: mark.by,
      file: mark.file,
      range: this.known_range(mark, `mark/${mark.id}`),
      note: mark.note,
      ...(mark.lost && { lost: true }),
    });
  }
  /** A file that is not loaded keeps the place that was last known. */
  private known_range(
    anchor: Anchor,
    key: `mark/${string}` | `comment/${string}`,
  ): Range {
    return this.docs.has(anchor.file)
      ? this.range(anchor)
      : (this.get(key)?.range ?? this.range(anchor));
  }
  unmark(mark: Mark): void {
    this.marks.delete(mark.id);
    this.set(`mark/${mark.id}`, null);
  }
  showComment(comment: Comment): void {
    this.set(`comment/${comment.id}`, {
      by: comment.by,
      file: comment.file,
      range: this.known_range(comment, `comment/${comment.id}`),
      text: comment.text,
      thread: comment.thread,
      resolved: comment.resolved,
      at: comment.at,
      ...(comment.lost && { lost: true }),
    });
  }
  comment(doc: Doc, by: By, place: Place, text: string): Comment {
    const comment: Comment = {
      ...this.anchor(doc, place),
      id: this.id(),
      by,
      text,
      thread: null,
      resolved: false,
      at: Date.now(),
      lost: false,
    };
    this.comments.set(comment.id, comment);
    this.showComment(comment);
    this.log(by, "commented", {
      file: doc.file,
      line: doc.lines.point(place.start).line,
      detail: text,
    });
    return comment;
  }
  reply(by: By, to: string, text: string): Comment {
    const first = this.thread(to);
    const comment: Comment = {
      ...first,
      id: this.id(),
      by,
      text,
      thread: first.id,
      resolved: false,
      at: Date.now(),
    };
    this.comments.set(comment.id, comment);
    this.showComment(comment);
    // Somebody has more to say, so it is not over.
    if (first.resolved) this.resolve(by, first.id, false);
    this.log(by, "commented", { file: first.file, detail: text });
    return comment;
  }
  /** The comment that began the thread of this one. */
  thread(id: string): Comment {
    const comment = this.comments.get(id);
    if (!comment) throw new Refused("missing", `There is no comment ${id}`);
    return comment.thread ? this.thread(comment.thread) : comment;
  }
  resolve(by: By, id: string, resolved: boolean): Comment {
    const first = this.thread(id);
    if (first.resolved !== resolved) {
      first.resolved = resolved;
      this.showComment(first);
      if (resolved)
        this.log(by, "resolved", { file: first.file, detail: first.text });
    }
    return first;
  }
  /** Take a comment away, and with the first one its whole thread. */
  uncomment(id: string): void {
    for (const comment of [...this.comments.values()])
      if (comment.id === id || comment.thread === id) {
        this.comments.delete(comment.id);
        this.set(`comment/${comment.id}`, null);
      }
  }

  propose(
    by: By,
    title: string,
    note: string | undefined,
    files: { doc: Doc; edits: Edit[] }[],
  ): Proposal {
    const proposal: Proposal = {
      id: this.id(),
      by,
      title,
      ...(note && { note }),
      state: "open",
      checks: { state: "none", errors: 0 },
      files: files.map(({ doc, edits }) => ({
        file: doc.file,
        changes: ordered(edits, doc.text.length).map((edit) => ({
          edit,
          quote: doc.text.slice(edit.start, edit.end),
          state: "open",
        })),
      })),
    };
    this.proposals.set(proposal.id, proposal);
    this.showProposal(proposal);
    this.log(by, "proposed", { file: files[0]?.doc.file, detail: title });
    return proposal;
  }
  proposal(id: string): Proposal {
    const proposal = this.proposals.get(id);
    if (!proposal) throw new Refused("missing", `There is no proposal ${id}`);
    return proposal;
  }
  showProposal(proposal: Proposal): void {
    const { id, by, title, note, state, checks, files } = proposal;
    const old = this.get(`proposal/${id}`);
    this.set(`proposal/${id}`, {
      by,
      title,
      ...(note && { note }),
      state,
      checks,
      files: files.map(({ file, changes }, index) => {
        const doc = this.docs.get(file);
        let added = 0,
          removed = 0;
        for (const { edit, quote } of changes)
          for (const hunk of compare(
            splitLines(quote),
            splitLines(edit.text),
          )) {
            added += hunk.added;
            removed += hunk.removed;
          }
        return {
          file,
          added,
          removed,
          changes: changes.map(({ edit, state }, i) => ({
            state,
            range: doc
              ? doc.lines.range(edit.start, edit.end)
              : (old?.files[index]?.changes[i]?.range ??
                this.range({ file, start: 0, end: 0 })),
          })),
        };
      }),
    });
  }
  /** What becomes of a proposal once each of its changes is decided. */
  private settle(proposal: Proposal): void {
    const states = proposal.files.flatMap((f) => f.changes.map((c) => c.state));
    if (proposal.state !== "open" || states.includes("open")) return;
    proposal.state = states.includes("accepted")
      ? "accepted"
      : states.includes("rejected")
        ? "rejected"
        : "outdated";
  }
  /** Accept or reject all that is still open, or one change of one file. */
  decide(
    by: By,
    id: string,
    accept: boolean,
    only?: { file: string; index: number },
  ): Proposal {
    const proposal = this.proposal(id);
    if (proposal.state !== "open")
      throw new Refused(
        "refused",
        `This proposal is ${proposal.state} already`,
      );
    const group = this.id();
    for (const { file, changes } of proposal.files) {
      if (only && only.file !== file) continue;
      const chosen = changes.filter(
        (c, i) => c.state === "open" && (!only || only.index === i),
      );
      if (!chosen.length) continue;
      for (const change of chosen)
        change.state = accept ? "accepted" : "rejected";
      if (accept) {
        const doc = this.doc(file);
        this.edit(
          doc,
          by,
          doc.version,
          chosen.map((c) => c.edit),
          group,
          proposal.title,
        );
      }
    }
    this.settle(proposal);
    this.showProposal(proposal);
    if (!accept)
      this.log(by, "rejected", {
        file: proposal.files[0]?.file,
        detail: proposal.title,
      });
    return proposal;
  }
  withdraw(proposal: Proposal): void {
    if (proposal.state === "open") proposal.state = "withdrawn";
    this.showProposal(proposal);
  }
  /** A text with the open changes of a proposal in it. */
  proposed(proposal: Proposal, file: string): string {
    const part = proposal.files.find((f) => f.file === file);
    if (!part)
      throw new Refused("missing", `This proposal does not change ${file}`);
    return applyEdits(
      this.doc(file).text,
      part.changes.filter((c) => c.state === "open").map((c) => c.edit),
    );
  }

  showAgent(agent: Agent): void {
    const { name, address, file, from, to, doing, at, follows } = agent;
    this.set(`agent/${address}`, { name, file, from, to, doing, at, follows });
  }

  // What outlives a restart. A mark points at something now, so it does not.

  save(): ObjectValue {
    return {
      serial: this.serial,
      newest: this.newest,
      comments: [...this.comments.values()],
      proposals: [...this.proposals.values()].map((proposal) => ({
        ...proposal,
        files: proposal.files.map(({ file, changes }) => ({
          file,
          changes: this.kept(file, changes),
        })),
      })),
      happened: this.happened,
      user: this.user,
    } as unknown as ObjectValue;
  }
  restore(saved: ObjectValue): void {
    const state = saved as unknown as {
      serial: number;
      newest: number;
      comments: Comment[];
      proposals: Proposal[];
      happened: Happened[];
      user: Review["user"];
    };
    this.serial = state.serial;
    this.newest = Math.max(this.newest, state.newest);
    for (const comment of state.comments)
      this.comments.set(comment.id, comment);
    for (const proposal of state.proposals)
      this.proposals.set(proposal.id, proposal);
    this.happened.push(...state.happened);
    this.user = { ...state.user, folded: [], typing: false };
  }
}
