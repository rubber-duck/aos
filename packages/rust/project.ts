import { defineActor, type Context, type Json, type ObjectValue } from "@aos";
import { LspClient, array, object } from "./client";
import {
  Documents,
  type Document,
  type Snapshot,
  type Position,
  type Range,
  range,
  publicRange,
} from "./documents";
import { RustEditing } from "./editing";
import { rustDescription } from "./protocol";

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
let editing: RustEditing;
let serial = 0;
const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let closed = false;
let serverFailure: string | undefined;
const handles = new Map<string, Handle>();
const pages = new Map<string, Page>();
const actions = new Map<string, { value: ObjectValue; snapshot: Snapshot }>();
const diagnostics = new Map<
  string,
  { items: ObjectValue[]; version: Json; hash: string | null }
>();
let analysis: ObjectValue = { health: "unknown", quiescent: false };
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
const incomplete = () =>
  analysis.health !== "ok" || analysis.quiescent !== true;
const pendingAnalysis = () =>
  response({
    status: "incomplete",
    applied: false,
    edit: null,
    items: [],
    reason:
      "Rust analysis is not ready. Retry after healthy, quiescent server status.",
  });
const response = (value: ObjectValue): ObjectValue => ({
  status: incomplete() ? "incomplete" : "ok",
  analysis: { ...analysis },
  ...value,
});
async function location(value: ObjectValue): Promise<ObjectValue> {
  const uri = String(value.targetUri ?? value.uri),
    file = docs.path(uri);
  const selection = range(
    value.targetSelectionRange ?? value.selectionRange ?? value.range,
  );
  const extent = range(
    value.targetRange ?? value.range ?? value.targetSelectionRange,
  );
  if (!file) return { uri, range: publicRange(selection), external: true };
  const doc = docs.files.get(file) ?? (await docs.sync(file));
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
    const { pendingLocation, ...item } = remaining[used];
    if (pendingLocation)
      Object.assign(item, await location(object(pendingLocation)));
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
function editGroups(edit: ObjectValue) {
  const groups: { uri: string; edits: ObjectValue[]; version?: Json }[] = [];
  for (const [uri, edits] of Object.entries(object(edit.changes)))
    groups.push({ uri, edits: array(edits) });
  for (const change of array(edit.documentChanges)) {
    if (change.kind)
      throw new Error(
        "unsupported: edit includes file creation/deletion/rename; use filesystem operations explicitly",
      );
    const doc = object(change.textDocument);
    groups.push({
      uri: String(doc.uri),
      edits: array(change.edits),
      version: doc.version,
    });
  }
  return groups;
}
async function proposal(
  ctx: Context,
  edit: ObjectValue,
  snapshot: Snapshot,
): Promise<ObjectValue> {
  const files: ObjectValue[] = [];
  for (const group of editGroups(edit)) {
    const file = await docs.capture(snapshot, group.uri);
    const doc = snapshot.get(file);
    if (!doc) throw new Error("Missing source precondition");
    if (group.version != null && group.version !== doc.version)
      throw new Error("stale: edit version differs from synchronized document");
    if (group.edits.some((edit) => String(edit.newText ?? "").includes("\r")))
      throw new Error("Server edit requires LF line endings");
    files.push({
      file,
      expectedSha256: doc.hash,
      edits: group.edits.map((e) => ({
        range: publicRange(range(e.range)),
        text: e.newText ?? "",
      })),
    });
  }
  await docs.assertCurrent(snapshot);
  if (incomplete()) return pendingAnalysis();
  const value = {
    format: "aos.text-edits/1",
    coordinates: "one-based-utf16",
    files,
    applied: false,
  };
  return response({
    applied: false,
    files: files.map((f) => ({
      file: f.file,
      expectedSha256: f.expectedSha256,
      edits: (f.edits as Json[]).length,
    })),
    stream: await ctx.publishText(JSON.stringify(value), { chunked: true }),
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
  if (
    incomplete() &&
    !args.action &&
    [
      "rename",
      "code-actions",
      "replace-expression",
      "replace-function",
      "find-references",
    ].includes(operation)
  )
    return pendingAnalysis();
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
    const text = JSON.stringify(result);
    return text.length > 16000
      ? response({
          stream: await ctx.publishText(text, { chunked: true }),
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
    const items: ObjectValue[] = [];
    for (const s of filtered) {
      if (!object(s.location).range) continue;
      items.push({
        pendingLocation: { ...object(s.location), name: s.name, kind: s.kind },
        container: s.containerName ?? null,
      });
    }
    return paginate(operation, args, items);
  }
  if (operation === "diagnostics") {
    if (args.file) {
      const doc = await docs.sync(String(args.file));
      if (client.capabilities.diagnosticProvider) {
        const result = await client.request("textDocument/diagnostic", {
          textDocument: { uri: doc.uri },
        });
        diagnostics.set(doc.uri, {
          items: array(object(result).items),
          version: doc.version,
          hash: doc.hash,
        });
      }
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
    await docs.assertCurrent(saved.snapshot);
    if (incomplete()) return pendingAnalysis();
    let action = saved.value;
    if (
      !action.edit &&
      object(client.capabilities.codeActionProvider).resolveProvider
    )
      action = object(await client.request("codeAction/resolve", action));
    if (action.command)
      return response({
        status: "unsupported",
        reason:
          "Action requires a server command; inspect and invoke explicitly via raw LSP",
        command: action.command,
      });
    if (!action.edit)
      return response({ status: "unsupported", reason: "Action has no edit" });
    return proposal(ctx, object(action.edit), saved.snapshot);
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
    return paginate(
      operation,
      args,
      list.map((pendingLocation) => ({ pendingLocation })),
    );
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
      for (const call of calls)
        items.push({
          pendingLocation: call[outgoing ? "to" : "from"],
          callRanges: array(call.fromRanges).map((r) => publicRange(range(r))),
        });
    }
    return paginate(operation, args, items);
  }
  if (operation === "expand-macro") {
    const expanded = object(
      await client.request("rust-analyzer/expandMacro", params),
    );
    const text = String(expanded.expansion ?? "");
    return response({
      name: expanded.name ?? null,
      status: incomplete() ? "incomplete" : text ? "ok" : "empty",
      expansion: text.slice(0, 8000),
      truncated: text.length > 8000,
      ...(text.length > 8000
        ? { stream: await ctx.publishText(text, { chunked: true }) }
        : {}),
    });
  }
  if (operation === "rename" || operation === "code-actions") {
    supported(operation === "rename" ? "renameProvider" : "codeActionProvider");
    const snapshot: Snapshot = new Map();
    await docs.capture(snapshot, t.doc.uri);
    if (operation === "rename") {
      const rename = async () =>
        object(
          await client.request("textDocument/rename", {
            ...params,
            newName: args.newName,
          }),
        );
      const edit = await rename();
      // For unversioned targets, discover the affected set first and
      // repeat the operation with their source hashes already bound.
      for (const group of editGroups(edit))
        await docs.capture(snapshot, group.uri);
      if ([...snapshot.values()].some((doc) => doc.version === undefined)) {
        const confirmed = await rename();
        // The server can return groups in a different order each time.
        const targets = (value: ObjectValue) =>
          editGroups(value)
            .map((group) => group.uri)
            .sort();
        if (
          JSON.stringify(targets(confirmed)) !== JSON.stringify(targets(edit))
        )
          throw new Error(
            "stale: rename targets changed during preview; retry",
          );
        return proposal(ctx, confirmed, snapshot);
      }
      return proposal(ctx, edit, snapshot);
    }
    const results = array(
      await client.request("textDocument/codeAction", {
        textDocument: params.textDocument,
        range: t.selected,
        context: { diagnostics: diagnostics.get(t.doc.uri)?.items ?? [] },
      }),
    );
    if (incomplete()) return pendingAnalysis();
    const items = [];
    for (const value of results) {
      // Bind eager edits now. Deferred edits are produced at resolve time.
      const sources = new Map(snapshot);
      if (value.edit && !value.command) {
        const edit = object(value.edit);
        if (!array(edit.documentChanges).some((c) => c.kind))
          for (const group of editGroups(edit)) {
            // One unsupported action must not hide the rest of the menu.
            // proposal() checks the full target set on resolution.
            if (docs.path(group.uri)?.endsWith(".rs"))
              await docs.capture(sources, group.uri);
          }
      }
      items.push({
        action: boundedPut(
          actions,
          `action:${session}:${++serial}`,
          { value, snapshot: sources },
          128,
        ),
        title: value.title,
        kind: value.kind ?? null,
        disabled: value.disabled ?? null,
        requiresCommand: !!value.command,
      });
    }
    await docs.assertCurrent(snapshot);
    return paginate(operation, args, items);
  }
  throw new Error(`unsupported: ${operation}`);
}
export default defineActor({
  description: rustDescription,
  initialState: {
    phase: "starting",
    language: "rust",
    server: "rust-analyzer",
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
        "Rust semantic actor needs a filesystem binding matching its process root",
      );
    client = await LspClient.open(ctx);
    docs = new Documents(ctx, client, (uri) => diagnostics.delete(uri));
    editing = new RustEditing(client, docs, incomplete);
    client.rpc.receive = async (frame) => {
      const params = object(frame.params);
      if (frame.id !== undefined && frame.method) {
        switch (frame.method) {
          case "workspace/configuration":
            await client.answer(
              frame,
              array(params.items).map(() => ({})),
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
        if (!doc) return;
        diagnostics.set(String(params.uri), {
          items: array(params.diagnostics),
          version: params.version ?? null,
          hash: doc?.hash ?? null,
        });
      } else if (frame.method === "experimental/serverStatus") {
        analysis = {
          health: params.health ?? "unknown",
          quiescent: params.quiescent ?? false,
          message: params.message ?? null,
        };
        await ctx.update((s) => {
          s.analysis = analysis;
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
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            publishDiagnostics: { versionSupport: true },
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: { valueSet: ["", "quickfix", "refactor"] },
              },
              resolveSupport: { properties: ["edit"] },
            },
          },
          experimental: { serverStatusNotification: true },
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
      const result = await client.close();
      await ctx.reply(request, "project.closed", result);
      await ctx.stop();
      return;
    }
    await ctx.emit("code.requested", `Rust ${operation} requested`, {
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
    await ctx.emit("code.completed", `Rust ${operation} completed`, {
      operation,
      status: result.status,
      items: Array.isArray(result.items) ? result.items.length : null,
    });
    const text = JSON.stringify(result);
    if (text.length > 20000)
      result = {
        status: result.status,
        analysis: result.analysis,
        stream: await ctx.publishText(text, { chunked: true }),
      };
    await ctx.reply(request, "code.result", result);
  },
  async stop() {
    if (client && !closed) {
      closed = true;
      await client.close();
    }
  },
});
