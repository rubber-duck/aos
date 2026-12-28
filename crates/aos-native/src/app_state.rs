//! Operator state is separate from build output, export mounts and temporary
//! actor scratch space. One process owns the whole catalog at a time.
use crate::runtime::{Host, Result};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::Arc,
};

pub struct State {
    pub dir: PathBuf,
    _lock: fs::File,
}

impl State {
    fn locate(path: Option<String>, kind: &str) -> Result<PathBuf> {
        path.map(PathBuf::from)
            .or_else(|| env::var_os("AOS_STATE_DIR").map(PathBuf::from))
            .or_else(|| {
                env::var_os("XDG_STATE_HOME")
                    .map(PathBuf::from)
                    .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")))
                    .map(|home| home.join("aos").join(kind))
            })
            .ok_or_else(|| "Set AOS_STATE_DIR or --state to a private directory".into())
    }

    /// Where a server keeps its state, without creating or locking it.
    pub fn directory(path: Option<String>) -> Result<PathBuf> {
        Self::locate(path, "server")
    }

    pub fn open(path: Option<String>, kind: &str, bundles: &[&Path]) -> Result<Self> {
        let dir = Self::locate(path, kind)?;
        if dir.as_os_str().is_empty() || dir.is_symlink() {
            return Err("Expected private state directory".into());
        }
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        let io = |e: std::io::Error| e.to_string();
        builder.recursive(true).create(&dir).map_err(io)?;
        let dir = dir.canonicalize().map_err(io)?;
        for bundle in bundles {
            if dir.starts_with(bundle.canonicalize().map_err(io)?) {
                return Err("State must be outside application bundles".into());
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if dir.metadata().map_err(io)?.mode() & 0o077 != 0 {
                return Err(format!(
                    "Use a private state directory (mode 0700): {}",
                    dir.display()
                ));
            }
        }
        for file in [
            "server.lock",
            "packages",
            "graphs",
            "turso",
            "auth.db",
            "auth.db-wal",
            "chat.db",
            "chat.db-wal",
            "chat",
            "providers",
            "dreams",
            "shell.db",
            "shell.db-wal",
        ] {
            if dir.join(file).is_symlink() {
                return Err(format!("Invalid symlink in state: {file}"));
            }
        }
        let lock = fs::File::options()
            .create(true)
            .append(true)
            .open(dir.join("server.lock"))
            .map_err(io)?;
        lock.try_lock()
            .map_err(|e| format!("Cannot exclusively open {}: {e}", dir.display()))?;
        Ok(Self { dir, _lock: lock })
    }
}

pub async fn start(
    _host: &Arc<Host>,
    _streams: Arc<crate::filesystem::Streams>,
    _dir: &Path,
    _root: &Path,
) -> Result<()> {
    #[cfg(feature = "turso")]
    crate::turso_actor::start_default(_host, _dir, _root).await?;
    #[cfg(feature = "graph")]
    crate::knowledge_graph::start_default(_host, _streams, _dir, _root)?;
    Ok(())
}

// Separate files per trusted service. No SQL or keys are routed from peers.
// The owner serializes writes; a stale client can never undo a newer edit.
pub struct Documents {
    #[cfg(feature = "turso")]
    db: turso::Database,
    #[cfg(not(feature = "turso"))]
    dir: PathBuf,
}
use serde_json::{Value, json};
impl Documents {
    pub async fn open(dir: &Path, name: &str) -> Result<Self> {
        #[cfg(feature = "turso")]
        {
            let path = dir.join(format!("{name}.db"));
            let db = turso::Builder::new_local(path.to_str().ok_or("Expected UTF-8 state path")?)
                .build()
                .await
                .map_err(|e| e.to_string())?;
            let conn = db.connect().map_err(|e| e.to_string())?;
            let schema = "CREATE TABLE IF NOT EXISTS documents (profile TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL)";
            conn.execute(schema, ()).await.map_err(|e| e.to_string())?;
            Ok(Self { db })
        }
        #[cfg(not(feature = "turso"))]
        {
            let dir = dir.join(name);
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            Ok(Self { dir })
        }
    }

    pub fn load(&self, key: &str) -> Result<Value> {
        #[cfg(feature = "turso")]
        {
            let result: std::result::Result<_, turso::Error> = smol::block_on(async {
                let conn = self.db.connect()?;
                let mut rows = conn
                    .query("SELECT version,data FROM documents WHERE profile=?1", [key])
                    .await?;
                if let Some(row) = rows.next().await? {
                    return Ok(Some((row.get::<i64>(0)?, row.get::<String>(1)?)));
                }
                Ok(None)
            });
            if let Some((version, text)) = result.map_err(|e| e.to_string())? {
                let data: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                return Ok(json!({"version":version,"data":data}));
            }
        }
        #[cfg(not(feature = "turso"))]
        match fs::read(self.dir.join(key)) {
            Ok(data) => return serde_json::from_slice(&data).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
        Ok(json!({"version":0,"data":null}))
    }

    pub fn save(&self, key: &str, version: u64, data: &Value) -> Result<Value> {
        self.save_bounded(key, version, data, 48000)
    }

    pub fn keys(&self, prefix: &str) -> Result<Vec<String>> {
        #[cfg(feature = "turso")]
        {
            let result: std::result::Result<_, turso::Error> = smol::block_on(async {
                let conn = self.db.connect()?;
                let mut rows = conn
                    .query(
                        "SELECT profile FROM documents WHERE substr(profile,1,length(?1))=?1",
                        [prefix],
                    )
                    .await?;
                let mut keys = vec![];
                while let Some(row) = rows.next().await? {
                    keys.push(row.get::<String>(0)?);
                }
                Ok(keys)
            });
            result.map_err(|e| e.to_string())
        }
        #[cfg(not(feature = "turso"))]
        {
            let mut keys = vec![];
            for entry in fs::read_dir(&self.dir).map_err(|e| e.to_string())? {
                let name = entry.map_err(|e| e.to_string())?.file_name();
                if let Some(key) = name.to_str().filter(|key| key.starts_with(prefix)) {
                    keys.push(key.into());
                }
            }
            Ok(keys)
        }
    }

    pub fn remove(&self, key: &str) -> Result<()> {
        #[cfg(feature = "turso")]
        {
            let conn = self.db.connect().map_err(|e| e.to_string())?;
            smol::block_on(conn.execute("DELETE FROM documents WHERE profile=?1", [key]))
                .map_err(|e| e.to_string())?;
        }
        #[cfg(not(feature = "turso"))]
        if let Err(e) = fs::remove_file(self.dir.join(key))
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(e.to_string());
        }
        Ok(())
    }

    pub fn save_bounded(
        &self,
        key: &str,
        version: u64,
        data: &Value,
        limit: usize,
    ) -> Result<Value> {
        let text = data.to_string();
        if text.len() > limit || version >= i64::MAX as u64 {
            return Err("Document capacity exceeded".into());
        }
        let conflict = "State changed in another session. Reload before editing.";
        #[cfg(feature = "turso")]
        {
            let conn = self.db.connect().map_err(|e| e.to_string())?;
            const INSERT: &str =
                "INSERT OR IGNORE INTO documents(profile,version,data) VALUES (?1,1,?2)";
            const UPDATE: &str =
                "UPDATE documents SET version=version+1,data=?2 WHERE profile=?1 AND version=?3";
            let n = smol::block_on(async {
                if version == 0 {
                    conn.execute(INSERT, (key, text)).await
                } else {
                    conn.execute(UPDATE, (key, text, version as i64)).await
                }
            })
            .map_err(|e| e.to_string())?;
            if n != 1 {
                return Err(conflict.into());
            }
        }
        #[cfg(not(feature = "turso"))]
        {
            if self.load(key)?["version"] != version {
                return Err(conflict.into());
            }
            let file = tempfile::NamedTempFile::new_in(&self.dir).map_err(|e| e.to_string())?;
            serde_json::to_writer(&file, &json!({"version":version+1,"data":data}))
                .map_err(|e| e.to_string())?;
            file.persist(self.dir.join(key))
                .map_err(|e| e.to_string())?;
        }
        Ok(json!({"version":version+1}))
    }
}

/// A launcher-selected backend for the @aos restore/checkpoint protocol.
/// The actor never receives the database key or control over another slot.
#[derive(Clone)]
pub struct ManagedRecord {
    pub db: Arc<Documents>,
    pub key: String,
}
// Keep the full live inspection view, but never checkpoint provider
// messages, tool payloads or diagnostics. Standalone work actors retain a
// lifecycle ledger so interrupted work is still observable after restart.
pub fn agent_checkpoint(args: &Value, ledger: bool) -> Value {
    let value = &args["value"];
    let state = &value["state"];
    let mut compact = json!({
        "schemaVersion":value["schemaVersion"],
        "state":{"nativeSession":state["nativeSession"],"nativePath":state["nativePath"],
            "turnsCompleted":state["turnsCompleted"],"tools":state["tools"],
            "bytesRead":state["bytesRead"]}
    });
    if ledger && value["work"]["records"].is_array() {
        let mut work = value["work"].clone();
        for row in work["records"].as_array_mut().unwrap() {
            row["objective"] = json!("Provider review");
            row["summary"] = json!("See the native session for details.");
            row["summarySource"] = json!("harness");
            row["summaryTruncated"] = json!(false);
            for key in ["next", "needsInput", "lastOperation", "error"] {
                row[key] = Value::Null;
            }
            if row["status"] == "interrupted" {
                row["error"] = json!("Review not completed before actor shutdown");
            }
        }
        compact["work"] = work;
    }
    json!({"expectedVersion":args["expectedVersion"], "value":compact})
}
impl ManagedRecord {
    pub fn record(&self, update: Option<&Value>) -> Result<Value> {
        if let Some(args) = update {
            let version = args["expectedVersion"]
                .as_u64()
                .ok_or("Missing checkpoint revision")?;
            self.db
                .save_bounded(&self.key, version, &args["value"], 1024 * 1024)?;
            Ok(json!({"version":version+1,"value":args["value"]}))
        } else {
            let mut saved = self.db.load(&self.key)?;
            Ok(json!({"version":saved["version"],"value":saved["data"].take()}))
        }
    }
}

#[cfg(all(test, feature = "graph", feature = "turso"))]
mod tests {
    use super::*;
    use crate::{registry, runtime};
    use aos_core::schema;
    use std::{collections::BTreeMap, process::Command};

    #[test]
    fn default_stores_survive_process_restart() -> Result<()> {
        // A fresh test process each time releases every actor, file and lock.
        // No shutdown checkpoint is taken by the launcher.
        let Some(dir) = env::var_os("AOS_STORE_TEST_DIR") else {
            let state = tempfile::tempdir().unwrap();
            for action in ["write", "read"] {
                let status = Command::new(env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "app_state::tests::default_stores_survive_process_restart",
                        "--nocapture",
                    ])
                    .env("AOS_STORE_TEST_DIR", state.path())
                    .env("AOS_STORE_TEST_ACTION", action)
                    .status()
                    .unwrap();
                assert!(status.success(), "{action} failed");
            }
            return Ok(());
        };
        smol::block_on(async {
            let state = PathBuf::from(dir);
            let root = tempfile::tempdir().unwrap();
            let host = Host::new("/local");
            registry::start(&host)?;
            let streams =
                crate::filesystem::start(&host, root.path(), "ws://127.0.0.1:0".into(), false)?;
            start(&host, streams, &state, root.path()).await?;
            let (admin, inbox) = host.register(
                "/local/test",
                false,
                schema::description("test", "Storage restart", BTreeMap::new()),
                json!({}),
            )?;
            runtime::start_standard(admin.clone(), inbox);
            let db = "/local/databases/aos";
            let graph = "/local/graphs/knowledge";
            if env::var("AOS_STORE_TEST_ACTION").unwrap() == "write" {
                admin
                    .call(db, "sql.put", json!({"params":["answer","42"]}), None)
                    .await?;
                admin.call(graph,"graph.apply",json!({"puts":[
                    {"id":"a","scope":"shared","data":{"kind":"entity","label":"A"}},
                    {"id":"b","scope":"shared","data":{"kind":"entity","label":"B"}},
                    {"id":"edge","scope":"shared","data":{"kind":"assertion","subject":"a","predicate":"USES","object":"b","text":"A uses B"}}
                ]}),None).await?;
            } else {
                let answer = admin
                    .call(db, "sql.get", json!({"params":["answer"]}), None)
                    .await?;
                assert_eq!(answer.message.payload["rows"], json!([["42"]]));
                let paths=admin.call(graph,"graph.traverse",json!({"start":"a","direction":"out","predicates":["USES"],"maxDepth":1,"limit":10}),None).await?;
                assert_eq!(paths.message.payload["paths"].as_array().unwrap().len(), 1);
            }
            Ok(())
        })
    }
}
