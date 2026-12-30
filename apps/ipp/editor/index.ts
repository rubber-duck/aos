import { type Context, defineActor, message, type ObjectValue } from "@aos";
import type { ProposalEntry, Range } from "@aos/code-editor";
import { type FloorState, openArea } from "@ipp/area";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import * as contract from "@ipp/sdk";
import { contribute, type InputField, type Viewpoint } from "@ipp/shell";
import type { Buffer } from "./buffer";
import { codePane, type Shown, textAt } from "./code";
import { Board, type Region } from "./board";
import { filesPane } from "./files";
import { guidePage } from "./guide";
import { type Diff, Editor, type Page as Name, type Side } from "./model";
import { cut, type Page } from "./page";
import { reviewPane } from "./review";
import { linesOf, press, type, type Typed, wordAt, write } from "./typing";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
type Layout = Pick<Page, "parts" | "controls" | "elements"> & {
  id: string;
  from: number;
  cells: number;
  height: number;
};
declare const ippGrid: {
  ink: Record<string, number[]>;
  createWindow(
    host: IppHostClient,
    world: IppClient,
    sdk: typeof contract,
    font: string,
    reduced: boolean,
    icons: string,
    options: ObjectValue,
  ): Promise<{
    render(...panes: Layout[]): Promise<{ planes: ObjectValue[] }>;
    board(surface: {
      stays?: Omit<Layout, "from">;
      panes: (Omit<Layout, "from"> & { at: { x: number; y: number } })[];
      links: object[];
      height: number;
      scale: number;
      shift: { x: number; y: number };
    }): Promise<{ planes: ObjectValue[] }>;
    touch(at: ObjectValue): void;
    close(): Promise<void>;
  }>;
};

let host: IppHostClient;
let area: Awaited<ReturnType<typeof openArea<IppClient>>>;
let pane: Awaited<ReturnType<typeof ippGrid.createWindow>> | undefined;
let editor: Editor;
let board: Board;
/** The size of the window in pixels. */
const screen = { width: 1240, height: 760 };
let shown: Shown | undefined;
/** `wide` shows all panes, and the others one at a time. */
let form: "wide" | "single" | "phone" = "wide";
let contributed = "";
let drawing = false;
/** News came after the panes of this drawing were laid out. */
let behind = false;
/** Where a selection with the pointer began: a letter, a word or a line. */
let drag: { from: number; to: number; clicks: number } | undefined;

const gap = 1;
const cells = { files: 4, code: 12, review: 5 };
const lines = { wide: 11, single: 11, phone: 12 };

/** Whether all panels are in view, and not one that leads to the others. */
const spread = () => form === "wide" && !editor.bare;

function panes(): { name: Name; page: Page; cells: number }[] {
  const { ink } = ippGrid;
  const rows = lines[form];
  const all = spread();
  const size = (name: Name) => ({
    cells: all ? cells[name] : form === "phone" ? 8 : 12,
    rows,
    large: form === "phone",
    alone: !all,
    bare: editor.bare,
  });
  const names: Name[] = all ? ["files", "code", "review"] : [editor.page];
  return names.map((name) => {
    const at = size(name);
    if (name === "files")
      return { name, page: filesPane(editor, ink, at), cells: at.cells };
    if (name === "review")
      return { name, page: reviewPane(editor, ink, at), cells: at.cells };
    const { page, shown: rows } = codePane(editor, ink, at);
    shown = rows;
    return { name, page, cells: at.cells };
  });
}

/**
 * How many cells the surface has. Letters are about as large in every window, and
 * a larger one shows more. The guide stands on the left if both fit.
 */
function surfaceSize(): {
  width: number;
  height: number;
  /** How large a cell of the surface is in the World. */
  scale: number;
  guide: number;
  region: Region;
} {
  if (form === "phone") {
    const [width, height] = [8, lines.phone];
    const region = { width, height, large: true, alone: true, leads: true };
    return { width, height, scale: 1, guide: 0, region };
  }
  // In pixels. Three sections fit beside the guide from 1730 on.
  const cell = Math.max(51.6, Math.min(57.3, screen.width / 33.5));
  const all = screen.width / cell - 1;
  // A floor is at most 32 cells wide, and keeps one free on each side.
  const scale = Math.min(1, 30 / all);
  const width = scale < 1 ? all : Math.floor(all);
  const height = Math.max(8, Math.floor((screen.height / cell - 3.2) * 4) / 4);
  const beside = width >= cells.review + gap + 8;
  const guide = beside ? cells.review : 0;
  const leads = !beside || editor.bare;
  const region = {
    width: width - (beside ? guide + gap : 0),
    ...{ height, large: false, alone: false, leads },
  };
  return { width, height, scale, guide, region };
}
/** The guide, and the sections that are in view beside it. */
function drawSurface(): {
  width: number;
  height: number;
  render: () => Promise<{ planes: ObjectValue[] }>;
} {
  const { ink } = ippGrid;
  const { width, height, scale, guide, region } = surfaceSize();
  const large = form === "phone";
  // Without a place for both, one leads to the other.
  const only = !guide && (editor.page !== "code" || !board.sections.length);
  const layout = (page: Page, cells: number, height: number) => ({
    ...{ parts: page.parts, controls: page.controls, elements: page.elements },
    ...{ cells, height },
  });
  const wide = guide || Math.min(8, width);
  const page =
    (guide && !editor.bare) || only
      ? guidePage(editor, board, ink, {
          ...{ cells: wide, rows: height, large, alone: only },
        })
      : undefined;
  const stays = page && { id: "guide", ...layout(page, wide, height) };
  const left = guide ? guide + gap : 0;
  const { panes, links, shift, cards } = only
    ? { panes: [], links: [], shift: { x: 0, y: 0 }, cards: undefined }
    : board.draw(ink, region);
  shown = board.shown;
  if (shown) editor.view = shown.diff ? "changes" : "code";
  return {
    width: (only ? wide : width) * scale,
    height: height * scale,
    async render() {
      const { planes } = await (pane as NonNullable<typeof pane>).board({
        ...(stays && { stays }),
        panes: panes.map(({ id, at, drawn, cells, height }) => ({
          ...layout(drawn.page, cells, height),
          ...{ id, at, bare: drawn.page.bare },
        })),
        ...{ links, height, scale },
        shift: { x: shift.x + left, y: shift.y },
      });
      if (only || region.alone) return { planes };
      // What is between the panels takes the wheel and moves the group.
      const ground = {
        ...{ x: 1 + left * scale, y: 0.25, z: 1.7, units: 60 / scale },
        ...{ width: region.width * scale, height: height * scale },
        controls: [board.ground(region), ...(cards?.controls ?? [])],
        ...(cards && { elements: cards.elements as unknown as ObjectValue[] }),
      };
      const others = cards ? planes.slice(0, stays ? 1 : 0) : planes;
      return { planes: [ground, ...others] };
    },
  };
}

/** A short name for a path, for keys that take only a few characters. */
function hash(text: string): string {
  let sum = 0x811c9dc5;
  for (let i = 0; i < text.length; i++)
    sum = Math.imul(sum ^ text.charCodeAt(i), 0x01000193);
  return (sum >>> 0).toString(36);
}

/** The input line: a comment on the lines that are selected, or a search. */
function field(): InputField | undefined {
  const { buffer, input, thread } = editor;
  const search = { maxLength: 400, submit: "find", mode: "search" as const };
  if (input === "find")
    return {
      ...search,
      key: "find",
      placeholder: "File name, @symbol, /text or :line",
      label: "Search",
    };
  if (input === "compare")
    return {
      ...search,
      key: "compare",
      placeholder: "Compare with a branch, tag or commit",
      submit: "compare",
      label: "Compare",
    };
  if (input === "create")
    return {
      ...search,
      key: "create",
      placeholder: "Path of the new file, such as src/new.ts",
      submit: "create",
      label: "Make the file",
      mode: "done",
    };
  // A comment is as long as one control message can carry with some room.
  const words = { maxLength: 8192, submit: "send", mode: "send" as const };
  const asked = thread && editor.entries.has(`comment/${thread}`);
  if (input === "reply" && asked)
    return {
      ...words,
      key: `reply-${thread}`,
      placeholder: "Answer this comment",
      label: "Send answer",
    };
  if (!buffer)
    return {
      ...search,
      key: "find",
      placeholder: "File name, @symbol or /text",
      label: "Search",
    };
  const [from, to] = linesOf(buffer);
  const name = String(buffer.file.split("/").at(-1));
  return {
    ...words,
    // Words that were not sent yet stay with their file.
    key: `comment-${hash(buffer.file)}`,
    placeholder: `Comment on ${cut(name, 90)}:${from === to ? from : `${from}–${to}`}`,
    label: "Send comment",
  };
}

function viewpoints(width: number, height: number): Viewpoint[] {
  const y = height / 2 + 0.25;
  const all: Viewpoint = {
    id: "editor",
    label: "Editor",
    target: [width / 2, y, 2],
    yaw: 0,
    pitch: 3,
    width: width - 1,
    height: height + 2.25,
  };
  const area: Viewpoint = {
    ...all,
    ...{ id: "area", label: "Area", yaw: 21, pitch: 18 },
    ...{ width: width + 4, height: height + 5 },
  };
  if (editor.surface && form !== "phone") return [all, area];
  if (form !== "wide") return [all];
  const middle = 1 + cells.files + gap + cells.code / 2;
  return [
    all,
    {
      ...all,
      id: "text",
      label: "Text",
      target: [middle, y, 2],
      width: cells.code + 1,
    },
    area,
  ];
}

/** What waits for the user, or went wrong, in the light of the floor. */
function floor(): FloorState | null {
  if (editor.offer) return "attention";
  if (editor.proposals.some(([, p]) => p.state === "open")) return "attention";
  if (editor.all<{ conflict: boolean }>("file/").some(([, f]) => f.conflict))
    return "attention";
  return null;
}

let published = "";
async function draw(
  ctx: Context,
  more: ObjectValue = {},
): Promise<ObjectValue> {
  if (!pane) throw new Error("No canvas");
  behind = false;
  const surface = editor.surface ? drawSurface() : undefined;
  const placed = surface ? [] : panes();
  // The text stays where it is while the panels beside it are away.
  const alone = form === "wide" && placed.length === 1;
  const middle = cells.files + gap;
  const wide = surface
    ? surface.width
    : form === "wide"
      ? cells.files + cells.code + cells.review + gap * 2
      : placed[0].cells;
  const width = Math.ceil(wide) + 2;
  const state = floor();
  if (area.allocation.width !== width || area.allocation.state !== state)
    await area.configure(ctx, { width, state, allowFallback: true });
  const { planes } = await (surface?.render() ??
    pane.render(
      ...placed.map(({ name, page, cells }, i) => ({
        id: name,
        from: alone
          ? middle
          : placed.slice(0, i).reduce((n, p) => n + p.cells + gap, 0),
        parts: page.parts,
        controls: page.controls,
        elements: page.elements,
        cells,
        height: page.rows,
      })),
    ));
  const input = field();
  const text =
    editor.buffer && (surface ? shown : placed.some((p) => p.name === "code"));
  // Not part of the published type yet: the text that takes the keys itself.
  const line = input && {
    ...input,
    ...(text && {
      typing: {
        id: "text",
        label: "Text of the open file",
        // Who goes to a place by its name goes on typing there.
        wanted: editor.found,
      },
    }),
  };
  const height = surface?.height ?? lines[form];
  const listed = editor.input === "find" && editor.results.items.length > 0;
  const next: [InputField[], Viewpoint[], Record<string, string>] = [
    line ? [line] : [],
    viewpoints(width, height),
    {
      "mod+k": "find",
      "mod+.": "bare",
      // The keys of an empty line. Enter goes on to the text.
      ...(text && !editor.typing && { enter: "write" }),
      ...(listed &&
        !editor.typing && {
          arrowdown: "next",
          arrowup: "previous",
          enter: "choose",
        }),
    },
  ];
  const told = JSON.stringify(next);
  if (told !== contributed) {
    contributed = told;
    const [inputs, points, shortcuts] = next;
    await contribute(
      ctx,
      area.address,
      inputs.map((input) => ({
        anchor: "bottom-center",
        layout: "input",
        input,
      })),
      points,
      shortcuts,
    );
  }
  editor.tell();
  const { file, view, page, bare, typing, surface: all, section } = editor;
  const now = {
    ...{ file, view, page, bare, typing },
    ...{ surface: all, section: section ?? null },
  };
  if (JSON.stringify(now) !== published) {
    published = JSON.stringify(now);
    await ctx.update((state) => {
      Object.assign(state, now);
    });
  }
  return {
    ...more,
    surface: {
      address: area.address,
      x: alone ? 1 + middle : 1,
      y: 0,
      z: 2,
      width: alone ? cells.code : wide,
      height,
      touch: true,
      verticalMargin: form === "phone" ? 234 : 150,
      // The surface has other sizes than the panels. A bare text stays where it
      // is.
      follows: !alone,
      planes,
    },
  };
}

const lead = (text: string, mark: string): [string, string] => {
  const at = text.indexOf(mark);
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
};

/** A press on something in the window, or a shortcut for it. */
async function act(action: string): Promise<ObjectValue> {
  const [verb, rest] = lead(action, ":");
  const { file, buffer } = editor;
  editor.notice = undefined;
  // Pressing somewhere else ends a search.
  if (!["find", "next", "previous", "choose", "result", "side"].includes(verb))
    if (editor.input === "find") editor.input = "comment";
  const compare = async (file: string, of: Diff["of"]) => {
    if (editor.file !== file && editor.change(file)?.status !== "deleted")
      await editor.open(file);
    editor.view = "changes";
    editor.page = "code";
    editor.scroll.diff = 0;
    editor.diff = { file, of, key: "", rows: [], added: 0, removed: 0 };
    editor.compare();
  };
  if (editor.surface) {
    const done = await board.act(verb, rest);
    if (done) return done;
  }
  switch (verb) {
    case "surface":
      editor.surface = !editor.surface;
      editor.page = "code";
      editor.side = "review";
      // What was open goes on there.
      if (editor.surface && file && !board.sections.length)
        await editor.open(file, buffer && here(buffer));
      editor.uncover();
      break;
    case "page":
      editor.page = rest as Name;
      if (editor.surface) editor.bare = false;
      break;
    case "bare":
      editor.bare = !editor.bare;
      editor.page = "code";
      editor.uncover();
      break;
    case "listing":
      editor.listing = rest as "files";
      break;
    case "side":
      editor.side = rest as Side;
      if (rest === "problems") editor.findProblems();
      if (rest === "history") editor.findHistory();
      break;
    case "folder":
      if (!editor.unfolded.delete(rest)) {
        editor.unfolded.add(rest);
        editor.refresh();
      }
      break;
    case "file":
    case "tab":
      if (rest === file) {
        editor.page = "code";
        editor.view = "code";
      } else await editor.open(rest);
      break;
    case "changes":
      if (editor.surface) {
        if (await editor.open(rest)) board.compare(editor.section, "base");
      } else await compare(rest, "base");
      break;
    case "view":
      if (rest === "changes" && file) await compare(file, "base");
      else {
        editor.view = "code";
        editor.uncover();
      }
      break;
    case "disk":
      if (editor.surface) board.compare(editor.section, "disk");
      else if (file) await compare(file, "disk");
      break;
    case "close": {
      if (!(await editor.flush(rest))) break;
      if (editor.state(rest)?.unsaved) {
        const name = rest.split("/").at(-1);
        editor.notice = {
          text: `${name} has text that is not saved.`,
          actions: [
            { action: `saveclose:${rest}`, label: "Save and close" },
            { action: `drop:${rest}`, label: "Discard it" },
            { action: "stay", label: "Keep open" },
          ],
        };
        break;
      }
      await close(rest);
      break;
    }
    case "saveclose":
      if (await editor.act({ op: "save", file: rest })) await close(rest);
      break;
    case "drop":
      await close(rest, true);
      break;
    case "save": {
      const own = rest || file;
      if (own && (await editor.flush(own)))
        await editor.act({ op: "save", file: own });
      break;
    }
    case "keep": {
      // It means what this screen shows of the other text, not a later one.
      const disk = file && editor.state(file)?.disk;
      if (file && (await editor.flush(file)))
        await editor.act({
          op: verb,
          file,
          ...(disk !== undefined && { disk }),
        });
      break;
    }
    case "discard": {
      const own = rest || file;
      if (own && (await editor.flush(own)))
        await editor.act({ op: verb, file: own });
      break;
    }
    case "undo":
    case "redo":
      if (buffer && (await editor.flush(buffer.file))) {
        const reply = await editor.act({ op: verb, file: buffer.file });
        await editor.sync(buffer.file);
        if (reply?.at !== undefined) {
          buffer.select(Number(reply.at));
          editor.uncover();
        }
      }
      break;
    case "back":
    case "forward":
      await editor.travel(verb);
      break;
    case "refresh":
      await editor.read({ op: "refresh" });
      editor.refresh();
      break;
    case "find":
    case "compare":
    case "create":
      editor.input = verb;
      return { typing: true };
    case "next":
    case "previous": {
      const { results } = editor;
      const last = results.items.length - 1;
      const by = verb === "next" ? 1 : -1;
      results.at = Math.max(0, Math.min(last, results.at + by));
      break;
    }
    case "fold":
    case "foldall":
    case "unfoldall": {
      if (!buffer) break;
      const line = Number(rest.split(":").at(-1));
      const block = buffer.blocks.get(line);
      if (verb === "foldall") buffer.fold([...buffer.blocks.values()]);
      else if (verb === "unfoldall") buffer.unfold();
      else if (buffer.folds.begins(line)) buffer.unfold(line, line);
      else if (block) buffer.fold([block]);
      if (verb !== "fold") editor.uncover();
      break;
    }
    case "write":
      return { typing: "text" };
    case "choose":
    case "result": {
      const at = verb === "choose" ? editor.results.at : Number(rest);
      const item = editor.results.items[at];
      if (!item?.file) break;
      editor.results.at = at;
      const { how } = editor.results;
      const on = how && { ...how, passing: true };
      if (await editor.open(item.file, item.range, false, on))
        editor.input = "comment";
      return { typing: "text" };
    }
    case "problem": {
      const problem = editor.problems[Number(rest)];
      if (problem) await editor.open(problem.file, problem.range);
      break;
    }
    case "history": {
      const entry = editor.history.find(({ id }) => String(id) === rest);
      const at = { line: entry?.line ?? 1, column: 1 };
      if (entry?.file) await editor.open(entry.file, { start: at, end: at });
      break;
    }
    case "agent": {
      const [, agent] = editor.agents.find(([id]) => id === rest) ?? [];
      const at = { line: agent?.from ?? 1, column: 1 };
      if (agent?.file) await editor.open(agent.file, { start: at, end: at });
      break;
    }
    case "mark":
    case "comment": {
      const list = verb === "mark" ? editor.marks : editor.comments;
      const [, item] = list.find(([id]) => id === rest) ?? [];
      if (item) await editor.open(item.file, item.range as Range);
      break;
    }
    case "unmark":
      await editor.act({ op: "unmark" });
      break;
    case "reply":
      editor.input = "reply";
      editor.thread = rest;
      return { typing: true };
    case "resolve":
    case "reopen":
      await editor.act({
        op: "resolve",
        comment: rest,
        resolved: verb === "resolve",
      });
      break;
    case "uncomment":
      await editor.act({ op: "uncomment", comment: rest });
      break;
    case "proposal": {
      const [id, name] = lead(rest, ":");
      const proposal = editor.entries.get(`proposal/${id}`) as
        | ProposalEntry
        | undefined;
      if (editor.surface) return (await board.act("layout", id)) ?? {};
      const of = name || proposal?.files[0]?.file;
      if (of) await compare(of, { proposal: id });
      break;
    }
    case "accept":
    case "reject": {
      const [id, one] = lead(rest, ":");
      const [index, name] = lead(one, ":");
      for (const { file } of (
        editor.entries.get(`proposal/${id}`) as ProposalEntry | undefined
      )?.files ?? [])
        await editor.flush(file);
      const done = await editor.act({
        op: verb,
        proposal: id,
        ...(name && { file: name, index: Number(index) }),
      });
      if (done && done.state !== "open" && editor.view === "changes") {
        editor.view = "code";
        editor.uncover();
      }
      break;
    }
    case "go":
      if (editor.offer) await editor.goto(editor.offer);
      break;
    case "stay":
      editor.offer = undefined;
      break;
  }
  return {};
}
const here = ({ lines, head }: Buffer): Range => {
  const at = lines.point(head);
  return { start: at, end: at };
};
async function close(file: string, anyway = false): Promise<void> {
  const reply = await editor.act({
    op: "close",
    file,
    ...(anyway && { anyway }),
  });
  if (reply && editor.file === file) await editor.land(reply);
}

/** What became of a line. What was refused stays in it. */
const refused = { submitted: false };
const sent = { submitted: true };
/** The keyboard goes to the text that the line has opened. */
const there = { submitted: true, typing: "text" };
async function submit(payload: ObjectValue): Promise<ObjectValue> {
  const line = field();
  const text = String(payload.text ?? "").trim();
  if (
    !line ||
    payload.instance !== area.address ||
    payload.key !== line.key ||
    payload.action !== line.submit ||
    !text
  )
    return refused;
  editor.notice = undefined;
  if (line.submit === "find") {
    if (!editor.find(text)) return refused;
    // Keys that come right behind the line are for the text too. A slow
    // answer does not hold up the next picture.
    const slow = new Promise<boolean>((done) => {
      setTimeout(() => done(false), 400);
    });
    return (await Promise.race([editor.opened, slow])) ? there : sent;
  }
  if (line.submit === "compare") {
    if (!(await editor.act({ op: "compare", ref: text }))) return refused;
    editor.input = "comment";
    editor.compare();
    return sent;
  }
  if (line.submit === "create") {
    if (!(await editor.act({ op: "create", file: text, text: "" })))
      return refused;
    editor.input = "comment";
    return (await editor.open(text)) ? there : sent;
  }
  if (editor.input === "reply" && editor.thread) {
    const comment = editor.thread;
    if (!(await editor.act({ op: "reply", comment, text }))) return refused;
    editor.input = "comment";
    return sent;
  }
  const { buffer } = editor;
  if (!buffer || !(await editor.flush(buffer.file))) return refused;
  const [from, to] = linesOf(buffer);
  const { lines } = buffer;
  const range =
    buffer.start === buffer.end
      ? lines.range(lines.start(from), lines.end(to))
      : lines.range(buffer.start, buffer.end);
  const { file } = buffer;
  editor.side = "review";
  const told = await editor.act({
    op: "comment",
    file,
    range: range as unknown as ObjectValue,
    text,
  });
  return told ? sent : refused;
}

/** Keys and letters for the text. The answer can hold what was copied. */
async function typed(events: Typed[]): Promise<ObjectValue> {
  let copied: string | undefined;
  for (const event of events) {
    if (event.kind === "focus") {
      editor.typing = event.focused;
      continue;
    }
    const { buffer } = editor;
    if (!buffer || !shown) continue;
    // A section turns into its text as soon as somebody writes in it.
    if (event.kind === "text" && editor.surface && editor.view === "changes") {
      board.write();
      editor.view = "code";
    }
    const reading = editor.view === "changes";
    if (event.kind === "text") {
      if (reading) {
        editor.notice = {
          text: "This is the comparison. Press Code to write.",
        };
        continue;
      }
      type(buffer, event.text, event.paste);
      editor.wrote();
      continue;
    }
    if (reading) {
      const page = Math.max(1, shown.rows.length - 2);
      const by = {
        ArrowUp: -1,
        ArrowDown: 1,
        PageUp: -page,
        PageDown: page,
        Home: -Infinity,
        End: Infinity,
      }[event.key];
      if (by) {
        const list = editor.surface ? `section:${editor.section}` : "diff";
        editor.scroll[list] = Math.min(
          Math.max(0, (editor.scroll[list] ?? 0) + by),
          Number.MAX_SAFE_INTEGER,
        );
        continue;
      }
    }
    const command = shortcut(event);
    if (command === "copy" || command === "cut") {
      const [from, to] = linesOf(buffer);
      const { lines } = buffer;
      const none = buffer.start === buffer.end;
      // Without a selection it is the whole line.
      const start = none ? lines.start(from) : buffer.start;
      const end = none
        ? Math.min(lines.end(to) + 1, buffer.text.length)
        : buffer.end;
      copied = editor.clipboard = buffer.text.slice(start, end);
      if (command === "cut" && !reading) {
        buffer.select(start, end);
        write(buffer, "");
        editor.wrote();
      }
    } else if (command === "paste") {
      if (!reading && editor.clipboard) {
        type(buffer, editor.clipboard, true);
        editor.wrote();
      }
    } else if (command === "problem" || command === "problemback") {
      const by = command === "problem" ? 1 : -1;
      const list = [...buffer.problems].sort((a, b) => a.start - b.start);
      const next =
        by === 1
          ? (list.find((p) => p.start > buffer.head) ?? list[0])
          : (list.filter((p) => p.start < buffer.head).at(-1) ?? list.at(-1));
      if (next) {
        buffer.select(next.start);
        editor.uncover();
      }
    } else if (
      command === "definition" ||
      command === "references" ||
      command === "implementations" ||
      command === "type" ||
      command === "inspect"
    )
      editor.ask(command);
    else if (command === "fold" || command === "unfold") {
      const { line } = buffer.lines.point(buffer.head);
      if (reading) continue;
      if (command === "fold") buffer.foldAt(line);
      else buffer.unfold(line, line);
      editor.uncover();
    } else if (command) await act(command);
    else if (!reading && shown.wrap) {
      const before = buffer.text;
      if (press(buffer, event, shown.wrap)) {
        if (buffer.text !== before) editor.wrote();
        else {
          // The caret stays in the section.
          const within = editor.surface && board.within();
          if (within) {
            const [from, to] = within;
            const kept = (at: number) => Math.max(from, Math.min(to, at));
            const { anchor, head } = buffer;
            if (kept(head) !== head) buffer.select(kept(anchor), kept(head));
          }
          editor.shown = undefined;
          editor.uncover();
        }
      }
    }
  }
  return copied === undefined ? {} : { copy: copied };
}
/** Keys of a client that does not know where they are. */
const names: Record<string, string> = {
  "[": "BracketLeft",
  "{": "BracketLeft",
  "]": "BracketRight",
  "}": "BracketRight",
  "-": "Minus",
  _: "Minus",
  "=": "Equal",
  "+": "Equal",
};
function shortcut(key: Extract<Typed, { kind: "key" }>): string | undefined {
  const { mod, shift, alt } = key;
  if (key.key === "F12")
    return shift
      ? "references"
      : mod
        ? "implementations"
        : alt
          ? "type"
          : "definition";
  if (key.key === "F8") return shift ? "problemback" : "problem";
  // By their place on the keyboard, because not every layout has the brackets
  // there. With Command, a browser takes Shift and the brackets for its tabs.
  if (mod && (shift || (alt && key.meta))) {
    const fold = {
      BracketLeft: "fold",
      BracketRight: "unfold",
      Minus: "foldall",
      Equal: "unfoldall",
    }[names[key.code] ?? key.code];
    if (fold) return fold;
  }
  if (!mod || alt) return;
  return {
    s: "save",
    z: shift ? "redo" : "undo",
    y: "redo",
    c: "copy",
    x: "cut",
    v: "paste",
    i: "inspect",
    ".": "bare",
    "[": "back",
    "]": "forward",
  }[key.key.toLowerCase()];
}

/** The pointer in the text. */
async function select(payload: ObjectValue): Promise<ObjectValue> {
  const { phase, x, y } = payload;
  if (payload.id === "board") {
    board.pull(payload);
    return {};
  }
  const [, id] = lead(String(payload.id), ":");
  if (editor.surface && id && id !== editor.section) {
    // A press in another section goes there first.
    if (phase === "move") return {};
    await board.act("enter", id);
    shown = board.drawn.get(id)?.shown;
    if (editor.section !== id) return {};
  }
  const { buffer } = editor;
  if (!buffer || !shown) return {};
  const at = textAt(shown, editor, { x: Number(x), y: Number(y) });
  const reading = editor.view === "changes";
  if (at === undefined) return {};
  const { lines } = buffer;
  const around = (at: number, clicks: number): [number, number] => {
    if (clicks === 2 && !reading) return wordAt(buffer.text, at);
    if (clicks > 1 || reading) {
      const { line } = lines.point(at);
      const last = lines.end(buffer.folds.last(line));
      return [lines.start(line), Math.min(last + 1, buffer.text.length)];
    }
    return [at, at];
  };
  if (phase === "move") {
    if (!drag) return {};
    const [from, to] = around(at, drag.clicks);
    if (at < drag.from) buffer.select(drag.to, from);
    else buffer.select(drag.from, Math.max(to, drag.to));
    // Dragging past an edge goes on there.
    if (!reading && !editor.surface) {
      const { folds, top } = buffer;
      if (Number(y) < 0) buffer.top = Math.max(1, folds.previous(top));
      else if (Number(y) > shown.rows.length * shown.row)
        buffer.top = folds.next(top);
    }
    return {};
  }
  const single = phase === "down";
  if (!single && drag) {
    drag = undefined;
    return {};
  }
  editor.shown = undefined;
  if (editor.input === "find") editor.input = "comment";
  const clicks = Number(payload.clicks ?? 1);
  // In a comparison the second press goes to the line in the text.
  if (reading && clicks > 1) {
    buffer.select(at);
    board.write();
    editor.view = "code";
    editor.uncover();
    return { typing: "text" };
  }
  const [from, to] = around(at, clicks);
  if (payload.extend)
    buffer.select(buffer.anchor, at < buffer.anchor ? from : to);
  else buffer.select(from, to);
  if (single) drag = { from, to, clicks };
  if (payload.jump && !reading && clicks === 1) {
    editor.ask("definition");
    return {};
  }
  // A phone would show its keyboard over the text, so there it takes two taps.
  return form === "phone" && clicks < 2 ? {} : { typing: "text" };
}

export default defineActor<ObjectValue>({
  description: {
    actorType: "code-editor-window",
    description: "The code editor of the project on a spatial IPP canvas",
    messages: {
      "app.layout": message(["incoming"], "Size the local canvas"),
      "app.press": message(["incoming"], "Choose a file, a place or an answer"),
      "app.overlay": message(["incoming"], "A control of the input line"),
      "app.input": message(["incoming"], "Send a comment or a search"),
      "app.scroll": message(["incoming"], "Scroll the text or a list"),
      "app.select": message(["incoming"], "Place the caret or select text"),
      "app.type": message(["incoming"], "Write in the text"),
      "app.touch": message(["incoming"], "Light up what is under the pointer"),
      "app.event": message(["incoming"], "News of the shared session"),
      "app.received": message(["outgoing"], "The news arrived"),
      "app.refresh": message(["incoming"], "Draw again"),
      "app.drawn": message(["outgoing"], "The controls that are shown now"),
    },
  },
  // What this one screen shows. The session has everything that is shared.
  initialState: {
    file: null,
    view: "code",
    page: "code",
    bare: false,
    typing: false,
  } as ObjectValue,
  async start(ctx) {
    editor = new Editor(ctx, () => !!pane);
    board = new Board(editor);
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    area = await openArea(ctx, host, String(ctx.options.manager), {
      x: 8,
      z: 3,
      allowFallback: true,
      width: 24,
      depth: 3,
      elevation: 1.25,
      title: "Code",
    });
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    if (type === "app.touch") {
      pane?.touch(payload);
      if (editor.surface && board.touch(payload.action)) editor.repaint();
      await ctx.reply(request, "app.drawn", {});
      return;
    }
    if (type === "app.event") {
      const controller = String(ctx.options.services).replace(
        /\/services$/,
        "/controller",
      );
      if (request.from.address !== controller)
        throw new Error("Invalid event source");
      await editor.event(payload.data as ObjectValue);
      await ctx.reply(request, "app.received", {});
      if (drawing) behind = true;
      else editor.repaint();
      return;
    }
    let more: ObjectValue = {};
    drawing = true;
    try {
      if (type === "app.layout") {
        const width = Number(payload.width),
          height = Number(payload.height);
        Object.assign(screen, { width, height });
        form =
          width < 680 || height > 1.3 * width
            ? "phone"
            : width < 1200
              ? "single"
              : "wide";
        if (!pane) {
          pane = await ippGrid.createWindow(
            host,
            area.world,
            contract,
            String(payload.font),
            ctx.options.reducedMotion === true,
            String(payload.icons),
            { gap },
          );
          // Its answer comes as a message, which an actor cannot take before it
          // has started.
          await editor.start();
        }
      } else if (type === "app.press" || type === "app.overlay") {
        if (payload.instance !== area.address)
          throw new Error("Not this window");
        more = await act(String(payload.action));
      } else if (type === "app.input") more = await submit(payload);
      else if (type === "app.type")
        more = await typed(payload.events as Typed[]);
      else if (type === "app.select") more = await select(payload);
      else if (type === "app.scroll") scroll(payload);
      else if (type !== "app.refresh") throw new Error("Unknown editor input");
      await ctx.reply(request, "app.drawn", await draw(ctx, more));
    } finally {
      drawing = false;
      if (behind) editor.repaint();
    }
  },
  async stop(ctx) {
    await editor?.stop();
    try {
      await area?.close(ctx, async () => pane?.close());
    } finally {
      await host.close();
    }
  },
});

function scroll({ id, position, delta }: ObjectValue): void {
  const by = Number(delta ?? 0);
  if (editor.surface && board.scroll({ id, position, delta })) return;
  if (id === "text") {
    const { buffer } = editor;
    if (!buffer) return;
    // Whole lines that show, but a slow wheel adds up.
    const { folds } = buffer;
    const at = Number(position ?? folds.index(buffer.top) + buffer.slide) + by;
    const top = Math.max(0, Math.min(folds.shown - 1, Math.round(at)));
    buffer.top = folds.line(top);
    buffer.slide = Math.max(-0.5, Math.min(0.5, at - top));
    return;
  }
  const name = String(id);
  editor.scroll[name] = Number(position ?? editor.scroll[name] ?? 0) + by;
}
