import ts from "typescript";

const kinds = [
  "",
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enum member",
  "struct",
  "event",
  "operator",
  "type parameter",
];
const position = ({ line, character }) => ({
  line: line + 1,
  column: character + 1,
});
export const publicSymbol = ({ name, kind, line, column, editable }) => ({
  name,
  kind,
  line,
  column,
  editable,
});

function offsets(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++)
    if (text[i] === "\n") starts.push(i + 1);
  return ({ line, character }) => {
    const value = starts[line] + character;
    if (
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > text.length ||
      value >= (starts[line + 1] ?? Infinity)
    )
      throw Error("Invalid server position");
    return value;
  };
}

async function rustSymbols(client, doc, text) {
  const at = offsets(text);
  const items = [];
  function collect(symbol) {
    const start = at(symbol.range.start),
      end = at(symbol.range.end);
    const kind = kinds[symbol.kind] ?? "symbol";
    items.push({
      name: symbol.name,
      kind,
      ...position(symbol.selectionRange.start),
      start,
      end,
      editable:
        [
          "method",
          "function",
          "struct",
          "enum",
          "constant",
          "interface",
        ].includes(kind) && end - start <= 65536,
    });
    symbol.children?.forEach(collect);
  }
  const symbols = await client.request("textDocument/documentSymbol", {
    textDocument: { uri: doc.uri },
  });
  symbols?.forEach(collect);
  return items;
}

// TS language-server's navigation tree can span only the identifier or
// initializer of a variable. Select complete declarations with its own parser.
function scriptSymbols(doc, text) {
  const source = ts.createSourceFile(
    doc.file,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const items = [];
  function visit(node) {
    let kind,
      name = node.name;
    if (ts.isFunctionDeclaration(node)) kind = "function";
    else if (ts.isMethodDeclaration(node)) kind = "method";
    else if (ts.isClassDeclaration(node)) kind = "class";
    else if (ts.isInterfaceDeclaration(node)) kind = "interface";
    else if (ts.isTypeAliasDeclaration(node)) kind = "type";
    else if (ts.isEnumDeclaration(node)) kind = "enum";
    else if (ts.isPropertyDeclaration(node)) kind = "property";
    else if (
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.length === 1
    ) {
      name = node.declarationList.declarations[0].name;
      kind =
        node.declarationList.flags & ts.NodeFlags.Const
          ? "constant"
          : "variable";
    }
    if (kind && name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) {
      const start = node.getStart(source),
        end = node.end;
      items.push({
        name: name.text,
        kind,
        ...position(
          source.getLineAndCharacterOfPosition(name.getStart(source)),
        ),
        start,
        end,
        editable: end - start <= 65536 && !source.isDeclarationFile,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return items;
}

export function symbols(client, doc, text = doc.text) {
  return doc.file.endsWith(".rs")
    ? rustSymbols(client, doc, text)
    : scriptSymbols(doc, text);
}

export async function inspect(client, doc, point) {
  const at = offsets(doc.text)(point);
  const list = await symbols(client, doc);
  const selected = list
    .filter((s) => s.start <= at && at < s.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
  if (!selected)
    throw Error(
      "Choose a declaration in the outline or place the cursor inside one",
    );
  return selected;
}

export async function navigate({ client, docs }, files, doc, positionAt, op) {
  const result = await client.request(`textDocument/${op}`, {
    textDocument: { uri: doc.uri },
    position: positionAt,
    ...(op === "references" ? { context: { includeDeclaration: true } } : {}),
  });
  const locations = [];
  for (const entry of [result].flat()) {
    if (!entry) continue;
    const path = docs.path(entry.targetUri ?? entry.uri);
    if (!files.language(path)) continue;
    try {
      files.read(path);
    } catch {
      continue;
    }
    locations.push({
      path,
      ...position((entry.targetSelectionRange ?? entry.range).start),
    });
    if (locations.length === 256) break;
  }
  return { locations };
}

export async function diagnostics(client, doc, text = doc.text) {
  let items;
  if (doc.file.endsWith(".rs")) {
    const result = await client.request("textDocument/diagnostic", {
      textDocument: { uri: doc.uri },
    });
    if (result?.kind !== "full" || !Array.isArray(result.items))
      throw Error("Incomplete Rust diagnostics");
    items = result.items;
  } else items = await client.diagnostics(doc);
  const at = offsets(text);
  return items.map(({ range, severity, message }) => ({
    ...position(range.start),
    severity: ["", "error", "warning", "info", "hint"][severity] ?? "error",
    message,
    start: at(range.start),
    end: at(range.end),
  }));
}

export const publicDiagnostic = ({ line, column, severity, message }) => ({
  line,
  column,
  severity,
  message,
});

export async function validate(
  client,
  doc,
  { start, end, kind, line, column },
  code,
) {
  const before = await diagnostics(client, doc);
  const text = doc.text.slice(0, start) + code + doc.text.slice(end);
  const change = (value) =>
    client.notify("textDocument/didChange", {
      textDocument: { uri: doc.uri, version: ++doc.version },
      contentChanges: [{ text: value }],
    });
  try {
    await change(text);
    const replacements = await symbols(client, doc, text);
    const exact = replacements.some(
      (s) =>
        s.kind === kind &&
        s.start === start + code.length - code.trimStart().length &&
        s.end === start + code.trimEnd().length,
    );
    const after = await diagnostics(client, doc, text);
    // Match old errors only outside the edited node, translated by its new size.
    const delta = code.length - (end - start);
    const key = (d, shift = 0) =>
      JSON.stringify([d.message, d.start + shift, d.end + shift]);
    const old = new Set(
      before
        .filter(
          (d) => d.severity === "error" && (d.end <= start || d.start >= end),
        )
        .map((d) => key(d, d.start >= end ? delta : 0)),
    );
    const introduced = after
      .filter((d) => d.severity === "error" && !old.has(key(d)))
      .map(publicDiagnostic);
    if (!exact)
      introduced.unshift({
        line,
        column,
        severity: "error",
        message: `Expected a single ${kind} declaration`,
      });
    return { text, diagnostics: introduced.slice(0, 100) };
  } finally {
    const original = doc.hash;
    // Force full synchronization next time if restoring the overlay fails.
    doc.hash = "";
    await change(doc.text);
    doc.hash = original;
  }
}
