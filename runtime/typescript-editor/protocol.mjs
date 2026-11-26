const string = { type: "string", minLength: 1, maxLength: 512 },
  code = { type: "string", maxLength: 49152 };
const object = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const message = (description, properties, required) => ({
  directions: ["incoming"],
  description,
  schema: object(properties, required),
});
const mod = { module: string, as: string };
const target = {
  ...mod,
  symbol: string,
  handle: string,
  use: string,
  occurrence: { type: "integer", minimum: 1 },
};
const page = {
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 50 },
};
const importFields = {
  from: string,
  name: string,
  local: string,
  typeOnly: { type: "boolean" },
};
const imports = {
  type: "array",
  maxItems: 16,
  items: object(importFields, ["from", "name"]),
};
const fields = {
  ...target,
  action: { enum: ["add", "replace", "remove"] },
  part: { enum: ["body", "item"] },
  code,
  imports,
};
const step = {
  ...fields,
  ...importFields,
  op: {
    enum: [
      "edit-declaration",
      "ensure-import",
      "create-module",
      "replace-module",
      "replace-function",
      "replace-expression",
    ],
  },
};
export const editorDescription = {
  actorType: "typescript-module-editor",
  description:
    "TypeScript module draft editor v2. Each caller has private aliases and handles. Edits return previews; apply-edit commits a passing preview to the draft.",
  messages: {
    "project.open": message("Open a caller session for this package draft.", {
      name: string,
      project: string,
    }),
    "project.close": message("Release this caller's editor session.", {}),
    "list-modules": message(
      "List editable draft modules by optional name substring.",
      { query: string, ...page },
    ),
    "read-module": message(
      "Read bounded module source with an optional character offset.",
      {
        ...mod,
        offset: { type: "integer", minimum: 0 },
        length: { type: "integer", minimum: 1, maximum: 6000 },
      },
      ["module"],
    ),
    outline: message(
      "List declarations or exported signatures including re-exports. Use as to bind a caller-local module alias.",
      { ...mod, view: { enum: ["declarations", "exports"] }, ...page },
      ["module"],
    ),
    "find-symbol": message(
      "Search qualified declaration names across draft modules by case-insensitive substring. Returns module, signature and handle.",
      { query: string, ...page },
      ["query"],
    ),
    "inspect-symbol": message(
      "Inspect a declaration or use inside it. Supply a qualified symbol, or a returned handle. An optional use selects an expression by exact source; occurrence is one-based.",
      { ...target, includeSource: { type: "boolean" } },
    ),
    "find-definition": message(
      "Follow an expression or import to its original declaration.",
      target,
    ),
    "find-references": message(
      "Find draft references to the selected symbol.",
      { ...target, ...page },
    ),
    "find-calls": message(
      "Find incoming calls to this symbol or outgoing calls inside it.",
      { ...target, ...page, direction: { enum: ["incoming", "outgoing"] } },
    ),
    diagnostics: message(
      "Get syntax and type diagnostics for the draft or one module.",
      { ...mod, ...page },
    ),
    "emit-module": message(
      "Return the emitted JavaScript and declarations for one draft module.",
      mod,
      ["module"],
    ),
    "create-module": message(
      "Preview creating a new TypeScript module.",
      { ...mod, code },
      ["module", "code"],
    ),
    "edit-declaration": message(
      "Preview adding, replacing or removing a declaration or member. For add, symbol identifies its container. Optional imports are applied in this preview.",
      fields,
      ["action"],
    ),
    "replace-function": message(
      "Preview replacing a function or its braced body.",
      { ...target, part: fields.part, code, imports },
      ["code"],
    ),
    "replace-expression": message(
      "Preview replacing a selected expression within a declaration.",
      { ...target, code, imports },
      ["code"],
    ),
    "ensure-import": message(
      "Preview a named value or type import. Returns the local binding; from accepts a module alias.",
      { ...mod, ...importFields },
      ["module", "from", "name"],
    ),
    "preview-edit": message(
      "Check ordered module edits together and return new diagnostics grouped by affected module and declaration.",
      {
        edits: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          items: object(step, ["op"]),
        },
      },
      ["edits"],
    ),
    "apply-edit": message(
      "Apply this caller's validated preview if its draft revision is current.",
      { edit: string },
      ["edit"],
    ),
  },
};
