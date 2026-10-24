use crate::{
    outbox,
    runtime::{Context, Host, Result},
};
use aos_core::{Envelope, StreamRef, schema};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt, OpenOptionsSyncExt};
use cap_std::fs::{Dir, File, OpenOptions};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};

pub const TICKET_LIMIT: usize = 128;

enum FileResult {
    Entries(Vec<String>, Vec<String>),
    Opened(File, u64),
    Processed(crate::file_ops::Outcome),
}

struct Upload {
    size: usize,
    bytes: Option<Vec<u8>>,
    receiving: bool,
    created: Instant,
}

pub struct Ticket {
    pub producer: Arc<Context>,
    pub file: File,
    pub size: u64,
    pub request: Envelope,
    pub entry: String,
    pub created: Instant,
}

pub struct Streams {
    pub context: Arc<Context>,
    pub filesystem: Arc<Context>,
    tickets: Mutex<BTreeMap<String, Ticket>>,
    next: AtomicU64,
    endpoint: String,
    uploads: Mutex<BTreeMap<String, Upload>>,
}

impl Streams {
    pub fn reserve_upload(&self, size: usize) -> Result<StreamRef> {
        if size > crate::file_ops::CONTENT_LIMIT {
            return Err("upload exceeds 4 MiB".into());
        }
        let mut uploads = self.uploads.lock().unwrap();
        uploads.retain(|_, u| u.created.elapsed() < Duration::from_secs(30));
        if uploads.len() >= TICKET_LIMIT {
            return Err("upload registry full".into());
        }
        let name = format!(
            "{}/upload-{}",
            self.context.actor.address,
            self.next.fetch_add(1, Ordering::Relaxed)
        );
        uploads.insert(
            name.clone(),
            Upload {
                size,
                bytes: None,
                receiving: false,
                created: Instant::now(),
            },
        );
        Ok(StreamRef { name })
    }
    pub fn begin_upload(&self, name: &str) -> Result<usize> {
        let mut uploads = self.uploads.lock().unwrap();
        let u = uploads
            .get_mut(name)
            .filter(|u| u.created.elapsed() < Duration::from_secs(30))
            .ok_or("unknown or expired upload")?;
        if u.receiving || u.bytes.is_some() {
            return Err("upload already opened".into());
        }
        u.receiving = true;
        Ok(u.size)
    }
    pub fn finish_upload(&self, name: &str, bytes: Vec<u8>) -> Result<()> {
        let mut uploads = self.uploads.lock().unwrap();
        let u = uploads
            .get_mut(name)
            .filter(|u| u.created.elapsed() < Duration::from_secs(30))
            .ok_or("unknown or expired upload")?;
        if !u.receiving || bytes.len() != u.size {
            return Err("upload size/state mismatch".into());
        }
        u.bytes = Some(bytes);
        u.receiving = false;
        Ok(())
    }
    pub fn discard_upload(&self, name: &str) {
        self.uploads.lock().unwrap().remove(name);
    }
    pub fn consume_upload(&self, name: &str) -> Result<Vec<u8>> {
        let mut uploads = self.uploads.lock().unwrap();
        let u = uploads
            .get(name)
            .filter(|u| u.created.elapsed() < Duration::from_secs(30))
            .ok_or("unknown or expired upload")?;
        if u.bytes.is_none() {
            return Err("upload has not completed".into());
        }
        Ok(uploads.remove(name).unwrap().bytes.unwrap())
    }
    fn register_bytes(&self, bytes: Vec<u8>, cause: &Envelope, entry: &str) -> Result<StreamRef> {
        self.register_bytes_for(bytes, cause, entry, self.filesystem.clone())
    }
    /// Publish bytes using the named-stream service, retaining the actual producer
    /// for transfer activity and completion counters.
    pub fn register_bytes_for(
        &self,
        bytes: Vec<u8>,
        cause: &Envelope,
        entry: &str,
        producer: Arc<Context>,
    ) -> Result<StreamRef> {
        use std::io::{Seek, Write};
        let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        file.rewind().map_err(|e| e.to_string())?;
        self.register_for(
            File::from_std(file),
            bytes.len() as u64,
            cause,
            entry,
            producer,
        )
    }
    fn prune(tickets: &mut BTreeMap<String, Ticket>) {
        tickets.retain(|_, ticket| ticket.created.elapsed() < Duration::from_secs(30));
    }
    pub fn register(
        &self,
        file: File,
        size: u64,
        request: &Envelope,
        entry: &str,
    ) -> Result<StreamRef> {
        self.register_for(file, size, request, entry, self.filesystem.clone())
    }
    fn register_for(
        &self,
        file: File,
        size: u64,
        request: &Envelope,
        entry: &str,
        producer: Arc<Context>,
    ) -> Result<StreamRef> {
        let mut tickets = self.tickets.lock().unwrap();
        Self::prune(&mut tickets);
        if tickets.len() >= TICKET_LIMIT {
            return Err("stream registry full".into());
        }
        let name = format!(
            "{}/{}",
            self.context.actor.address,
            self.next.fetch_add(1, Ordering::Relaxed)
        );
        tickets.insert(
            name.clone(),
            Ticket {
                producer,
                file,
                size,
                request: request.clone(),
                entry: entry.into(),
                created: Instant::now(),
            },
        );
        self.update_state(tickets.len(), request);
        Ok(StreamRef { name })
    }
    /// Remove unconsumed streams retained for a closing producer. A transfer
    /// which already took its ticket owns it until completion or disconnect.
    pub fn revoke_producer(&self, producer: &aos_core::ActorRef, cause: &Envelope) {
        let count = {
            let mut tickets = self.tickets.lock().unwrap();
            tickets.retain(|_, ticket| &ticket.producer.actor != producer);
            tickets.len()
        };
        self.update_state(count, cause);
    }
    pub fn take(&self, name: &str) -> Result<Ticket> {
        let mut tickets = self.tickets.lock().unwrap();
        Self::prune(&mut tickets);
        let ticket = tickets
            .remove(name)
            .ok_or("unknown, expired or consumed stream")?;
        self.update_state(tickets.len(), &ticket.request);
        Ok(ticket)
    }
    fn update_state(&self, pending: usize, cause: &Envelope) {
        self.context
            .change_state(json!({"pending":pending,"limit":TICKET_LIMIT}), cause);
    }
    pub fn activity(&self, phase: &str, detail: &str, ticket: &Ticket) {
        activity(
            &ticket.producer,
            phase,
            detail,
            &ticket.request,
            Some(&ticket.entry),
        );
    }
    pub fn terminal(&self, ticket: &Ticket, success: bool, detail: &str) {
        ticket.producer.mutate_state(&ticket.request, |state| {
            let key = if success {
                "sourcesFinished"
            } else {
                "sourcesFailed"
            };
            state[key] = json!(state[key].as_u64().unwrap_or(0) + 1);
        });
        self.activity(
            if success {
                "stream.source-finished"
            } else {
                "stream.source-failed"
            },
            detail,
            ticket,
        );
    }
}

pub fn activity(
    context: &Context,
    phase: &str,
    detail: &str,
    request: &Envelope,
    entry: Option<&str>,
) {
    context.publish("activity", json!({"phase":phase,"detail":detail,"requester":request.from,"request":request.id,"entry":entry}), request);
}

pub fn description() -> Value {
    let mut description = schema::description(
        "filesystem",
        "Read-only filesystem rooted at one configured folder. List a relative directory (omit directory for root), then open a relative file path to obtain a named finite byte stream. Entries and directories are relative to the root; symlinks are excluded.",
        BTreeMap::from([
            (
                "list".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({"directory":{"type":"string","maxLength":1024}}), &[]),
                    "List files and child directories; omit directory or use empty string for the root",
                ),
            ),
            (
                "entries".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"entries":{"type":"array","items":{"type":"string"}},"directories":{"type":"array","items":{"type":"string"}}}),
                        &["entries"],
                    ),
                    "Sorted relative entry names",
                ),
            ),
            (
                "open".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(
                        json!({"entry":{"type":"string","minLength":1,"maxLength":1024}}),
                        &["entry"],
                    ),
                    "Publish a named stream for a selected entry",
                ),
            ),
            (
                "stream".into(),
                schema::definition(
                    &["outgoing"],
                    schema::stream_ref(),
                    "Resolve this name using the stream service",
                ),
            ),
            (
                "activity".into(),
                schema::definition(
                    &["outgoing"],
                    schema::activity_schema(),
                    "Actor-reported request and outcome trail, including unchanged state",
                ),
            ),
        ]),
    );
    description["messages"]
        .as_object_mut()
        .unwrap()
        .extend(crate::file_ops::definitions());
    description
}

/// Confinement is filesystem behavior, not authorization. cap-std preserves the
/// directory boundary even if filesystem names race with resolution.
pub(crate) fn validate_relative(path: &str, root_allowed: bool) -> Result<()> {
    if path.is_empty() && root_allowed {
        return Ok(());
    }
    if path.is_empty()
        || path.len() > 1024
        || path.contains(['\\', ':', '\0'])
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("path must use relative normal path segments".into());
    }
    Ok(())
}
pub(crate) fn directory(root: &Dir, path: &str) -> Result<Dir> {
    validate_relative(path, true)?;
    let mut current = root.try_clone().map_err(|e| e.to_string())?;
    if !path.is_empty() {
        for part in path.split('/') {
            let meta = current.symlink_metadata(part).map_err(|e| e.to_string())?;
            if !meta.is_dir() || meta.is_symlink() {
                return Err("directory must not be a symlink".into());
            }
            current = current.open_dir_nofollow(part).map_err(|e| e.to_string())?;
        }
    }
    Ok(current)
}
pub(crate) fn open_entry(root: &Dir, entry: &str) -> Result<(File, u64)> {
    validate_relative(entry, false)?;
    let (parent, name) = entry.rsplit_once('/').unwrap_or(("", entry));
    let dir = directory(root, parent)?;
    let mut options = OpenOptions::new();
    // Validate the opened handle, not a separate pathname lookup. Nonblocking
    // mode prevents a FIFO substituted before open from waiting for a writer.
    options.read(true).follow(FollowSymlinks::No).nonblock(true);
    let file = dir.open_with(name, &options).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("entry must be a regular file".into());
    }
    Ok((file, metadata.len()))
}

pub fn start(
    host: &Arc<Host>,
    root: &Path,
    endpoint: String,
    writable: bool,
) -> Result<Arc<Streams>> {
    let dir = Arc::new(
        Dir::open_ambient_dir(root, cap_std::ambient_authority()).map_err(|e| e.to_string())?,
    );
    let mut desc = description();
    desc["description"] = json!(format!(
        "Scoped filesystem ({}). Root-relative paths; list/open for binary reads; read-lines/glob/grep return text streams. Writes consume completed uploads. Symlinks are excluded.",
        if writable { "read/write" } else { "read-only" }
    ));
    let (filesystem, inbox) = host.register(
        &host.address("filesystem"),
        false,
        desc,
        json!({"lists":0,"streams":0,"sourcesFinished":0,"sourcesFailed":0}),
    )?;
    outbox::start(host, &filesystem)?;
    let stream_description = schema::description(
        "streams",
        "Resolves single-use, process-lifetime named streams to a separate binary WebSocket channel.",
        BTreeMap::from([
            (
                "create-upload".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(
                        json!({"size":{"type":"integer","minimum":0,"maximum":crate::file_ops::CONTENT_LIMIT}}),
                        &["size"],
                    ),
                    "Reserve a single-use bounded upload; resolve name and send binary data before filesystem write",
                ),
            ),
            (
                "upload".into(),
                schema::definition(
                    &["outgoing"],
                    schema::stream_ref(),
                    "Name of reserved upload stream",
                ),
            ),
            (
                "resolve".into(),
                schema::definition(
                    &["incoming"],
                    schema::stream_ref(),
                    "Resolve a named stream",
                ),
            ),
            (
                "resolved".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"name":{"type":"string"},"endpoint":{"type":"string"}}),
                        &["name", "endpoint"],
                    ),
                    "Native transport endpoint; the resource identity remains its name",
                ),
            ),
        ]),
    );
    let (service, service_inbox) = host.register(
        &host.address("_streams"),
        true,
        stream_description,
        json!({"pending":0,"limit":TICKET_LIMIT}),
    )?;
    outbox::start(host, &service)?;
    let streams = Arc::new(Streams {
        context: service.clone(),
        filesystem: filesystem.clone(),
        tickets: Mutex::new(BTreeMap::new()),
        next: AtomicU64::new(1),
        endpoint,
        uploads: Mutex::new(BTreeMap::new()),
    });
    let service_streams = streams.clone();
    smol::spawn(async move {
        while let Ok(message) = service_inbox.recv().await {
            let result = (|| -> Result<()> {
                service.validate(&message)?;
                if service.common(&message)? {
                    return Ok(());
                }
                if message.message.kind == "create-upload" {
                    let reference = service_streams.reserve_upload(
                        message.message.payload["size"]
                            .as_u64()
                            .ok_or("upload size must be an unsigned integer")?
                            as usize,
                    )?;
                    return service.reply(&message, "upload", json!(reference));
                }
                let name = message.message.payload["name"].as_str().unwrap();
                let mut tickets = service_streams.tickets.lock().unwrap();
                Streams::prune(&mut tickets);
                let uploads = service_streams.uploads.lock().unwrap();
                let upload = uploads
                    .get(name)
                    .is_some_and(|u| u.created.elapsed() < Duration::from_secs(30));
                if !tickets.contains_key(name) && !upload {
                    return Err("unknown, expired or consumed stream".into());
                }
                service.reply(
                    &message,
                    "resolved",
                    json!({"name":name,"endpoint":service_streams.endpoint}),
                )
            })();
            if let Err(error) = result {
                service.error(&message, "unknown-stream", error);
            }
        }
    })
    .detach();
    let fs_streams = streams.clone();
    smol::spawn(async move {
        while let Ok(message) = inbox.recv().await {
            if let Err(error) = filesystem.validate(&message) {
                filesystem.error(&message, "invalid-message", error);
                continue;
            }
            match filesystem.common(&message) {
                Ok(true) => continue,
                Err(error) => {
                    filesystem.error(&message, "invalid-subscription", error);
                    continue;
                }
                Ok(false) => {}
            }
            if !matches!(message.message.kind.as_str(), "list" | "open") {
                let operation = message.message.kind.clone();
                let payload = message.message.payload.clone();
                activity(
                    &filesystem,
                    &format!("{operation}.requested"),
                    "Filesystem operation requested",
                    &message,
                    payload["entry"].as_str(),
                );
                let content = if matches!(operation.as_str(), "write" | "edit-lines") {
                    if !writable {
                        Err("filesystem is read-only".into())
                    } else {
                        fs_streams
                            .consume_upload(payload["stream"]["name"].as_str().unwrap())
                            .map(Some)
                    }
                } else {
                    Ok(None)
                };
                let result = match content {
                    Ok(content) => {
                        let dir = dir.clone();
                        let operation = operation.clone();
                        smol::unblock(move || {
                            crate::file_ops::run(&dir, &operation, &payload, content, writable)
                        })
                        .await
                        .map(FileResult::Processed)
                    }
                    Err(error) => Err(error),
                };
                let result = (|| -> Result<()> {
                    let FileResult::Processed(mut outcome) = result? else {
                        unreachable!()
                    };
                    if outcome.mutated {
                        filesystem.mutate_state(&message, |s| {
                            s["mutations"] = json!(s["mutations"].as_u64().unwrap_or(0) + 1)
                        });
                    }
                    if let Some(bytes) = outcome.content {
                        outcome.data["stream"] = json!(
                            fs_streams.register_bytes(
                                bytes,
                                &message,
                                message.message.payload["entry"]
                                    .as_str()
                                    .unwrap_or(&operation)
                            )?
                        );
                    }
                    activity(
                        &filesystem,
                        &format!("{operation}.completed"),
                        "Filesystem operation completed",
                        &message,
                        message.message.payload["entry"].as_str(),
                    );
                    filesystem.reply(&message, "file-result", outcome.data)
                })();
                if let Err(error) = result {
                    activity(
                        &filesystem,
                        &format!("{operation}.failed"),
                        &error,
                        &message,
                        message.message.payload["entry"].as_str(),
                    );
                    filesystem.error(&message, "filesystem-failed", error);
                }
                continue;
            }
            let entry = message.message.payload["entry"].as_str().map(str::to_owned);
            let is_list = message.message.kind == "list";
            activity(
                &filesystem,
                if is_list {
                    "list.requested"
                } else {
                    "stream.requested"
                },
                if is_list {
                    "Folder listing requested"
                } else {
                    "Named file stream requested"
                },
                &message,
                entry.as_deref(),
            );
            let dir = dir.clone();
            let operation = message.message.kind.clone();
            let selected = entry.clone();
            let folder = message.message.payload["directory"]
                .as_str()
                .unwrap_or("")
                .to_owned();
            let result = smol::unblock(move || -> Result<FileResult> {
                if operation == "list" {
                    let dir = directory(&dir, &folder)?;
                    let mut entries = Vec::new();
                    let mut directories = Vec::new();
                    for entry in dir.entries().map_err(|e| e.to_string())? {
                        let entry = entry.map_err(|e| e.to_string())?;
                        let kind = entry.file_type().map_err(|e| e.to_string())?;
                        if let Some(name) = entry.file_name().to_str() {
                            let relative = if folder.is_empty() {
                                name.to_owned()
                            } else {
                                format!("{folder}/{name}")
                            };
                            if kind.is_file() {
                                entries.push(relative);
                            } else if kind.is_dir() {
                                directories.push(relative);
                            }
                        }
                        if entries.len() + directories.len() > 256 {
                            return Err("directory has more than 256 entries".into());
                        }
                    }
                    entries.sort();
                    directories.sort();
                    Ok(FileResult::Entries(entries, directories))
                } else {
                    let (file, size) = open_entry(&dir, selected.as_deref().unwrap())?;
                    Ok(FileResult::Opened(file, size))
                }
            })
            .await;
            let result = match result {
                Ok(FileResult::Entries(entries, directories)) => {
                    filesystem.mutate_state(&message, |s| {
                        s["lists"] = json!(s["lists"].as_u64().unwrap() + 1)
                    });
                    activity(
                        &filesystem,
                        "list.completed",
                        &format!("Listed {} scoped regular files", entries.len()),
                        &message,
                        None,
                    );
                    filesystem.reply(
                        &message,
                        "entries",
                        json!({"entries":entries,"directories":directories}),
                    )
                }
                Ok(FileResult::Opened(file, size)) => {
                    match fs_streams.register(file, size, &message, entry.as_deref().unwrap()) {
                        Ok(reference) => {
                            filesystem.mutate_state(&message, |s| {
                                s["streams"] = json!(s["streams"].as_u64().unwrap() + 1)
                            });
                            activity(
                                &filesystem,
                                "stream.available",
                                &format!("Named stream {} is available", reference.name),
                                &message,
                                entry.as_deref(),
                            );
                            filesystem.reply(&message, "stream", json!(reference))
                        }
                        Err(error) => Err(error),
                    }
                }
                Err(error) => Err(error),
                Ok(FileResult::Processed(_)) => unreachable!(),
            };
            if let Err(error) = result {
                activity(
                    &filesystem,
                    if is_list {
                        "list.failed"
                    } else {
                        "stream.failed"
                    },
                    &error,
                    &message,
                    entry.as_deref(),
                );
                filesystem.error(
                    &message,
                    if is_list {
                        "list-failed"
                    } else {
                        "entry-unavailable"
                    },
                    error,
                );
            }
        }
    })
    .detach();
    Ok(streams)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn opening_a_fifo_without_a_writer_fails_without_blocking() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("fifo");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let opening = std::thread::spawn(move || {
            sender.send(open_entry(&dir, "fifo").map(|_| ())).unwrap();
        });
        let result = receiver.recv_timeout(Duration::from_secs(2));
        // Release a regressed blocking open before failing, leaving no hung
        // worker behind. RDWR opening of a FIFO does not wait for another peer.
        let release = if result.is_err() {
            Some(
                std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&path)
                    .unwrap(),
            )
        } else {
            None
        };
        opening.join().unwrap();
        drop(release);
        assert!(result.expect("FIFO open waited for a writer").is_err());
    }
    #[test]
    fn nested_reads_stay_scoped_and_reject_symlinks_at_each_component() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        std::fs::create_dir_all(root.join("nested/deeper")).unwrap();
        std::fs::write(root.join("nested/deeper/code.rs"), b"source").unwrap();
        std::fs::write(temp.path().join("outside"), b"outside").unwrap();
        let dir = Dir::open_ambient_dir(&root, cap_std::ambient_authority()).unwrap();
        assert_eq!(open_entry(&dir, "nested/deeper/code.rs").unwrap().1, 6);
        assert!(directory(&dir, "nested/deeper").is_ok());
        for path in [
            "/outside",
            "../outside",
            "nested/../../outside",
            "nested/../deeper",
            "nested//deeper",
            "nested/./deeper",
            "nested\\deeper",
            "C:outside",
        ] {
            assert!(open_entry(&dir, path).is_err(), "{path}");
            assert!(directory(&dir, path).is_err(), "{path}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path(), root.join("escape")).unwrap();
            std::os::unix::fs::symlink(root.join("nested"), root.join("inside")).unwrap();
            std::os::unix::fs::symlink(
                root.join("nested/deeper/code.rs"),
                root.join("nested/file-link"),
            )
            .unwrap();
            for path in [
                "escape/outside",
                "inside/deeper/code.rs",
                "nested/file-link",
            ] {
                assert!(open_entry(&dir, path).is_err(), "{path}");
            }
            assert!(directory(&dir, "escape").is_err());
            assert!(directory(&dir, "inside").is_err());
        }
    }
}

#[cfg(test)]
mod stream_producer_tests {
    use super::*;
    #[test]
    fn service_attributes_non_filesystem_streams_to_their_producer() {
        let root = tempfile::tempdir().unwrap();
        let host = Host::new("/source");
        let streams = start(&host, root.path(), "ws://unused".into(), false).unwrap();
        let (producer, _) = host
            .register(
                "/source/compiler",
                false,
                schema::description("compiler", "test stream producer", BTreeMap::new()),
                json!({}),
            )
            .unwrap();
        let cause = host.envelope(
            &producer.actor,
            &producer.actor.address,
            "health",
            json!({}),
            None,
            false,
        );
        let reference = streams
            .register_bytes_for(b"output".to_vec(), &cause, "stdout", producer.clone())
            .unwrap();
        let ticket = streams.take(&reference.name).unwrap();
        assert_eq!(ticket.producer.actor, producer.actor);
        assert_eq!(ticket.size, 6);
        streams.terminal(&ticket, true, "delivered");
        assert_eq!(producer.state.lock().unwrap()["sourcesFinished"], 1);
        assert_eq!(
            streams.filesystem.state.lock().unwrap()["sourcesFinished"],
            0
        );
    }
}
