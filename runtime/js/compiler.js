// The official TypeScript compiler reads this prepared virtual graph only.
// This source runs unchanged in embedded V8 and a browser compiler worker.
globalThis.aosImports = (files) =>
  Object.fromEntries(
    Object.entries(files).map(([path, text]) => {
      const references = new Set();
      const source = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.ES2022,
        true,
      );
      const add = (value) => {
        if (value && ts.isStringLiteralLike(value)) references.add(value.text);
      };
      const visit = (node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
          add(node.moduleSpecifier);
        else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference)
        )
          add(node.moduleReference.expression);
        else if (
          ts.isImportTypeNode(node) &&
          ts.isLiteralTypeNode(node.argument)
        )
          add(node.argument.literal);
        else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) &&
              node.expression.text === "require"))
        )
          add(node.arguments[0]);
        ts.forEachChild(node, visit);
      };
      visit(source);
      return [path, [...references]];
    }),
  );
globalThis.aosCompile = (input, libraries) => {
  // Native batches load the libraries once per isolate. The browser worker
  // passes a self-contained virtual file system.
  const files = libraries ? { ...libraries, ...input.files } : input.files;
  const output = {};
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    ignoreDeprecations: "6.0",
    strict: true,
    noEmitOnError: true,
    declaration: true,
    skipLibCheck: true,
    lib: ["lib.es2022.d.ts"],
    types: [],
  };
  const host = {
    getSourceFile: (name, languageVersion) =>
      files[name] === undefined
        ? undefined
        : ts.createSourceFile(name, files[name], languageVersion, true),
    getDefaultLibFileName: () => "/lib/lib.es2022.d.ts",
    writeFile: (name, text) => {
      output[name] = text;
    },
    getCurrentDirectory: () => "/",
    getDirectories: () => [],
    fileExists: (name) => files[name] !== undefined,
    readFile: (name) => files[name],
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    resolveModuleNames: (names, importer) =>
      names.map((name) => {
        const resolvedFileName = input.imports[importer]?.[name];
        return resolvedFileName
          ? {
              resolvedFileName,
              extension: resolvedFileName.endsWith(".d.ts")
                ? ts.Extension.Dts
                : ts.Extension.Ts,
            }
          : undefined;
      }),
  };
  const program = ts.createProgram(input.roots, options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (!diagnostics.length) diagnostics.push(...program.emit().diagnostics);
  return {
    output,
    diagnostics: diagnostics.map((d) => ({
      code: d.code,
      file: d.file?.fileName,
      start: d.start,
      message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    })),
  };
};
