import type { ObjectValue } from "@aos";
import { element, type SemanticNode } from "@aos/semantic-vocabulary";
import type { ChangeEntry } from "@aos/code-editor";
import type { Editor, Item } from "./model";
import { type Ink, Page } from "./page";

const letters: Record<ChangeEntry["status"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "U",
};

/** The project: its folders, or only what changed. */
export function filesPane(
  editor: Editor,
  ink: Ink,
  size: { cells: number; rows: number; large: boolean; alone: boolean },
): Page {
  const page = new Page(ink, size.cells, size.rows, size.large);
  const { width, bar, edge, small } = page;
  const { project } = editor;
  page.header();
  let left = edge;
  if (size.alone) {
    page.icon("page:code", "backIcon", "Back to the text", 0, 0);
    left = bar + 6;
  }
  page.icon("create", "writeIcon", "New file", width - bar, 0);
  page.icon(
    "refresh",
    "refreshIcon",
    "Look at the disk again",
    width - 2 * bar,
    0,
  );
  // The other way to work on code: pieces of it beside each other.
  page.icon(
    "surface",
    "panelsIcon",
    "Show sections beside each other",
    width - 3 * bar,
    0,
  );
  const room = width - 3 * bar - left - 6;
  const name = project?.name ?? "Project";
  const used = page.line(left, 0, name, { height: bar, bold: true, room });
  if (project?.branch)
    page.line(left + used + 8, 0, project.branch, {
      height: bar,
      size: small,
      color: ink.neutral,
      room: room - used - 8,
    });
  filesList(editor, page, bar + 6);
  return page;
}

/** The files below a header, which can be that of another panel. */
export function filesList(editor: Editor, page: Page, y: number): void {
  const { width, row, edge, small, ink } = page;
  const { project } = editor;
  const changed = editor
    .all<ChangeEntry>("change/")
    .sort(([a], [b]) => (a < b ? -1 : 1));
  page.choice(
    "listing",
    "Which files to list",
    [
      {
        action: "listing:files",
        label: "Files",
        on: editor.listing === "files",
      },
      {
        action: "listing:changed",
        label: changed.length ? `Changed ${changed.length}` : "Changed",
        on: editor.listing === "changed",
      },
    ],
    edge,
    y,
    width - 2 * edge,
    row + 2,
  );
  y += row + 10;
  const nodes: SemanticNode[] = [];
  const errorsOf = (file: string) => editor.state(file)?.problems.errors ?? 0;

  if (editor.listing === "changed") {
    if (project?.git && project.base) {
      const label = `since ${project.base.ref}`;
      page.line(edge, y, label, { size: small, color: ink.neutral });
      const wide = page.widthOf("Compare", small) + small * 1.5;
      page.button("compare", "Compare", width - edge - wide, y, {
        tip: "Compare with another commit, branch or tag",
      });
      y += row + 4;
    }
    const rows = changed.map(
      ([file, { status, added, removed }]) =>
        (y: number, scroll: ObjectValue) => {
          const at = { x: 4, y, width: width - 14, height: row };
          const on = editor.file === file;
          if (on) page.box(at.x, y, at.width, row, { finish: "current" });
          const slash = file.lastIndexOf("/") + 1;
          const count = `+${added} −${removed}`;
          const end = width - 14 - edge - page.widthOf(count, small);
          page.line(edge, y, letters[status], {
            size: small,
            color: ink.neutral,
          });
          const x = edge + small * 1.3;
          const used = page.line(x, y, file.slice(slash), {
            room: end - x - 6,
            ...(errorsOf(file) && { color: ink.error }),
          });
          page.line(x + used + 6, y, file.slice(0, slash).replace(/\/$/, ""), {
            size: small,
            color: ink.line,
            room: end - x - used - 12,
          });
          page.line(end, y, count, { size: small, color: ink.neutral });
          page.press(`changes:${file}`, at, {
            tip: `Changes in ${file}`,
            ...scroll,
          });
          nodes.push(
            element("item", `change:${file}`, file, {
              kind: "changed file",
              at,
              state: { selected: on, status, detail: count },
            }),
          );
        },
    );
    if (!rows.length)
      page.line(
        edge,
        y,
        project?.git === false
          ? "This folder has no git history"
          : editor.loaded
            ? "Nothing changed"
            : "Loading…",
        { size: small, color: ink.neutral },
      );
    editor.scroll.changed = page.list(
      "changed",
      y,
      page.height - 6,
      rows,
      editor.scroll.changed ?? 0,
    );
  } else {
    type Line = Item & { path: string; depth: number };
    const lines: Line[] = [];
    const walk = (folder: string, depth: number) => {
      for (const item of editor.folders.get(folder) ?? []) {
        const path = folder ? `${folder}/${item.name}` : item.name;
        lines.push({ ...item, path, depth });
        if (item.kind === "directory" && editor.unfolded.has(path))
          walk(path, depth + 1);
      }
    };
    walk("", 0);
    const fit = Math.max(1, Math.floor((page.height - 6 - y) / row));
    const here = lines.findIndex(({ path }) => path === editor.file);
    let at = editor.scroll.files ?? 0;
    // A file that opens comes into view once, and never again after that.
    if (editor.scroll.reveal && here >= 0) {
      if (here < at || here >= at + fit) at = here - Math.floor(fit / 3);
      editor.scroll.reveal = 0;
    }
    const indent = page.large ? 22 : 11;
    const rows = lines.map(
      ({ name, path, kind, depth, status, changed }) =>
        (y: number, scroll: ObjectValue) => {
          const at = { x: 4, y, width: width - 14, height: row };
          const folder = kind === "directory";
          const open = editor.unfolded.has(path);
          const on = editor.file === path;
          if (on) page.box(at.x, y, at.width, row, { finish: "current" });
          const x = edge + depth * indent;
          if (folder)
            page.box(x, y + (row - small) / 2, small, small, {
              finish: open ? "expandIcon" : "nextIcon",
              color: ink.neutral,
              layer: 3,
            });
          const mark = status
            ? letters[status]
            : folder && changed
              ? String(changed)
              : "";
          const end = width - 14 - edge - page.widthOf(mark, small);
          const errors = errorsOf(path);
          const unsaved = editor.state(path)?.unsaved === true;
          page.line(x + small * 1.4, y, unsaved ? `${name} •` : name, {
            color: errors ? ink.error : folder ? ink.neutral : ink.text,
            room: end - x - small * 1.4 - 4,
          });
          page.line(end, y, mark, { size: small, color: ink.neutral });
          page.press(`${folder ? "folder" : "file"}:${path}`, at, scroll);
          nodes.push(
            element("item", `${folder ? "folder" : "file"}:${path}`, name, {
              kind: folder ? "folder" : "file",
              at,
              state: {
                selected: on,
                ...(status && { status }),
                detail: [
                  folder && (open ? "open" : ""),
                  unsaved && "unsaved",
                  errors && `${errors} ${errors === 1 ? "error" : "errors"}`,
                ]
                  .filter(Boolean)
                  .join(", "),
              },
            }),
          );
        },
    );
    if (!rows.length)
      page.line(edge, y, editor.loaded ? "No files" : "Loading…", {
        size: small,
        color: ink.neutral,
      });
    editor.scroll.files = page.list("files", y, page.height - 6, rows, at);
  }
  page.elements.push(
    element("group", "project", `Project ${project?.name ?? ""}`.trim(), {
      at: { x: 0, y, width, height: page.height - y },
      children: nodes,
    }),
  );
}
