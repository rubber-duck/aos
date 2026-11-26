export const lspTools = [
  {
    type: "function",
    name: "lsp_query",
    description:
      "Query Rust semantics. documentSymbol outlines a file; workspace/symbol searches names. Results contain compact items and session-local ref handles. Use symbol_ref instead of coordinates for hover/definition/references/implementation/typeDefinition; read_symbol reads a handle's source range. Alternatively provide file_path plus one-based line/UTF-16 column. include_source adds bounded context to locations. limit defaults 30 (max 100); follow next_cursor with cursor and the same method for more items. Source has a shared 6 KiB text budget; sourcePending lists unread refs. References target this unchanged review snapshot only. Empty results may indicate indexing.",
    inputSchema: {
      type: "object",
      properties: {
        method: {
          enum: [
            "read_symbol",
            "workspace/symbol",
            "textDocument/documentSymbol",
            "textDocument/hover",
            "textDocument/definition",
            "textDocument/references",
            "textDocument/implementation",
            "textDocument/typeDefinition",
          ],
        },
        query: { type: "string" },
        symbol_ref: { type: "string" },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        include_source: { type: "boolean" },
        context_lines: { type: "integer", minimum: 0, maximum: 10 },
        max_lines: { type: "integer", minimum: 1, maximum: 200 },
        file_path: { type: "string", minLength: 1, maxLength: 1024 },
        line: { type: "integer", minimum: 1 },
        column: { type: "integer", minimum: 1 },
      },
      required: ["method"],
      additionalProperties: false,
    },
  },
];
