import ts from "typescript";
import { serve } from "./syntax-service.mjs";

serve((text, file, options) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let count = 0;
  if (options.selections !== undefined) {
    if (!Array.isArray(options.selections) || options.selections.length > 200)
      throw new Error("Expected at most 200 symbol selections");
    const selections = options.selections;
    const matches = selections.map(() => null);
    let pending = selections.length;
    function visit(node, depth) {
      if (!pending) return;
      if (++count > 100000 || depth > 256)
        throw new Error("Syntax inspection limit exceeded");
      if (
        node.name &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      ) {
        const start = node.getStart(source),
          end = node.end;
        const line = source.getLineAndCharacterOfPosition(start).line;
        for (let i = 0; i < selections.length; i++)
          if (
            !matches[i] &&
            selections[i].name === node.name.text &&
            selections[i].line === line
          ) {
            matches[i] = {
              range: {
                start: source.getLineAndCharacterOfPosition(start),
                end: source.getLineAndCharacterOfPosition(end),
              },
              selectionRange: {
                start: source.getLineAndCharacterOfPosition(
                  node.name.getStart(source),
                ),
                end: source.getLineAndCharacterOfPosition(node.name.end),
              },
            };
            pending--;
          }
      }
      ts.forEachChild(node, (child) => visit(child, depth + 1));
    }
    visit(source, 0);
    return { matches };
  }
  function read(node, depth) {
    if (++count > 100000 || depth > 256)
      throw new Error("Syntax inspection limit exceeded");
    const children = [];
    ts.forEachChild(node, (child) => {
      children.push(read(child, depth + 1));
    });
    return {
      kind: ts.SyntaxKind[node.kind],
      category: ts.isFunctionLike(node)
        ? "function"
        : ts.isVariableStatement(node) ||
            ts.isClassDeclaration(node) ||
            ts.isInterfaceDeclaration(node) ||
            ts.isTypeAliasDeclaration(node) ||
            ts.isEnumDeclaration(node) ||
            ts.isModuleDeclaration(node) ||
            ts.isImportDeclaration(node) ||
            ts.isImportEqualsDeclaration(node) ||
            ts.isExportDeclaration(node) ||
            ts.isExportAssignment(node)
          ? "declaration"
          : ts.isBlock(node)
            ? "body"
            : ts.isExpressionNode(node)
              ? "expression"
              : null,
      start: node.getStart(source, true),
      end: node.end,
      children,
    };
  }
  return { ...read(source, 0), valid: source.parseDiagnostics.length === 0 };
});
