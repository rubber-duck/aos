export const byId = (id) => document.getElementById(id);
export function node(tag, text = "", style = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  if (style) item.className = style;
  return item;
}

export function button(text, action) {
  const control = node("button", text);
  control.onclick = action;
  return control;
}

export function icon(name, style) {
  const ns = "http://www.w3.org/2000/svg";
  const graphic = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  graphic.setAttribute("aria-hidden", "true");
  if (style) graphic.classList.add(style);
  graphic.append(use);
  return graphic;
}

export function message(text, style = "") {
  return node("p", text, `message ${style}`);
}

let timer;
export function toast(text) {
  const item = byId("toast");
  clearTimeout(timer);
  item.textContent = text;
  item.hidden = false;
  timer = setTimeout(() => {
    item.hidden = true;
  }, 5000);
}

export function confirmAction(title, text, label, action) {
  const dialog = byId("confirm-action");
  byId("confirm-title").textContent = title;
  byId("confirm-text").textContent = text;
  byId("confirm-no").onclick = () => dialog.close();
  const yes = byId("confirm-yes");
  yes.textContent = label;
  yes.onclick = () => {
    dialog.close();
    action();
  };
  dialog.showModal();
}

// Render the subset of Markdown used in architecture notes. Repository content
// is untrusted. Never parse markup, fetch embedded resources or follow URLs.
function link(label, target, { path, open }) {
  const fallback = node("span", label);
  fallback.title = target;
  if (/^[a-z][a-z+.-]*:|^\/\//i.test(target)) return fallback;
  try {
    const base = new URL(
      path.split("/").map(encodeURIComponent).join("/"),
      "https://project.invalid/",
    );
    const url = new URL(target, base);
    const file = decodeURIComponent(url.pathname.slice(1));
    if (url.origin !== base.origin || !/\.(md|rs|[mc]?[jt]sx?)$/i.test(file))
      return fallback;
    const hash = decodeURIComponent(url.hash.slice(1));
    const a = node("a", label);
    a.href = `#${encodeURIComponent(file)}`;
    a.onclick = (event) => {
      event.preventDefault();
      open(file, hash);
    };
    return a;
  } catch {
    return fallback;
  }
}

function inline(item, text, doc) {
  const parts =
    /\[([^\]]{1,240})\]\(([^)\s]{1,512})\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let start = 0;
  for (const match of text.matchAll(parts)) {
    const [part, label, target, code, bold, italic] = match;
    item.append(text.slice(start, match.index));
    item.append(
      label
        ? link(label, target, doc)
        : node(code ? "code" : bold ? "strong" : "em", code || bold || italic),
    );
    start = match.index + part.length;
  }
  item.append(text.slice(start));
  return item;
}

export function article(source, doc) {
  const body = node("article");
  const headings = [];
  let block;
  let fence;
  for (const line of source.split(/\r?\n/)) {
    const text = line.trim();
    if (fence) {
      if (text.startsWith(fence)) {
        fence = undefined;
        block = undefined;
      } else block.append(`${line}\n`);
    } else if (!text) {
      block = undefined;
    } else if (/^```|^~~~/.test(text)) {
      fence = text.slice(0, 3);
      block = node("pre");
      body.append(block);
    } else if (/^#{1,6} /.test(text)) {
      block = undefined;
      const depth = text.indexOf(" ");
      const title = text.slice(depth + 1);
      const heading = inline(node(`h${depth}`), title, doc);
      const slug = heading.textContent
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s/g, "-");
      headings.push({ name: heading.textContent, depth, heading, slug });
      if (
        depth === 1 &&
        headings.length === 1 &&
        doc.path === "docs/architecture.md"
      ) {
        const cover = node("div", "", "cover");
        const art = node("img");
        art.src = "/wiring.svg";
        art.alt = "";
        const group = node("div");
        group.append(node("div", "Architecture", "eyebrow"), heading);
        cover.append(art, group);
        body.append(cover);
      } else body.append(heading);
    } else if (text.startsWith("|") && text.endsWith("|")) {
      if (/^\|[| :-]+\|$/.test(text)) continue;
      if (block?.tagName !== "TABLE") {
        block = node("table");
        body.append(block);
      }
      const row = node("tr");
      for (const cell of text.slice(1, -1).split("|"))
        row.append(
          inline(node(block.rows.length ? "td" : "th"), cell.trim(), doc),
        );
      block.append(row);
    } else {
      const prefix = text.match(/^([-*+]|\d+\.)\s+/);
      if (prefix) {
        const tag = prefix[1].endsWith(".") ? "ol" : "ul";
        if (block?.localName !== tag) {
          block = node(tag);
          body.append(block);
        }
        block.append(inline(node("li"), text.slice(prefix[0].length), doc));
      } else {
        block = undefined;
        const quote = text.startsWith("> ");
        body.append(
          inline(
            node(quote ? "blockquote" : "p"),
            quote ? text.slice(2) : text,
            doc,
          ),
        );
      }
    }
  }
  return { body, headings };
}

// Highlight only small files. The language service supplies all actual symbols,
// positions and permitted edits, independent of this visual decoration.
function highlight(line, text) {
  const tokens =
    /\/\/.*|"(?:[^"\\]|\\.)*"|\b(?:as|async|await|break|case|class|const|continue|crate|default|else|enum|export|false|fn|for|from|function|if|impl|import|in|interface|let|loop|match|mod|move|mut|new|null|of|pub|ref|return|self|static|struct|super|switch|trait|true|try|type|typeof|undefined|unsafe|use|var|where|while)\b|\b[A-Z]\w*|\b[\w]+(?=\()/g;
  let start = 0;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    const end = match.index + token.length;
    const color = token.startsWith("//")
      ? "comment"
      : token.startsWith('"')
        ? "string"
        : /^[A-Z]/.test(token)
          ? "type"
          : text[end] === "("
            ? "func"
            : "keyword";
    line.append(text.slice(start, match.index), node("span", token, color));
    start = end;
  }
  line.append(text.slice(start));
}

export function sourceView(source, select) {
  const body = node("pre", "", "code");
  const lines = source.split(/\r?\n/);
  for (const [index, text] of lines.entries()) {
    const line = node("code");
    line.dataset.line = index + 1;
    if (source.length < 150000 && text.length < 1200) highlight(line, text);
    else line.textContent = text;
    body.append(line);
  }
  body.onclick = (event) => {
    const line = event.target.closest("[data-line]");
    if (!line || !window.getSelection().isCollapsed) return;
    const { clientX: x, clientY: y } = event;
    const caret = document.caretPositionFromPoint?.(x, y);
    const range = document.createRange();
    if (caret) range.setStart(caret.offsetNode, caret.offset);
    else {
      const point = document.caretRangeFromPoint?.(x, y);
      if (point) range.setStart(point.startContainer, point.startOffset);
    }
    let column = 1;
    if (line.contains(range.startContainer)) {
      range.collapse(true);
      range.setStart(line, 0);
      column += range.toString().length;
    }
    select({ line: Number(line.dataset.line), column }, false);
  };
  return body;
}

export function comparison(before, after) {
  const result = node("pre", "", "diff");
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  let start = 0;
  let end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (
    end < Math.min(a.length, b.length) - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  for (const text of a.slice(0, start))
    result.append(node("code", `  ${text}`));
  for (const text of a.slice(start, a.length - end))
    result.append(node("code", `− ${text}`, "removed"));
  for (const text of b.slice(start, b.length - end))
    result.append(node("code", `+ ${text}`, "added"));
  for (const text of b.slice(b.length - end))
    result.append(node("code", `  ${text}`));
  return result;
}
