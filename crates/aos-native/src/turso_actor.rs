//! Local SQL statements are operator-owned. Each one is a distinct actor action.
//! Only values are supplied by callers, never SQL text or a database path.
use crate::{
    js_scenario::SetupPackage,
    outbox,
    runtime::{Context, Host, Result},
};
use aos_core::{MAX_CONTROL_BYTES, schema};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path, sync::Arc};
use turso::{Database, Value as SqlValue};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    name: String,
    init: Option<String>,
    statements: BTreeMap<String, Statement>,
    setup_package: Option<SetupPackage>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Statement {
    sql: String,
    #[serde(default)]
    params: usize,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn description(config: &Config) -> Value {
    let mut messages = BTreeMap::new();
    for (name, statement) in &config.statements {
        let n = statement.params;
        let params = json!({"type":"array","minItems":n,"maxItems":n,
            "items":{"type":["string","number","boolean","null"]}});
        messages.insert(
            format!("sql.{name}"),
            schema::definition(
                &["incoming"],
                schema::object(json!({"params":params}), &["params"]),
                "Execute one configured statement with positional parameters",
            ),
        );
    }
    messages.insert(
        "sql.result".into(),
        schema::definition(
            &["outgoing"],
            json!({"oneOf":[
                schema::object(json!({"changes":{"type":"integer","minimum":0}}), &["changes"]),
                schema::object(json!({
                    "columns":{"type":"array","items":{"type":"string"}},
                    "rows":{"type":"array","items":{"type":"array"}}
                }), &["columns","rows"])
            ]}),
            "Affected row count or column names and ordered rows",
        ),
    );
    schema::description(
        "turso",
        "Embedded SQL database with individually authorized statements",
        messages,
    )
}

fn parameter(value: &Value) -> Result<SqlValue> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Value::Number(n) if n.is_f64() => SqlValue::Real(n.as_f64().unwrap()),
        Value::Number(n) => SqlValue::Integer(n.as_i64().ok_or("integer exceeds SQL range")?),
        _ => return Err("expected scalar SQL parameter".into()),
    })
}

fn sql_error(_: turso::Error) -> String {
    // Engine diagnostics can contain SQL, bound values or local paths.
    "database operation failed".into()
}

async fn execute(db: Database, sql: String, params: Vec<SqlValue>) -> Result<Value> {
    // Each delivery gets fresh bindings and connection-local state.
    let conn = db.connect().map_err(sql_error)?;
    let mut stmt = conn.prepare(sql).await.map_err(sql_error)?;
    if stmt.column_count() == 0 {
        let changes = stmt.execute(params).await.map_err(sql_error)?;
        return Ok(json!({"changes":changes}));
    }
    let mut rows = stmt.query(params).await.map_err(sql_error)?;
    let columns = rows.column_names();
    let mut result = Vec::new();
    // Bound accumulation even for an unbounded query. The router checks the
    // complete serialized envelope, including its addressing and correlation.
    let mut remaining = MAX_CONTROL_BYTES;
    while let Some(row) = rows.next().await.map_err(sql_error)? {
        let mut values = Vec::with_capacity(columns.len());
        for i in 0..columns.len() {
            values.push(match row.get_value(i).map_err(sql_error)? {
                SqlValue::Null => Value::Null,
                SqlValue::Integer(n) => json!(n),
                SqlValue::Real(n) if n.is_finite() => json!(n),
                SqlValue::Text(s) => Value::String(s),
                _ => return Err("SQL result requires finite numbers, text or null".into()),
            });
        }
        remaining = remaining
            .checked_sub(serde_json::to_vec(&values).unwrap().len() + 1)
            .ok_or("SQL result exceeds the control message limit")?;
        result.push(values);
    }
    Ok(json!({"columns":columns,"rows":result}))
}

async fn open(state: &Path, root: &Path, config: Config) -> Result<(Config, Database)> {
    let io = |e: std::io::Error| e.to_string();
    if !valid_name(&config.name)
        || config.statements.is_empty()
        || config
            .statements
            .keys()
            .any(|k| !valid_name(k) || k == "result")
    {
        return Err("invalid Turso database or statement name, or empty statement list".into());
    }
    fs::create_dir_all(state).map_err(io)?;
    let dir = state.canonicalize().map_err(io)?.join("turso");
    if dir.is_symlink() || dir.starts_with(root.canonicalize().map_err(io)?) {
        return Err("Turso state must be outside the exported filesystem root".into());
    }
    fs::create_dir_all(&dir).map_err(io)?;
    let file = dir.join(format!("{}.db", config.name));
    if file.is_symlink() || file.with_extension("db-wal").is_symlink() {
        return Err("Turso database and journal cannot be symlinks".into());
    }
    let db = turso::Builder::new_local(file.to_str().ok_or("Turso requires a UTF-8 state path")?)
        .build()
        .await
        .map_err(|e| e.to_string())?;
    let conn = db.connect().map_err(|e| e.to_string())?;
    if let Some(init) = &config.init {
        conn.execute_batch(init)
            .await
            .map_err(|e| format!("Turso initialization failed: {e}"))?;
    }
    for (name, statement) in &config.statements {
        conn.prepare(&statement.sql)
            .await
            .map_err(|e| format!("invalid sql.{name}: {e}"))?;
    }
    Ok((config, db))
}

pub async fn start_configured(
    host: &Arc<Host>,
    state: &Path,
    root: &Path,
    config: &Path,
) -> Result<(Arc<Context>, Option<SetupPackage>)> {
    let config = serde_json::from_slice(&fs::read(config).map_err(|e| e.to_string())?)
        .map_err(|e| format!("invalid Turso config: {e}"))?;
    start(host, state, root, config).await
}

pub async fn start_default(
    host: &Arc<Host>,
    state: &Path,
    root: &Path,
) -> Result<(Arc<Context>, Option<SetupPackage>)> {
    let config=serde_json::from_value(json!({
        "name":"aos","init":"CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        "statements":{
            "get":{"sql":"SELECT value FROM entries WHERE key=?1","params":1},
            "put":{"sql":"INSERT OR REPLACE INTO entries(key,value) VALUES (?1,?2)","params":2},
            "delete":{"sql":"DELETE FROM entries WHERE key=?1","params":1}
        }
    })).map_err(|e|e.to_string())?;
    start(host, state, root, config).await
}

async fn start(
    host: &Arc<Host>,
    state: &Path,
    root: &Path,
    config: Config,
) -> Result<(Arc<Context>, Option<SetupPackage>)> {
    let (state, root) = (state.to_owned(), root.to_owned());
    let (config, db) = smol::unblock(move || smol::block_on(open(&state, &root, config))).await?;
    let (ctx, inbox) = host.register_with_authority(
        &host.address(&format!("databases/{}", config.name)),
        false,
        description(&config),
        json!({"engine":"turso"}),
        false,
    )?;
    if let Err(error) = outbox::start(host, &ctx) {
        let _ = host.remove(&ctx.actor);
        return Err(error);
    }
    let actor = ctx.clone();
    smol::spawn(async move {
        while let Ok(m) = inbox.recv().await {
            let result: Result<()> = async {
                actor.validate(&m)?;
                if m.message.kind == "health" {
                    return actor.reply(
                        &m,
                        "healthy",
                        json!({
                            "status":"ok","detail":"Local Turso database open"
                        }),
                    );
                }
                if actor.common(&m)? {
                    return Ok(());
                }
                let statement = m
                    .message
                    .kind
                    .strip_prefix("sql.")
                    .and_then(|name| config.statements.get(name))
                    .ok_or("unknown SQL operation")?;
                let params = m.message.payload["params"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(parameter)
                    .collect::<Result<Vec<_>>>()?;
                let db = db.clone();
                let sql = statement.sql.clone();
                let delivery = m.clone();
                let reply = smol::unblock(move || {
                    if delivery.is_cancelled() {
                        return Err(
                            "DeliveryCancelled: SQL operation cancelled before execution".into(),
                        );
                    }
                    smol::block_on(execute(db, sql, params))
                })
                .await?;
                actor.reply(&m, "sql.result", reply)
            }
            .await;
            if let Err(error) = result {
                actor.error(&m, "sql-failed", error);
            }
        }
    })
    .detach();
    Ok((ctx, config.setup_package))
}

#[cfg(test)]
mod tests;
