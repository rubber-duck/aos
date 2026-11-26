import { SymbolFlags } from "typescript/sync";
import { difference, excerpt, newDiagnostics, textSlice } from "./changes.mjs";
import { SyntaxKind as K, getTokenAtPosition } from "typescript/ast";
import { PackageGraph, member } from "./graph.mjs";
import {
  Ambiguous,
  declarations,
  editDeclaration,
  replaceExpression,
  ensureImport,
  inspect,
  original,
  select,
  signature,
  uses,
} from "./symbols.mjs";

const aliasPattern = /^\$[A-Za-z_][A-Za-z0-9_]{0,47}$/;

function page(items, args) {
  const start = args.offset ?? 0,
    end = start + (args.limit ?? 20);
  return {
    items: items.slice(start, end),
    ...(items.length > end && { nextOffset: end }),
  };
}
function enclosing(node) {
  for (let n = node; n?.kind !== K.SourceFile && n; n = n.parent)
    if (n.name && (n.body || n.members || n.kind === K.VariableDeclaration))
      return n;
}
function qualified(node) {
  const names = [];
  for (let n = node; n && n.kind !== K.SourceFile; n = n.parent)
    if (n.name) names.unshift(n.name.getText());
  return names.join(".");
}
function checkSize(modules) {
  let total = 0;
  for (const code of modules.values()) {
    if (typeof code !== "string" || code.length > 1048576)
      throw new Error("Module source exceeds limit");
    total += code.length;
  }
  if (modules.size > 128 || total > 8 * 1024 * 1024)
    throw new Error("Draft exceeds editor capacity");
}
export class ModuleEditor {
  constructor(api, build, modules, libraries) {
    this.graph = new PackageGraph(build, libraries);
    this.modules = new Map(
      Object.entries(modules).map(([name, code]) => [member(name), code]),
    );
    checkSize(this.modules);
    this.api = api;
    this.current = this.graph.compile(api, this.modules);
    this.revision = 1;
    this.serial = 0;
    this.sessions = new Map();
  }
  compileChanges(next, changed) {
    if (next.size !== this.modules.size)
      return this.graph.compile(this.api, next);
    return this.current.update(
      changed.map(([name, code]) => [this.graph.root + name, code]),
    );
  }
  close() {
    this.current.close();
    this.cachedPreview?.view.close();
    this.api.close();
    this.sessions.clear();
  }
  call(caller, method, args = {}) {
    try {
      if (method === "project.open") {
        if (
          args.project &&
          args.project !== "." &&
          args.project !== this.graph.package
        )
          throw new Error("Unknown draft project");
        if (!this.sessions.has(caller)) {
          if (this.sessions.size >= 128)
            throw new Error("Session capacity reached");
          this.sessions.set(caller, { aliases: new Map(), handles: new Map() });
        }
        return { status: "ok", version: 2, project: this.graph.package };
      }
      const session = this.sessions.get(caller);
      if (!session) throw new Error("Open an editor session first");
      if (method === "project.close") {
        if (
          this.cachedPreview &&
          this.cachedPreview.ticket === this.sessions.get(caller)?.preview
        ) {
          this.cachedPreview.view.close();
          this.cachedPreview = undefined;
        }
        this.sessions.delete(caller);
        return { status: "ok", closed: true };
      }
      const result = this.perform(session, method, args);
      return { status: "ok", revision: this.revision, ...result };
    } catch (e) {
      if (e instanceof Ambiguous)
        return { status: "ambiguous", candidates: e.candidates };
      return {
        status: e.message.startsWith("stale:") ? "stale" : "rejected",
        error: textSlice(String(e.message), 0, 600),
      };
    }
  }
  name(session, name, as) {
    if (aliasPattern.test(name)) {
      if (!session.aliases.has(name))
        throw new Error(`Unknown module alias: ${name}`);
      name = session.aliases.get(name);
    }
    if (as) {
      if (!aliasPattern.test(as)) throw new Error("Invalid module alias");
      if (!name) throw new Error("Alias requires a module");
      if (session.aliases.has(as) && session.aliases.get(as) !== name)
        throw new Error("Alias already bound");
      if (!session.aliases.has(as) && session.aliases.size >= 128)
        throw new Error("Alias capacity reached");
      session.aliases.set(as, name);
    }
    return name;
  }
  display(session, name) {
    for (const [alias, m] of session.aliases) if (m === name) return alias;
    return name;
  }
  handle(session, module, node) {
    const id = `s${++this.serial}`;
    if (session.handles.size >= 2048)
      session.handles.delete(session.handles.keys().next().value);
    session.handles.set(id, {
      module,
      start: node.getStart(),
      end: node.end,
      kind: node.kind,
      revision: this.revision,
    });
    return id;
  }
  describe(session, module, node, name) {
    return {
      module: this.display(session, module),
      symbol: name,
      signature: signature(node, node.getSourceFile()),
      handle: this.handle(session, module, node),
    };
  }
  location(session, node) {
    const name = this.graph.publicName(node.getSourceFile().fileName);
    if (!name)
      return {
        external: true,
        symbol: node.name?.getText() ?? textSlice(node.getText(), 0, 120),
      };
    return this.describe(
      session,
      name,
      node,
      qualified(node) || textSlice(node.getText(), 0, 120),
    );
  }
  target(session, args, source, module) {
    let node;
    if (args.handle) {
      const h = session.handles.get(args.handle);
      if (!h || h.revision !== this.revision || h.module !== module)
        throw new Error("stale: invalid or expired handle");
      node = getTokenAtPosition(source, h.start);
      while (
        node &&
        (node.kind !== h.kind ||
          node.end !== h.end ||
          node.getStart() !== h.start)
      )
        node = node.parent;
      if (!node) throw new Error("stale: source changed");
    } else
      node = select(source, args.symbol, (d) =>
        this.describe(session, module, d.node, d.name),
      );
    if (args.use) {
      const matching = uses(node, args.use);
      if (matching.length > 1 && !args.occurrence)
        throw new Ambiguous(
          matching.slice(0, 20).map((n) => this.location(session, n)),
        );
      node = matching[(args.occurrence ?? 1) - 1];
      if (!node) throw new Error("Expression not found");
    }
    return node;
  }
  module(session, args, modules) {
    const saved = args.handle && session.handles.get(args.handle);
    if (args.handle && (!saved || saved.revision !== this.revision))
      throw new Error("stale: invalid or expired handle");
    const raw = this.name(session, args.module ?? saved?.module);
    const path = this.graph.sourcePath(raw, modules);
    const name = this.graph.publicName(path);
    this.name(session, name, args.as);
    return { path, name };
  }
  diagnostics(view) {
    const ds = [
      ...view.program.getSyntacticDiagnostics(),
      ...view.program.getSemanticDiagnostics(),
      ...view.program.getProgramDiagnostics(),
      ...view.program.getGlobalDiagnostics(),
    ];
    return [
      ...new Map(
        ds.map((d) => [
          JSON.stringify([d.fileName, d.code, d.text, d.pos, d.end]),
          d,
        ]),
      ).values(),
    ].map((d) => {
      const module = this.graph.publicName(d.fileName);
      const source = module && view.program.getSourceFile(d.fileName);
      const scope = source && enclosing(getTokenAtPosition(source, d.pos));
      // Compiler text can contain private virtual names in quoted type references.
      const text = d.text
        .replaceAll(this.graph.root, "")
        .replace(/(["'])\/@/g, "$1@");
      return {
        module,
        symbol: scope ? qualified(scope) : null,
        start: d.pos,
        end: d.end,
        code: d.code,
        message: text,
      };
    });
  }
  perform(s, method, args) {
    if (method === "list-modules")
      return page(
        [...this.modules.keys()]
          .filter((m) => m.includes(args.query ?? ""))
          .map((m) => this.display(s, m)),
        args,
      );
    if (method === "find-symbol") {
      if (!args.query) throw new Error("Supply a symbol name or substring");
      const query = args.query.toLowerCase();
      const offset = args.offset ?? 0,
        limit = args.limit ?? 20;
      const items = [];
      let matched = 0;
      for (const name of this.modules.keys()) {
        const source = this.current.program.getSourceFile(
          this.graph.root + name,
        );
        for (const item of declarations(source)) {
          if (!item.name.toLowerCase().includes(query)) continue;
          if (matched++ < offset) continue;
          if (items.length === limit)
            return { items, nextOffset: offset + limit };
          items.push(this.describe(s, name, item.node, item.name));
        }
      }
      return { items };
    }
    if (method === "apply-edit") {
      if (
        !s.preview ||
        args.edit !== s.preview.id ||
        s.preview.revision !== this.revision
      )
        throw new Error("stale: preview expired");
      const next = new Map([...this.modules, ...s.preview.changed]);
      const cached = this.cachedPreview;
      const view =
        cached?.ticket === s.preview
          ? cached.view
          : this.compileChanges(next, s.preview.changed);
      if (cached && view !== cached.view) cached.view.close();
      this.cachedPreview = undefined;
      this.current.close();
      this.current = view;
      this.modules = next;
      this.revision++;
      for (const sess of this.sessions.values()) {
        sess.preview = undefined;
        sess.handles.clear();
      }
      return { applied: true };
    }
    if (
      [
        "preview-edit",
        "create-module",
        "edit-declaration",
        "ensure-import",
        "replace-function",
        "replace-expression",
      ].includes(method)
    )
      return this.preview(
        s,
        method === "preview-edit" ? args.edits : [{ ...args, op: method }],
      );
    if (method === "diagnostics") {
      const module = args.module
        ? this.module(s, args, this.modules).name
        : undefined;
      const diagnostics = this.diagnostics(this.current).filter(
        (d) => !module || d.module === module,
      );
      return {
        ...page(
          diagnostics.map(({ module, symbol, code, message }) => ({
            module: this.display(s, module),
            symbol,
            code,
            message,
          })),
          args,
        ),
        scope: module ? "module" : "draft",
      };
    }
    const { path, name } = this.module(s, args, this.modules);
    const { program, checker } = this.current,
      source = program.getSourceFile(path);
    if (!source) throw new Error("Module not loaded");
    if (method === "read-module") {
      const start = args.offset ?? 0;
      const end = start + Math.min(args.length ?? 3000, 6000);
      const text = textSlice(source.text, start, end);
      const nextOffset =
        end +
        (source.text.charCodeAt(end) >= 0xdc00 &&
        source.text.charCodeAt(end) <= 0xdfff
          ? 1
          : 0);
      return {
        module: this.display(s, name),
        source: text,
        ...(nextOffset < source.text.length && { nextOffset }),
      };
    }
    if (method === "outline") {
      let items;
      if (args.view === "exports") {
        const mod = checker.getSymbolOfSourceFile(path);
        const exports = mod ? checker.getExportsOfModule(mod) : [];
        const slice = page(exports, args);
        items = slice.items.map((e) => {
          const target = original(checker, e).declarations[0]?.resolve();
          return target
            ? {
                ...this.location(s, target),
                type: inspect(checker, target).type,
                export: e.name,
              }
            : { export: e.name };
        });
        return { ...slice, items };
      }
      const slice = page(declarations(source), args);
      return {
        ...slice,
        items: slice.items.map((d) => this.describe(s, name, d.node, d.name)),
      };
    }
    if (method === "emit-module") {
      if (!this.modules.has(name)) throw new Error("Select a draft module");
      this.current.emit ??= program.emitToString();
      const emitted = this.current.emit;
      if (emitted.emitSkipped)
        return {
          status: "rejected",
          error: "Emission failed; request draft diagnostics",
        };
      const output = emitted.outputFiles,
        stem = path.slice(0, -3);
      return {
        module: this.display(s, name),
        javascript: output.get(`${stem}.js`)?.text,
        declaration: output.get(`${stem}.d.ts`)?.text,
      };
    }
    const node = this.target(s, args, source, name);
    if (method === "inspect-symbol")
      return {
        ...this.location(s, node),
        ...inspect(checker, node),
        ...(args.includeSource && {
          source: textSlice(node.getText(), 0, 6000),
          truncated: node.getWidth() > 6000,
        }),
      };
    const sym = original(
      checker,
      checker.getSymbolAtLocation(node.name ?? node.expression ?? node),
    );
    if (method === "find-definition")
      return {
        items: (sym?.declarations ?? [])
          .slice(0, 20)
          .map((h) => this.location(s, h.resolve())),
      };
    if (method === "find-references" || method === "find-calls") {
      const found = [];
      if (method === "find-calls" && args.direction === "outgoing") {
        const visit = (n) => {
          if (n.kind === K.CallExpression) {
            const d = checker.getResolvedSignature(n)?.declaration;
            const decl =
              d?.resolve?.() ??
              original(
                checker,
                checker.getSymbolAtLocation(n.expression.name ?? n.expression),
              )?.valueDeclaration?.resolve();
            if (decl) found.push(decl);
          }
          n.forEachChild(visit);
        };
        visit(node);
      } else {
        const ls = this.current.project.languageService;
        if (method === "find-calls") {
          for (const usage of ls.getSignatureUsage(node)) {
            const call = usage.call?.resolve();
            if (call) found.push(enclosing(call) ?? call);
          }
        } else {
          const token = node.name ?? node;
          for (const group of ls.getReferencedSymbolsForNode(
            token,
            token.getStart(),
          )) {
            for (const h of group.references) found.push(h.resolve());
          }
        }
      }
      const slice = page(found, args);
      return { ...slice, items: slice.items.map((n) => this.location(s, n)) };
    }
    throw new Error("Unknown editor operation");
  }
  preview(s, edits) {
    if (!Array.isArray(edits) || !edits.length || edits.length > 32)
      throw new Error("Expected 1 to 32 edits");
    const next = new Map(this.modules),
      bindings = [];
    const changes = new Map(),
      requestedImports = [];
    const update = (name, code) => {
      const previous = next.get(name);
      if (previous === code) return;
      if (!changes.has(name)) changes.set(name, []);
      changes.get(name).push(difference(previous ?? "", code));
      next.set(name, code);
    };
    for (const op of edits) {
      if (op.op === "create-module") {
        const m = member(this.name(s, op.module));
        if (next.has(m)) throw new Error("Module already exists");
        if (typeof op.code !== "string")
          throw new Error("Module source is required");
        update(m, op.code);
        this.name(s, m, op.as);
        continue;
      }
      const { path, name } = this.module(s, op, next);
      if (!path.startsWith(this.graph.root) || !next.has(name))
        throw new Error("Published dependency is read-only");
      if (op.op === "replace-module") {
        if (typeof op.code !== "string")
          throw new Error("Module source is required");
        update(name, op.code);
        continue;
      }
      const parse = (fn) => {
        const lease = this.api.createSourceFile(path, next.get(name));
        try {
          return fn(lease.sourceFile);
        } finally {
          lease.dispose();
        }
      };
      if (op.op !== "ensure-import") {
        const updated = parse((source) => {
          if (op.handle && next.get(name) !== this.modules.get(name))
            throw new Error("stale: earlier edit changed the handle target");
          let node =
            op.symbol || op.handle
              ? this.target(s, op, source, name)
              : undefined;
          if (op.op === "replace-expression") {
            return replaceExpression(this.api, source, path, op.code, node);
          }
          if (!["edit-declaration", "replace-function"].includes(op.op))
            throw new Error("Unknown edit operation");
          if (op.op === "replace-function" && node?.initializer?.parameters) {
            if (op.part === "body") node = node.initializer;
          } else if (op.op === "replace-function" && !node?.parameters)
            throw new Error("Select a function");
          return editDeclaration(
            this.api,
            source,
            path,
            op.op === "replace-function" ? { ...op, action: "replace" } : op,
            node,
            node?.name?.getText(),
          );
        });
        update(name, updated);
      }
      for (const imp of op.op === "ensure-import" ? [op] : (op.imports ?? [])) {
        const from = this.graph.sourcePath(this.name(s, imp.from), next);
        const spec = this.graph.specifier(path, from);
        const result = parse((src) =>
          ensureImport(
            src,
            spec,
            imp,
            (used) =>
              this.graph.resolve(used, path.slice(0, path.lastIndexOf("/"))) ===
              from,
          ),
        );
        update(name, result.code);
        bindings.push({ module: this.display(s, name), local: result.local });
        requestedImports.push({ from, name: imp.name, typeOnly: imp.typeOnly });
      }
    }
    checkSize(next);
    const changed = [...next].filter(([m, v]) => this.modules.get(m) !== v);
    const view = this.compileChanges(next, changed);
    try {
      for (const imp of requestedImports) {
        const module = view.checker.getSymbolOfSourceFile(imp.from);
        const symbol =
          module && view.checker.getMemberInModuleExports(module, imp.name);
        if (!symbol) throw new Error(`Module has no exported ${imp.name}`);
        if (
          !imp.typeOnly &&
          !(original(view.checker, symbol).flags & SymbolFlags.Value)
        )
          throw new Error(
            `${imp.name} is a type-only export; request a type import`,
          );
      }
      const delta = newDiagnostics(
        this.diagnostics(this.current),
        this.diagnostics(view),
        changes,
      );
      const groups = new Map();
      for (const { module, symbol, code, message } of delta.slice(0, 32)) {
        const diagnostic = { symbol, code, message };
        if (!groups.has(module)) groups.set(module, []);
        groups.get(module).push(diagnostic);
      }
      const result = {
        scope: "draft",
        checkedModules: next.size,
        changed: changed.map(([m]) => this.display(s, m)),
        previews: changed.map(([m, code]) => ({
          module: this.display(s, m),
          ...excerpt(this.modules.get(m) ?? "", code),
        })),
        bindings,
        newDiagnostics: delta.length,
        affected: [...groups].map(([m, diagnostics]) => ({
          module: this.display(s, m),
          diagnostics,
        })),
      };
      if (delta.length) return { ...result, status: "rejected" };
      if (!changed.length) return { ...result, unchanged: true };
      s.preview = { id: `e${++this.serial}`, revision: this.revision, changed };
      this.cachedPreview?.view.close();
      this.cachedPreview = { ticket: s.preview, view };
      return { ...result, edit: s.preview.id };
    } finally {
      if (this.cachedPreview?.view !== view) view.close();
    }
  }
}
