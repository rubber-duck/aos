//! Operator-only access to the server's saved provider conversations.
//! No transcript path, credential or native database crosses the AOS link.
use crate::{
    process_actor::Processes,
    process_sandbox::Mount,
    runtime::{Result, deadline},
};
use aos_core::ActorRef;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use smol::{
    io::AsyncWriteExt,
    process::{Command, Stdio},
};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
    time::Duration,
};

const READER: &str = include_str!("../../../../apps/ipp/provider-history.mjs");
async fn read(
    provider: &str,
    id: &str,
    query: &Value,
    fixture: bool,
    home: Option<&std::path::Path>,
) -> Result<Value> {
    if !matches!(provider, "codex" | "claude" | "agy" | "muse") {
        return Err("Unsupported history".into());
    }
    let mut command = Command::new("node");
    command
        .env_clear()
        .args([
            "--no-warnings",
            "--max-old-space-size=256",
            "--input-type=module",
            "-e",
            READER,
            provider,
            id,
        ])
        .stdin(Stdio::piped())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true);
    if let Some(home) = home {
        command.env("HOME", home).env("AOS_PRIVATE_SESSION", "1");
    } else if fixture {
        command.env(
            "HOME",
            std::env::var_os("AOS_FIXTURE_HISTORY").ok_or("Missing test history")?,
        );
    } else {
        for key in ["HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_DATA_HOME"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
    }
    deadline(Duration::from_secs(12), async {
        let mut child = command.spawn().map_err(|e| e.to_string())?;
        if id.is_empty() {
            child
                .stdin
                .take()
                .ok_or("Missing input")?
                .write_all(query.to_string().as_bytes())
                .await
                .map_err(|e| e.to_string())?;
        }
        let result = child.output().await.map_err(|e| e.to_string())?;
        if !result.status.success() {
            return Err("History unavailable".into());
        }
        serde_json::from_slice(&result.stdout).map_err(|e| e.to_string())
    })
    .await
}
pub(super) async fn private(
    provider: &str,
    id: &str,
    home: &std::path::Path,
) -> Result<(Vec<Value>, Option<PathBuf>)> {
    let mut result = read(provider, id, &Value::Null, false, Some(home)).await?;
    if result["item"]["id"] != id {
        return Err("Wrong provider session".into());
    }
    let path = if provider == "codex" {
        // The sandbox has a fresh SQLite index. Point it at this rollout
        // inside the sessions mount as well as specifying its thread ID.
        let file = std::path::Path::new(result["file"].as_str().ok_or("Missing rollout")?);
        let relative = file
            .strip_prefix(home.join(".codex/sessions"))
            .map_err(|_| "Invalid rollout")?;
        Some(PathBuf::from("/home/actor/.codex/sessions").join(relative))
    } else {
        None
    };
    Ok((
        serde_json::from_value(result["messages"].take()).map_err(|e| e.to_string())?,
        path,
    ))
}
pub(super) async fn list(provider: &str, query: &Value, fixture: bool) -> Result<Value> {
    let mut result = read(provider, "", query, fixture, None).await?;
    result["status"] = json!("library");
    Ok(result)
}

// Keep quoted context bounded independently of the transcript and omit
// operational metadata, unfinished prompts, and tool invocations.
pub(super) fn context(messages: &[Value]) -> Value {
    let mut context = Vec::new();
    let mut bytes = 1;
    let mut omit = false;
    for m in messages.iter().rev() {
        let value = if let Some(prompt) = m["prompt"].as_str() {
            if std::mem::take(&mut omit) {
                continue;
            }
            json!({"prompt":prompt})
        } else if let Some(text) = m["text"].as_str()
            && m["status"] == "completed"
        {
            json!({"text":text})
        } else {
            omit = true;
            continue;
        };
        let size = value.to_string().len() + 1;
        if bytes + size > 32 * 1024 {
            // Escaping can make a single public message exceed the budget.
            if context.is_empty() {
                let field = if value["text"].is_string() {
                    "text"
                } else {
                    "prompt"
                };
                let tail = value[field].as_str().unwrap();
                let start = tail.floor_char_boundary(tail.len().saturating_sub(5000));
                context.push(json!({(field):format!("…{}",&tail[start..])}));
            }
            break;
        }
        context.push(value);
        bytes += size;
    }
    context.reverse();
    Value::Array(context)
}

pub(super) struct Source {
    item: Value,
    pub messages: Vec<Value>,
    truncated: bool,
    journal: Option<Journal>,
}
impl Source {
    pub async fn load(provider: &str, settings: &Value, fixture: bool) -> Result<Self> {
        let id = settings["id"].as_str().ok_or("Missing ID")?;
        let mut result = read(provider, id, &Value::Null, fixture, None).await?;
        let item = result["item"].take();
        if item["id"] != id {
            return Err("Invalid session".into());
        }
        let messages =
            serde_json::from_value(result["messages"].take()).map_err(|e| e.to_string())?;
        let journal = if settings["mode"] == "original" {
            let path = PathBuf::from(result["file"].as_str().ok_or("Copy only")?);
            let name = provider.to_string();
            let id = id.to_string();
            Some(smol::unblock(move || Journal::new(path, &name, &id)).await?)
        } else {
            None
        };
        Ok(Self {
            item,
            messages,
            truncated: result["truncated"] == true,
            journal,
        })
    }
    pub fn describe(&self, summary: &mut Value) {
        summary["title"] = self.item["title"].clone();
        summary["source"] = self.item["id"].clone();
        summary["mode"] = json!(if self.original() { "original" } else { "copy" });
        summary["count"] = json!(
            self.messages
                .iter()
                .filter(|m| m["prompt"].is_string())
                .count()
        );
        summary["partial"] = json!(self.truncated);
    }
    pub fn digest(&self) -> Option<String> {
        self.journal
            .as_ref()
            .filter(|j| !j.blocked)
            .map(|j| format!("{:x}", Sha256::digest(j.digest)))
    }
    pub fn configure(&self, options: &mut Value) {
        if let Some(journal) = &self.journal {
            options["resumeId"] = self.item["id"].clone();
            options["resumePath"] = json!(journal.mount.target);
        } else {
            options["priorMessages"] = context(&self.messages);
        }
    }
    pub fn bind(&self, processes: &Processes, agent: &ActorRef) -> Result<()> {
        if let Some(j) = &self.journal {
            processes.bind_journal(agent, &j.profile, j.mount.clone())?;
        }
        Ok(())
    }
    pub fn original(&self) -> bool {
        self.journal.is_some()
    }
    pub fn unchanged(&self) -> bool {
        self.journal.as_ref().is_none_or(Journal::unchanged)
    }
    pub async fn finish(&mut self, completed: bool) -> Result<()> {
        self.settle(move |journal| {
            let result = if completed { journal.commit() } else { Ok(()) };
            // Never flush an abandoned or partial turn with a later one.
            journal.blocked = !completed || result.is_err();
            result
        })
        .await
    }
    /// Drop what a stopped turn wrote. The agent ends its process before it
    /// reports a stop, and the next prompt reads this copy again.
    pub async fn rewind(&mut self) -> Result<()> {
        self.settle(|journal| {
            let result = journal.rewind();
            journal.blocked = result.is_err();
            result
        })
        .await
    }
    async fn settle(
        &mut self,
        change: impl FnOnce(&mut Journal) -> Result<()> + Send + 'static,
    ) -> Result<()> {
        let Some(mut journal) = self.journal.take() else {
            return Ok(());
        };
        let (journal, result) = smol::unblock(move || {
            let result = change(&mut journal);
            (journal, result)
        })
        .await;
        self.journal = Some(journal);
        result
    }
}

// Only append-only native logs can be continued in place. The provider writes
// to one private working file, never to the user's home or a shared database.
// Do not replace the source on conflict or on partial/failed turns.
struct Journal {
    _dir: tempfile::TempDir,
    source: File,
    path: PathBuf,
    stamp: std::fs::Metadata,
    digest: [u8; 32],
    mount: Mount,
    id: String,
    profile: String,
    blocked: bool,
}
fn io(e: std::io::Error) -> String {
    e.to_string()
}
impl Journal {
    fn new(path: PathBuf, provider: &str, id: &str) -> Result<Self> {
        let (profile, target) = match provider {
            "codex" => (
                "codex",
                PathBuf::from("/home/actor/.codex/sessions")
                    .join(path.file_name().ok_or("Missing rollout")?),
            ),
            "claude" => (
                "claude-stream",
                PathBuf::from(format!("/home/actor/.claude/projects/-work/{id}.jsonl")),
            ),
            _ => return Err("Native journal unavailable".into()),
        };
        let mut options = OpenOptions::new();
        options.read(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let mut source = options.open(&path).map_err(io)?;
        source.try_lock().map_err(|_| "Session already in use")?;
        let stamp = source.metadata().map_err(io)?;
        if !stamp.is_file() || stamp.len() > 256 * 1024 * 1024 {
            return Err("Copy only".into());
        }
        let dir = tempfile::tempdir().map_err(io)?;
        let staged = dir.path().join("journal");
        let mut output = File::create(&staged).map_err(io)?;
        let mut hash = Sha256::new();
        let mut buffer = vec![0; 65536];
        let mut last = 0;
        loop {
            let size = source.read(&mut buffer).map_err(io)?;
            if size == 0 {
                break;
            }
            last = buffer[size - 1];
            hash.update(&buffer[..size]);
            output.write_all(&buffer[..size]).map_err(io)?;
        }
        if last != b'\n' {
            return Err("Unfinished journal".into());
        }
        let journal = Self {
            id: id.into(),
            _dir: dir,
            source,
            path,
            stamp,
            digest: hash.finalize().into(),
            mount: Mount {
                source: staged,
                target,
                writable: true,
            },
            profile: profile.into(),
            blocked: false,
        };
        if !journal.unchanged() {
            return Err("Session in use".into());
        }
        Ok(journal)
    }
    fn unchanged(&self) -> bool {
        if self.blocked {
            return false;
        }
        let Ok(current) = self.path.symlink_metadata() else {
            return false;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if current.ino() != self.stamp.ino()
                || current.dev() != self.stamp.dev()
                || current.nlink() != 1
            {
                return false;
            }
        }
        current.is_file()
            && !other_writer(&current)
            && current.len() == self.stamp.len()
            && current.modified().ok() == self.stamp.modified().ok()
    }
    // Validate the provider's append-only format and require both sides of
    // the turn. A sandbox writing a partial log is not proof of completion.
    fn validate(&self, delta: &[u8]) -> Result<()> {
        let mut user = false;
        let mut answer = false;
        for line in delta.split(|b| *b == b'\n').filter(|line| !line.is_empty()) {
            let row = serde_json::from_slice::<Value>(line).map_err(|e| e.to_string())?;
            let kind = row["type"].as_str().ok_or("Unknown journal row")?;
            if self.profile == "codex" {
                match kind {
                    "event_msg" => match row["payload"]["type"].as_str() {
                        Some("item_completed") => {
                            let payload = &row["payload"];
                            if payload["thread_id"] != self.id {
                                return Err("Wrong conversation".into());
                            }
                            let item = &payload["item"];
                            if item["type"] == "UserMessage" {
                                user = true;
                            }
                            if user
                                && item["type"] == "AgentMessage"
                                && item["phase"] != "commentary"
                            {
                                answer = true;
                            }
                        }
                        Some("user_message") => user = true,
                        Some("agent_message")
                            if user && row["payload"]["phase"] != "commentary" =>
                        {
                            answer = true
                        }
                        _ => (),
                    },
                    "turn_context" | "response_item" | "compacted" | "token_usage_record"
                    | "world_state" => (),
                    "session_meta" if row["payload"]["id"] == self.id => (),
                    _ => return Err("Unexpected rollout entry".into()),
                }
            } else {
                if row.get("sessionId").is_some_and(|id| id != &self.id) {
                    return Err("Wrong conversation".into());
                }
                if row["sessionId"] == self.id {
                    if kind == "user" {
                        user = true;
                    }
                    if kind == "assistant" && user {
                        answer = true;
                    }
                }
            }
        }
        if !answer {
            return Err("No completed turn".into());
        }
        Ok(())
    }
    fn rewind(&self) -> Result<()> {
        let base = self.stamp.len();
        let mut copy = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&self.mount.source)
            .map_err(io)?;
        copy.set_len(base).map_err(io)?;
        let mut hash = Sha256::new();
        std::io::copy(&mut copy, &mut hash).map_err(io)?;
        if hash.finalize().as_slice() != self.digest {
            return Err("Provider rewrote history".into());
        }
        Ok(())
    }
    fn commit(&mut self) -> Result<()> {
        if !self.unchanged() {
            return Err("Original changed".into());
        }

        let mut input = File::open(&self.mount.source).map_err(io)?;
        let mut hash = Sha256::new();
        let base = self.stamp.len();
        std::io::copy(&mut Read::by_ref(&mut input).take(base), &mut hash).map_err(io)?;
        if hash.clone().finalize().as_slice() != self.digest {
            return Err("Provider rewrote history".into());
        }
        let mut delta = vec![];
        input
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut delta)
            .map_err(io)?;
        if delta.len() > 16 * 1024 * 1024 || delta.last() != Some(&b'\n') {
            return Err("Missing complete journal records".into());
        }
        self.validate(&delta)?;
        self.source.seek(SeekFrom::Start(0)).map_err(io)?;
        let mut actual = Sha256::new();
        std::io::copy(&mut self.source, &mut actual).map_err(io)?;
        if actual.finalize().as_slice() != self.digest || !self.unchanged() {
            return Err("Original changed".into());
        }
        self.source.write_all(&delta).map_err(io)?;
        self.source.sync_data().map_err(io)?;
        self.stamp = self.source.metadata().map_err(io)?;
        hash.update(&delta);
        self.digest = hash.finalize().into();

        Ok(())
    }
}

// Advisory locks only exclude cooperating writers. Also reject an open
// writable file descriptor in another visible process on Linux.
#[cfg(target_os = "linux")]
fn other_writer(stamp: &std::fs::Metadata) -> bool {
    use std::{fs, os::unix::fs::MetadataExt};
    let Ok(processes) = fs::read_dir("/proc") else {
        return true;
    };
    for entry in processes.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if pid == std::process::id() {
            continue;
        }
        let Ok(fds) = fs::read_dir(entry.path().join("fd")) else {
            continue;
        };
        for fd in fds.flatten() {
            let Ok(stat) = fs::metadata(fd.path()) else {
                continue;
            };
            if stat.dev() != stamp.dev() || stat.ino() != stamp.ino() {
                continue;
            }
            let info = fs::read_to_string(entry.path().join("fdinfo").join(fd.file_name()))
                .unwrap_or_default();
            let flags = info
                .lines()
                .find_map(|s| u32::from_str_radix(s.strip_prefix("flags:")?.trim(), 8).ok());
            if flags.is_none_or(|f| f & 3 != 0) {
                return true;
            }
        }
    }
    false
}
#[cfg(not(target_os = "linux"))]
fn other_writer(_: &std::fs::Metadata) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const ID: &str = "00000000-0000-4000-8000-0123456789ab";
    fn staged(journal: &Journal, records: &[Value]) {
        let mut file = OpenOptions::new()
            .append(true)
            .open(&journal.mount.source)
            .unwrap();
        for row in records {
            writeln!(file, "{row}").unwrap();
        }
    }
    #[test]
    fn restored_context_excludes_interrupted_turns_and_operational_metadata() {
        let messages = [
            json!({"prompt":"one","timestamp":42}),
            json!({"text":"first","status":"completed","tools":[{"name":"log"}]}),
            json!({"prompt":"two"}),
            json!({"status":"interrupted"}),
            json!({"prompt":"three"}),
            json!({"status":"conflict","text":"unconfirmed"}),
        ];
        assert_eq!(
            context(&messages),
            json!([{"prompt":"one"},{"text":"first"}])
        );
        let long = context(&[json!({"text":"\u{1}".repeat(8000),"status":"completed"})]);
        assert!(long[0]["text"].is_string() && long.to_string().len() <= 32 * 1024);
    }
    #[test]
    fn a_stopped_turn_leaves_no_trace_in_the_copy_or_the_original() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        let initial = format!("{}\n", json!({"type":"session_meta","payload":{"id":ID}}));
        fs::write(&path, &initial).unwrap();
        let mut journal = Journal::new(path.clone(), "codex", ID).unwrap();
        let said = |kind: &str, text: &str| json!({"type":"event_msg","payload":{"type":kind,"message":text}});
        staged(&journal, &[said("user_message", "stopped")]);
        journal.rewind().unwrap();
        assert_eq!(fs::read_to_string(&journal.mount.source).unwrap(), initial);
        assert!(journal.unchanged());
        // The next turn is written as if the stopped one had never run.
        staged(
            &journal,
            &[said("user_message", "next"), said("agent_message", "done")],
        );
        journal.commit().unwrap();
        let written = fs::read_to_string(&path).unwrap();
        assert!(written.starts_with(&initial) && written.contains("next"));
        assert!(!written.contains("stopped"));
        // A copy whose beginning changed cannot be used again.
        fs::write(&journal.mount.source, "x".repeat(written.len())).unwrap();
        assert!(journal.rewind().is_err());
    }
    #[test]
    fn original_requires_an_exclusive_claim_and_an_intact_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        let initial = format!("{}\n", json!({"type":"session_meta","payload":{"id":ID}}));
        fs::write(&path, &initial).unwrap();
        let mut journal = Journal::new(path.clone(), "codex", ID).unwrap();
        assert!(Journal::new(path.clone(), "codex", ID).is_err());
        let turn = [
            json!({"type":"event_msg","payload":{"type":"user_message","message":"test"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"reply"}}),
        ];
        staged(&journal, &turn[..1]);
        assert!(journal.commit().is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), initial);
        staged(&journal, &turn[1..]);
        journal.commit().unwrap();
        let saved = fs::read_to_string(&path).unwrap();
        assert_eq!(saved.lines().count(), 3);
        fs::write(&journal.mount.source, saved.replace("test", "edit")).unwrap();
        staged(&journal, &turn);
        assert!(journal.commit().is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), saved);
    }
    #[test]
    fn rejected_or_incomplete_turns_cannot_leak_into_a_later_append() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        fs::write(&path, "{}\n").unwrap();
        let mut journal = Journal::new(path.clone(), "claude", ID).unwrap();
        staged(
            &journal,
            &[
                json!({"type":"user","sessionId":ID}),
                json!({"type":"assistant","sessionId":"another-session"}),
            ],
        );
        assert!(journal.commit().is_err());
        let mut source = Source {
            item: Value::Null,
            messages: vec![],
            truncated: false,
            journal: Some(journal),
        };
        smol::block_on(source.finish(false)).unwrap();
        assert!(!source.unchanged());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n");
    }
}
