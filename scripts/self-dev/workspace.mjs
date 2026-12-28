import { randomUUID } from "node:crypto";
import { requireLF, verifyCheckout } from "./source-text.mjs";
import { Files } from "./language/files.mjs";
import { server } from "./language/server.mjs";
import {
  diagnostics,
  inspect,
  navigate,
  publicDiagnostic,
  publicSymbol,
  symbols,
  validate,
} from "./language/symbols.mjs";

// A selection and its preview are distinct capabilities. Neither accepts a
// caller-supplied path, range, before-image or replacement at apply time.
function tickets() {
  const map = new Map();
  return {
    add(record) {
      if (map.size >= 64) map.delete(map.keys().next().value);
      const key = randomUUID();
      map.set(key, record);
      return key;
    },
    get(key, project, subject, consume = false) {
      const record = map.get(key);
      if (!record || record.project !== project || record.subject !== subject)
        throw Error(
          "Expired or unknown edit handle. Inspect the declaration again.",
        );
      if (consume) map.delete(key);
      return record;
    },
  };
}

export async function createWorkspace(config, selectedSdk = () => undefined) {
  await Promise.all([config.workspace, config.ippRoot].map(verifyCheckout));
  const projects = new Map([
    ["aos", new Files("aos", config.workspace)],
    ["ipp", new Files("ipp", config.ippRoot)],
  ]);
  const sessions = new Map();
  const selections = tickets(),
    edits = tickets();
  let closed = false;
  let queue = Promise.resolve();

  async function run(actor, op, params) {
    const { project, line, column } = params;
    const files = projects.get(project);
    if (!files) throw Error("Choose the aos or ipp project");
    const subject = actor.id;
    await actor.require("read", project);
    if (op === "preview" || op === "apply")
      await actor.require("edit", project);
    if (op === "list") return files.list(params);
    if (op === "read") return files.read(params.path);
    if (
      ![
        "outline",
        "inspect",
        "diagnostics",
        "definition",
        "references",
        "preview",
        "apply",
      ].includes(op)
    )
      throw Error("Unknown workspace operation");

    const record =
      op === "apply"
        ? edits.get(params.edit, project, subject, true)
        : op === "preview"
          ? selections.get(params.selection, project, subject)
          : undefined;
    const path = record?.path ?? params.path;
    const file = files.read(path);
    if (file.language === "markdown") throw Error("Documentation is read-only");
    const language = file.language === "rust" ? "rust" : "typescript";
    const key = `${project}:${language}`;
    const sdk =
      project === "aos" && language === "typescript"
        ? selectedSdk()
        : undefined;
    const previous = sessions.get(key);
    if (previous && previous.sdkVersion !== sdk?.manifest.version) {
      sessions.delete(key);
      await previous.close();
    }
    if (!sessions.has(key))
      sessions.set(key, await server(config, files, language, sdk));
    const session = sessions.get(key);
    const { client, docs } = session;
    let doc;
    try {
      doc = await session.open(path);
    } catch (error) {
      sessions.delete(key);
      await session.close();
      throw error;
    }
    if (doc.hash !== (record?.revision ?? params.revision ?? file.revision))
      throw Error("Stale source. Inspect the declaration again.");

    if (op === "outline")
      return { symbols: (await symbols(client, doc)).map(publicSymbol) };
    if (op === "diagnostics")
      return {
        diagnostics: (await diagnostics(client, doc))
          .slice(0, 256)
          .map(publicDiagnostic),
      };
    if (op === "definition" || op === "references")
      return navigate(
        session,
        files,
        doc,
        docs.position(doc, line, column),
        op,
      );
    if (op === "inspect") {
      const symbol = await inspect(
        client,
        doc,
        docs.position(doc, line, column),
      );
      const revision = doc.hash;
      return {
        ...publicSymbol(symbol),
        source: doc.text.slice(symbol.start, symbol.end),
        revision,
        selection:
          symbol.editable && actor.can("edit", project)
            ? selections.add({ subject, project, path, revision, symbol })
            : null,
      };
    }

    const { symbol, revision } = record;
    const code = op === "apply" ? record.code : params.code;
    if (
      typeof code !== "string" ||
      !code.trim() ||
      code.length > 65536 ||
      code.includes("\0") ||
      !code.isWellFormed()
    )
      throw Error("Expected a complete declaration of up to 65536 characters");
    requireLF(path, code);
    const checked = await validate(client, doc, symbol, code);
    if (files.read(path).revision !== revision)
      throw Error("Stale edit. Source changed during validation.");
    if (op === "preview") {
      return {
        before: doc.text.slice(symbol.start, symbol.end),
        after: code,
        diagnostics: checked.diagnostics,
        ...(checked.diagnostics.length
          ? {}
          : { edit: edits.add({ ...record, code }) }),
      };
    }
    if (checked.diagnostics.length)
      throw Error(
        `Edit no longer validates. ${checked.diagnostics[0].message}`,
      );
    await actor.require("edit", project);
    return files.replace(path, revision, checked.text);
  }

  return {
    call(actor, op, params) {
      if (closed) return Promise.reject(Error("Workspace closed"));
      const task = queue.then(async () => {
        const result = await run(actor, op, params);
        actor.signal.throwIfAborted();
        return result;
      });
      queue = task.catch(() => {});
      return task;
    },
    async close() {
      closed = true;
      await queue;
      await Promise.all(
        [...sessions.values()].map((session) => session.close()),
      );
      sessions.clear();
    },
  };
}
