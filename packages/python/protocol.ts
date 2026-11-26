import { message, type ObjectValue } from "@aos";
const string = { type: "string", minLength: 1 };
const integer = { type: "integer", minimum: 1 };
const target = { symbol: string, file: string, line: integer, column: integer };
const page = {
  cursor: string,
  limit: { type: "integer", minimum: 1, maximum: 100 },
  includeSource: { type: "boolean" },
};
const schema = (properties: ObjectValue = {}, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const request = (
  description: string,
  properties: ObjectValue = {},
  required: string[] = [],
) => message(["incoming"], description, schema(properties, required));
export const pythonDescription = {
  actorType: "python-project",
  description:
    "Python code navigation and refactoring backed by pyright. Initializes and synchronizes files itself. Paths are project-relative; positions are one-based UTF-16. Symbol handles are session-local and checked for stale content. Results are bounded and report analysis status. Raw LSP requests remain available.",
  messages: {
    outline: request(
      "Outline a Python file with reusable symbol handles and optional source. Follow nextCursor using the same message.",
      { file: string, ...page },
    ),
    "find-symbol": request(
      "Search Python symbols. With an exact file, search that document only using a case-insensitive name substring (empty matches all); otherwise a non-empty workspace query is required. Optional LSP symbol kind filter.",
      { query: { type: "string" }, file: string, kind: integer, ...page },
    ),
    "inspect-symbol": request(
      "Get signature, documentation and type information; optional bounded source. Supply symbol or file/line/column.",
      { ...target, includeSource: { type: "boolean" } },
    ),
    "find-definition": request("Navigate to definition or type definition.", {
      ...target,
      type: { enum: ["definition", "type"] },
      ...page,
    }),
    "find-references": request(
      "Find usages with file/range and optional source, excluding declarations by default.",
      { ...target, includeDeclaration: { type: "boolean" }, ...page },
    ),
    "find-implementations": request(
      "Find Implementations (unsupported by Pyright when not advertised) through pyright.",
      { ...target, ...page },
    ),
    "find-calls": request("Find callers or callees of a Python function.", {
      ...target,
      direction: { enum: ["incoming", "outgoing"] },
      ...page,
    }),
    diagnostics: request(
      "Get current diagnostics for a file or the files observed by this session. Unknown/stale coverage is explicit; this is not Python execution.",
      { file: string, ...page },
    ),
    rename: request(
      "Prepare a Python symbol rename. Returns a named JSON edit-proposal stream with exact SHA-256 preconditions; never writes files.",
      { ...target, newName: string },
      ["newName"],
    ),
    "code-actions": request(
      "List Python fixes/refactorings at a symbol/position, or resolve an action handle to an edit proposal. Commands are never executed implicitly.",
      { ...target, action: string, ...page },
    ),
    "select-node": request(
      "Select expression/function ancestors at a symbol or position. Returns typed syntax handles, exact ranges and previews.",
      { ...target, kind: string },
    ),
    "replace-function": request(
      "Preview replacing a Python function item (including its docs/attributes) or its colon-led, correctly indented body. Checks unsaved text with pyright; no filesystem write.",
      {
        ...target,
        code: { type: "string", minLength: 1, maxLength: 65536 },
        part: { enum: ["item", "body"] },
      },
      ["code"],
    ),
    "replace-expression": request(
      "Preview replacing a selected expression node. Requires a fresh select-node handle; validates unsaved syntax and diagnostics.",
      {
        node: string,
        code: { type: "string", minLength: 1, maxLength: 65536 },
      },
      ["node", "code"],
    ),
    "apply-edit": request(
      "Apply a validated single-file replacement preview. Revalidates and writes through filesystem with the original SHA-256 precondition; read-only mounts reject writes.",
      { edit: string },
      ["edit"],
    ),
    sync: request(
      "Synchronize explicitly changed project files after filesystem edits. Other opened files are refreshed before semantic requests.",
      { files: { type: "array", items: string, maxItems: 128 } },
      ["files"],
    ),
    "lsp.request": request(
      "Raw pyright request with unmodified result. Actor owns JSON-RPC IDs. Lifecycle belongs to the actor; use raw factory mode for a fully client-owned protocol.",
      {
        method: string,
        params: {},
        files: { type: "array", items: string, maxItems: 128 },
      },
      ["method"],
    ),
    "lsp.notify": request(
      "Raw notification. Document/lifecycle notifications require transparent raw mode so semantic document state cannot be corrupted.",
      { method: string, params: {} },
      ["method"],
    ),
    "project.close": request(
      "Close the Python session and release its process.",
    ),
    "code.result": message(
      ["outgoing"],
      "Semantic outcome: status, analysis, bounded items/detail and optional nextCursor or stream. Status distinguishes ok/empty/incomplete/unsupported/stale/rejected/error.",
    ),
    "project.closed": message(
      ["outgoing"],
      "Session closed; forced indicates shutdown did not complete.",
    ),
  },
};
