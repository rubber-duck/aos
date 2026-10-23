use crate::{
    outbox,
    runtime::{Context, Host, Result},
};
use aos_core::{Envelope, StreamRef, schema};
use cap_std::fs::{Dir, File};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Component, Path};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};

pub const TICKET_LIMIT: usize = 128;

enum FileResult {
    Entries(Vec<String>),
    Opened(File, u64),
}

pub struct Ticket {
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
}

impl Streams {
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
                file,
                size,
                request: request.clone(),
                entry: entry.into(),
                created: Instant::now(),
            },
        );
        self.update_state(tickets.len());
        Ok(StreamRef { name })
    }
    pub fn take(&self, name: &str) -> Result<Ticket> {
        let mut tickets = self.tickets.lock().unwrap();
        Self::prune(&mut tickets);
        let ticket = tickets
            .remove(name)
            .ok_or("unknown, expired or consumed stream")?;
        self.update_state(tickets.len());
        Ok(ticket)
    }
    fn update_state(&self, pending: usize) {
        *self.context.state.lock().unwrap() = json!({"pending":pending,"limit":TICKET_LIMIT});
    }
    pub fn activity(&self, phase: &str, detail: &str, ticket: &Ticket) {
        activity(
            &self.filesystem,
            phase,
            detail,
            &ticket.request,
            Some(&ticket.entry),
        );
    }
    pub fn terminal(&self, ticket: &Ticket, success: bool, detail: &str) {
        {
            let mut state = self.filesystem.state.lock().unwrap();
            let key = if success {
                "sourcesFinished"
            } else {
                "sourcesFailed"
            };
            state[key] = json!(state[key].as_u64().unwrap_or(0) + 1);
        }
        self.filesystem.publish(
            "state-changed",
            self.filesystem.state_view(),
            &ticket.request,
        );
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
    schema::description(
        "filesystem",
        "Lists immediate regular files in one configured folder and provides named finite byte streams. Relative entry names only; symlinks are excluded.",
        BTreeMap::from([
            (
                "list".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({}), &[]),
                    "List scoped regular file entries",
                ),
            ),
            (
                "entries".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"entries":{"type":"array","items":{"type":"string"}}}),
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
                        json!({"entry":{"type":"string","minLength":1,"maxLength":255}}),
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
    )
}

/// Confinement is filesystem behavior, not authorization. cap-std preserves the
/// directory boundary even if filesystem names race with resolution.
fn open_entry(dir: &Dir, entry: &str) -> Result<(File, u64)> {
    let path = Path::new(entry);
    let mut components = path.components();
    if !matches!(components.next(), Some(Component::Normal(_)))
        || components.next().is_some()
        || entry.contains(['/', '\\', ':'])
    {
        return Err("entry must be one relative filename".into());
    }
    let metadata = dir.symlink_metadata(entry).map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.is_symlink() {
        return Err("entry must be a regular file, not a symlink".into());
    }
    let file = dir.open(entry).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("entry changed to a non-regular file".into());
    }
    Ok((file, metadata.len()))
}

pub fn start(host: &Arc<Host>, root: &Path, endpoint: String) -> Result<Arc<Streams>> {
    let dir = Arc::new(
        Dir::open_ambient_dir(root, cap_std::ambient_authority()).map_err(|e| e.to_string())?,
    );
    let (filesystem, inbox) = host.register(
        &host.address("filesystem"),
        false,
        description(),
        json!({"lists":0,"streams":0,"sourcesFinished":0,"sourcesFailed":0}),
    )?;
    outbox::start(host, &filesystem)?;
    let stream_description = schema::description(
        "streams",
        "Resolves single-use, process-lifetime named streams to a separate binary WebSocket channel.",
        BTreeMap::from([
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
    });
    let service_streams = streams.clone();
    smol::spawn(async move {
        while let Ok(message) = service_inbox.recv().await {
            let result = (|| -> Result<()> {
                service.validate(&message)?;
                if service.common(&message)? {
                    return Ok(());
                }
                let name = message.message.payload["name"].as_str().unwrap();
                let mut tickets = service_streams.tickets.lock().unwrap();
                Streams::prune(&mut tickets);
                if !tickets.contains_key(name) {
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
            let result = smol::unblock(move || -> Result<FileResult> {
                if operation == "list" {
                    let mut entries = Vec::new();
                    for entry in dir.entries().map_err(|e| e.to_string())? {
                        let entry = entry.map_err(|e| e.to_string())?;
                        if entry.file_type().map_err(|e| e.to_string())?.is_file()
                            && let Some(name) = entry.file_name().to_str()
                        {
                            entries.push(name.to_owned());
                        }
                        if entries.len() > 256 {
                            return Err("folder has more than 256 regular entries".into());
                        }
                    }
                    entries.sort();
                    Ok(FileResult::Entries(entries))
                } else {
                    let (file, size) = open_entry(&dir, selected.as_deref().unwrap())?;
                    Ok(FileResult::Opened(file, size))
                }
            })
            .await;
            let result = match result {
                Ok(FileResult::Entries(entries)) => {
                    {
                        let mut state = filesystem.state.lock().unwrap();
                        state["lists"] = json!(state["lists"].as_u64().unwrap() + 1);
                    }
                    filesystem.publish("state-changed", filesystem.state_view(), &message);
                    activity(
                        &filesystem,
                        "list.completed",
                        &format!("Listed {} scoped regular files", entries.len()),
                        &message,
                        None,
                    );
                    filesystem.reply(&message, "entries", json!({"entries":entries}))
                }
                Ok(FileResult::Opened(file, size)) => {
                    match fs_streams.register(file, size, &message, entry.as_deref().unwrap()) {
                        Ok(reference) => {
                            {
                                let mut state = filesystem.state.lock().unwrap();
                                state["streams"] = json!(state["streams"].as_u64().unwrap() + 1);
                            }
                            filesystem.publish("state-changed", filesystem.state_view(), &message);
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
