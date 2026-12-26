use crate::{
    outbox,
    runtime::{Context, Host, Result},
};
use aos_core::{ActorRef, Envelope, StreamRef, schema};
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
    owner: Option<ActorRef>,
    size: usize,
    bytes: Option<Vec<u8>>,
    receiving: bool,
    created: Instant,
}

pub struct Ticket {
    required_scopes: Option<Arc<[String]>>,
    pub producer: Arc<Context>,
    pub file: File,
    pub size: u64,
    pub request: Envelope,
    pub entry: String,
    pub created: Instant,
}

pub struct Streams {
    pub media: crate::media::Media,
    pub pipe_owners: Mutex<BTreeMap<String, (ActorRef, ActorRef, String)>>,
    access: Mutex<BTreeMap<String, StreamAccess>>,
    pub pipes: Mutex<BTreeMap<String, Arc<crate::byte_stream::Pipe>>>,
    pub context: Arc<Context>,
    #[cfg(test)]
    pub filesystem: Arc<Context>,
    tickets: Mutex<BTreeMap<String, Ticket>>,
    next: AtomicU64,
    pub(crate) endpoint: String,
    uploads: Mutex<BTreeMap<String, Upload>>,
}

#[derive(Clone)]
pub struct StreamAccess {
    required_scopes: Option<Arc<[String]>>,
    pub subject: ActorRef,
    /// Finite downloads inherit the resolving reader's control-connection lifetime.
    pub consumer_link: Option<smol::channel::Sender<crate::runtime::Outbound>>,
    pub target: ActorRef,
    pub action: String,
    name: String,
    created: Instant,
}

impl Streams {
    pub fn is_upload(&self, name: &str) -> bool {
        self.uploads.lock().unwrap().contains_key(name)
    }
    pub fn require_upload_owner(&self, name: &str, subject: &ActorRef) -> Result<()> {
        let admin = self
            .context
            .host
            .authorization
            .policy
            .lock()
            .unwrap()
            .is_admin(&subject.id);
        let uploads = self.uploads.lock().unwrap();
        let upload = uploads.get(name).ok_or("unknown upload")?;
        if admin || upload.owner.as_ref() == Some(subject) {
            Ok(())
        } else {
            Err("PermissionDenied: upload belongs to another caller".into())
        }
    }
    pub fn authorize_access(&self, access: &StreamAccess) -> Result<()> {
        if self.media.resource(&access.name).is_ok() {
            self.context
                .host
                .authorization
                .require_host(&access.subject.id, "stream.transfer")?;
        }
        if access.consumer_link.as_ref().is_some_and(|s| s.is_closed())
            || !self.context.host.owner_present(&access.subject)
        {
            return Err("PermissionDenied: stream caller is no longer present".into());
        }
        if let Some(scopes) = &access.required_scopes {
            if !self.context.host.owner_present(&access.target) {
                return Err("PermissionDenied: snapshot source is no longer present".into());
            }
            let policy = self.context.host.authorization.policy.lock().unwrap();
            for scope in scopes.iter() {
                policy.check(&access.subject.id, "read", scope).require()?;
                policy
                    .check(&access.subject.id, "replicate", scope)
                    .require()?;
            }
            drop(policy);
            self.context
                .host
                .authorization
                .require_host(&access.subject.id, "stream.transfer")?;
        }
        if access.target == access.subject {
            return Ok(());
        }
        self.context.host.authorization.require_message(
            &access.subject.id,
            &access.target,
            &access.action,
        )
    }
    pub fn access_ticket(&self, name: &str, subject: &ActorRef) -> Result<String> {
        let admin = self
            .context
            .host
            .authorization
            .policy
            .lock()
            .unwrap()
            .is_admin(&subject.id);
        let mut consumer_link = None;
        let mut required_scopes = None;
        let claim = if let Some(ticket) = self.tickets.lock().unwrap().get(name) {
            if ticket.required_scopes.is_some() && ticket.request.from != *subject {
                return Err("PermissionDenied: snapshot belongs to another caller".into());
            }
            required_scopes = ticket.required_scopes.clone();
            if !admin && ticket.request.from != *subject && ticket.producer.actor != *subject {
                return Err("PermissionDenied: stream belongs to another request".into());
            }
            consumer_link = self.context.host.consumer_link(subject)?;
            (
                ticket.producer.actor.clone(),
                ticket.request.message.kind.clone(),
            )
        } else if let Some(upload) = self.uploads.lock().unwrap().get(name) {
            if !admin && upload.owner.as_ref() != Some(subject) {
                return Err("PermissionDenied: upload belongs to another caller".into());
            }
            (self.context.actor.clone(), "create-upload".into())
        } else if let Some((owner, factory, action)) = self.pipe_owners.lock().unwrap().get(name) {
            if !admin && owner != subject {
                return Err("PermissionDenied: pipe belongs to another caller".into());
            }
            consumer_link = self.context.host.consumer_link(subject)?;
            (factory.clone(), action.clone())
        } else if let Ok(resource) = self.media.check(&self.context, name, subject) {
            (resource.producer.clone(), resource.action.clone())
        } else {
            return Err("unknown, expired or consumed stream".into());
        };
        let access = StreamAccess {
            required_scopes,
            subject: subject.clone(),
            consumer_link,
            target: claim.0,
            action: claim.1,
            name: name.into(),
            created: Instant::now(),
        };
        self.authorize_access(&access)?;
        let mut random = [0u8; 32];
        getrandom::fill(&mut random).map_err(|e| e.to_string())?;
        let token = random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let mut pending = self.access.lock().unwrap();
        pending.retain(|_, a| a.created.elapsed() < Duration::from_secs(30));
        if pending.len() >= 4096 {
            return Err("stream access ticket capacity reached".into());
        }
        pending.insert(token.clone(), access);
        Ok(token)
    }
    pub fn claim_access(&self, name: &str, ticket: Option<&str>) -> Result<Option<StreamAccess>> {
        let Some(ticket) = ticket else {
            if self.context.host.trusted_peers.load(Ordering::Relaxed) {
                return Ok(None);
            }
            return Err("PermissionDenied: a stream access ticket is required".into());
        };
        let access = self
            .access
            .lock()
            .unwrap()
            .remove(ticket)
            .ok_or("PermissionDenied: invalid or consumed stream access ticket")?;
        if access.name != name || access.created.elapsed() >= Duration::from_secs(30) {
            return Err("PermissionDenied: stream access ticket expired or mismatched".into());
        }
        self.authorize_access(&access)?;
        Ok(Some(access))
    }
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
                owner: None,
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

    /// Publish bytes using the named-stream service, retaining the actual producer
    /// for transfer activity and completion counters.
    pub fn register_bytes_for(
        &self,
        bytes: Vec<u8>,
        cause: &Envelope,
        entry: &str,
        producer: Arc<Context>,
    ) -> Result<StreamRef> {
        self.spool_bytes(bytes, cause, entry, producer, None)
    }

    /// Same recipient-only transfer checks as a snapshot, with no graph scopes.
    pub fn register_private_bytes(
        &self,
        bytes: Vec<u8>,
        cause: &Envelope,
        entry: &str,
        producer: Arc<Context>,
    ) -> Result<StreamRef> {
        self.spool_bytes(bytes, cause, entry, producer, Some(Arc::from([])))
    }

    fn spool_bytes(
        &self,
        bytes: Vec<u8>,
        cause: &Envelope,
        entry: &str,
        producer: Arc<Context>,
        required_scopes: Option<Arc<[String]>>,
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
            required_scopes,
        )
    }

    /// Publish a spooled export bound to the requester and every represented scope.
    #[cfg(feature = "graph")]
    pub fn register_snapshot(
        &self,
        file: std::fs::File,
        cause: &Envelope,
        producer: Arc<Context>,
        resources: Vec<String>,
    ) -> Result<StreamRef> {
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        self.register_for(
            File::from_std(file),
            size,
            cause,
            "graph snapshot",
            producer,
            Some(resources.into()),
        )
    }
    fn prune(tickets: &mut BTreeMap<String, Ticket>) {
        tickets.retain(|_, ticket| ticket.created.elapsed() < Duration::from_secs(30));
    }

    fn register_for(
        &self,
        file: File,
        size: u64,
        request: &Envelope,
        entry: &str,
        producer: Arc<Context>,
        required_scopes: Option<Arc<[String]>>,
    ) -> Result<StreamRef> {
        let mut tickets = self.tickets.lock().unwrap();
        Self::prune(&mut tickets);
        if tickets.len() >= TICKET_LIMIT {
            return Err("stream registry full".into());
        }
        let public = required_scopes.is_none();
        let name = if public {
            format!(
                "{}/{}",
                self.context.actor.address,
                self.next.fetch_add(1, Ordering::Relaxed)
            )
        } else {
            let mut nonce = [0; 16];
            getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
            let kind = if required_scopes.as_deref() == Some(&[]) {
                "private"
            } else {
                "graph"
            };
            format!(
                "{}/{kind}-{:032x}",
                self.context.actor.address,
                u128::from_le_bytes(nonce)
            )
        };
        tickets.insert(
            name.clone(),
            Ticket {
                required_scopes,
                producer,
                file,
                size,
                request: request.clone(),
                entry: entry.into(),
                created: Instant::now(),
            },
        );
        if public {
            self.update_state(Self::public_count(&tickets), request);
        }
        Ok(StreamRef { name })
    }
    /// Remove unconsumed streams retained for a closing producer. A transfer
    /// which already took its ticket owns it until completion or disconnect.
    pub fn revoke_producer(&self, producer: &aos_core::ActorRef, cause: &Envelope) {
        let count = {
            let mut tickets = self.tickets.lock().unwrap();
            tickets.retain(|_, ticket| &ticket.producer.actor != producer);
            Self::public_count(&tickets)
        };
        self.update_state(count, cause);
    }
    pub fn take(&self, name: &str, access: Option<&StreamAccess>) -> Result<Ticket> {
        let mut tickets = self.tickets.lock().unwrap();
        Self::prune(&mut tickets);
        if let Some(ticket) = tickets.get(name)
            && ticket.required_scopes.is_some()
        {
            let access = access
                .filter(|a| {
                    a.name == name
                        && a.subject == ticket.request.from
                        && a.target == ticket.producer.actor
                        && a.required_scopes == ticket.required_scopes
                })
                .ok_or("PermissionDenied: snapshot transfer requires its recipient ticket")?;
            self.authorize_access(access)?;
        }
        let ticket = tickets
            .remove(name)
            .ok_or("unknown, expired or consumed stream")?;
        if ticket.required_scopes.is_none() {
            self.update_state(Self::public_count(&tickets), &ticket.request);
        }
        Ok(ticket)
    }
    fn public_count(tickets: &BTreeMap<String, Ticket>) -> usize {
        tickets
            .values()
            .filter(|ticket| ticket.required_scopes.is_none())
            .count()
    }
    fn update_state(&self, pending: usize, cause: &Envelope) {
        self.context
            .change_state(json!({"pending":pending,"limit":TICKET_LIMIT}), cause);
    }
    pub fn activity(&self, phase: &str, detail: &str, ticket: &Ticket) {
        if ticket.required_scopes.is_some() {
            return;
        }
        activity(
            &ticket.producer,
            phase,
            detail,
            &ticket.request,
            Some(&ticket.entry),
        );
    }
    pub fn terminal(&self, ticket: &Ticket, success: bool, detail: &str) {
        if ticket.required_scopes.is_some() {
            return;
        }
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
    for (name, text) in [
        (
            "tmp",
            "Create an independent writable temporary filesystem; returns its actor address",
        ),
        (
            "tmp.close",
            "Close a temporary filesystem and remove its files",
        ),
    ] {
        description["messages"][name] =
            schema::definition(&["incoming"], schema::object(json!({}), &[]), text);
    }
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

fn mount_description(writable: bool) -> Value {
    let mut desc = description();
    desc["description"] = json!(format!(
        "Scoped filesystem ({}). Root-relative paths; list/open for binary reads; read-lines/glob/grep return text streams. Writes consume completed uploads. Symlinks are excluded.",
        if writable { "read/write" } else { "read-only" }
    ));
    desc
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
    let desc = mount_description(writable);
    let (filesystem, inbox) = host.register(
        &host.address("filesystem"),
        false,
        desc,
        json!({"lists":0,"streams":0,"sourcesFinished":0,"sourcesFailed":0}),
    )?;
    outbox::start(host, &filesystem)?;
    let stream_description = schema::description(
        "streams",
        "Resolves finite file transfers, uploads and ongoing process byte pipes to separate binary WebSocket channels.",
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
                        json!({"name":{"type":"string"},"endpoint":{"type":"string"},"ticket":{"type":"string"}}),
                        &["name", "endpoint"],
                    ),
                    "Native transport endpoint; the resource identity remains its name",
                ),
            ),
        ]),
    );
    let mut stream_description = stream_description;
    stream_description["messages"]
        .as_object_mut()
        .unwrap()
        .extend(crate::media::Media::descriptions());
    let (service, service_inbox) = host.register(
        &host.address("_streams"),
        true,
        stream_description,
        json!({"pending":0,"limit":TICKET_LIMIT}),
    )?;
    outbox::start(host, &service)?;
    let streams = Arc::new(Streams {
        media: crate::media::Media::default(),
        pipe_owners: Mutex::new(BTreeMap::new()),
        access: Mutex::new(BTreeMap::new()),
        pipes: Mutex::new(BTreeMap::new()),
        context: service.clone(),
        #[cfg(test)]
        filesystem: filesystem.clone(),
        tickets: Mutex::new(BTreeMap::new()),
        next: AtomicU64::new(1),
        endpoint,
        uploads: Mutex::new(BTreeMap::new()),
    });
    let service_streams = streams.clone();
    crate::media::Media::watch(&streams);
    smol::spawn(async move {
        while let Ok(message) = service_inbox.recv().await {
            if message.message.kind.starts_with("stream.") {
                let streams = service_streams.clone();
                let service = service.clone();
                smol::spawn(async move {
                    let result = async {
                        service.validate(&message)?;
                        crate::media::Media::handle(&streams, &service, &message).await
                    }
                    .await;
                    match result {
                        Ok(value) => {
                            if !matches!(
                                message.message.kind.as_str(),
                                "stream.describe" | "stream.webrtc.status"
                            ) {
                                activity(
                                    &service,
                                    &message.message.kind,
                                    "Stream operation accepted",
                                    &message,
                                    None,
                                );
                                service.mutate_state(&message, |state| {
                                    state["mediaResources"] =
                                        json!(streams.media.resources.lock().unwrap().len())
                                });
                            }
                            let _ = service.reply(&message, "stream.result", value);
                        }
                        Err(error) => service.error(&message, "stream-failed", error),
                    }
                })
                .detach();
                continue;
            }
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
                    if let Some(upload) = service_streams
                        .uploads
                        .lock()
                        .unwrap()
                        .get_mut(&reference.name)
                    {
                        upload.owner = Some(message.from.clone());
                    }
                    return service.reply(&message, "upload", json!(reference));
                }
                let name = message.message.payload["name"].as_str().unwrap();
                let ticket = service_streams.access_ticket(name, &message.from)?;
                service.reply(
                    &message,
                    "resolved",
                    json!({"name":name,"endpoint":service_streams.endpoint,"ticket":ticket}),
                )
            })();
            if let Err(error) = result {
                service.error(&message, "unknown-stream", error);
            }
        }
    })
    .detach();
    run_mount(
        filesystem,
        inbox,
        dir,
        writable,
        streams.clone(),
        None,
        None,
    )?;
    Ok(streams)
}

/// A normal filesystem actor over an independent root. Persistent mounts use
/// host configuration; temporary mounts are owned by the opening actor instance.
pub fn mount(
    host: &Arc<Host>,
    address: &str,
    root: &Path,
    writable: bool,
    streams: Arc<Streams>,
    owner: Option<aos_core::ActorRef>,
    temporary: Option<std::path::PathBuf>,
) -> Result<()> {
    let dir = Arc::new(
        Dir::open_ambient_dir(root, cap_std::ambient_authority()).map_err(|e| e.to_string())?,
    );
    let (actor, inbox) = host.register(
        address,
        true,
        mount_description(writable),
        json!({"lists":0,"streams":0,"sourcesFinished":0,"sourcesFailed":0,"writable":writable}),
    )?;
    if let Err(error) = outbox::start(host, &actor) {
        let _ = host.remove(&actor.actor);
        return Err(error);
    }
    run_mount(actor, inbox, dir, writable, streams, owner, temporary)
}
fn run_mount(
    filesystem: Arc<Context>,
    inbox: crate::delivery::Inbox,
    dir: Arc<Dir>,
    writable: bool,
    streams: Arc<Streams>,
    owner: Option<aos_core::ActorRef>,
    temporary: Option<std::path::PathBuf>,
) -> Result<()> {
    let fs_streams = streams.clone();
    smol::spawn(async move {
        let mut closing = None;
        loop {
            let message = if let Some(owner) = &owner {
                if !filesystem.host.owner_present(owner) {
                    break;
                }
                match smol::future::race(async { inbox.recv().await.ok() }, async {
                    filesystem.host.owner_gone(owner).await;
                    None
                })
                .await
                {
                    Some(message) => message,
                    None => break,
                }
            } else {
                match inbox.recv().await {
                    Ok(message) => message,
                    Err(_) => break,
                }
            };
            if let Some(owner) = &owner
                && message.from != *owner
            {
                filesystem.error(
                    &message,
                    "filesystem-failed",
                    "temporary folder belongs to its opener",
                );
                continue;
            }
            if let Err(error) = filesystem.validate(&message) {
                filesystem.error(&message, "invalid-message", error);
                continue;
            }
            if message.message.kind == "tmp.close" && owner.is_some() {
                closing = Some(message);
                break;
            }
            if message.message.kind == "tmp" {
                let result = (|| -> Result<String> {
                    filesystem.validate(&message)?;
                    if owner.is_some() {
                        return Err("request temporary folders from the root filesystem".into());
                    }
                    if filesystem
                        .host
                        .records()
                        .iter()
                        .filter(|r| {
                            r.actor
                                .address
                                .starts_with(&format!("{}/_tmp-", filesystem.actor.address))
                                && !r.actor.address.ends_with("/_events")
                                && !r.actor.address.ends_with("/_state-changes")
                        })
                        .count()
                        >= 64
                    {
                        return Err("temporary folder limit reached".into());
                    }
                    let temporary = tempfile::tempdir().map_err(|e| e.to_string())?;
                    let address = format!(
                        "{}/_tmp-{}",
                        filesystem.actor.address,
                        fs_streams.next.fetch_add(1, Ordering::Relaxed)
                    );
                    mount(
                        &filesystem.host,
                        &address,
                        temporary.path(),
                        true,
                        fs_streams.clone(),
                        Some(message.from.clone()),
                        Some(temporary.path().to_owned()),
                    )?;
                    // The mounted actor owns cleanup; retaining the directory avoids early removal.
                    let _ = temporary.keep();
                    Ok(address)
                })();
                match result {
                    Ok(address) => {
                        let _ =
                            filesystem.reply(&message, "file-result", json!({"address":address}));
                    }
                    Err(error) => filesystem.error(&message, "filesystem-failed", error),
                };
                continue;
            }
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
                        let name = payload["stream"]["name"].as_str().unwrap();
                        fs_streams
                            .require_upload_owner(name, &message.from)
                            .and_then(|()| fs_streams.consume_upload(name))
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
                            fs_streams.register_bytes_for(
                                bytes,
                                &message,
                                message.message.payload["entry"]
                                    .as_str()
                                    .unwrap_or(&operation),
                                filesystem.clone()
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
                    match fs_streams.register_for(
                        file,
                        size,
                        &message,
                        entry.as_deref().unwrap(),
                        filesystem.clone(),
                        None,
                    ) {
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
        if let Some(path) = temporary {
            let cause = filesystem.host.envelope(
                &filesystem.actor,
                &filesystem.actor.address,
                "tmp.close",
                json!({}),
                None,
                false,
            );
            fs_streams.revoke_producer(&filesystem.actor, &cause);
            for suffix in ["_events", "_state-changes"] {
                if let Ok(record) = filesystem
                    .host
                    .record(&format!("{}/{suffix}", filesystem.actor.address))
                {
                    let _ = filesystem.host.remove(&record.actor);
                }
            }
            let cleanup =
                smol::unblock(move || std::fs::remove_dir_all(path).map_err(|e| e.to_string()))
                    .await;
            if let Some(request) = closing {
                match cleanup {
                    Ok(()) => {
                        let _ = filesystem.reply(&request, "file-result", json!({"closed":true}));
                    }
                    Err(error) => filesystem.error(&request, "cleanup-failed", error),
                }
            } else if let Err(error) = cleanup {
                eprintln!("temporary filesystem cleanup failed: {error}");
            }
            let _ = filesystem.host.remove(&filesystem.actor);
        }
    })
    .detach();
    Ok(())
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
        let host = Host::new_trusted("/source");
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
        let ticket = streams.take(&reference.name, None).unwrap();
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
