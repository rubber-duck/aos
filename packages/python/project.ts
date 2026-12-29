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
import { PythonEditing } from "./editing";
import { pythonDescription } from "./protocol";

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
let editing: PythonEditing;
let serial = 0;
const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let closed = false;
let serverFailure: string | undefined;
const handles = new Map<string, Handle>();
const pages = new Map<string, Page>();
const actions = new Map<
  string,
  { value: ObjectValue; sources: Sources; file: string }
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
  let used = 0,
    budget = 6000;
  while (used < remaining.length && selected.length < limit) {
    const { pendingLocation, pendingHash, ...item } = remaining[used];
    if (pendingLocation)
      Object.assign(
        item,
        await location(object(pendingLocation), pendingHash as string | null),
      );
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
async function perform(
  operation: string,
  args: ObjectValue,
  ctx: Context,
): Promise<ObjectValue> {
  if (closed) throw new Error("Language server session is closed");
  if (typeof args.code === "string" && args.code.includes("\r"))
    throw new Error("Replacement source requires LF line endings");
  if (serverFailure)
    throw new Error(`Language server failed: ${serverFailure}`);
  if (operation !== "lsp.request" && operation !== "lsp.notify")
    await docs.refresh();
  if (args.cursor) return paginate(operation, args);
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
    const found = array(
      await client.request("workspace/symbol", { query: args.query ?? "" }),
    );
    const filtered = found.filter((s) => !args.kind || s.kind === args.kind);
    if (filtered.length > 2000)
      throw new Error("More than 2000 symbols; narrow the query");
    const outlines = new Map<string, ObjectValue[]>();
    const items: ObjectValue[] = [];
    for (const s of filtered) {
      if (!object(s.location).range) continue;
      const loc = object(s.location),
        file = docs.path(String(loc.uri));
      let precise = loc;
      if (file) {
        const doc = await docs.sync(file);
        if (!outlines.has(file)) {
          const flat: ObjectValue[] = [];
          const visit = (symbols: ObjectValue[]) => {
            for (const symbol of symbols) {
              flat.push(symbol);
              visit(array(symbol.children));
            }
          };
          visit(
            array(
              await client.request("textDocument/documentSymbol", {
                textDocument: { uri: doc.uri },
              }),
            ),
          );
          outlines.set(file, flat);
        }
        const start = range(loc.range).start;
        const definition = outlines.get(file)?.find((item) => {
          if (item.name !== s.name || !item.selectionRange || !item.range)
            return false;
          const r = range(item.range);
          return (
            (start.line > r.start.line ||
              (start.line === r.start.line &&
                start.character >= r.start.character)) &&
            (start.line < r.end.line ||
              (start.line === r.end.line && start.character <= r.end.character))
          );
        });
        if (definition)
          precise = {
            ...loc,
            range: definition.range,
            selectionRange: definition.selectionRange,
          };
      }
      items.push({
        ...(await location({
          ...precise,
          name: s.name,
          kind: s.kind,
        })),
        container: s.containerName ?? null,
      });
    }
    return paginate(operation, args, items);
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
    const prepared = array(
      await client.request("textDocument/prepareCallHierarchy", params),
    );
    const items: ObjectValue[] = [];
    for (const item of prepared) {
      const outgoing = args.direction === "outgoing";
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
        await docs.load(loan, word ? [word] : []);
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
    return Loan.during(docs, async (loan) => {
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
export default defineActor({
  description: pythonDescription,
  initialState: {
    phase: "starting",
    language: "python",
    server: "pyright",
    rootUri: "",
    documents: 0,
    completed: 0,
    lastOperation: null,
    lastError: null,
    analysis,
  } as ObjectValue,
  async start(ctx) {
    if (!ctx.options.filesystem)
      throw new Error(
        "Python semantic actor needs a filesystem binding matching its process root",
      );
    client = await LspClient.open(ctx);
    docs = new Documents(ctx, client);
    editing = new PythonEditing(client, docs);
    client.rpc.receive = async (frame) => {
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
      if (!closed) {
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
    await ctx.emit("code.requested", `Python ${operation} requested`, {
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
    await ctx.emit("code.completed", `Python ${operation} completed`, {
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
