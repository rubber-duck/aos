import { defineActor, type Context, type Json, type ObjectValue } from "@aos";
import {
  assertCurrent,
  Loan,
  pendingLocations,
  proposal,
  type Sources,
  wordAt,
} from "@aos/process/edits";
import { LspClient, array, object } from "./client";
import {
  Documents,
  type Document,
  type Position,
  type Range,
  range,
  publicRange,
} from "./documents";
import { TypeScriptEditing } from "./editing";
import { typescriptDescription } from "./protocol";

type Handle = {
  file: string;
  hash: string;
  range: Range;
  selection: Range;
  name?: string;
};
type Page = {
  operation: string;
  items: ObjectValue[];
  revision: number;
  metadata: ObjectValue;
};
let client: LspClient;
let docs: Documents;
let editing: TypeScriptEditing;
let lifecycleContext: Context;
let serial = 0;
const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let closed = false;
let serverFailure: string | undefined;
const handles = new Map<string, Handle>();
const pages = new Map<string, Page>();
const actions = new Map<
  string,
  { value: ObjectValue; sources: Sources; file: string; names: string[] }
>();
const diagnostics = new Map<
  string,
  { items: ObjectValue[]; version: Json; hash: string | null }
>();
const analysis: ObjectValue = {
  health: "ok",
  scope: "request",
  workspaceComplete: false,
};
const boundedPut = <T>(
  map: Map<string, T>,
  key: string,
  value: T,
  max: number,
) => {
  if (map.size >= max) map.delete(map.keys().next().value as string);
  map.set(key, value);
  return key;
};
const supported = (capability: string) => {
  if (!client.capabilities[capability])
    throw new Error(`unsupported: ${capability}`);
};
const incomplete = () => analysis.health !== "ok";
const response = (value: ObjectValue): ObjectValue => ({
  status: incomplete() ? "incomplete" : "ok",
  analysis: { ...analysis },
  ...value,
});
async function location(
  value: ObjectValue,
  hash?: string | null,
): Promise<ObjectValue> {
  const uri = String(value.targetUri ?? value.uri),
    file = docs.path(uri);
  const selection = range(
    value.targetSelectionRange ?? value.selectionRange ?? value.range,
  );
  const extent = range(
    value.targetRange ?? value.range ?? value.targetSelectionRange,
  );
  if (!file) return { uri, range: publicRange(selection), external: true };
  let doc: Document;
  try {
    doc = docs.files.get(file) ?? (await docs.sync(file));
  } catch (error) {
    // One result in a file that cannot be read must not hide the others.
    return { file, range: publicRange(selection), error: String(error) };
  }
  if (hash && doc.hash !== hash)
    throw new Error(`stale: ${file} changed since the query; repeat it`);
  const symbol = boundedPut(
    handles,
    `sym:${session}:${++serial}`,
    {
      file,
      hash: doc.hash,
      range: extent,
      selection,
      name: value.name as string | undefined,
    },
    4096,
  );
  return {
    symbol,
    file,
    range: publicRange(extent),
    selection: publicRange(selection),
    sha256: doc.hash,
    ...(value.name ? { name: value.name } : {}),
    ...(value.kind ? { kind: value.kind } : {}),
  };
}
async function target(
  args: ObjectValue,
): Promise<{ doc: Document; position: Position; selected: Range }> {
  if (typeof args.symbol === "string") {
    const handle = handles.get(args.symbol);
    if (!handle)
      throw new Error("stale: unknown or expired symbol; find it again");
    const doc = await docs.sync(handle.file);
    if (doc.hash !== handle.hash)
      throw new Error("stale: symbol file changed; find it again");
    return { doc, position: handle.selection.start, selected: handle.range };
  }
  if (typeof args.file !== "string")
    throw new Error("Supply symbol or file/line/column");
  const doc = await docs.sync(args.file),
    position = docs.position(doc, Number(args.line), Number(args.column ?? 1));
  return { doc, position, selected: { start: position, end: position } };
}
function targetParams(t: Awaited<ReturnType<typeof target>>): ObjectValue {
  return { textDocument: { uri: t.doc.uri }, position: t.position };
}
async function paginate(
  operation: string,
  args: ObjectValue,
  items?: ObjectValue[],
  metadata: ObjectValue = {},
): Promise<ObjectValue> {
  if (args.cursor) {
    const saved = pages.get(String(args.cursor));
    if (
      !saved ||
      saved.operation !== operation ||
      saved.revision !== docs.revision
    )
      throw new Error("stale: cursor expired or source changed; repeat query");
    items = saved.items;
    metadata = saved.metadata;
    pages.delete(String(args.cursor));
  }
  const remaining = items ?? [],
    limit = Number(args.limit ?? 20);
  const selected: ObjectValue[] = [];
  const selections = new Map<ObjectValue, ObjectValue>();
  let used = 0,
    budget = 6000;
  while (used < remaining.length && selected.length < limit) {
    const { pendingLocation, pendingHash, ...rest } = remaining[used];
    let item = rest;
    if (pendingLocation)
      Object.assign(
        item,
        await location(object(pendingLocation), pendingHash as string | null),
      );
    if (item._location) {
      const value = item._location as ObjectValue;
      const file = docs.path(String(value.uri));
      if (file && !selections.has(value)) {
        const doc = await docs.sync(file);
        const values = remaining
          .slice(0, limit)
          .map((item) => item._location as ObjectValue)
          .filter((item) => item && item.uri === value.uri);
        const resolved = await editing.symbolLocations(doc, values);
        values.forEach((item, i) => {
          selections.set(item, resolved[i]);
        });
      }
      item = await location(selections.get(value) ?? value);
    }
    if (args.includeSource && typeof item.symbol === "string") {
      const h = handles.get(item.symbol),
        doc = h && docs.files.get(h.file);
      if (h && doc && budget > 0) {
        item.source = docs.snippet(doc, h.range, Math.min(2000, budget));
        budget -= String(object(item.source).text).length;
      }
    }
    if (selected.length && JSON.stringify([...selected, item]).length > 16000)
      break;
    selected.push(item);
    used++;
  }
  const nextCursor =
    used < remaining.length
      ? boundedPut(
          pages,
          `page:${session}:${++serial}`,
          {
            operation,
            items: remaining.slice(used),
            revision: docs.revision,
            metadata,
          },
          32,
        )
      : null;
  return response({
    ...metadata,
    status:
      incomplete() || metadata.incomplete
        ? "incomplete"
        : remaining.length
          ? "ok"
          : "empty",
    items: selected,
    nextCursor,
  });
}
/** What the code in some lines calls, from the first one to before `end`. */
async function callsFrom(
  doc: Document,
  first: number,
  end: number,
): Promise<ObjectValue[]> {
  const textDocument = { uri: doc.uri };
  const lines = doc.text.split("\n");
  // Code that is in no function belongs to its file, and so does that of a
  // callback. The server knows the file as a caller, but does not prepare it.
  const top = { line: 0, character: 0 };
  const none = { start: top, end: top };
  const callers: ObjectValue[] = [
    {
      ...{ name: doc.file, kind: 1, uri: doc.uri },
      ...{ range: none, selectionRange: none },
    },
  ];
  const visit = async (symbols: ObjectValue[]) => {
    for (const s of symbols) {
      const own = range(s.range),
        { start, end: named } = range(s.selectionRange);
      if (own.start.line >= end || own.end.line < first) continue;
      const kind = Number(s.kind);
      // A method, a constructor and a function, or what can have one as value.
      const holds =
        [7, 8, 13, 14].includes(kind) &&
        /=>|\bfunction\b/.test(
          lines
            .slice(named.line, own.end.line + 1)
            .join("\n")
            .slice(named.character),
        );
      if (
        holds ||
        ([6, 9, 12].includes(kind) && !/ callback$/.test(String(s.name)))
      )
        callers.push(
          ...array(
            await client.request("textDocument/prepareCallHierarchy", {
              ...{ textDocument, position: start },
            }),
          ),
        );
      await visit(array(s.children));
    }
  };
  await visit(
    array(
      await client.request("textDocument/documentSymbol", { textDocument }),
    ),
  );
  const items: ObjectValue[] = [];
  for (const item of callers)
    for (const call of array(
      await client.request("callHierarchy/outgoingCalls", { item }),
    )) {
      const callRanges = array(call.fromRanges)
        .map(range)
        .filter((at) => at.start.line >= first && at.end.line < end)
        .map(publicRange);
      if (callRanges.length)
        items.push({ ...(await location(object(call.to))), callRanges });
    }
  if ((await docs.hash(doc.file)) !== doc.hash)
    throw new Error("stale: document changed while looking for calls");
  return items;
}
async function perform(
  operation: string,
  args: ObjectValue,
  ctx: Context,
): Promise<ObjectValue> {
  if (closed) throw new Error("Language server session is closed");
  if (typeof args.code === "string" && args.code.includes("\r"))
    throw new Error("Replacement source requires LF line endings");
  if (operation === "restart-project") {
    await editing.close();
    await client.close();
    handles.clear();
    pages.clear();
    actions.clear();
    diagnostics.clear();
    // The server and its receive pump belong to the project, not this request.
    try {
      await initialize(lifecycleContext);
    } catch (error) {
      await client.close().catch(() => {});
      serverFailure = String(error);
      analysis.health = "failed";
      await lifecycleContext.update((s) => {
        s.phase = "failed";
        s.lastError = serverFailure as string;
      });
      throw error;
    }
    return response({ restarted: true, handlesInvalidated: true });
  }
  if (serverFailure)
    throw new Error(`Language server failed: ${serverFailure}`);
  if (operation !== "lsp.request" && operation !== "lsp.notify")
    await docs.refresh();
  if (args.cursor) return paginate(operation, args);
  if (operation === "project-info")
    return response(await docs.projectInfo(String(args.directory ?? "")));
  if (operation === "create-module")
    return response(
      await editing.createModule(String(args.file), String(args.code)),
    );
  if (operation === "insert-declaration")
    return response(
      await editing.insertDeclaration(
        ctx,
        await docs.sync(String(args.file)),
        String(args.code),
        String(args.at ?? "end"),
      ),
    );
  if (operation === "project-files") {
    const found = await docs.sourceFiles(
      String(args.directory ?? ""),
      String(args.pattern ?? "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"),
    );
    return paginate(
      operation,
      args,
      found.files.map((file) => ({ file })),
      {
        incomplete: found.truncated,
        scope: "project-source",
        hint: found.truncated
          ? "Narrow directory or pattern for additional files"
          : null,
      },
    );
  }
  if (operation === "draft") {
    const file = String(args.file);
    if (args.clear === true) {
      await docs.undraft(file);
      return response({ file, draft: false });
    }
    const zero = (value: Json | undefined): Position => ({
      line: Number(object(value).line) - 1,
      character: Number(object(value).column) - 1,
    });
    const edits = array(args.edits).map((edit) => ({
      range: {
        start: zero(object(edit.range).start),
        end: zero(object(edit.range).end),
      },
      text: String(edit.text),
    }));
    return response({
      file,
      draft: true,
      sha256: await docs.draft(file, args.base as string | undefined, edits),
    });
  }
  if (operation === "sync") {
    for (const file of args.files as string[]) await docs.sync(file);
    return response({ documents: docs.files.size });
  }
  if (operation === "lsp.request" || operation === "lsp.notify") {
    const method = String(args.method);
    if (
      ["initialize", "initialized", "shutdown", "exit"].includes(method) ||
      /^textDocument\/did(Open|Change|Close|Save)$/.test(method)
    )
      throw new Error(
        "Actor owns lifecycle/document synchronization; use sync or open mode=raw",
      );
    for (const file of (args.files ?? []) as string[]) await docs.sync(file);
    if (operation === "lsp.notify") {
      await client.notify(method, args.params ?? {});
      return response({ sent: true });
    }
    const result = await client.request(method, args.params ?? {});
    return JSON.stringify(result).length > 16000
      ? response({
          stream: await ctx.publishText(JSON.stringify(result), {
            chunked: true,
          }),
          raw: true,
        })
      : response({ result });
  }
  if (
    operation === "find-symbol" &&
    args.file &&
    String(args.query ?? "").trim()
  ) {
    const doc = await docs.sync(String(args.file));
    const found = await client.workspaceSymbols(doc, String(args.query), true);
    if ((await docs.hash(doc.file)) !== doc.hash)
      throw new Error("stale: document changed during symbol lookup");
    const query = String(args.query).toLowerCase();
    return paginate(
      operation,
      args,
      found
        .filter(
          (item) =>
            String(item.name).toLowerCase().includes(query) &&
            (!args.kind || item.kind === args.kind),
        )
        .map((item) => ({ _location: item })),
      {
        scope: "requested-file",
        incomplete: found.length >= 200,
        hint:
          found.length >= 200
            ? "Server result limit reached; narrow the query"
            : null,
      },
    );
  }
  if (operation === "outline" || (operation === "find-symbol" && args.file)) {
    supported("documentSymbolProvider");
    const doc = await docs.sync(String(args.file));
    const symbols = array(
      await client.request("textDocument/documentSymbol", {
        textDocument: { uri: doc.uri },
      }),
    );
    const items: ObjectValue[] = [];
    const visit = async (symbols: ObjectValue[], parent: string | null) => {
      for (const s of symbols) {
        if (items.length >= 2000)
          throw new Error("Outline exceeds 2000 symbols");
        const item = await location({
          ...s,
          uri: doc.uri,
          ...object(s.location),
        });
        items.push({
          ...item,
          parent,
          detail: String(s.detail ?? "").slice(0, 1000),
        });
        await visit(array(s.children), String(item.symbol));
      }
    };
    await visit(symbols, null);
    if ((await docs.hash(doc.file)) !== doc.hash)
      throw new Error("stale: document changed while outlining");
    if (args.whole === true) return response({ items });
    const query = String(args.query ?? "").toLowerCase();
    const selected =
      operation === "outline"
        ? items
        : items.filter(
            (item) =>
              String(item.name).toLowerCase().includes(query) &&
              (!args.kind || item.kind === args.kind),
          );
    return paginate(operation, args, selected);
  }
  if (operation === "find-symbol") {
    if (!String(args.query ?? "").trim())
      throw new Error(
        "Workspace symbol search needs a non-empty query or an exact file",
      );
    supported("workspaceSymbolProvider");
    const seed = await docs.bootstrap();
    if (!seed)
      return paginate(operation, args, [], { scope: "project-source" });
    const found = await client.workspaceSymbols(seed, String(args.query));
    const selected = found.filter(
      (s) =>
        (!args.kind || s.kind === args.kind) &&
        docs.path(String(s.uri)) !== null,
    );
    return paginate(
      operation,
      args,
      selected.slice(0, 200).map((s) => ({ _location: s })),
      {
        scope: "loaded-project",
        incomplete: found.length >= 200,
        hint:
          found.length >= 200
            ? "Server result limit reached; narrow the query or use an exact file"
            : null,
      },
    );
  }

  if (operation === "diagnostics") {
    const requested = args.file
      ? [await docs.sync(String(args.file))]
      : [...docs.files.values()];
    for (const doc of requested) {
      const items = await client.diagnostics(doc);
      diagnostics.set(doc.uri, { items, version: doc.version, hash: doc.hash });
    }
    const items: ObjectValue[] = [],
      missing: string[] = [];
    const files = args.file
      ? [docs.files.get(String(args.file)) as Document]
      : [...docs.files.values()];
    for (const doc of files) {
      const data = diagnostics.get(doc.uri);
      if (
        !data ||
        data.hash !== doc.hash ||
        data.version == null ||
        data.version !== doc.version
      ) {
        missing.push(doc.file);
        continue;
      }
      for (const d of data.items)
        items.push({
          file: doc.file,
          range: publicRange(range(d.range)),
          severity: d.severity ?? null,
          code: d.code ?? null,
          message: String(d.message).slice(0, 3000),
          source: d.source ?? null,
        });
    }
    const result = await paginate(operation, args, items, {
      coverage: args.file ? "requested-file" : "opened-files-only",
      missing,
      incomplete: missing.length > 0 || !args.file,
    });
    if (missing.length || !args.file) result.status = "incomplete";
    return result;
  }
  if (operation === "code-actions" && args.action) {
    const saved = actions.get(String(args.action));
    if (!saved) throw new Error("stale: unknown action; query again");
    await assertCurrent(docs, saved.sources);
    const finish = async (action: ObjectValue, sources: Sources) => {
      if (action.command)
        return response({
          status: "unsupported",
          reason:
            "Action requires a server command; inspect and invoke explicitly via raw LSP",
          command: action.command,
        });
      if (!action.edit)
        return response({
          status: "unsupported",
          reason: "Action has no edit",
        });
      return response(await proposal(ctx, docs, object(action.edit), sources));
    };
    if (
      saved.value.edit ||
      !object(client.capabilities.codeActionProvider).resolveProvider
    )
      return finish(saved.value, saved.sources);
    return Loan.during(docs, async (loan) => {
      if (saved.names.length)
        await docs.load(loan, await docs.sync(saved.file), saved.names);
      await loan.open(saved.sources.bound.keys());
      const action = await loan.settle(
        async () =>
          object(await client.request("codeAction/resolve", saved.value)),
        (action) => [object(action.edit)],
      );
      return finish(action, loan.only(saved.file, object(action.edit)));
    });
  }
  if (operation === "replace-expression")
    return response(
      await editing.replaceExpression(
        ctx,
        String(args.node),
        String(args.code),
      ),
    );
  if (operation === "apply-edit")
    return response(await editing.apply(ctx, String(args.edit)));
  const t = await target(args),
    params = targetParams(t);
  if (operation === "select-node")
    return response(
      await editing.select(t.doc, t.position, args.kind as string | undefined),
    );
  if (operation === "replace-function")
    return response(
      await editing.replaceFunction(
        ctx,
        t.doc,
        t.position,
        String(args.code),
        String(args.part ?? "item"),
      ),
    );
  if (operation === "inspect-symbol") {
    supported("hoverProvider");
    const hover = object(await client.request("textDocument/hover", params));
    const content = (value: Json | undefined): string =>
      typeof value === "string"
        ? value
        : Array.isArray(value)
          ? value.map(content).join("\n\n")
          : String(object(value).value ?? "");
    const text = content(hover.contents);
    return response({
      file: t.doc.file,
      sha256: t.doc.hash,
      documentation: text.slice(0, 8000),
      status: incomplete() ? "incomplete" : text ? "ok" : "empty",
      truncated: text.length > 8000,
      ...(args.includeSource
        ? { source: docs.snippet(t.doc, t.selected, 4000) }
        : {}),
    });
  }
  const methods: Record<string, [string, string]> = {
    "find-definition": [
      args.type === "type" ? "typeDefinitionProvider" : "definitionProvider",
      args.type === "type"
        ? "textDocument/typeDefinition"
        : "textDocument/definition",
    ],
    "find-references": ["referencesProvider", "textDocument/references"],
    "find-implementations": [
      "implementationProvider",
      "textDocument/implementation",
    ],
  };
  if (methods[operation]) {
    const [cap, method] = methods[operation];
    supported(cap);
    if (operation === "find-references")
      params.context = { includeDeclaration: args.includeDeclaration === true };
    const result = await client.request(method, params);
    const list = Array.isArray(result) ? result : result ? [result] : [];
    return paginate(operation, args, await pendingLocations(docs, list));
  }
  if (operation === "find-calls") {
    supported("callHierarchyProvider");
    if (args.to !== undefined) {
      if (args.direction !== "outgoing" || args.symbol !== undefined)
        throw new Error("Lines only have outgoing calls: file, line and to");
      return response({
        items: await callsFrom(t.doc, t.position.line, Number(args.to)),
      });
    }
    const prepared = array(
      await client.request("textDocument/prepareCallHierarchy", params),
    );
    const outgoing = args.direction === "outgoing";
    const items: ObjectValue[] = [];
    for (const item of prepared) {
      const calls = array(
        await client.request(
          outgoing
            ? "callHierarchy/outgoingCalls"
            : "callHierarchy/incomingCalls",
          { item },
        ),
      );
      const places = await pendingLocations(
        docs,
        calls.map((call) => call[outgoing ? "to" : "from"] ?? null),
      );
      for (const [i, call] of calls.entries())
        items.push({
          ...places[i],
          callRanges: array(call.fromRanges).map((r) => publicRange(range(r))),
        });
    }
    return paginate(operation, args, items);
  }
  if (operation === "rename" || operation === "code-actions") {
    supported(operation === "rename" ? "renameProvider" : "codeActionProvider");
    const line = t.doc.text.split("\n")[t.position.line];
    const word = wordAt(line, t.position.character);
    if (operation === "rename")
      return Loan.during(docs, async (loan) => {
        await docs.load(loan, t.doc, word ? [word] : []);
        await loan.open([t.doc.file]);
        const edit = await loan.settle(
          async () =>
            object(
              await client.request("textDocument/rename", {
                ...params,
                newName: args.newName,
              }),
            ),
          (edit) => [edit],
        );
        return response(await proposal(ctx, docs, edit, loan));
      });
    const currentDiagnostics = await client.diagnostics(t.doc);
    // Without a configuration the server offers only what open files provide,
    // so load what can use or declare the names this action is about.
    const names = new Set(word ? [word] : []);
    if ((await client.project(t.doc)).configured) names.clear();
    else
      for (const { range: at } of currentDiagnostics) {
        const { start, end } = range(at);
        if (
          start.line <= t.selected.end.line &&
          end.line >= t.selected.start.line
        ) {
          const name = wordAt(
            t.doc.text.split("\n")[start.line],
            start.character,
          );
          if (name) names.add(name);
        }
      }
    return Loan.during(docs, async (loan) => {
      if (names.size) await docs.load(loan, t.doc, [...names]);
      await loan.open([t.doc.file]);
      const results = await loan.settle(
        async () =>
          array(
            await client.request("textDocument/codeAction", {
              textDocument: params.textDocument,
              range: t.selected,
              context: { diagnostics: currentDiagnostics },
            }),
          ),
        (results) =>
          results.flatMap((value) =>
            value.edit && !value.command ? [object(value.edit)] : [],
          ),
      );
      await assertCurrent(docs, loan);
      const items = results.map((value) => ({
        action: boundedPut(
          actions,
          `action:${session}:${++serial}`,
          {
            value,
            sources: loan.only(t.doc.file, object(value.edit)),
            file: t.doc.file,
            names: [...names],
          },
          128,
        ),
        title: value.title,
        kind: value.kind ?? null,
        disabled: value.disabled ?? null,
        requiresCommand: !!value.command,
      }));
      return paginate(operation, args, items);
    });
  }
  throw new Error(`unsupported: ${operation}`);
}
async function initialize(ctx: Context): Promise<void> {
  if (!ctx.options.filesystem)
    throw new Error(
      "TypeScript semantic actor needs a filesystem binding matching its process root",
    );
  serverFailure = undefined;
  analysis.health = "ok";
  client = await LspClient.open(ctx);
  const instance = client;
  docs = new Documents(ctx, client);
  editing = new TypeScriptEditing(client, docs);
  client.rpc.receive = async (frame) => {
    if (client !== instance) return;
    const params = object(frame.params);
    if (frame.id !== undefined && frame.method) {
      switch (frame.method) {
        case "workspace/configuration":
          await client.answer(
            frame,
            array(params.items).map((item) =>
              client.configuration(String(item.section ?? "")),
            ),
          );
          break;
        case "workspace/workspaceFolders":
          await client.answer(frame, [
            { uri: client.rootUri, name: "project" },
          ]);
          break;
        case "window/workDoneProgress/create":
        case "client/registerCapability":
        case "client/unregisterCapability":
          for (const registration of array(params.registrations)) {
            if (registration.method === "textDocument/diagnostic")
              client.capabilities.diagnosticProvider =
                registration.registerOptions ?? true;
          }
          await client.answer(frame, null);
          break;
        case "workspace/diagnostic/refresh":
          await client.answer(frame, null);
          break;
        case "workspace/applyEdit":
          await client.answer(frame, {
            applied: false,
            failureReason: "Use explicit filesystem edits",
          });
          break;
        case "window/showMessageRequest":
          await client.answer(frame, null);
          break;
        default:
          await client.answer(frame, null, {
            code: -32601,
            message: "Client method unsupported",
          });
      }
    } else if (frame.method === "textDocument/publishDiagnostics") {
      const file = docs.path(String(params.uri)),
        doc = file ? docs.files.get(file) : undefined;
      diagnostics.set(String(params.uri), {
        items: array(params.diagnostics),
        version: params.version ?? null,
        hash: doc?.hash ?? null,
      });
    }
  };
  client.rpc.failure = (error) => {
    if (!closed && client === instance) {
      serverFailure = String(error);
      analysis.health = "failed";
      void client.rpc.close().catch(() => {});
      void ctx
        .update((s) => {
          s.phase = "failed";
          s.lastError = String(error);
        })
        .catch(() => {});
    }
  };
  void client.rpc.pump();
  const initialized = object(
    await client.request("initialize", {
      processId: null,
      rootUri: client.rootUri,
      workspaceFolders: [{ uri: client.rootUri, name: "project" }],
      initializationOptions: client.initializationOptions(),
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        workspace: {
          configuration: true,
          workspaceFolders: true,
          workspaceEdit: { documentChanges: true },
          symbol: { dynamicRegistration: false },
        },
        window: { workDoneProgress: true },
        textDocument: {
          callHierarchy: { dynamicRegistration: false },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          publishDiagnostics: { versionSupport: true },
          diagnostic: {
            dynamicRegistration: true,
            relatedDocumentSupport: true,
          },
          codeAction: {
            codeActionLiteralSupport: {
              codeActionKind: { valueSet: ["", "quickfix", "refactor"] },
            },
            resolveSupport: { properties: ["edit"] },
          },
        },
      },
    }),
  );
  client.capabilities = object(initialized.capabilities);
  if (
    client.capabilities.positionEncoding &&
    client.capabilities.positionEncoding !== "utf-16"
  )
    throw new Error("Unsupported server position encoding");
  await client.notify("initialized");
  await client.notify("workspace/didChangeConfiguration", {
    settings: client.configuration(""),
  });
  await ctx.update((s) => {
    s.phase = "running";
    s.rootUri = client.rootUri;
    s.documents = 0;
    s.lastError = null;
  });
}
export default defineActor({
  description: typescriptDescription,
  initialState: {
    phase: "starting",
    language: "typescript",
    server: "typescript-language-server",
    rootUri: "",
    documents: 0,
    completed: 0,
    lastOperation: null,
    lastError: null,
    analysis,
  } as ObjectValue,
  async start(ctx) {
    lifecycleContext = ctx;
    await initialize(ctx);
  },
  async receive(request, ctx) {
    if (
      request.from.id !== ctx.options.ownerId ||
      request.from.address !== ctx.options.owner
    )
      throw new Error("Project session belongs to its opener");
    const operation = request.message.type;
    if (operation === "project.close") {
      closed = true;
      await editing.close();
      const result = await client.close();
      await ctx.reply(request, "project.closed", result);
      await ctx.stop();
      return;
    }
    await ctx.emit("code.requested", `TypeScript ${operation} requested`, {
      operation,
    });
    let result: ObjectValue;
    try {
      result = await perform(operation, request.message.payload, ctx);
    } catch (error) {
      const text = String(error).slice(0, 8000);
      result = response({
        status: text.includes("stale:")
          ? "stale"
          : text.includes("unsupported:") || text.includes("-32601")
            ? "unsupported"
            : "error",
        error: text,
      });
    }
    await ctx.update((s) => {
      s.documents = docs.files.size;
      s.completed = Number(s.completed) + 1;
      s.lastOperation = operation;
      s.lastError = result.error ?? null;
    });
    await ctx.emit("code.completed", `TypeScript ${operation} completed`, {
      operation,
      status: result.status,
      items: Array.isArray(result.items) ? result.items.length : null,
    });
    if (JSON.stringify(result).length > 20000)
      result = {
        status: result.status,
        analysis: result.analysis,
        stream: await ctx.publishText(JSON.stringify(result), {
          chunked: true,
        }),
      };
    await ctx.reply(request, "code.result", result);
  },
  async stop() {
    if (client && !closed) {
      closed = true;
      await editing?.close();
      await client.close();
    }
  },
});
