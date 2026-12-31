import {
  applyEdits,
  type Block,
  blocks,
  bytes,
  colour,
  type Coloured,
  type Edit,
  fitting,
  Folds,
  languageOf,
  Lines,
  moved,
  type Problem,
  type Range,
  rebase,
  revision,
  type Round,
} from "@aos/code-editor";

/** What one round can carry, as JSON. A message takes 64 KiB with all of it. */
const room = 40 * 1024;
/** As many edits as fit one round. The next round has the rest. */
function portion(edits: Edit[]): Edit[] {
  const fit: Edit[] = [];
  let used = 0;
  for (const edit of edits) {
    used += bytes(edit) + 1;
    if (used > room) {
      if (fit.length) break;
      const end = fitting(edit.text, 0, edit.text.length, room);
      return [{ ...edit, text: edit.text.slice(0, end) }];
    }
    fit.push(edit);
  }
  return fit;
}

/** Something at a stretch of the text, which moves along with it. */
export type Placed = { start: number; end: number; problem: Problem };

/**
 * The text of one file on this screen. What the user types shows at once and
 * goes to the session one round after the other. What agents change arrives as
 * rounds too, and goes around the letters that are still on their way.
 */
export class Buffer {
  lines: Lines;
  readonly language: string;
  /** Where the selection began and where the caret is. */
  anchor = 0;
  head = 0;
  /** The column that Up and Down keep, if the line is long enough. */
  goal: number | undefined;
  /** The first line in view. */
  top = 1;
  /** What a wheel turned beyond it, in parts of a line. */
  slide = 0;
  problems: Placed[] = [];
  /** The version that the problems were found in. */
  checked = -1;
  /** The cursor of the session when the text was opened here. */
  since = "";
  /** The session does not have this text open any more. */
  gone = false;
  private server: string;
  private sent: { edits: Edit[]; round: number; group: number } | undefined;
  private round = 0;
  private group = 0;
  private kind = "";
  /** The colours of each line, with the state that they were found for. */
  private colours: ((Coloured & { from: string }) | undefined)[] = [];
  /** How many of them are right. Those behind may be. */
  private coloured = 0;
  /** Where the first lines of the folded blocks begin. */
  private folded: number[] = [];
  private found: { lines: Lines; blocks: Map<number, Block> } | undefined;
  private view: { lines: Lines; folded: number[]; folds: Folds } | undefined;
  /** What differs from the text of the session, as `here` found it last. */
  private ahead:
    | {
        of: string;
        sent: Buffer["sent"];
        lines: Lines;
        own: Edit[];
        server: Lines;
        typed: Edit[];
      }
    | undefined;

  constructor(
    readonly file: string,
    text: string,
    public version: number,
  ) {
    this.server = text;
    this.lines = new Lines(text);
    this.language = languageOf(file);
  }

  get text(): string {
    return this.lines.text;
  }
  get start(): number {
    return Math.min(this.anchor, this.head);
  }
  get end(): number {
    return Math.max(this.anchor, this.head);
  }
  /** Whether the session has every letter. */
  get settled(): boolean {
    return !this.sent && this.server === this.text;
  }
  /** Whether the session has not answered to a round yet. */
  get busy(): boolean {
    return this.sent !== undefined;
  }

  select(anchor: number, head = anchor): void {
    const last = this.text.length;
    this.anchor = Math.max(0, Math.min(anchor, last));
    this.head = Math.max(0, Math.min(head, last));
    this.goal = undefined;
    this.kind = "";
  }

  /**
   * What the user changes. Letters of one `kind` that follow each other are
   * taken back together.
   */
  change(edits: Edit[], kind = ""): void {
    if (!edits.length) return;
    if (!kind || kind !== this.kind) this.group++;
    this.kind = kind;
    this.apply(edits);
  }
  private apply(edits: Edit[]): void {
    const old = this.lines;
    const first = old.point(edits[0].start).line;
    const last = old.point(Math.max(...edits.map(({ end }) => end))).line;
    this.lines = new Lines(applyEdits(this.text, edits));
    // Lines behind the change keep their colours if they begin as before.
    const lines = last - first + 1;
    if (this.colours.length >= last)
      this.colours = [
        ...this.colours.slice(0, first - 1),
        ...Array(lines + this.lines.count - old.count),
        ...this.colours.slice(last),
      ];
    else this.colours.length = Math.min(this.colours.length, first - 1);
    this.coloured = Math.min(this.coloured, first - 1);
    // A block is gone together with its first line.
    this.folded = this.folded
      .filter((at) => {
        const end = old.end(old.point(at).line);
        return !edits.some((edit) => edit.start <= at && edit.end > end);
      })
      .map((at) => moved(at, edits, true));
    this.problems = this.problems.map(({ start, end, problem }) => ({
      start: moved(start, edits, true),
      end: Math.max(moved(start, edits, true), moved(end, edits)),
      problem,
    }));
  }

  /** The next round for the session, if it is its turn. */
  next(): { version: number; round: number; edits: Edit[]; group: number } {
    if (!this.sent)
      this.sent = {
        edits: portion(revision(this.server, this.text)),
        round: ++this.round,
        group: this.group,
      };
    return { version: this.version, ...this.sent };
  }
  /** The session has the round, after what others did in `over`. */
  taken(version: number, over: readonly Round[] = []): boolean {
    const fits = this.merge(over);
    if (this.sent) this.server = applyEdits(this.server, this.sent.edits);
    this.sent = undefined;
    this.version = version;
    return fits;
  }
  /**
   * Take over what others did. What the user typed at the very same place since
   * then is lost, and the answer is false.
   */
  merge(rounds: readonly Round[]): boolean {
    let fits = true;
    for (const { version, edits } of rounds) {
      if (version <= this.version) continue;
      const own = this.sent?.edits ?? [];
      const base = applyEdits(this.server, own);
      const typed = revision(base, this.text);
      const kept = rebase(own, edits);
      const passed = rebase(edits, own, true);
      const here = passed && rebase(passed, typed, true);
      this.server = applyEdits(this.server, edits);
      this.version = version;
      if (kept && here) {
        if (this.sent) this.sent.edits = kept;
        this.follow(here);
        continue;
      }
      fits = false;
      // The session refuses the round that is on its way for the same reason.
      if (this.sent) this.sent.edits = kept ?? [];
      const text = applyEdits(this.server, kept ?? []);
      this.follow(revision(this.text, text));
    }
    return fits;
  }
  /**
   * The session has another text. Only what it does not know yet stays. `has`
   * says whether the round that is on its way is in that text.
   */
  adopt(text: string, version: number, has = true): boolean {
    if (this.sent && has)
      this.server = applyEdits(this.server, this.sent.edits);
    this.sent = undefined;
    const edits = revision(this.server, text);
    this.version = Math.min(this.version, version - 1);
    const fits = this.merge([{ version, by: { kind: "disk" }, edits }]);
    this.version = version;
    return fits;
  }
  /** The session refused the round. Show what it has. */
  refuse(): void {
    this.sent = undefined;
    this.follow(revision(this.text, this.server));
  }
  /** A change that is not from here. The caret stays with its letters. */
  private follow(edits: Edit[]): void {
    if (!edits.length) return;
    const before = this.lines;
    const { start } = edits[0];
    this.apply(edits);
    const empty = this.anchor === this.head;
    this.anchor = moved(this.anchor, edits);
    this.head = empty ? this.anchor : moved(this.head, edits);
    // The lines in view stay where they are, too.
    if (before.point(start).line < this.top)
      this.top = this.lines.point(moved(before.start(this.top), edits)).line;
  }

  /** Problems as the session found them. False if the text went on since. */
  place(version: number, problems: readonly Problem[]): boolean {
    if (version !== this.version) return false;
    this.problems = problems.map((problem) => ({
      ...this.here(problem.range),
      problem,
    }));
    this.checked = version;
    return true;
  }
  /** Where a range of the session's text is here, with what was typed since. */
  here({ start, end }: Range): { start: number; end: number } {
    const { server, sent, lines } = this;
    let known = this.ahead;
    if (known?.of !== server || known.sent !== sent || known.lines !== lines) {
      const own = sent?.edits ?? [];
      known = this.ahead = {
        ...{ of: server, sent, lines, own },
        server: new Lines(server),
        typed: revision(applyEdits(server, own), this.text),
      };
    }
    const { own, typed } = known;
    const at = (offset: number, after: boolean) =>
      moved(moved(offset, own, after), typed, after);
    return {
      start: at(known.server.offset(start), true),
      end: at(known.server.offset(end), false),
    };
  }

  /** What the lines before this one leave open. */
  opened(line: number): Coloured["state"] {
    return line > 1 ? this.colour(line - 1).state : "";
  }
  tokens(line: number): Coloured["tokens"] {
    return this.colour(line).tokens;
  }
  /** The colours of a line. They depend on what the lines before leave open. */
  private colour(line: number): Coloured {
    while (this.coloured < line) {
      const at = this.coloured++;
      const from = this.colours[at - 1]?.state ?? "";
      if (this.colours[at]?.from !== from)
        this.colours[at] = {
          ...colour(this.language, this.lines.line(at + 1), from),
          from,
        };
    }
    return this.colours[line - 1] as Coloured;
  }

  /** What can be folded, by the line that it begins in. */
  get blocks(): ReadonlyMap<number, Block> {
    const { lines } = this;
    if (this.found?.lines !== lines)
      this.found = {
        lines,
        blocks: blocks(lines, this.language, (line) => this.colour(line)),
      };
    return this.found.blocks;
  }
  /**
   * The lines that show. A block opens when the caret gets into it, unless all
   * of it is selected, so nobody writes where they cannot see it.
   */
  get folds(): Folds {
    const { lines, start, end } = this;
    if (this.view?.lines !== lines || this.view.folded !== this.folded) {
      const folded = this.closed();
      const folds = new Folds(lines.count, folded);
      this.view = { lines, folded: this.folded, folds };
    }
    const { folds } = this.view;
    const caret = lines.point(this.head).line;
    const hides = folds.hides(caret);
    if (
      !hides ||
      (start <= lines.start(hides.from) && end >= lines.end(hides.to))
    )
      return folds;
    this.unfold(caret, caret);
    return this.folds;
  }
  private closed(): Block[] {
    if (!this.folded.length) return [];
    const all = this.folded.map((at) =>
      this.blocks.get(this.lines.point(at).line),
    );
    return all.filter((block) => block !== undefined);
  }
  /** Fold these blocks too. The caret goes to the line that stays. */
  fold(more: readonly Block[]): void {
    const { lines } = this;
    this.folded = [
      ...new Set([
        ...this.folded,
        ...more.map(({ from }) => lines.start(from)),
      ]),
    ];
    const folds = new Folds(lines.count, this.closed());
    const hides = folds.hides(lines.point(this.head).line);
    if (hides) this.select(lines.end(hides.from));
  }
  /** Open what hides something of these lines, or begins in them. */
  unfold(from = 1, to = this.lines.count): void {
    const { lines } = this;
    this.folded = this.folded.filter((at) => {
      const block = this.blocks.get(lines.point(at).line);
      return block && (block.to < from || block.from > to);
    });
  }
  /** Fold the block that begins in this line, or open it again. */
  toggle(line: number): void {
    const block = this.blocks.get(line);
    if (this.folds.begins(line)) this.unfold(line, line);
    else if (block) this.fold([block]);
  }
  /** Fold everything around these lines. */
  foldAround(from: number, to: number): void {
    this.unfold(from, to);
    this.fold(
      [...this.blocks.values()].filter(
        (block) => block.to < from || block.from > to,
      ),
    );
  }
  /**
   * Fold the block around a line, or the next one around that if it is folded
   * already.
   */
  foldAt(line: number): boolean {
    const { folds } = this;
    let best: Block | undefined;
    for (const block of this.blocks.values())
      if (
        block.from <= line &&
        block.to >= line &&
        folds.begins(block.from) === undefined &&
        (!best || block.to - block.from < best.to - best.from)
      )
        best = block;
    if (best) this.fold([best]);
    return !!best;
  }
  /** Where the caret goes instead of into a folded block. */
  outside(offset: number, by: 1 | -1): number {
    const { lines, folds } = this;
    const hides = folds.hides(lines.point(offset).line);
    if (!hides) return offset;
    return by === 1 && hides.to < lines.count
      ? lines.start(hides.to + 1)
      : lines.end(hides.from);
  }
}
