//! Provider journals own transcripts. Only routing and lifecycle metadata
//! survive in the room record. Recovery never replays a prompt.
use super::*;
use crate::app_state::ManagedRecord;

#[derive(serde::Serialize, Deserialize)]
pub(super) struct Saved {
    pub format: u8,
    pub package: String,
    pub summary: Value,
    #[serde(default)] // Read-only compatibility with v1 rooms.
    pub messages: Vec<Value>,
    pub journal: Option<String>,
    #[serde(default)]
    pub queue: Vec<queue::Item>,
}
pub(super) struct Checkpoint {
    pub record: ManagedRecord,
    pub version: u64,
    pub interrupted: bool,
    pub resume_path: Option<PathBuf>,
    state: PathBuf,
    workspace: String,
    pub package: String,
}
impl Checkpoint {
    pub fn agent(&self) -> ManagedRecord {
        ManagedRecord {
            db: self.record.db.clone(),
            key: format!("agent-{}", self.record.key),
        }
    }
    pub fn home(&self) -> PathBuf {
        self.state.join("providers").join(&self.record.key)
    }
    pub fn bind(
        &self,
        processes: &crate::process_actor::Processes,
        actor: &ActorRef,
    ) -> Result<()> {
        let (profile, mount) =
            crate::process_sandbox::providers::session_mount(&self.package, &self.home())?;
        processes.bind_journal(actor, profile, mount)
    }
    pub fn delete(&self) -> Result<()> {
        self.record.db.remove(&self.record.key)
    }
}
impl Conversation {
    pub(super) fn save(&mut self) -> Result<()> {
        if !self.dirty {
            return Ok(());
        }
        let record = &mut self.checkpoint;
        let mut summary = self.summary.clone();
        // Auto-titles contain a literal prefix of the first prompt.
        let fields = summary.as_object_mut().ok_or("Invalid summary")?;
        for name in ["title", "stop", "stopping", "queued", "held"] {
            fields.remove(name);
        }
        let data = json!({"format":2,"package":record.package,"summary":summary,
            "journal":self.source.as_ref().and_then(history::Source::digest),
            "queue":self.queue.items()});
        dreams::enqueue(
            &record
                .state
                .join("dreams")
                .join(&record.workspace)
                .join("pending"),
            &self.summary,
            &self.messages,
        )?;
        record.record.db.save_bounded(
            &record.record.key,
            record.version,
            &data,
            8 * 1024 * 1024,
        )?;
        record.version += 1;
        self.dirty = false;
        Ok(())
    }
}

impl Chat {
    pub(super) fn workspace(&self, subject: &str) -> Result<(String, String)> {
        let d = self.directory.lock().unwrap();
        let login = d.clients.get(subject).ok_or("Disconnected")?;
        Ok((
            login.clone(),
            d.workspaces.get(login).ok_or("Unknown workspace")?.clone(),
        ))
    }
    pub(super) fn checkpoint(
        &self,
        workspace: &str,
        id: &str,
        package: &str,
        version: u64,
    ) -> Checkpoint {
        let record = ManagedRecord {
            db: self.db.clone(),
            key: format!("room-{workspace}-{id}"),
        };
        Checkpoint {
            record,
            package: package.into(),
            version,
            interrupted: false,
            resume_path: None,
            state: self.state.clone(),
            workspace: workspace.to_owned(),
        }
    }
    pub async fn session(self: &Arc<Self>, request: &Envelope) -> Result<Value> {
        let subject = &request.from.id;
        let (login, workspace) = self.workspace(subject)?;
        if request.message.kind == "chat.list" {
            self.resume(subject, &login, &workspace).await?;
            return Ok(self.list(subject));
        }
        if request.message.kind == "agents.open" {
            self.resume(subject, &login, &workspace).await?;
            return self.watch_agents(request);
        }
        if request.message.kind == "agents.seen" {
            return self.see_agent(request, &login, &workspace).await;
        }
        let p = &request.message.payload;
        if p["app"] != "chat" {
            return Err("Unconfigured application checkpoint".into());
        }
        let slot = ManagedRecord {
            db: self.db.clone(),
            key: format!("view-{workspace}"),
        };
        if request.message.kind != "app.checkpoint" {
            return slot.record(None);
        }
        if p["value"].to_string().len() > 16384 {
            return Err("View checkpoint is too large".into());
        }
        // Every screen of a login keeps its open conversations here, and the
        // next one starts with the last change. So no screen is out of date,
        // and a second try is only for two that save at the same moment.
        let save = || {
            let version = self.db.load(&slot.key)?["version"].take();
            slot.record(Some(&json!({"expectedVersion":version,"value":p["value"]})))
        };
        save().or_else(|_| save())
    }
    // Reserve the workspace only after authentication. Serialize list and
    // create so a reconnect cannot duplicate an actor or a journal claim.
    pub(super) async fn resume(
        self: &Arc<Self>,
        subject: &str,
        login: &str,
        workspace: &str,
    ) -> Result<()> {
        let _guard = self.resuming.lock().await;
        if self.directory.lock().unwrap().loaded.contains(login) {
            return Ok(());
        }
        self.recall_seen(workspace)?;
        let prefix = format!("room-{workspace}-");
        for key in self.db.keys(&prefix)? {
            let id = key.strip_prefix(&prefix).ok_or("Invalid chat key")?;
            if self.directory.lock().unwrap().rooms.contains_key(id) {
                continue;
            }
            let mut row = self.db.load(&key)?;
            let mut saved: Saved = serde_json::from_value(row["data"].take())
                .map_err(|_| "Invalid chat checkpoint")?;
            if !matches!(saved.format, 1 | 2)
                || saved.summary["id"] != id
                || id.len() != 16
                || !id.bytes().all(|c| c.is_ascii_hexdigit())
                || saved.messages.len() > 128
            {
                return Err("Unsupported chat checkpoint".into());
            }
            let provider = saved.summary["provider"]
                .as_str()
                .ok_or("Invalid provider")?
                .to_owned();
            let Some(slot) = self
                .slots
                .get(&provider)
                .filter(|s| s.build.package == saved.package)
            else {
                // A removed provider cannot be replaced by an unrelated package.
                continue;
            };
            let mut checkpoint = self.checkpoint(
                workspace,
                id,
                &slot.build.package,
                row["version"].as_u64().ok_or("Missing chat revision")?,
            );
            let interrupted = matches!(
                saved.summary["status"].as_str(),
                Some("accepted" | "streaming")
            );
            let mut source = None;
            let name = slot.build.package.trim_start_matches("@aos/");
            let agent = checkpoint.agent().record(None)?;
            let native_id = agent["value"]["state"]["nativeSession"].as_str();
            let original = saved.summary["mode"] == "original";
            let copying = saved.summary["mode"] == "copy" && native_id.is_none();
            if saved.format == 2 {
                saved.summary["title"] = json!("New chat");
            }
            if original || (copying && saved.format == 2) {
                if !self.can_read_history(subject) {
                    return Err("Provider history is private".into());
                }
                let options = json!({"id":saved.summary["source"],"mode":saved.summary["mode"]});
                if !original || (!interrupted && saved.journal.is_some()) {
                    source = history::Source::load(name, &options, self.fixture)
                        .await
                        .ok()
                        .filter(|s| !original || s.digest() == saved.journal);
                }
                if let Some(s) = &source {
                    s.describe(&mut saved.summary);
                    saved.messages = s.messages.clone();
                } else {
                    saved.summary["status"] = json!("conflict");
                }
            } else if let Some(native_id) = native_id {
                match history::private(name, native_id, &checkpoint.home()).await {
                    Ok((messages, path)) => {
                        checkpoint.resume_path = path;
                        saved.messages = messages;
                        if let Some(first) =
                            saved.messages.iter().find_map(|m| m["prompt"].as_str())
                        {
                            saved.summary["title"] = json!(
                                first
                                    .split_whitespace()
                                    .collect::<Vec<_>>()
                                    .join(" ")
                                    .chars()
                                    .take(64)
                                    .collect::<String>()
                            );
                        }
                    }
                    Err(_) => {
                        // Never quietly fork a missing or unreadable native session.
                        saved.summary["status"] = json!("conflict");
                    }
                }
            } else if saved.summary["count"] != 0
                && (saved.format == 1
                    || (!interrupted
                        && !matches!(
                            saved.summary["status"].as_str(),
                            Some("interrupted" | "failed" | "stopped")
                        )))
            {
                // Older ephemeral providers have no native ID. Keep their
                // previous transcript accessible without rewriting it.
                saved.summary["status"] = json!("conflict");
            }
            if interrupted && saved.summary["status"] != "conflict" {
                saved.summary["status"] = json!("interrupted");
                saved.summary["ended"] = saved.summary["updated"].clone();
                checkpoint.interrupted = true;
            }
            if let status @ ("interrupted" | "stopped") =
                saved.summary["status"].as_str().unwrap_or_default()
            {
                // The CLI might not have received or journalled the input.
                // Its absence is not a reason to submit it again.
                let status = status.to_owned();
                if saved.messages.len() == 128 {
                    saved.messages.remove(0);
                }
                saved
                    .messages
                    .push(json!({"status":status,"timestamp":saved.summary["updated"]}));
            }
            self.install(
                login,
                subject,
                saved.summary,
                saved.messages,
                source,
                checkpoint,
                queue::Queue::restore(saved.queue),
            )
            .await?;
        }
        let mut d = self.directory.lock().unwrap();
        if d.clients.get(subject).is_none_or(|v| v != login) {
            return Err("Disconnected".into());
        }
        d.loaded.insert(login.into());
        Ok(())
    }
}
