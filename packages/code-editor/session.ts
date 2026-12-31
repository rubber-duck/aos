import {
  type Context,
  defineActor,
  type Json,
  type Message,
  type ObjectValue,
} from "@aos";
import { Filesystem } from "@aos/filesystem";
import { compare, revision, rows, splitLines } from "./diff";
import { Language } from "./language";
import { type Base, order, Project } from "./project";
import {
  type By,
  type ChangeEntry,
  description,
  type Happened,
  type Problem,
  type Topic,
  type UserEntry,
} from "./protocol";
import {
  type Agent,
  author,
  type Doc,
  type Place,
  Refused,
  Review,
  type Saved,
} from "./review";
import { type Claim, type Part, Sections, thorough } from "./sections";
import { type Flow, type Section, Surface } from "./surface";
import {
  Lines,
  bytes,
  type Edit,
  fitting,
  type Point,
  type Range,
  whole,
} from "./text";

declare function setTimeout(callback: () => void, delay: number): number;
declare function clearTimeout(timer: number): void;

/** What one reply can carry, as JSON. The host takes 64 KiB for a message. */
const room = 48 * 1024;
/** Typing is over once nothing came for this long. Then it is worth checking. */
const pause = 350;
/** A stream to a file takes 2 MiB at once, and a unit can take three bytes. */
const portion = 500_000;

type Change =
  | { old: string; text: string }
  | { from: number; to: number; text: string };
type Args = ObjectValue & { op: string };

let review: Review;
let surface: Surface;
let sections: Sections;
let project: Project;
let language: Language;
/** The session itself. It outlives the request that it answers. */
let self: Context;
let base: Base | null = null;
let files: string[] = [];
let changes = new Map<string, ChangeEntry>();
let branch: string | null = null;
/** Everything waits for the first look at the project. */
let ready: Promise<void>;
let stopped = false;
const problems = new Map<string, Problem[]>();
/** One thing at a time for each file that is read or written. */
const turns = new Map<string, Promise<unknown>>();

const clip = (text: string, most: number) =>
  text.length > most ? `${text.slice(0, whole(text, most))}…` : text;
/** The same with its long texts cut, for a list. */
function shortened(value: Json): Json {
  if (typeof value === "string") return clip(value, 2000);
  if (Array.isArray(value)) return value.map(shortened);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, shortened(item as Json)]),
  );
}
/** As much of a list as one reply can carry, and where to go on. */
function page<T>(items: readonly T[], cursor: Json | undefined): ObjectValue {
  const from = Number(cursor ?? 0);
  const list: Json[] = [];
  let used = 0,
    to = from;
  while (to < items.length) {
    let item = items[to] as unknown as Json,
      size = bytes(item) + 1;
    // A line can be longer than a message.
    if (size > room) {
      item = shortened(item);
      size = bytes(item) + 1;
    }
    if (used + size > room && to > from) break;
    used += size;
    list.push(item);
    to++;
  }
  return {
    items: list,
    total: items.length,
    ...(to < items.length && { next: to }),
  };
}
function turn<T>(file: string, run: () => Promise<T>): Promise<T> {
  const mine = (turns.get(file) ?? Promise.resolve()).then(run, run);
  const settled = mine.catch(() => {});
  turns.set(file, settled);
  void settled.then(() => {
    if (turns.get(file) === settled) turns.delete(file);
  });
  return mine;
}
function path(value: Json | undefined): string {
  const file = String(value ?? "");
  if (
    !file ||
    /[\\\0:]/.test(file) ||
    file.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Refused("refused", "A file is named by its path in the project");
  // Its settings name programs, and git would run them.
  if (/(?:^|\/)\.git(?:\/|$)/i.test(file))
    throw new Refused(
      "refused",
      "What git keeps for itself is not for editing",
    );
  return file;
}

// The state that everybody can follow. One write is under way at a time, and
// the next one has all that came meanwhile.

let publishing = false;
let published = -1;
function publish(): void {
  if (publishing || stopped) return;
  publishing = true;
  void Promise.resolve().then(async () => {
    try {
      while (published !== review.revision && !stopped) {
        const { cursor, revision } = review;
        await self.update((state) => {
          state.cursor = cursor;
        });
        published = revision;
      }
    } finally {
      publishing = false;
    }
  });
  remember();
}
function showProject(): void {
  const old = review.get("project");
  review.set("project", {
    name: String(self.options.name ?? "Project"),
    git: project.git,
    branch,
    base,
    language: language.state,
    back: old?.back ?? 0,
    forward: old?.forward ?? 0,
  });
}

// What is kept for the next start: comments, proposals and unsaved text.

type Draft = {
  file: string;
  /** The files that have the unsaved text, or null if there is none. */
  parts: string[] | null;
  /** The text on the disk that it goes on from. */
  hash: string | null;
  crlf: boolean;
  tab: number | null;
  /** What each screen has sent, so that it does not count twice. */
  last: [string, { round: number; version: number }][];
  writers: string[];
};
let writing: Promise<void> | undefined;
let remembering: number | undefined;
/** The unsaved texts that are written already, by their file. */
const kept = new Map<string, { text: string; parts: string[] }>();
/** The files that the last whole state is made of. */
let held = new Set<string>();
let run = "";
let serial = 0;
function store(): Filesystem | undefined {
  const { state } = self.options;
  return typeof state === "string" ? new Filesystem(self, state) : undefined;
}
function remember(): void {
  if (!store() || remembering !== undefined || stopped) return;
  remembering = setTimeout(() => {
    remembering = undefined;
    writing = (writing ?? Promise.resolve())
      .then(keep)
      .catch((error) =>
        self.log("editor.keep.failed", 17, { error: String(error) }),
      );
  }, 1000);
}
/**
 * Each write goes to new files, and `review.json` names those that belong
 * together. It is written last, so a stop on the way leaves the state before.
 */
async function put(disk: Filesystem, text: string): Promise<string[]> {
  const parts: string[] = [];
  for (let at = 0; at < text.length; ) {
    const end = whole(text, Math.min(text.length, at + portion));
    const entry = `${run}-${++serial}.txt`;
    parts.push(entry);
    await disk.write("write", { entry }, text.slice(at, end));
    at = end;
  }
  return parts;
}
async function take(disk: Filesystem, parts: string[]): Promise<string> {
  let text = "";
  for (const entry of parts) {
    const { name } = await self.call(disk.address, "open", { entry });
    text += String((await self.readText(String(name))).text);
  }
  return text;
}
async function keep(): Promise<void> {
  const disk = store();
  if (!disk) return;
  const own = new Map<string, { text: string; parts: string[] }>();
  // Everything is from one moment. What takes time comes after it.
  const drafts = [...review.docs.values()].flatMap((doc): Draft[] => {
    const { file, text, saved, tab, last, writers } = doc;
    const unsaved = review.unsaved(doc);
    if (!unsaved && tab === null) return [];
    if (unsaved) own.set(file, { text, parts: [] });
    return [
      {
        file,
        parts: unsaved ? [] : null,
        hash: saved?.hash ?? null,
        crlf: saved?.crlf === true,
        tab,
        last: [...last],
        writers: [...writers],
      },
    ];
  });
  const state = review.save();
  // The history is written anew each time, so it does not grow without end.
  const happened = [...(state.happened as Json[])];
  while (happened.length && bytes(happened) > 2 ** 20)
    happened.splice(0, Math.ceil(happened.length / 4));
  const text = JSON.stringify({
    ...state,
    happened,
    surface: surface.save(),
    base: base?.ref ?? null,
  });
  for (const draft of drafts) {
    const mine = own.get(draft.file);
    if (!mine) continue;
    const old = kept.get(draft.file);
    mine.parts =
      old?.text === mine.text ? old.parts : await put(disk, mine.text);
    draft.parts = mine.parts;
  }
  const parts = await put(disk, text);
  await disk.write(
    "write",
    { entry: "review.json", overwrite: true },
    JSON.stringify({ version: 1, parts, drafts }),
  );
  kept.clear();
  for (const [file, mine] of own) kept.set(file, mine);
  const now = new Set([...parts, ...[...own.values()].flatMap((o) => o.parts)]);
  const old = [...held].filter((entry) => !now.has(entry));
  held = now;
  for (const entry of old) await disk.call("delete", { entry }).catch(() => {});
}
async function restore(): Promise<string | undefined> {
  const disk = store();
  if (!disk) return;
  let index: string;
  try {
    index = await take(disk, ["review.json"]);
  } catch (error) {
    if (/No such file|not found/i.test(String(error))) return;
    throw error;
  }
  const { parts, drafts } = JSON.parse(index) as {
    parts: string[];
    drafts: Draft[];
  };
  const state = JSON.parse(await take(disk, parts)) as ObjectValue;
  held = new Set([...parts, ...drafts.flatMap((draft) => draft.parts ?? [])]);
  review.restore(state);
  if (state.surface) surface.restore(state.surface as ObjectValue);
  for (const { file, parts, hash, crlf, tab, last, writers } of drafts) {
    const now = await project.read(file).catch(() => null);
    const own = parts ? await take(disk, parts) : undefined;
    if (own === undefined && !now) continue;
    // What it went on from is known by its hash only. If another program wrote
    // the file since, the text is in conflict with that.
    const began =
      own === undefined || hash === (now?.hash ?? null)
        ? now
        : hash === null
          ? null
          : { text: now?.text ?? "", hash, ...(crlf && { crlf }) };
    const doc = review.load(file, began, own, new Map(last));
    if (parts && own !== undefined) kept.set(file, { text: own, parts });
    doc.tab = tab;
    for (const writer of writers) doc.writers.add(writer);
    if (own !== undefined) review.disk(doc, now);
    review.show(doc);
  }
  // A comment is found again in the text that it is about.
  for (const { file } of [...review.comments.values()])
    await open(file).catch(() => {});
  for (const proposal of [...review.proposals.values()])
    if (proposal.state === "open")
      for (const { file } of proposal.files)
        await open(file).catch((error) => {
          if (error instanceof Refused) review.outdate(file);
        });
  for (const { file } of [...surface.sections.values()])
    await open(file).catch(() => {});
  for (const comment of review.comments.values()) review.showComment(comment);
  for (const proposal of review.proposals.values())
    review.showProposal(proposal);
  for (const section of surface.sections.values()) {
    if (!review.docs.has(section.file)) section.lost = true;
    surface.show(section);
  }
  for (const flow of surface.flows.values()) surface.showFlow(flow);
  if (!review.docs.has(review.user.file)) review.user.file = "";
  review.showUser();
  sweep();
  // A run that was cut off can have left files that belong to nothing.
  const { files: all } = await disk.files("glob", { pattern: "*.txt" });
  for (const entry of all)
    if (!held.has(entry)) await disk.call("delete", { entry }).catch(() => {});
  return state.base ? String(state.base) : undefined;
}

// Files.

/** The text of a file, from the disk if nobody has it open. */
async function open(file: string): Promise<Doc> {
  return (
    review.docs.get(file) ??
    turn(file, async () => {
      const known = review.docs.get(file);
      if (known) return known;
      const saved = await project.read(file);
      if (!saved) throw new Refused("missing", `There is no file ${file}`);
      return review.docs.get(file) ?? review.load(file, saved);
    })
  );
}
/** How many requests are being answered. Each can have a text in its hand. */
let active = 0;
/** Let go of texts that nobody needs any more. */
function sweep(): void {
  if (active) return;
  for (const doc of [...review.docs.values()])
    if (!review.needed(doc) && doc.file !== review.user.file) unload(doc);
}
function unload(doc: Doc): void {
  review.unload(doc);
  problems.delete(doc.file);
  checked.delete(doc.file);
}
function save(doc: Doc, by: By): Promise<ObjectValue> {
  return turn(doc.file, async (): Promise<ObjectValue> => {
    const { text, saved } = doc;
    if (doc.theirs !== undefined)
      throw new Refused(
        "conflict",
        `Another program changed ${doc.file}. Reload it, or keep this text.`,
      );
    if (saved && saved.text === text) return { saved: false };
    let written: Saved;
    try {
      written = await project.write(doc.file, text, saved);
    } catch (error) {
      if (!/stale-content|destination exists|No such file/i.test(String(error)))
        throw error;
      review.disk(doc, await project.read(doc.file));
      if (doc.theirs === undefined && review.unsaved(doc)) throw error;
      throw new Refused(
        "conflict",
        `Another program changed ${doc.file}, so it was not saved`,
      );
    }
    review.written(doc, written);
    review.log(by, "saved", { file: doc.file });
    tell("saves", by, `${who(by)} saved ${doc.file}.`, { file: doc.file });
    later();
    return { saved: true, sha256: written.hash };
  });
}
/** Go back to what the disk has. Nothing is lost: it can be undone. */
function discard(doc: Doc, by: By): Promise<ObjectValue> {
  return turn(doc.file, async () => {
    const saved = await project.read(doc.file);
    if (saved) {
      review.edit(doc, by, doc.version, revision(doc.text, saved.text));
      review.written(doc, saved);
    } else {
      doc.tab = null;
      unload(doc);
      if (review.user.file === doc.file)
        review.go({ file: "", start: 0, end: 0 });
    }
    review.log(by, "discarded", { file: doc.file });
    return {};
  });
}
/** Look at the disk and at git again. Several askers share one look. */
let looking: Promise<void> | undefined;
let again = false;
function look(): Promise<void> {
  if (looking) {
    again = true;
    return looking;
  }
  looking = (async () => {
    do {
      again = false;
      await Promise.all(
        [...review.docs.values()].map((doc) =>
          turn(doc.file, async () => {
            const saved = await project.read(doc.file).catch(() => doc.saved);
            if (review.docs.get(doc.file) === doc && (saved || doc.saved))
              review.disk(doc, saved);
          }),
        ),
      );
      branch = await project.branch();
      if (base) base = (await project.base(base.ref)) ?? base;
      else if (project.git) base = (await project.base("HEAD")) ?? null;
      const [all, now] = await Promise.all([
        project.files(),
        project.changes(base),
      ]);
      for (const key of review.keys("change/"))
        if (!now.has(key.slice(7))) review.set(key as `change/${string}`, null);
      for (const [file, change] of now) review.set(`change/${file}`, change);
      changes = now;
      files = all.filter((file) => now.get(file)?.status !== "deleted");
      showProject();
    } while (again);
  })().finally(() => {
    looking = undefined;
  });
  return looking;
}
let soon: number | undefined;
/** After the last save of several, not once for each. */
function later(): void {
  if (soon !== undefined) clearTimeout(soon);
  soon = setTimeout(() => {
    soon = undefined;
    void look().catch(() => {});
  }, 200);
}

// Checks. They follow the text, so nothing has to ask for them.

const checked = new Map<string, number>();
let checking: number | undefined;
function touched(): void {
  if (checking !== undefined) clearTimeout(checking);
  checking = setTimeout(() => {
    checking = undefined;
    void check().catch(() => {});
    void sections.trace().catch(() => {});
  }, pause);
}
let running = false;
/** Something changed while the checks were running. */
let rather = false;
async function check(): Promise<void> {
  if (running) {
    rather = true;
    return;
  }
  running = true;
  rather = false;
  try {
    const docs = [...review.docs.values()].filter(
      (doc) => language.handles(doc.file) && review.needed(doc),
    );
    // A change here can break the files that use it. The user's file is first.
    const first = (doc: Doc) =>
      doc.file === review.user.file
        ? 0
        : checked.get(doc.file) === doc.version
          ? 2
          : 1;
    if (docs.every((doc) => checked.get(doc.file) === doc.version)) return;
    for (const doc of docs.sort((a, b) => first(a) - first(b))) {
      if (review.docs.get(doc.file) !== doc) continue;
      if (checked.get(doc.file) !== doc.version) showProblems(doc, "checking");
      try {
        const found = await language.check(doc);
        problems.set(doc.file, found.problems);
        checked.set(doc.file, found.version);
        showProblems(doc, "checked", found.version);
      } catch (error) {
        showProblems(doc, "failed", doc.version, String(error));
        // The service says when it is back, and then everything is checked.
        if (language.state.state !== "ready") return;
        checked.set(doc.file, doc.version);
      }
      // Somebody typed. What they did comes first.
      if (checking !== undefined || rather) return;
    }
    for (const proposal of review.proposals.values()) {
      if (proposal.state !== "open" || proposal.checks.state !== "none")
        continue;
      const texts = new Map(
        proposal.files.map(({ file }) => [
          file,
          review.proposed(proposal, file),
        ]),
      );
      if (![...texts.keys()].some((file) => language.handles(file))) continue;
      proposal.checks = { state: "checking", errors: 0 };
      review.showProposal(proposal);
      const name = (p: Problem) => `${p.file} ${p.code} ${p.message}`;
      try {
        const before = new Set(
          [...texts.keys()].flatMap((file) =>
            (problems.get(file) ?? []).map(name),
          ),
        );
        const found = (await language.checkInstead(texts)).filter(
          (p) => p.severity === "error" && !before.has(name(p)),
        );
        proposal.checks = {
          state: "checked",
          errors: found.length,
          ...(found[0] && {
            detail: `${found[0].file}:${found[0].range.start.line}: ${found[0].message}`,
          }),
        };
      } catch (error) {
        proposal.checks = { state: "failed", errors: 0, detail: String(error) };
      }
      review.showProposal(proposal);
    }
  } finally {
    running = false;
    if (rather) touched();
  }
}
function showProblems(
  doc: Doc,
  state: "checking" | "checked" | "failed",
  version = checked.get(doc.file) ?? 0,
  detail?: string,
): void {
  const entry = review.get(`file/${doc.file}`);
  if (!entry || review.docs.get(doc.file) !== doc) return;
  const found = problems.get(doc.file) ?? [];
  review.set(`file/${doc.file}`, {
    ...entry,
    problems: {
      state,
      version,
      errors: found.filter((p) => p.severity === "error").length,
      warnings: found.filter((p) => p.severity === "warning").length,
      ...(detail && { detail }),
    },
  });
}

// Agents.

const who = (by: By) =>
  by.kind === "user"
    ? "The user"
    : by.kind === "agent"
      ? by.name
      : "Another program";
/** The names of agents, by address. The host knows what the user calls them. */
const names = new Map<string, Promise<string>>();
function nameOf(address: string): Promise<string> {
  let name = names.get(address);
  if (!name) {
    const taken = [...names.values()];
    name = (async () => {
      const fallback = address.split("/").at(-1) ?? address;
      const { deliver } = self.options;
      if (!deliver) return fallback;
      const known = await self
        .call(String(deliver), "editor.who", { agent: address })
        .catch(() => null);
      const own = String(known?.name ?? fallback);
      const others = await Promise.all(taken);
      let free = own;
      for (let n = 2; others.includes(free); n++) free = `${own} ${n}`;
      return free;
    })();
    names.set(address, name);
  }
  return name;
}
function agent(message: Message, name = message.from.address): Agent {
  const { address, id } = message.from;
  let known = review.agents.get(address);
  if (!known) {
    known = {
      id,
      name,
      address,
      file: null,
      from: 1,
      to: 1,
      doing: "reading",
      at: Date.now(),
      follows: [],
    };
    review.agents.set(address, known);
  }
  known.id = id;
  return known;
}
/** Show where an agent is. The screens of the user are no agents. */
function present(
  message: Message,
  doing: Agent["doing"],
  file: string,
  from = 1,
  to = from,
): By {
  if (message.from.address === self.options.screen) return { kind: "user" };
  const known = agent(message);
  Object.assign(known, { doing, file, from, to, at: Date.now() });
  review.showAgent(known);
  return { kind: "agent", name: known.name, address: known.address };
}
const authorOf = (message: Message): By =>
  message.from.address === self.options.screen
    ? { kind: "user" }
    : {
        kind: "agent",
        name: agent(message).name,
        address: message.from.address,
      };
/** Tell the agents that follow a topic, but not the one who did it. */
function tell(
  topic: Topic,
  by: By,
  text: string,
  data: ObjectValue,
  only?: ReadonlySet<string>,
): void {
  for (const known of review.agents.values()) {
    if (author(by) === known.address) continue;
    if (only ? !only.has(known.address) : !known.follows.includes(topic))
      continue;
    const event = { topic, text, ...data };
    const { deliver } = self.options;
    // The host brings it into the agent's conversation, where there is one.
    void (
      typeof deliver === "string"
        ? self.call(deliver, "editor.tell", { to: known.address, ...event })
        : self.send(known.address, "editor.event", event)
    ).catch((error) => {
      known.follows = [];
      review.showAgent(known);
      void self.log("editor.tell.failed", 13, { error: String(error) });
    });
  }
}
function tellComment(by: By, id: string): void {
  const comment = review.comments.get(id);
  if (!comment) return;
  const first = review.thread(id);
  const { start, end } = review.range(first);
  const lines =
    start.line === end.line ? `${start.line}` : `${start.line}-${end.line}`;
  const quote = first.quote
    .split("\n")
    .slice(0, 12)
    .map((line) => `> ${clip(line, 500)}`)
    .join("\n");
  const again = first === comment ? "" : ` in reply to comment ${first.id}`;
  const data = {
    comment: id,
    thread: first.id,
    file: first.file,
    range: { start, end } as unknown as Json,
  };
  const text = `${who(by)} commented on ${first.file}:${lines} in the editor${again} (comment ${id}):\n${quote}\n\n${clip(comment.text, 8192)}`;
  tell("comments", by, text, data);
  // Whoever takes part in a thread hears the answer without following all.
  const part = new Set(
    [...review.comments.values()]
      .filter((c) => c === first || c.thread === first.id)
      .map((c) => author(c.by))
      .filter(
        (address) => !review.agents.get(address)?.follows.includes("comments"),
      ),
  );
  if (first !== comment) tell("comments", by, text, data, part);
}

// Changes as agents write them.

function edits(doc: Doc, version: Json | undefined, list: Change[]): Edit[] {
  const { lines, text } = doc;
  // Lines end in `\n` here, also where the file on the disk has `\r\n`.
  const plain = (part: string) =>
    text.includes("\r") ? part : part.replaceAll("\r\n", "\n");
  return list.map((change) => {
    if ("old" in change) {
      const old = plain(change.old);
      const start = text.indexOf(old);
      if (start === -1)
        throw new Refused(
          "stale",
          `${doc.file} does not have this text: ${change.old.slice(0, 200)}`,
        );
      if (text.indexOf(old, start + 1) !== -1)
        throw new Refused(
          "refused",
          `${doc.file} has this text more than once. Include more of what is around it: ${change.old.slice(0, 200)}`,
        );
      return { start, end: start + old.length, text: plain(change.text) };
    }
    if (version !== doc.version)
      throw new Refused(
        "stale",
        version === undefined
          ? "from and to need the version of the text that you read"
          : `${doc.file} is version ${doc.version} now, not ${version}. Read these lines again.`,
      );
    const { from, to } = change;
    if (from > lines.count + 1 || to > lines.count || to < from - 1)
      throw new Refused("missing", `${doc.file} has ${lines.count} lines`);
    const lined = plain(change.text).replace(/\n$/, "");
    if (to < from) {
      if (from <= lines.count)
        return {
          start: lines.start(from),
          end: lines.start(from),
          text: `${lined}\n`,
        };
      return { start: text.length, end: text.length, text: `\n${lined}` };
    }
    // Lines that are gone take their break along.
    if (change.text === "") {
      const last = to === lines.count;
      return {
        start: last && from > 1 ? lines.end(from - 1) : lines.start(from),
        end: last ? text.length : lines.start(to + 1),
        text: "",
      };
    }
    return { start: lines.start(from), end: lines.end(to), text: lined };
  });
}
const firstLine = (doc: Doc, list: readonly Edit[]) =>
  list.length ? doc.lines.point(Math.min(...list.map((e) => e.start))).line : 1;
const lastLine = (doc: Doc, list: readonly Edit[]) =>
  list.length ? doc.lines.point(Math.max(...list.map((e) => e.end))).line : 1;

async function read(message: Message, args: Args): Promise<ObjectValue> {
  const cursor = args.cursor;
  switch (args.op) {
    case "state":
      return review.since(args.after as string | undefined, room, bytes);
    case "follow": {
      const known = agent(message);
      known.follows = args.topics as Topic[];
      known.at = Date.now();
      review.showAgent(known);
      return { follows: known.follows };
    }
    case "refresh":
      await language.restart();
      await look();
      touched();
      return { cursor: review.cursor };
    case "tree": {
      const folder = String(args.directory ?? "").replace(/\/$/, "");
      const start = folder ? `${path(folder)}/` : "";
      const names = new Map<string, ObjectValue>();
      const all = new Set(files);
      for (const doc of review.docs.values()) if (!doc.saved) all.add(doc.file);
      for (const file of [...all].sort(order)) {
        if (!file.startsWith(start)) continue;
        const rest = file.slice(start.length);
        const end = rest.indexOf("/");
        const name = end === -1 ? rest : rest.slice(0, end);
        const entry = names.get(name) ?? {
          name,
          kind: end === -1 ? "file" : "directory",
          ...(end !== -1 && { files: 0, changed: 0 }),
        };
        const change = changes.get(file);
        if (end === -1) {
          if (change) entry.status = change.status;
        } else {
          entry.files = Number(entry.files) + 1;
          if (change) entry.changed = Number(entry.changed) + 1;
        }
        names.set(name, entry);
      }
      return { directory: folder, ...page([...names.values()], cursor) };
    }
    case "files": {
      const query = String(args.query ?? "").toLowerCase();
      const list = args.changed ? [...changes.keys()].sort(order) : files;
      return page(find(list, query), cursor);
    }
    case "text":
      return text(message, args);
    case "edits": {
      const doc = review.doc(path(args.file));
      const after = Number(args.after);
      if (after < doc.since || after > doc.version)
        return { version: doc.version, reset: true };
      const known = review.known(doc, after);
      // What one reply cannot carry is read as a text.
      if (bytes(known) > room) return { version: doc.version, reset: true };
      return { version: doc.version, rounds: known as unknown as Json };
    }
    case "diff":
      return diff(message, args);
    case "problems": {
      const file = args.file === undefined ? undefined : path(args.file);
      if (file) {
        const doc = await open(file);
        present(message, "reading", file);
        if (language.handles(file) && checked.get(file) !== doc.version) {
          const found = await language.check(doc);
          problems.set(file, found.problems);
          checked.set(file, found.version);
          showProblems(doc, "checked", found.version);
        }
        const list = problems.get(file) ?? [];
        const version = checked.get(file) ?? 0;
        return {
          file,
          version,
          checks: language.handles(file) ? language.state.state : "none",
          ...page(list, cursor),
        };
      }
      return page(
        [...problems]
          .sort(([a], [b]) => order(a, b))
          .flatMap(([, list]) => list),
        cursor,
      );
    }
    case "outline": {
      const file = path(args.file);
      known_language(file);
      present(message, "reading", file);
      const lines =
        review.docs.get(file)?.lines ??
        new Lines((await project.read(file))?.text ?? "");
      return { file, ...page(await language.outline(file, lines), cursor) };
    }
    case "definition":
    case "type":
    case "references":
    case "implementations":
    case "inspect": {
      const file = path(args.file);
      known_language(file);
      const at = { file, line: args.line, column: args.column };
      present(message, "reading", file, Number(args.line));
      if (args.op === "inspect") {
        const { documentation } = await language.ask("inspect-symbol", at);
        return { file, documentation: documentation ?? "" };
      }
      const [operation, more] = (
        {
          definition: ["find-definition", {}],
          type: ["find-definition", { type: "type" }],
          references: ["find-references", { includeDeclaration: true }],
          implementations: ["find-implementations", {}],
        } as Record<string, [string, ObjectValue]>
      )[args.op];
      const found = await language.places(operation, {
        ...at,
        ...more,
        limit: 100,
        ...(cursor !== undefined && { cursor }),
      });
      return {
        items: found.items as unknown as Json,
        ...(found.cursor && { next: found.cursor }),
      };
    }
    case "symbols": {
      const found = await language.places("find-symbol", {
        query: args.query,
        limit: 100,
        ...(cursor !== undefined && { cursor }),
      });
      return {
        items: found.items as unknown as Json,
        ...(found.cursor && { next: found.cursor }),
      };
    }
    case "search": {
      const query = String(args.query);
      const folder = String(args.directory ?? "").replace(/\/$/, "");
      const found = await project.search(query, folder ? path(folder) : "");
      const items = found.map(({ text, column, ...place }) => {
        const from = Math.max(0, column - 80);
        return {
          ...place,
          column,
          text: text.slice(whole(text, from), whole(text, from + 300)).trim(),
        };
      });
      return page(items, cursor);
    }
    case "history": {
      const before = Number(args.before ?? Number.MAX_SAFE_INTEGER);
      const list = review.happened.filter((h) => h.id < before).reverse();
      const { items, next } = page(list, 0);
      const shown = items as unknown as Happened[];
      return {
        items,
        ...(next !== undefined && { next: shown.at(-1)?.id ?? 0 }),
      };
    }
  }
  throw new Refused("refused", `Unknown request ${args.op}`);
}
function known_language(file: string): void {
  if (!language.handles(file))
    throw new Refused(
      "refused",
      "Only TypeScript and JavaScript have a language service here",
    );
}
/** Files whose path has all parts of the query, the closest first. */
function find(list: readonly string[], query: string): string[] {
  const parts = query.split(/\s+/).filter(Boolean);
  if (!parts.length) return [...list];
  return list
    .flatMap((file) => {
      const low = file.toLowerCase();
      if (!parts.every((part) => low.includes(part))) return [];
      const name = low.slice(low.lastIndexOf("/") + 1);
      const rank = name.startsWith(parts[0])
        ? 0
        : name.includes(parts[0])
          ? 1
          : 2;
      return [{ file, rank }];
    })
    .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length)
    .map(({ file }) => file);
}
async function text(message: Message, args: Args): Promise<ObjectValue> {
  const file = path(args.file);
  const doc = await open(file);
  if (args.version !== undefined && args.version !== doc.version)
    throw new Refused(
      "stale",
      `${file} is version ${doc.version} now, not ${args.version}`,
    );
  const { lines, saved } = doc;
  const source = args.saved ? (saved?.text ?? "") : doc.text;
  let from = 0,
    end = source.length;
  if (!args.saved && (args.from !== undefined || args.to !== undefined)) {
    const first = Number(args.from ?? 1);
    if (first > lines.count)
      throw new Refused("missing", `${file} has ${lines.count} lines`);
    from = lines.start(first);
    end = lines.end(Math.min(Number(args.to ?? lines.count), lines.count));
  }
  from = Math.max(from, Number(args.at ?? 0));
  // Whole lines if they fit, else as much of the line as one reply can carry.
  let to = fitting(source, from, end, room);
  if (to < end) {
    const line = source.lastIndexOf("\n", to - 1) + 1;
    if (line > from) to = line;
  }
  const first = lines.point(Math.min(from, doc.text.length)).line,
    last = lines.point(Math.min(to, doc.text.length)).line;
  present(message, "reading", file, first, last);
  const result = {
    file,
    version: doc.version,
    from: first,
    to: last,
    at: from,
    lines: lines.count,
    text: source.slice(from, to),
    ...(to < end && { next: to }),
  };
  return result;
}
async function diff(message: Message, args: Args): Promise<ObjectValue> {
  if (args.proposal !== undefined) {
    const proposal = review.proposal(String(args.proposal));
    const file = path(args.file ?? proposal.files[0].file);
    const doc = await open(file);
    return {
      file,
      version: doc.version,
      proposal: proposal.id,
      ...differences(doc.text, review.proposed(proposal, file), args.cursor),
    };
  }
  const file = path(args.file);
  const change = changes.get(file);
  const doc = change?.status === "deleted" ? undefined : await open(file);
  const before =
    args.against === "disk"
      ? ((doc?.theirs === undefined ? doc?.saved : doc.theirs)?.text ?? "")
      : base
        ? await project.before(base, change?.was ?? file)
        : null;
  const now = doc?.text ?? "";
  if (doc) present(message, "reading", file);
  const result = {
    file,
    version: doc?.version ?? 0,
    against: args.against === "disk" ? "disk" : (base?.ref ?? null),
    ...(before === null && { new: true }),
    ...differences(before ?? "", now, args.cursor),
  };
  return result;
}
function differences(
  from: string,
  to: string,
  cursor: Json | undefined,
): ObjectValue {
  const before = splitLines(from),
    after = splitLines(to);
  const hunks = compare(before, after);
  const { items, next } = page(rows(before, after, hunks), cursor);
  return {
    hunks: hunks.length,
    added: hunks.reduce((n, h) => n + h.added, 0),
    removed: hunks.reduce((n, h) => n + h.removed, 0),
    rows: items,
    ...(next !== undefined && { next }),
  };
}

function linesOf(doc: Doc, { from: first, to }: ObjectValue): Place {
  const from = Number(first ?? 1);
  return review.lines(doc, from, Number(to ?? from));
}
async function discuss(message: Message, args: Args): Promise<ObjectValue> {
  const range = async (value: ObjectValue): Promise<[Doc, Place]> => {
    const doc = await open(path(value.file));
    return [doc, linesOf(doc, value)];
  };
  switch (args.op) {
    case "show": {
      const [doc, place] = await range(args);
      const lines = review.range(place);
      const by = present(
        message,
        "showing",
        doc.file,
        lines.start.line,
        lines.end.line,
      );
      const id = Number(review.id());
      review.set("show", {
        id,
        by,
        file: doc.file,
        range: lines,
        ...(args.note && { note: String(args.note) }),
        ...(args.alone === true && { alone: true }),
      });
      review.log(by, "showed", {
        file: doc.file,
        line: lines.start.line,
        ...(args.note && { detail: String(args.note) }),
      });
      const { typing } = review.user;
      return { shown: id, user: typing ? "typing" : "free" };
    }
    case "mark": {
      const areas = args.areas as ObjectValue[];
      // The user can type while a file is read, so places come after all files.
      for (const { file } of areas) await open(path(file));
      const places = areas.map((area) => {
        const doc = review.doc(path(area.file));
        return [area, doc, linesOf(doc, area)] as const;
      });
      const by = authorOf(message);
      if (!args.keep)
        for (const mark of [...review.marks.values()])
          if (author(mark.by) === author(by)) review.unmark(mark);
      const marks = places.map(([area, doc, place]) => {
        const id = review.id();
        const mark = {
          ...review.anchor(doc, place),
          id,
          by,
          note: String(area.note),
          lost: false,
        };
        review.marks.set(id, mark);
        review.showMark(mark);
        return id;
      });
      const [, doc, place] = places[0];
      const lines = review.range(place);
      present(message, "showing", doc.file, lines.start.line, lines.end.line);
      review.log(by, "marked", {
        file: doc.file,
        line: lines.start.line,
        detail: String(areas[0].note),
      });
      return { marks };
    }
    case "unmark": {
      const by = author(authorOf(message));
      const named = args.marks as string[] | undefined;
      for (const mark of [...review.marks.values()])
        if (named ? named.includes(mark.id) : author(mark.by) === by)
          review.unmark(mark);
      return {};
    }
    case "comment": {
      const [doc, place] = await range(args);
      const lines = review.range(place);
      const by = present(
        message,
        "commenting",
        doc.file,
        lines.start.line,
        lines.end.line,
      );
      const { id } = review.comment(doc, by, place, String(args.text));
      tellComment(by, id);
      return { comment: id };
    }
    case "reply":
    case "resolve":
      return answer(authorOf(message), args);
    case "propose": {
      const parts = args.files as ObjectValue[];
      for (const { file } of parts) await open(path(file));
      const list = parts.map((part) => {
        const doc = review.doc(path(part.file));
        return {
          doc,
          edits: edits(doc, part.version, part.changes as Change[]),
        };
      });
      const [{ doc, edits: own }] = list;
      const by = present(
        message,
        "proposing",
        doc.file,
        firstLine(doc, own),
        lastLine(doc, own),
      );
      const proposal = review.propose(
        by,
        String(args.title),
        args.note === undefined ? undefined : String(args.note),
        list,
      );
      checked.delete(doc.file);
      touched();
      return { proposal: proposal.id };
    }
    case "withdraw": {
      const proposal = review.proposal(String(args.proposal));
      if (author(proposal.by) !== message.from.address)
        throw new Refused("refused", "Only its author can withdraw a proposal");
      review.withdraw(proposal);
      return {};
    }
    case "flow":
      return lay(message, args);
    case "unflow": {
      const flow = ownFlow(message, String(args.flow));
      // Nobody closes the one that the user is in.
      for (const section of surface.end(flow))
        if (section.id === review.user.section) section.alone = true;
        else surface.shut(section);
      return {};
    }
    case "compare":
      return against(authorOf(message), String(args.ref));
  }
  throw new Refused("refused", `Unknown request ${args.op}`);
}
function ownFlow(message: Message, id: string): Flow {
  const flow = surface.flows.get(id);
  if (!flow) throw new Refused("missing", `There is no flow ${id}`);
  if (author(flow.by) !== author(authorOf(message)))
    throw new Refused("refused", "This flow is not yours");
  return flow;
}
/** Lead every screen to the beginning of a flow. */
function lead(by: By, first: Section, flow: Pick<Flow, "id" | "title">): void {
  const { lines } = review.doc(first.file);
  review.set("show", {
    id: Number(review.id()),
    by,
    file: first.file,
    range: lines.range(first.start, first.end),
    note: flow.title,
    flow: flow.id,
  });
}
/** An agent lays out sections for the user, and leads them to the first. */
async function lay(message: Message, args: Args): Promise<ObjectValue> {
  const by = authorOf(message);
  const own = args.flow ? ownFlow(message, String(args.flow)) : undefined;
  const title = args.title ?? own?.title;
  if (!title) throw new Refused("refused", "A new flow needs a title");
  const parts = (args.sections as ObjectValue[]).map((part, index) => ({
    ...part,
    key: String(part.key ?? `${index + 1}`),
    file: path(part.file),
  })) as Part[];
  if (new Set(parts.map(({ key }) => key)).size < parts.length)
    throw new Refused("refused", "Each section needs a key of its own");
  if (!parts.length && !own)
    throw new Refused("refused", "A new flow needs sections");
  const old = [...surface.flows.values()].filter(
    (flow) => author(flow.by) === author(by) && !flow.of,
  );
  const laid = await sections.lay(
    by,
    parts,
    (args.links ?? []) as unknown as Claim[],
    {
      title: String(title),
      ...(args.note && { note: String(args.note) }),
      ...(own && { flow: own.id }),
    },
    args.keep || own ? [] : old.map((flow) => flow.id),
  );
  const [first] = parts;
  if (first) {
    const section = surface.section(laid.sections[first.key]);
    const [from, to] = surface.span(section);
    present(message, "showing", section.file, from, to);
    lead(by, section, { id: laid.flow, title: String(title) });
    review.log(by, "laid", {
      file: section.file,
      line: from,
      detail: String(title),
    });
  }
  const { typing } = review.user;
  return { ...laid, user: typing ? "typing" : "free" };
}
function answer(by: By, args: Args): ObjectValue {
  const id = String(args.comment);
  if (args.op === "resolve") {
    review.resolve(by, id, args.resolved !== false);
    return {};
  }
  const comment = review.reply(by, id, String(args.text));
  tellComment(by, comment.id);
  return { comment: comment.id };
}
async function against(by: By, ref: string): Promise<ObjectValue> {
  const next = await project.base(ref);
  if (!next) throw new Refused("missing", `git does not know ${ref}`);
  base = next;
  review.log(by, "compared", { detail: ref });
  await look();
  return { commit: next.commit, changes: changes.size };
}

async function write(message: Message, args: Args): Promise<ObjectValue> {
  const file = path(args.file);
  const by = authorOf(message);
  if (args.op === "create") return create(by, file, String(args.text));
  const doc = await open(file);
  switch (args.op) {
    case "edit": {
      const list = edits(doc, args.version, args.changes as Change[]);
      const done = review.edit(doc, by, doc.version, list);
      present(
        message,
        "editing",
        file,
        firstLine(doc, done),
        lastLine(doc, done),
      );
      touched();
      return { version: doc.version, unsaved: review.unsaved(doc) };
    }
    case "save":
      return { ...(await save(doc, by)), version: doc.version };
    case "undo":
      if (!review.step(doc, by, "undo"))
        throw new Refused("missing", `You have changed nothing in ${file}`);
      touched();
      return { version: doc.version };
    case "discard":
      if ([...doc.writers].some((writer) => writer !== author(by)))
        throw new Refused(
          "refused",
          `${file} has unsaved text that is not yours. undo takes back what you changed.`,
        );
      return discard(doc, by);
  }
  throw new Refused("refused", `Unknown request ${args.op}`);
}
function create(by: By, file: string, text: string): Promise<ObjectValue> {
  return turn(file, async () => {
    if (review.docs.has(file) || (await project.read(file)))
      throw new Refused("refused", `${file} exists already`);
    const doc = review.load(file, null, text.replaceAll("\r\n", "\n"));
    doc.writers.add(author(by));
    doc.tab = nextTab();
    review.show(doc);
    review.log(by, "edited", { file, detail: "create" });
    touched();
    return { version: doc.version };
  });
}
const nextTab = () =>
  Math.max(-1, ...[...review.docs.values()].map((doc) => doc.tab ?? -1)) + 1;

/** Show the user a place, which becomes a tab if it is none. */
function visit(
  doc: Doc,
  range: Range | undefined,
  remember: boolean,
  shown = false,
  section?: Section,
): void {
  if (doc.tab === null) {
    doc.tab = nextTab();
    review.show(doc);
    // An agent that showed the file is in the history already.
    if (!shown) review.log({ kind: "user" }, "opened", { file: doc.file });
    touched();
  }
  const start = range ? doc.lines.offset(range.start) : 0;
  const end = range ? doc.lines.offset(range.end) : start;
  review.go(
    { file: doc.file, start, end, view: "code", section: section?.id },
    remember,
  );
}
/** Whether a place that the user goes to opens on the surface. */
type Going = {
  from?: { section: string; line: number };
  to?: string;
  passing?: boolean;
};
async function sectionFor(
  doc: Doc,
  range: Range | undefined,
  on: Json | undefined,
): Promise<Section | undefined> {
  if (!on) return;
  const how = on === true ? {} : (on as unknown as Going);
  return sections.open({ kind: "user" }, doc, range, how);
}
/** Go into a section, to where the user was in it. */
function enter(section: Section): void {
  const doc = review.doc(section.file);
  const { user } = review;
  const { start, end } = section;
  const inside = user.file === doc.file && user.end >= start && user.end <= end;
  const text = doc.text.slice(start, end);
  const first = start + Math.max(0, text.search(/\S/));
  const range = inside ? [user.start, user.end] : [first, first];
  visit(doc, doc.lines.range(range[0], range[1]), true, true, section);
}
/** The user does something where they are, so the next one of a list does not
 * take its place any more. */
function stays(): void {
  const section = surface.sections.get(review.user.section ?? "");
  if (!section?.passing) return;
  section.passing = false;
  surface.show(section);
}
/** Take a section from the surface. A file without any is not open any more,
 * unless it has text that nobody has saved. */
function shut(section: Section): void {
  const { id, file } = section;
  surface.shut(section);
  const doc = review.docs.get(file);
  if (doc && doc.tab !== null && !review.unsaved(doc) && !surface.needs(file))
    doc.tab = null;
  if (doc) review.show(doc);
  if (review.user.section !== id) return;
  // On to one that is near, so the user stays where they were.
  const far = (other: Section) =>
    100 * Math.abs(other.column - section.column) +
    Math.abs(other.row - section.row);
  const [next] = [...surface.sections.values()]
    .filter((other) => !other.lost && review.docs.has(other.file))
    .sort((a, b) => far(a) - far(b));
  if (next) enter(next);
  else review.go({ file: "", start: 0, end: 0, from: 1, to: 1, section: "" });
}

/** Where the user is now, for the screen that brought them there. The cursor
 * tells it which news is older than that. */
const place = (): ObjectValue => ({
  user: review.get("user") as unknown as Json,
  cursor: review.cursor,
});

/** What the user does. A screen sends it, and shows it from the state again. */
async function act(args: Args): Promise<ObjectValue> {
  const by: By = { kind: "user" };
  const doc = () => review.doc(path(args.file));
  switch (args.op) {
    case "view": {
      // Where they are, which changes with every key. It leaves no trace.
      const { user } = review;
      const known = review.docs.get(String(args.file));
      if (!known) return {};
      const at = (point: Json | undefined, old: number) =>
        point ? known.lines.offset(point as unknown as Point) : old;
      review.go({
        file: known.file,
        start: at(args.anchor, user.start),
        end: at(args.head, user.end),
        from: Number(args.from ?? user.from),
        to: Number(args.to ?? user.to),
        folded: (args.folded ?? []) as unknown as UserEntry["folded"],
        view: args.view === "changes" ? "changes" : "code",
        typing: args.typing === true,
        section: surface.sections.get(String(args.section))?.id,
      });
      return {};
    }
    case "open": {
      const target = await open(path(args.file));
      const range = args.range as unknown as Range | undefined;
      const section = await sectionFor(target, range, args.surface);
      if (section && !range) enter(section);
      else visit(target, range, true, args.shown === true, section);
      return { version: target.version, ...place() };
    }
    case "close": {
      const closing = doc();
      if (review.unsaved(closing) && !args.anyway)
        throw new Refused("refused", `${closing.file} has unsaved changes`);
      if (args.anyway) await discard(closing, by);
      closing.tab = null;
      for (const section of [...surface.sections.values()])
        if (section.file === closing.file) surface.shut(section);
      if (review.docs.has(closing.file)) review.show(closing);
      review.log(by, "closed", { file: closing.file });
      if (review.user.file === closing.file) {
        const tabs = [...review.docs.values()]
          .filter((d) => d.tab !== null)
          .sort((a, b) => Number(a.tab) - Number(b.tab));
        const next = tabs.at(-1);
        review.go({ file: next?.file ?? "", start: 0, end: 0, from: 1, to: 1 });
      }
      if (review.docs.has(closing.file)) review.show(closing);
      return place();
    }
    case "edit": {
      const target = doc();
      // A screen that got no answer asks again with the same number.
      const { screen, round } = args;
      const last = target.last.get(String(screen));
      if (last && last.round === round)
        return { version: last.version, reset: true };
      // What others did meanwhile, so that the screen moves on with it.
      const over = review.known(target, Number(args.version));
      review.edit(
        target,
        by,
        Number(args.version),
        args.edits as unknown as Edit[],
        args.group === undefined ? undefined : `user:${args.group}`,
      );
      stays();
      const { version } = target;
      if (screen !== undefined && round !== undefined)
        target.last.set(String(screen), { round: Number(round), version });
      touched();
      if (!over.length) return { version };
      return bytes(over) > room
        ? { version, reset: true }
        : { version, over: over as unknown as Json };
    }
    case "undo":
    case "redo": {
      const target = doc();
      const done = review.step(target, by, args.op);
      if (done?.length) touched();
      const last = done?.at(-1);
      return {
        version: target.version,
        ...(last && { at: last.start + last.text.length }),
      };
    }
    case "save":
      return save(doc(), by);
    case "keep": {
      // Their text wins over what another program wrote, if they have seen that.
      const target = doc();
      // `null` says that they have seen no file there.
      const seen =
        args.disk === undefined ? (target.theirs?.hash ?? null) : args.disk;
      const known = target.theirs !== undefined;
      await turn(target.file, async () =>
        review.disk(target, await project.read(target.file)),
      );
      const { theirs } = target;
      if (theirs === undefined) return save(target, by);
      if (!known || seen !== (theirs?.hash ?? null))
        throw new Refused(
          "conflict",
          `Another program has just changed ${target.file}. Compare it first.`,
        );
      target.saved = theirs;
      target.theirs = undefined;
      return save(target, by);
    }
    case "discard":
      return discard(doc(), by);
    case "create":
      return create(by, path(args.file), String(args.text ?? ""));
    case "comment": {
      const target = await open(path(args.file));
      const range = args.range as unknown as Range;
      const start = target.lines.offset(range.start),
        end = target.lines.offset(range.end);
      const { id } = review.comment(
        target,
        by,
        { file: target.file, start, end },
        String(args.text),
      );
      stays();
      tellComment(by, id);
      return { comment: id };
    }
    case "reply":
    case "resolve":
      return answer(by, args);
    case "uncomment":
      review.uncomment(String(args.comment));
      return {};
    case "unmark": {
      const mark = review.marks.get(String(args.mark));
      for (const item of [...review.marks.values()])
        if (!args.mark || item === mark) review.unmark(item);
      return {};
    }
    case "accept":
    case "reject": {
      const id = String(args.proposal);
      for (const { file } of review.proposal(id).files)
        await open(file).catch((error) => {
          // What cannot be opened any more can still be turned down.
          if (args.op === "accept") throw error;
        });
      const proposal = review.decide(
        by,
        id,
        args.op === "accept",
        args.file === undefined
          ? undefined
          : { file: path(args.file), index: Number(args.index) },
      );
      for (const { file } of proposal.files) {
        const target = review.docs.get(file);
        // What was accepted is unsaved, so it has to be in sight.
        if (target && target.tab === null && review.unsaved(target)) {
          target.tab = nextTab();
          review.show(target);
        }
      }
      if (proposal.state !== "open") {
        const only = new Set([author(proposal.by)]);
        const known = review.agents.get(author(proposal.by));
        if (known?.follows.includes("decisions"))
          tell(
            "decisions",
            by,
            `The user ${proposal.state} your proposal ${id}, "${proposal.title}".${args.reason ? ` ${args.reason}` : ""}`,
            { proposal: id, state: proposal.state },
            only,
          );
      }
      touched();
      return { state: proposal.state };
    }
    case "back":
    case "forward": {
      for (;;) {
        const to = review.travel(args.op);
        if (!to) return { moved: false };
        const target = await open(to.file).catch(() => undefined);
        if (!target) continue;
        const range = target.lines.range(to.start, to.end);
        const section = await sectionFor(target, range, args.surface);
        visit(target, range, false, false, section);
        return { moved: true, ...place() };
      }
    }
    case "compare":
      return against(by, String(args.ref));
    case "enter":
      enter(surface.section(String(args.section)));
      return place();
    case "widen":
    case "fit":
      await sections.resize(
        surface.section(String(args.section)),
        args.op === "fit" ? Number(args.line) : undefined,
      );
      return {};
    case "pin":
    case "seen": {
      const section = surface.section(String(args.section));
      if (args.op === "pin") section.passing = false;
      surface.look(
        section,
        args.op === "pin" ? section.seen !== undefined : args.seen !== false,
      );
      return {};
    }
    case "shut":
      shut(surface.section(String(args.section)));
      return place();
    case "clear": {
      const flow = surface.flows.get(String(args.flow));
      const all = args.flow === undefined ? surface.sections.values() : [];
      for (const section of flow ? surface.end(flow) : [...all]) shut(section);
      return place();
    }
    case "layout": {
      const id =
        args.proposal === undefined ? undefined : String(args.proposal);
      if (id !== undefined) review.proposal(id);
      // With many files this takes longer than a request may. The state tells
      // when it is done.
      void layOut(by, id);
      return {};
    }
  }
  throw new Refused("refused", `Unknown request ${args.op}`);
}
/** Do this for all of them, a few at a time, and answer in their order. */
async function some<T, R>(
  all: readonly T[],
  work: (one: T) => Promise<R>,
): Promise<R[]> {
  const answers: R[] = [];
  const rest = all.entries();
  const hand = async () => {
    for (const [i, one] of rest) answers[i] = await work(one);
  };
  await Promise.all(Array.from({ length: 6 }, hand));
  return answers;
}
/** Lay out a proposal, or what changed, and lead the user there. */
async function layOut(by: By, proposal?: string): Promise<void> {
  const key = `laying/${proposal ?? "changes"}` as const;
  const going = review.get(key);
  if (going && !going.error) return;
  review.set(key, { by });
  active++;
  try {
    const first = await (proposal ? layProposal(proposal) : layChanges(by));
    const flow = [...surface.flows.values()].find(({ of }) =>
      typeof of === "object" ? of.proposal === proposal : of && !proposal,
    );
    if (flow) lead(by, first, flow);
    review.set(key, null);
  } catch (error) {
    const text = String(error instanceof Error ? error.message : error);
    review.set(key, { by, error: clip(text, 1000) });
  } finally {
    active--;
    sweep();
  }
}
/** Lay out every piece of code that is not as it was, with what calls what. */
async function layChanges(by: By): Promise<Section> {
  if (!base) throw new Refused("missing", "There is nothing to compare with");
  const from = base;
  // git does not know of what nobody has saved.
  const unsaved = [...review.docs.values()].filter((doc) =>
    review.unsaved(doc),
  );
  const all = new Set([...changes.keys(), ...unsaved.map(({ file }) => file)]);
  const began = Date.now();
  const files = await some([...all].sort(order), async (file) => {
    const change = changes.get(file);
    if (change?.status === "deleted") return `${file} (deleted)`;
    const doc = await open(file).catch(() => undefined);
    if (!doc) return `${file} (cannot be opened here)`;
    const before = await project.before(from, change?.was ?? file);
    return sections.changed(doc, before, began + thorough);
  });
  const parts = files.flatMap((one) => (typeof one === "string" ? [] : one));
  // Whoever has read all sections has to know what is in none.
  const absent = files.filter((one) => typeof one === "string");
  const note = absent.length && `Without a section: ${absent.join(", ")}`;
  if (!parts.length)
    throw new Refused("missing", note || `Nothing changed since ${from.ref}`);
  const old = [...surface.flows.values()].filter((f) => f.of === "changes");
  const { sections: ids } = await sections.lay(
    by,
    parts,
    [],
    {
      title: `Changes since ${from.ref}`,
      ...(note && { note }),
      of: "changes",
    },
    old.map((flow) => flow.id),
    began,
    thorough,
  );
  return surface.section(ids[parts[0].key]);
}
/** All places of a proposal beside each other. */
async function layProposal(id: string): Promise<Section> {
  const { by, title, note, files } = review.proposal(id);
  const parts: Part[] = [];
  for (const { file, changes } of files) {
    const doc = await open(file);
    const { lines } = doc;
    const now = changes.map(({ edit }) => lines.point(edit.start).line);
    parts.push(...(await sections.around(doc, now)));
  }
  const old = [...surface.flows.values()].filter(
    ({ of }) => typeof of === "object" && of.proposal === id,
  );
  const { sections: ids } = await sections.lay(
    by,
    parts,
    [],
    { title, ...(note && { note }), of: { proposal: id } },
    old.map((flow) => flow.id),
  );
  return surface.section(ids[parts[0].key]);
}

async function answerTo(message: Message, ctx: Context): Promise<void> {
  let result: ObjectValue;
  // An edit must not wait behind something that waits for the project.
  if (!loaded) await ready;
  active++;
  try {
    const args = message.message.payload as Args;
    const { address } = message.from;
    if (address !== self.options.screen && !review.agents.has(address))
      agent(message, await nameOf(address));
    const value = await (message.message.type === "editor.read"
      ? read(message, args)
      : message.message.type === "editor.review"
        ? discuss(message, args)
        : message.message.type === "editor.write"
          ? write(message, args)
          : act(args));
    result = { status: "ok", ...value };
  } catch (error) {
    const text = String(error instanceof Error ? error.message : error);
    result = {
      status: error instanceof Refused ? error.status : "error",
      error: clip(text, 4000),
    };
  } finally {
    active--;
    sweep();
  }
  await ctx.reply(message, "editor.result", result);
}
let loaded = false;

export default defineActor({
  description,
  initialState: { cursor: "" } as ObjectValue,
  async start(ctx) {
    self = ctx;
    const { options } = ctx;
    run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    review = new Review(run, publish);
    // The state of a run that was cut off can be a moment older than what others
    // have read. The clock keeps its versions apart from those of this one.
    review.newest = Math.max(
      0,
      Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 100),
    );
    project = new Project(ctx, {
      filesystem: String(options.filesystem),
      ...(options.processService && {
        process: String(options.processService),
      }),
      ...(options.git && { profile: String(options.git) }),
      ...(options.project && { directory: String(options.project) }),
    });
    surface = new Surface(review);
    review.followers.push(surface);
    language = new Language(
      ctx,
      options.typescript === false
        ? undefined
        : {
            processService: options.processService,
            filesystem: options.filesystem,
            project: options.project ?? ".",
            profile: options.typescript ?? "typescript-language-server",
          },
      () => review.docs.values(),
      () => {
        showProject();
        touched();
      },
    );
    sections = new Sections(review, surface, language, open);
    showProject();
    review.showUser();
    ready = (async () => {
      try {
        branch = await project.branch();
        const ref = await restore();
        if (ref) base = (await project.base(ref)) ?? null;
        await look();
      } catch (error) {
        await ctx.log("editor.start.failed", 17, { error: String(error) });
      } finally {
        loaded = true;
        touched();
      }
    })();
    void language.open();
  },
  async receive(message, ctx) {
    if (!message.message.type.startsWith("editor."))
      throw new Error("Unknown editor message");
    await ctx.retain();
    void answerTo(message, ctx)
      .catch(() => {})
      .finally(() => ctx.release().catch(() => {}));
  },
  async stop() {
    if (remembering !== undefined) clearTimeout(remembering);
    await writing;
    await keep().catch(() => {});
    stopped = true;
    await language.close().catch(() => {});
  },
});
