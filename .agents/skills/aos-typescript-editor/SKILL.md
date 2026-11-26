---
name: aos-typescript-editor
description: Edit a TypeScript package draft through the AOS module editor when typescript_list_modules and typescript_preview_edit are available. Use for module discovery, semantic navigation, and checked edits across declarations and their callers.
---

# Edit an AOS TypeScript draft

Start with the information you have. `typescript_find_symbol` searches qualified names across the draft. `typescript_outline` with `view: "exports"` follows re-exports. `typescript_inspect_symbol` with `includeSource: true` reads a declaration. For a small module, `typescript_read_module` returns its source directly.

When a module will be both read and edited, or referenced from several edits, bind a short alias on the first call you already need. For example, read `{"module":"core/request.ts","as":"$req"}`, then use `"module":"$req"` in edits and `"from":"$req"` in import steps. This works across calls and inside a compound preview. A one-off module can use its full name. Aliases belong to the caller's session. Keep ordinary import specifiers inside TypeScript source. Published dependency declarations are readable.

Select a declaration using its module and qualified name, such as `Request.timeout`. For overloads, select the returned candidate handle. To inspect or replace an expression inside a declaration, pass its exact source as `use` and a one-based `occurrence` if repeated. Inspection can return a contextual type and selected overload. Use `typescript_find_references` or `typescript_find_calls` when a change affects clients.

For one change, use the corresponding editing tool. When a change must land together with its callers, use one `typescript_preview_edit` with ordered steps. Tool names use underscores. Step names use hyphens. For example, making a member required and updating its caller can share a preview.

```json
{
  "edits": [
    { "op": "edit-declaration", "module": "$req", "symbol": "Options.strict", "action": "replace", "code": "strict: boolean;" },
    { "op": "replace-expression", "module": "client.ts", "symbol": "send", "use": "parse({})", "code": "parse({strict: true})" }
  ]
}
```

To add a top-level declaration, supply its module and omit `symbol`. To add a member, set `symbol` to its enclosing declaration.

For a new named import, use `ensure-import` in the batch or include `imports` on a declaration edit. The `from` field takes a draft module identity, alias or accessible package export. Use `typeOnly: true` for a type. Check the returned local binding if a name is already in use. To create a module use `create-module`. For a short module that needs a complete rewrite, `replace-module` is a batch step.

Read the preview result. New diagnostics identify the affected module and enclosing symbol. Adjust the proposed batch if it was rejected. A passing preview with an `edit` ticket still needs `typescript_apply_edit({"edit":"<ticket>"})`. An `unchanged` result needs no apply. After a stale ticket or handle, inspect the current draft and preview again. The preview checks every draft module for newly introduced diagnostics. A successful apply confirms the edit to the shared draft. Use `typescript_diagnostics` if you need the current error list. Request `typescript_emit_module` only for a specific question about generated JavaScript or declarations, such as the exact public declaration a consumer will receive. For routine source edits, finish verification with the checked preview and apply, plus any relevant behavioral tests available. Publication is a separate action.
