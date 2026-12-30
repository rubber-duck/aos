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
const point = schema({ line: integer, column: integer }, ["line", "column"]);
const span = schema({ start: point, end: point }, ["start", "end"]);
export const typescriptDescription = {
  actorType: "typescript-project",
  description:
    "TypeScript code navigation and refactoring backed by typescript-language-server. Initializes and synchronizes files itself. Paths are project-relative; positions are one-based UTF-16. Symbol handles are session-local and checked for stale content. Results are bounded and report analysis status. Raw LSP requests remain available.",
  messages: {
    "restart-project": request(
      "Restart a failed language server while retaining the project binding. Invalidates all symbol/node/edit/cursor handles; does not retry or reapply edits.",
    ),
    "project-files": request(
      "Discover TypeScript/JavaScript source modules in the project, excluding dependencies/build outputs. Narrow directory or pattern when truncated; lists are paginated. Does not grant direct filesystem access.",
      {
        directory: { type: "string" },
        pattern: { type: "string", maxLength: 512 },
        ...page,
      },
    ),
    "project-info": request(
      "Read package/configuration and contributor context for a project directory. Reports bounded README/AGENTS/package.json/tsconfig.json content. No commands run.",
      { directory: { type: "string" } },
    ),
    "create-module": request(
      "Preview creating a new TypeScript/JavaScript module with syntax and document diagnostics. Never overwrites an existing file. Apply the returned edit handle explicitly; parent directories are created only on application.",
      {
        file: string,
        code: { type: "string", minLength: 1, maxLength: 65536 },
      },
      ["file", "code"],
    ),
    "insert-declaration": request(
      "Preview inserting top-level declarations/imports into an existing module at start or end. Checks syntax and new diagnostics. Explicit apply-edit is required.",
      {
        file: string,
        code: { type: "string", minLength: 1, maxLength: 65536 },
        at: { enum: ["start", "end"] },
      },
      ["file", "code"],
    ),
    outline: request(
      "Outline a TypeScript file with reusable symbol handles and optional source. Follow nextCursor using the same message. For programs, whole gives all of it at once, as a named JSON stream if it is large.",
      { file: string, ...page, whole: { type: "boolean" } },
    ),
    "find-symbol": request(
      "Search TypeScript symbols. With an exact file, search that document only using a case-insensitive name substring (empty matches all); otherwise a non-empty workspace query is required. Optional LSP symbol kind filter.",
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
      "Find TypeScript interface/class implementations through typescript-language-server.",
      { ...target, ...page },
    ),
    "find-calls": request(
      "Find callers or callees of a TypeScript function. For programs, file, line and to give what all code in those lines calls, in functions and outside of them, at once and as a named JSON stream if it is large.",
      {
        ...target,
        to: integer,
        direction: { enum: ["incoming", "outgoing"] },
        ...page,
      },
    ),
    diagnostics: request(
      "Get current diagnostics for a file or the files observed by this session. Unknown/stale coverage is explicit; this is not a project build.",
      { file: string, ...page },
    ),
    rename: request(
      "Prepare a TypeScript symbol rename. Returns a named JSON edit-proposal stream with exact SHA-256 preconditions; never writes files.",
      { ...target, newName: string },
      ["newName"],
    ),
    "code-actions": request(
      "List TypeScript fixes/refactorings at a symbol/position, or resolve an action handle to an edit proposal. Commands are never executed implicitly.",
      { ...target, action: string, ...page },
    ),
    "select-node": request(
      "Select expression/function ancestors at a symbol or position. Returns typed syntax handles, exact ranges and previews.",
      { ...target, kind: string },
    ),
    "replace-function": request(
      "Preview replacing a TypeScript function item (including its docs/attributes) or its braced body. Checks unsaved text with typescript-language-server; no filesystem write.",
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
    draft: request(
      "Let every request read unsaved text in place of one file. base names the text that the edits were made for: the sha256 of the file or the one this returned last. Without base they fill an empty text. Edits are in order and apart. clear goes back to the file. Nothing is written.",
      {
        file: string,
        base: string,
        edits: {
          type: "array",
          items: schema({ range: span, text: { type: "string" } }, [
            "range",
            "text",
          ]),
        },
        clear: { type: "boolean" },
      },
      ["file"],
    ),
    sync: request(
      "Synchronize explicitly changed project files after filesystem edits. Other opened files are refreshed before semantic requests.",
      { files: { type: "array", items: string } },
      ["files"],
    ),
    "lsp.request": request(
      "Raw typescript-language-server request with unmodified result. Actor owns JSON-RPC IDs. Lifecycle belongs to the actor; use raw factory mode for a fully client-owned protocol.",
      {
        method: string,
        params: {},
        files: { type: "array", items: string },
      },
      ["method"],
    ),
    "lsp.notify": request(
      "Raw notification. Document/lifecycle notifications require transparent raw mode so semantic document state cannot be corrupted.",
      { method: string, params: {} },
      ["method"],
    ),
    "project.close": request(
      "Close the TypeScript session and release its process.",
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
