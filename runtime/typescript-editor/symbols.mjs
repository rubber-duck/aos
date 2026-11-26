import { textSlice } from "./changes.mjs";
import {
  SyntaxKind as K,
  isExpression,
  getTokenAtPosition,
} from "typescript/ast";
import { SymbolFlags } from "typescript/sync";

export function declarations(source) {
  const items = [];
  function visit(node, prefix) {
    if (node.kind === K.VariableStatement) {
      for (const d of node.declarationList.declarations) visit(d, prefix);
      return;
    }
    if (!node.name) return;
    const name = prefix + node.name.getText(source);
    items.push({ name, node });
    for (const child of members(node) ?? []) visit(child, `${name}.`);
  }
  for (const stmt of source.statements) visit(stmt, "");
  return items;
}
export function members(node) {
  return (
    node.members ??
    (node.type?.kind === K.TypeLiteral ? node.type.members : undefined)
  );
}
export function signature(node, source) {
  const end =
    node.body?.getStart(source) ??
    node.initializer?.getStart(source) ??
    (members(node)
      ? (node.type ?? node).getText(source).indexOf("{") +
        (node.type ?? node).getStart(source)
      : node.end);
  return textSlice(
    source.text.slice(node.getStart(source), end).trim(),
    0,
    600,
  );
}
export class Ambiguous extends Error {
  constructor(candidates) {
    super("Ambiguous selection");
    this.candidates = candidates;
  }
}
export function select(source, name, describe) {
  const items = declarations(source);
  const matches = items.filter((d) => d.name === name);
  if (matches.length > 1)
    throw new Ambiguous(matches.slice(0, 20).map((d) => describe(d)));
  if (!matches.length) throw new Error(`Unknown declaration: ${name}`);
  return matches[0].node;
}
export function uses(node, text) {
  const found = [];
  function visit(n) {
    if (isExpression(n) && n.getWidth() === text.length && n.getText() === text)
      found.push(n);
    n.forEachChild(visit);
  }
  visit(node);
  return found;
}
export function original(checker, symbol) {
  return symbol?.flags & SymbolFlags.Alias
    ? checker.getAliasedSymbol(symbol)
    : symbol;
}
export function inspect(checker, node) {
  const location = node.name ?? node;
  const type = checker.getTypeAtLocation(location);
  const expr = isExpression(node);
  const expected = expr ? checker.getContextualType(node) : undefined;
  const call =
    node.kind === K.CallExpression
      ? node
      : node.parent?.kind === K.CallExpression &&
          node.parent.expression === node
        ? node.parent
        : undefined;
  const resolved = call && checker.getResolvedSignature(call);
  const render = (t) => textSlice(checker.typeToString(t, location), 0, 1200);
  return {
    type: render(type),
    ...(expected && { expected: render(expected) }),
    ...(resolved && {
      overload: textSlice(checker.signatureToString(resolved), 0, 1200),
    }),
  };
}

export function replaceExpression(api, source, module, code, node) {
  if (!node || !isExpression(node) || typeof code !== "string" || !code.trim())
    throw new Error("Select an expression and supply replacement source");
  const start = node.getStart(source);
  // Verify that the replacement is one complete expression at the original use
  // site. Parentheses preserve its grouping when the surrounding operator binds tighter.
  for (const replacement of [code.trim(), `(${code.trim()})`]) {
    const text = splice(source.text, start, node.end, replacement);
    const lease = api.createSourceFile(module, text);
    try {
      let candidate = getTokenAtPosition(lease.sourceFile, start);
      while (candidate && candidate.getStart() === start) {
        if (
          isExpression(candidate) &&
          candidate.end === start + replacement.length &&
          (replacement === code.trim() ||
            candidate.expression?.getText() === code.trim())
        )
          return text;
        candidate = candidate.parent;
      }
    } finally {
      lease.dispose();
    }
  }
  throw new Error("Expected a single expression at the selected use");
}

// Work in a transient syntax tree so each operation in a compound preview sees
// the preceding operation, including changes to lengths and declarations.
export function editDeclaration(api, source, module, op, node, selectedName) {
  const code = op.code;
  // Replace a whole variable statement only when it owns one declaration.
  if (
    node?.kind === K.VariableDeclaration &&
    node.parent?.parent?.kind === K.VariableStatement
  ) {
    if (node.parent.declarations.length !== 1)
      throw new Error("Select a standalone variable declaration");
    node = node.parent.parent;
  }

  if (op.action === "remove") {
    if (!node) throw new Error("Select the declaration to remove");
    return splice(source.text, node.getStart(source, true), node.end, "");
  }
  if (typeof code !== "string" || !code.trim())
    throw new Error("Replacement source is required");
  if (op.part === "body") {
    if (!node?.body || node.body.kind !== K.Block)
      throw new Error("Select a function with a braced body");
    const probe = api.createSourceFile(module, `function probe() ${code}`);
    try {
      const [fn] = probe.sourceFile.statements;
      if (
        probe.sourceFile.statements.length !== 1 ||
        fn.body?.getText() !== code.trim()
      )
        throw new Error("Expected a single braced function body");
    } finally {
      probe.dispose();
    }
    return splice(source.text, node.body.getStart(source), node.body.end, code);
  }
  const parent = op.action === "add" ? node : node?.parent;
  const container =
    parent?.kind === K.TypeLiteral
      ? parent
      : parent?.type?.kind === K.TypeLiteral
        ? parent.type
        : parent;
  const list = container && members(container);
  if (op.action === "add" && node && !list)
    throw new Error("Target must be an interface, object type or class");
  const wrapped = list
    ? (container.kind === K.ClassDeclaration
        ? "class Probe {"
        : "interface Probe {") +
      code +
      "\n}"
    : code;
  const probe = api.createSourceFile(module, wrapped);
  try {
    const statements = probe.sourceFile.statements;
    const allowed =
      statements.length === 1 &&
      (list
        ? members(statements[0])?.length === 1
        : declarations(probe.sourceFile).length > 0);
    if (!allowed) throw new Error("Expected a single declaration");
    if (op.op === "replace-function") {
      const changed = list ? members(statements[0])[0] : statements[0];
      if (
        !changed.parameters &&
        !(
          changed.declarationList?.declarations.length === 1 &&
          changed.declarationList.declarations[0].initializer?.parameters
        )
      )
        throw new Error("Expected a function declaration or implementation");
    }
    if (
      list &&
      members(statements[0])[0]?.name?.getText() !== selectedName &&
      op.action === "replace" &&
      selectedName
    )
      throw new Error("Replacement must keep the selected member name");
  } finally {
    probe.dispose();
  }
  if (op.action === "add") {
    const at = list
      ? container.getLastToken(source).getStart(source)
      : source.text.length;
    return splice(source.text, at, at, `\n${code}\n`);
  }
  if (op.action !== "replace" || !node)
    throw new Error("Expected add, replace or remove with a target");
  return splice(source.text, node.getStart(source), node.end, code);
}
function splice(text, start, end, code) {
  return text.slice(0, start) + code + text.slice(end);
}

export function ensureImport(source, specifier, op, resolveTarget) {
  if (
    typeof op.name !== "string" ||
    !/^[$A-Z_a-z][$\w]*$/u.test(op.name) ||
    !/^[$A-Z_a-z][$\w]*$/u.test(op.local ?? op.name)
  )
    throw new Error("Expected a named export and identifier binding");
  const occupied = new Set(),
    imports = [];
  for (const stmt of source.statements) {
    if (stmt.kind !== K.ImportDeclaration) continue;
    const c = stmt.importClause;
    if (c?.name) occupied.add(c.name.text);
    if (c?.namedBindings?.name) occupied.add(c.namedBindings.name.text);
    const match = resolveTarget(stmt.moduleSpecifier.text);
    for (const e of c?.namedBindings?.elements ?? []) {
      occupied.add(e.name.text);
      if (
        match &&
        (e.propertyName ?? e.name).text === op.name &&
        (!op.local || e.name.text === op.local) &&
        (op.typeOnly || !(e.isTypeOnly || c.isTypeOnly))
      )
        return { code: source.text, local: e.name.text };
    }
    if (
      match &&
      c?.namedBindings?.kind === K.NamedImports &&
      (!c.isTypeOnly || op.typeOnly)
    )
      imports.push(c);
  }
  for (const { node } of declarations(source))
    if (node.name) occupied.add(node.name.getText());
  let local = op.local ?? op.name;
  if (op.local && occupied.has(local))
    throw new Error("Import binding already in use");
  for (let i = 2; occupied.has(local); i++) local = op.name + i;
  const binding = op.name + (local === op.name ? "" : ` as ${local}`);
  const clause = imports[0];
  if (clause) {
    const list = clause.namedBindings.elements,
      last = list.at(-1);
    const at = last?.end ?? clause.namedBindings.getStart(source) + 1;
    return {
      code: splice(
        source.text,
        at,
        at,
        (last ? ", " : "") +
          (op.typeOnly && !clause.isTypeOnly ? "type " : "") +
          binding,
      ),
      local,
    };
  }
  // Keep shebangs, directive prologues and triple-slash references effective.
  const first = source.statements.find(
    (s) =>
      !(
        s.kind === K.ExpressionStatement &&
        s.expression.kind === K.StringLiteral
      ),
  );
  const at = first?.getStart(source, true) ?? source.text.length;
  const statement =
    "import " +
    (op.typeOnly ? "type " : "") +
    "{ " +
    binding +
    " } from " +
    JSON.stringify(specifier) +
    ";\n";
  return {
    code: splice(
      source.text,
      at,
      at,
      (at && source.text[at - 1] !== "\n" ? "\n" : "") + statement,
    ),
    local,
  };
}
