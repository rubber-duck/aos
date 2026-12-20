import { call, subscribe } from "/bridge.mjs";
import { releasePanel } from "/releases.mjs";
import {
  article,
  button,
  byId,
  comparison,
  confirmAction,
  icon,
  message,
  node,
  sourceView,
  toast,
} from "/view.mjs";

const workspace = byId("workspace");
const search = byId("search");
const files = byId("files");
const content = byId("content");
const outline = byId("outline");
const actions = byId("actions");
const draft = byId("draft");
const results = byId("results");
const validation = byId("validation");
const compact = matchMedia("(max-width: 760px)");
const narrow = matchMedia("(max-width: 1100px)");

function show(view) {
  byId("toast").hidden = true;
  workspace.hidden = view !== "workspace";
  byId("releases").hidden = view !== "releases";
  // A hidden canvas may be sized to zero during the IPP startup check.
  byId("live").inert = view !== "preview";
  byId("live").classList.toggle("background", view !== "preview");
  for (const tab of document.querySelectorAll("nav button")) {
    if (tab.id === `show-${view}`) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
}

for (const view of ["workspace", "preview", "releases"])
  byId(`show-${view}`).onclick = () => show(view);

function panels(left, right) {
  workspace.classList.toggle("files-open", left);
  workspace.classList.toggle("outline-open", right);
  byId("toggle-files").ariaExpanded = String(left);
  byId("toggle-outline").ariaExpanded = String(right);
}
function defaultPanels() {
  panels(!compact.matches, !narrow.matches);
}
compact.onchange = narrow.onchange = defaultPanels;
byId("toggle-files").onclick = () =>
  panels(
    !workspace.classList.contains("files-open"),
    !narrow.matches && workspace.classList.contains("outline-open"),
  );
byId("toggle-outline").onclick = () =>
  panels(
    !compact.matches && workspace.classList.contains("files-open"),
    !workspace.classList.contains("outline-open"),
  );
byId("scrim").onclick = defaultPanels;
defaultPanels();

let current;
let editing;
let applying = false;
let project;
let permissions;
let scope;
let position;
let request;
let listRequest;
let timer;
const visited = new Map();
const past = [];
const future = [];
const architecture = "docs/architecture.md";

function dirty() {
  return editing && draft.value !== editing.source.replaceAll("\r\n", "\n");
}
window.addEventListener("beforeunload", (event) => {
  if (dirty()) {
    event.preventDefault();
    event.returnValue = true;
  }
});
function leave(action) {
  if (applying) return;
  if (dirty())
    confirmAction(
      "Discard your changes?",
      "This symbol has edits that have not been applied.",
      "Discard",
      action,
    );
  else action();
}
function markFile() {
  for (const entry of files.querySelectorAll("button[data-path]")) {
    if (entry.dataset.path === current?.path)
      entry.setAttribute("aria-current", "page");
    else entry.removeAttribute("aria-current");
  }
}
function fileButton(path) {
  const entry = button("", () => navigate({ project, path }));
  entry.dataset.path = path;
  entry.title = path;
  const type = path.endsWith(".rs")
    ? "rust"
    : /\.[cm]?tsx?$/.test(path)
      ? "typescript"
      : path.endsWith(".md")
        ? "docs"
        : "javascript";
  entry.append(
    icon(type === "docs" ? "page" : "code", type),
    node("span", path.split("/").pop()),
  );
  return entry;
}

async function list(offset = 0, chooseFirst = false) {
  clearTimeout(timer);
  const query = search.value.trim();
  const token = { chooseFirst };
  listRequest = token;
  byId("pages").hidden = true;
  files.replaceChildren(message("Finding files…", "loading"));
  try {
    const { files: paths, total } = await call("list", {
      project,
      scope,
      query,
      offset,
    });
    if (token !== listRequest) return;
    files.replaceChildren();
    let folder;
    for (const path of paths) {
      const parent =
        path.split("/").slice(0, -1).join("/") || project.toUpperCase();
      if (folder !== parent) {
        const h = node("h3");
        h.append(icon("folder"), parent);
        files.append(h);
        folder = parent;
      }
      files.append(fileButton(path));
    }
    files.scrollTop = 0;
    byId("pages").hidden = total === paths.length;
    byId("prev").disabled = !offset;
    byId("next").disabled = offset + paths.length >= total;
    byId("count").textContent =
      `${offset + 1}–${offset + paths.length} of ${total}`;
    byId("next").onclick = () => list(offset + paths.length);
    byId("prev").onclick = () => list(Math.max(0, offset - 100));
    if (!paths.length)
      files.append(
        message(
          query ? "No matches. Try a shorter search." : "No files available.",
        ),
      );
    markFile();
    if (!query)
      files
        .querySelector("[aria-current]")
        ?.scrollIntoView({ block: "nearest" });
    if (token.chooseFirst) files.querySelector("[data-path]")?.click();
  } catch (error) {
    if (token === listRequest)
      files.replaceChildren(
        message(error.message, "error"),
        button("Retry", () => list(offset)),
      );
  }
}

function browse(nextProject, nextScope) {
  project = nextProject;
  byId("edit-symbol").hidden = !permissions.edit.includes(project);
  scope = nextScope;
  workspace.classList.toggle("ipp", project === "ipp");
  byId("project-aos").ariaPressed = String(project === "aos");
  byId("project-ipp").ariaPressed = String(project === "ipp");
  byId("source-files").ariaPressed = String(scope === "code");
  byId("doc-files").ariaPressed = String(scope === "docs");
  search.placeholder =
    scope === "docs" ? "Search docs…" : "Find a source file…";
  search.value = "";
}

function switchScope(nextProject, nextScope) {
  if (nextProject === project && nextScope === scope) return;
  const last = visited.get(nextProject + nextScope);
  navigate(
    last || {
      project: nextProject,
      path: nextScope === "docs" ? architecture : null,
    },
    true,
  );
}
byId("project-aos").onclick = () => switchScope("aos", scope);
byId("project-ipp").onclick = () => switchScope("ipp", scope);
byId("source-files").onclick = () => switchScope(project, "code");
byId("doc-files").onclick = () => switchScope(project, "docs");
search.oninput = () => {
  clearTimeout(timer);
  listRequest = undefined;
  timer = setTimeout(() => list(), 180);
};
search.onkeydown = (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  if (!listRequest) list(0, true);
  else if (files.querySelector(".loading")) listRequest.chooseFirst = true;
  else files.querySelector("[data-path]")?.click();
};
function findFile() {
  panels(true, !narrow.matches && workspace.classList.contains("outline-open"));
  search.focus();
  search.select();
}
document.addEventListener("keydown", (event) => {
  if (
    !project ||
    workspace.hidden ||
    document.querySelector("dialog[open]") ||
    event.target.matches("input,textarea")
  )
    return;
  if (event.key === "/" && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    findFile();
  }
  if (event.key === "Escape" && narrow.matches) defaultPanels();
});

function navigate(destination, keepPanel = false) {
  const open = () => {
    if (current) past.push(current);
    future.length = 0;
    load(destination, keepPanel);
  };
  leave(open);
}
function traverse(from, to) {
  leave(() => {
    to.push(current);
    load(from.pop());
  });
}
byId("back").onclick = () => traverse(past, future);
byId("forward").onclick = () => traverse(future, past);
byId("refresh").onclick = () => leave(() => load(current));

function closeResults() {
  request = undefined;
  results.hidden = true;
}
byId("close-results").onclick = closeResults;

function select(point, scroll = true) {
  if (
    position &&
    (position.line !== point.line || position.column !== point.column)
  )
    closeResults();
  position = { line: point.line, column: point.column };
  current.point = position;
  byId("position").textContent = `Ln ${position.line}, Col ${position.column}`;
  content.querySelector(".selected")?.classList.remove("selected");
  const line = content.querySelector(`[data-line="${point.line}"]`);
  if (line) {
    line.classList.add("selected");
    if (scroll) line.scrollIntoView({ block: "center" });
  }
  outline.querySelector("[aria-current]")?.removeAttribute("aria-current");
  outline
    .querySelector(`[data-line="${point.line}"]`)
    ?.setAttribute("aria-current", "true");
}

async function symbols(file) {
  try {
    const { symbols } = await call("outline", {
      project: file.project,
      path: file.path,
      revision: file.revision,
    });
    if (current !== file) return;
    outline.replaceChildren();
    for (const symbol of symbols) {
      const entry = button("", () => {
        if (editing) leave(() => load({ ...file, point: symbol }));
        else select(symbol);
        if (narrow.matches) defaultPanels();
      });
      entry.title = `${symbol.kind} ${symbol.name} · Line ${symbol.line}${symbol.editable ? " · Editable" : ""}`;
      entry.dataset.name = symbol.name;
      entry.dataset.line = symbol.line;
      entry.classList.toggle("editable", symbol.editable);
      entry.append(node("small", symbol.kind), node("span", symbol.name));
      outline.append(entry);
    }
    if (!symbols.length) outline.append(message("No symbols in this file."));
    if (!position && symbols.length)
      select(symbols.find((item) => item.editable) || symbols[0], false);
    else if (position) select(position, false);
  } catch (error) {
    if (current === file)
      outline.replaceChildren(message(error.message, "error"));
  }
}

function notes(file, source) {
  const { body, headings } = article(source, {
    path: file.path,
    open: (path, hash) => navigate({ project: file.project, path, hash }),
  });
  content.replaceChildren(body);
  outline.replaceChildren();
  const links = [];
  for (const section of headings) {
    if (section.depth === 1 || section.depth > 3) continue;
    const entry = button(section.name, () => {
      file.hash = section.slug;
      section.heading.scrollIntoView();
      if (narrow.matches) defaultPanels();
    });
    entry.classList.toggle("depth", section.depth > 2);
    entry.title = section.name;
    links.push({ entry, heading: section.heading });
    outline.append(entry);
  }
  if (!links.length) outline.append(message("No sections in this document."));
  const target = headings.find((item) => item.slug === file.hash);
  target?.heading.scrollIntoView();
  content.onscroll = () => {
    const top = content.getBoundingClientRect().top + 60;
    const visible = links.findLast(
      ({ heading }) => heading.getBoundingClientRect().top <= top,
    );
    for (const link of links) {
      if (link === visible) link.entry.setAttribute("aria-current", "true");
      else link.entry.removeAttribute("aria-current");
    }
  };
  content.onscroll();
}

async function load(destination, keepPanel = false) {
  const file = { ...destination };
  current = file;
  const nextScope = file.path?.endsWith(".md") ? "docs" : "code";
  if (file.project !== project || scope !== nextScope) {
    browse(file.project, nextScope);
    list();
  }
  if (!keepPanel && narrow.matches) defaultPanels();
  markFile();
  closeResults();
  showEditor(false);
  position = undefined;
  content.onscroll = null;
  actions.hidden = true;
  byId("back").disabled = !past.length;
  byId("forward").disabled = !future.length;
  byId("refresh").disabled = !file.path;
  const crumbs = byId("crumbs");
  byId("outline-title").textContent =
    nextScope === "docs" ? "On this page" : "Symbols";
  if (!file.path) {
    crumbs.textContent = `${project.toUpperCase()} / Source`;
    crumbs.title = "";
    outline.replaceChildren(message("Select a file to browse its symbols."));
    const empty = node("div", "", "center");
    empty.append(
      icon("code"),
      node("h2", "Open a source file"),
      node(
        "p",
        `Browse ${project.toUpperCase()} code, inspect symbols and preview changes to individual declarations.`,
      ),
      button("Find a file", findFile),
    );
    content.replaceChildren(empty);
    return;
  }
  visited.set(project + scope, file);
  const pieces = file.path.split("/");
  const name = pieces.pop();
  crumbs.title = `${file.project.toUpperCase()}/${file.path}`;
  crumbs.replaceChildren(
    node("span", file.project.toUpperCase()),
    icon("next"),
  );
  if (pieces.length)
    crumbs.append(node("span", pieces.join(" / ")), icon("next"));
  crumbs.append(node("strong", name));
  content.replaceChildren(message(`Opening ${name}…`, "loading"));
  outline.replaceChildren(message("Reading outline…", "loading"));
  content.scrollTo(0, 0);
  outline.scrollTop = 0;
  try {
    const data = await call("read", { project: file.project, path: file.path });
    if (current !== file) return;
    file.revision = data.revision;
    if (data.language === "markdown") notes(file, data.source);
    else {
      actions.hidden = false;
      content.replaceChildren(sourceView(data.source, select));
      byId("position").textContent = "Select a symbol";
      const line = file.hash?.match(/^L(\d+)/)?.[1];
      if (file.point || line)
        select(file.point || { line: Number(line), column: 1 });
      symbols(file);
    }
  } catch (error) {
    if (current !== file) return;
    content.replaceChildren(
      message(error.message, "error"),
      button("Try again", () => load(file)),
    );
    outline.replaceChildren();
  }
}

async function lookup(operation) {
  const file = current;
  if (!position && operation !== "diagnostics") {
    toast("Choose a symbol in the outline or click its name in the source.");
    return;
  }
  const token = {};
  request = token;
  const matches = byId("matches");
  const title = byId("result-title");
  const label =
    operation === "inspect"
      ? "Edit symbol"
      : operation[0].toUpperCase() + operation.slice(1);
  title.textContent = label;
  results.hidden = false;
  matches.replaceChildren(
    message("Checking with the language service…", "loading"),
  );
  try {
    const params = {
      project: file.project,
      path: file.path,
      revision: file.revision,
    };
    if (operation !== "diagnostics") Object.assign(params, position);
    const response = await call(operation, params);
    if (request !== token) return;
    if (operation === "inspect") {
      if (response.revision !== file.revision)
        throw new Error(
          "The file changed. Reload it to select the current declaration.",
        );
      if (!response.editable)
        throw new Error(
          "This declaration is read-only. Choose an editable symbol in the outline.",
        );
      closeResults();
      editing = response;
      draft.value = response.source;
      byId("symbol-name").textContent = response.name;
      byId("symbol-name").title = `${response.kind} ${response.name}`;
      showEditor(true);
      revise();
      return;
    }
    const items = response.locations || response.diagnostics;
    title.textContent = `${label} · ${items.length}`;
    matches.replaceChildren();
    for (const result of items) {
      const path = result.path || file.path;
      const entry = button("", () =>
        navigate({ project: file.project, path, point: result }),
      );
      entry.append(node("code", `${path}:${result.line}:${result.column}`));
      if (result.message)
        entry.append(
          node(
            "span",
            diagnosticText(result),
            result.severity === "error" ? "error" : "",
          ),
        );
      matches.append(entry);
    }
    if (!items.length)
      matches.append(message(`No ${label.toLowerCase()} found.`));
  } catch (error) {
    if (request === token)
      matches.replaceChildren(message(error.message, "error"));
  }
}

function diagnosticText(item) {
  return `${item.severity} · ${item.message}`;
}
for (const op of ["definition", "references", "diagnostics"])
  byId(op).onclick = () => lookup(op);
byId("edit-symbol").onclick = () => lookup("inspect");

function showEditor(open) {
  if (!open) editing = undefined;
  byId("editor").hidden = !open;
  actions.hidden = open;
  content.hidden = open;
}
function review(active) {
  draft.hidden = active;
  byId("changes").hidden = !active;
  byId("preview-change").hidden = active;
  byId("revise").hidden = !active;
  byId("apply-change").hidden = !active;
}
function revise() {
  review(false);
  editing.edit = undefined;
  validation.replaceChildren(
    message("Edit this declaration, then preview with Ctrl + Enter."),
  );
  byId("preview-change").disabled = false;
  draft.readOnly = false;
  draft.focus();
}
byId("revise").onclick = revise;
byId("discard").onclick = () => leave(() => showEditor(false));
draft.onkeydown = (event) => {
  if (draft.readOnly) return;
  if (event.key === "Tab" && !event.shiftKey) {
    event.preventDefault();
    draft.setRangeText(
      current.path.endsWith(".rs") ? "    " : "  ",
      draft.selectionStart,
      draft.selectionEnd,
      "end",
    );
  } else if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    byId("preview-change").click();
  }
};

byId("preview-change").onclick = async () => {
  if (!dirty()) {
    validation.replaceChildren(
      message("Change the declaration before previewing it."),
    );
    return;
  }
  const selection = editing;
  byId("preview-change").disabled = true;
  draft.readOnly = true;
  validation.replaceChildren(message("Validating changes…", "loading"));
  try {
    const response = await call("preview", {
      project: current.project,
      selection: selection.selection,
      code: draft.value,
    });
    if (editing !== selection) return;
    review(true);
    selection.edit = response.edit;
    byId("changes").replaceChildren(
      comparison(response.before, response.after),
    );
    byId("changes")
      .querySelector(".removed,.added")
      ?.scrollIntoView({ block: "center" });
    byId("apply-change").disabled = !response.edit;
    validation.replaceChildren(
      ...response.diagnostics.map((item) =>
        message(
          `${item.line}:${item.column} · ${diagnosticText(item)}`,
          item.severity === "error" ? "error" : "",
        ),
      ),
    );
    if (!response.diagnostics.length)
      validation.append(
        message(
          response.edit
            ? "Preview ready. Apply to write this declaration."
            : "No applicable edit. Revise this declaration.",
        ),
      );
  } catch (error) {
    if (editing !== selection) return;
    revise();
    validation.replaceChildren(message(error.message, "error"));
  }
};

byId("apply-change").onclick = async () => {
  applying = true;
  for (const control of byId("editor").querySelectorAll("button"))
    control.disabled = true;
  validation.replaceChildren(message("Applying changes…", "loading"));
  try {
    const result = await call("apply", {
      project: current.project,
      edit: editing.edit,
    });
    load({
      project: current.project,
      path: result.path,
      point: { line: editing.line, column: editing.column },
    });
    toast("Saved. Build and activate a release to update the preview.");
  } catch (error) {
    revise();
    validation.replaceChildren(message(error.message, "error"));
  } finally {
    applying = false;
    for (const control of byId("editor").querySelectorAll("button"))
      control.disabled = false;
  }
};

const update = releasePanel(() => show("releases"), dirty);
subscribe((state) => {
  update(state);
  if (!permissions) {
    permissions = state.access;
    for (const name of ["aos", "ipp"])
      byId("project-" + name).disabled = !permissions.read.includes(name);
    byId("show-workspace").disabled = !permissions.read.length;
    if (permissions.read.length) {
      workspace.inert = false;
      load({ project: permissions.read[0], path: architecture });
    } else show("releases");
  }
});
