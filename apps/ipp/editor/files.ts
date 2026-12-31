import type { ChangeEntry, SectionEntry } from "@aos/code-editor";
import type { Board } from "./board";
import { fileIcon, folderIcon, symbolIcon } from "./icons";
import { type Later, Lines, type Listed } from "./lines";
import type { Declared, Editor, Item } from "./model";
import type { SideRow } from "./side";

const letters: Record<ChangeEntry["status"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "U",
};
/** Files whose functions the language service can list. */
const coded = /\.[cm]?[jt]sx?$/;

/** Which files are listed, and what can be done with the list. */
export function filesHead(editor: Editor, columns: number): SideRow[] {
  const lines = new Lines(columns);
  const { project, listing } = editor;
  const changed = editor.changed.length;
  lines.buttons(
    [
      { action: "listing:files", text: "All", on: listing === "files" },
      {
        action: "listing:changed",
        text: changed ? `Changed ${changed}` : "Changed",
        on: listing === "changed",
      },
    ].map((one) => ({ ...one, keeps: true })),
    {
      tools: [
        {
          ...{ action: "refresh", icon: "refresh", keeps: true },
          text: "Look at the disk again",
        },
        { action: "create", icon: "write", text: "New file" },
      ],
    },
  );
  if (listing === "changed" && project?.git && project.base)
    lines.say(`since ${project.base.ref}`, {
      tone: "quiet",
      note: project.branch ? `on ${project.branch}` : undefined,
      tools: [
        {
          ...{ action: "compare", text: "Compare" },
          tip: "Compare with another commit, branch or tag",
        },
      ],
    });
  return lines.rows;
}

/**
 * The files of the project, or only what changed, with the sections that are
 * open below their file. So the tree is also the list of what stands in the
 * World, and says where in it the user is.
 */
export function filesList(
  editor: Editor,
  board: Board,
  columns: number,
): Listed[] {
  const rows: Listed[] = [];
  const lines = new Lines(columns);
  const { project } = editor;
  const open = new Map<string, [string, SectionEntry][]>();
  if (editor.surface)
    for (const one of board.sections) {
      const { file } = one[1];
      open.set(file, [...(open.get(file) ?? []), one]);
    }

  const section = (
    [id, entry]: [string, SectionEntry],
    depth: number,
  ): SideRow => ({
    about: {
      ...{ id: `section:${id}`, label: entry.name },
      kind: "open section",
      state: {
        selected: id === editor.section,
        status: entry.seen ? "read" : "not read",
        detail: `${entry.file}:${entry.from}–${entry.to}`,
      },
    },
    // What it is in stands above it already.
    ...{ text: entry.name.split(".").at(-1), depth },
    icon: symbolIcon(entry.kind),
    ...{ action: `enter:${id}`, end: `${entry.from}` },
    on: id === editor.section,
    tone: entry.lost ? "quiet" : "normal",
    tip: `Go to ${entry.name}, line ${entry.from}`,
  });
  /** What a file has: all its symbols, or only those that are open. */
  const inside = (file: string, depth: number) => {
    const sections = (open.get(file) ?? [])
      .filter(([, { kind }]) => kind !== "file")
      .sort(([, a], [, b]) => a.from - b.from);
    const unfolded = editor.outlined.has(file);
    const symbols = unfolded ? editor.outlines.get(file) : undefined;
    const why = editor.unlisted.get(file);
    if (unfolded && !symbols)
      rows.push({
        ...{ text: why ?? "Looking…", tip: why, depth },
        tone: why ? "error" : "quiet",
      });
    const caret = editor.surface ? undefined : editor.symbolAt(file);
    const own = (symbol: Declared) => {
      const { start, end } = symbol.range;
      const at = sections.findIndex(
        ([, { from, to, name }]) =>
          name.split(".").at(-1) === symbol.name &&
          from <= symbol.selection.start.line &&
          symbol.selection.start.line <= to &&
          to <= end.line + 1 &&
          from <= start.line + 1,
      );
      return at < 0 ? undefined : sections.splice(at, 1)[0];
    };
    const listed: { line: number; row: SideRow }[] = [];
    for (const symbol of symbols ?? []) {
      const { line, column } = symbol.selection.start;
      const known = own(symbol);
      const level = depth + symbol.depth;
      const here = symbol === caret;
      listed.push({
        line,
        row: known
          ? section(known, level)
          : {
              about: {
                id: `symbol:${file}:${line}:${column}`,
                kind: symbol.kind,
                state: { selected: here, detail: `${file}:${line}` },
              },
              ...{ text: symbol.name, icon: symbolIcon(symbol.kind) },
              ...{ depth: level, tone: "quiet", end: `${line}`, on: here },
              action: `symbol:${line}:${column}:${file}`,
            },
      });
    }
    // Lines that no symbol has, and symbols that have another name by now.
    for (const one of sections)
      listed.push({ line: one[1].from, row: section(one, depth) });
    listed.sort((a, b) => a.line - b.line);
    for (const { row } of listed) rows.push(row);
  };
  const file = (
    path: string,
    depth: number,
    more: () => Partial<SideRow>,
  ): void => {
    const whole = open.get(path)?.find(([, { kind }]) => kind === "file")?.[0];
    const row: Omit<Later, "make"> = {
      depth,
      on: editor.surface
        ? whole !== undefined && whole === editor.section
        : editor.displayed === path &&
          (path !== editor.file || !editor.outlined.has(path)),
      ...(coded.test(path) && {
        open: editor.outlined.has(path),
        toggle: `outline:${path}`,
      }),
    };
    rows.push({ ...row, make: () => ({ ...named(path), ...row, ...more() }) });
    if (editor.outlined.has(path) || open.has(path)) inside(path, depth + 1);
  };
  const named = (path: string): SideRow => {
    const entry = editor.state(path);
    const errors = entry?.problems.errors ?? 0;
    const name = path.slice(path.lastIndexOf("/") + 1);
    return {
      about: {
        ...{ id: `file:${path}`, label: name, kind: "file" },
        state: {
          selected: (editor.surface ? editor.file : editor.displayed) === path,
          status: editor.change(path)?.status,
          detail: [
            path,
            entry?.unsaved && "unsaved",
            errors && `${errors} ${errors === 1 ? "error" : "errors"}`,
          ]
            .filter(Boolean)
            .join(", "),
        },
      },
      ...{ text: entry?.unsaved ? `${name} •` : name, icon: fileIcon(name) },
      action: `file:${path}`,
      tone: errors ? "error" : "normal",
    };
  };

  if (editor.listing === "changed") {
    for (const [path, { status, added, removed }] of editor.changed)
      file(path, 0, () => ({
        action: `changes:${path}`,
        tip: `Changes in ${path}`,
        note: path.slice(0, Math.max(0, path.lastIndexOf("/"))),
        end: `+${added} −${removed} ${letters[status]}`,
      }));
    if (!editor.changed.length)
      lines.words(
        project?.git === false
          ? "This folder has no git history."
          : editor.loaded
            ? "Nothing changed."
            : "Loading…",
        { tone: "quiet" },
      );
    return rows.length ? rows : lines.rows;
  }
  const walk = (folder: string, depth: number) => {
    for (const item of editor.folders.get(folder) ?? []) {
      const { name, kind, status, changed }: Item = item;
      const path = folder ? `${folder}/${name}` : name;
      if (kind === "file") {
        file(path, depth, () => ({ end: status && letters[status] }));
        continue;
      }
      const unfolded = editor.unfolded.has(path);
      const row = { depth, open: unfolded, toggle: `folder:${path}` };
      const detail = [unfolded && "open", changed && `${changed} changed`]
        .filter(Boolean)
        .join(", ");
      rows.push({
        ...row,
        make: () => ({
          about: {
            ...{ id: `folder:${path}`, kind: "folder" },
            state: { detail: detail || undefined },
          },
          ...{ ...row, text: name, icon: folderIcon(unfolded) },
          ...{ action: row.toggle, keeps: true },
          end: changed ? String(changed) : undefined,
        }),
      });
      if (unfolded) walk(path, depth + 1);
    }
  };
  walk("", 0);
  if (rows.length) return rows;
  lines.say(editor.loaded ? "No files" : "Loading…", { tone: "quiet" });
  return lines.rows;
}
