# Embedded Turso database

The default `aos-native` build includes the `turso` feature. Pass a local `--turso-config` file to the JS host to open a database. The browser host excludes the engine. A [native build without Turso](README.md) rejects the flag. Managed state and graph storage remain independent.

Save this example as `notes.json` in an operator-controlled directory.

```json
{
  "name": "notes",
  "init": "CREATE TABLE IF NOT EXISTS notes (key TEXT PRIMARY KEY, value TEXT)",
  "statements": {
    "put": { "params": 2, "sql": "INSERT OR REPLACE INTO notes VALUES (?1, ?2)" },
    "get": { "params": 1, "sql": "SELECT value FROM notes WHERE key = ?1" }
  }
}
```

```sh
cargo run --locked -p aos-native -- js --mode serve \
  --root "$EXPORT_ROOT" --state "$PRIVATE_STATE" --turso-config notes.json
```

Use a private state directory outside the exported root. The host opens `turso/notes.db` there and registers `/js/databases/notes`. Keep the database and its journal files together. No Turso account, sync service or separate database process is required.

## Provisioning and calls

The host requires authenticated peers and starts with no remote bootstrap grants. Each statement is a distinct action on the database actor. For example, grant `sql.get` to a reader and both `sql.get` and `sql.put` to an editor through [AOS authorization](AUTHORIZATION.md). A grant covers every parameter combination for that statement.

To provision roles on startup, add `"setupPackage": {"name":"@local/notes-setup","version":"1.0.0"}` to the config. The exact operator-trusted package must exist in the local registry. It runs as a local administrator at `/js/turso-setup` with the database address in `ctx.options.turso`. Configure grants for the new actor identities after restart.

```ts
const db = "/js/databases/notes";
await ctx.call(db, "sql.put", { params: ["greeting", "Hello"] });
const result = await ctx.call(db, "sql.get", { params: ["greeting"] });
// { columns: ["value"], rows: [["Hello"]] }
```

## Statement contract

- Only the trusted config supplies SQL. Optional `init` runs on every open, so make it idempotent. Each named statement is a single SQL statement prepared at startup. Use ASCII letters, digits, hyphens and underscores for names. The statement name `result` is reserved.
- Supply the configured number of positional parameters as an array, including `[]` when the count defaults to zero. Values can be text, signed 64-bit integers, finite real numbers, booleans (bound as 0 or 1) or null.
- Each call runs serially on a fresh connection. There are no transactions across calls. The correlated `sql.result` contains `{changes}` for statements without result columns or `{columns, rows}` for tabular results. Rows are arrays in column order. Use bounded queries that fit the 64 KiB control envelope. Binary columns and nonfinite numbers are unsupported. A missing reply does not establish whether a write took effect.
- Test the actor with `cargo test --locked -p aos-native --bin aos-native turso_actor`. [Turso is MIT licensed](https://github.com/tursodatabase/turso/blob/main/LICENSE.md). Include the copyright and license notice when redistributing it.
