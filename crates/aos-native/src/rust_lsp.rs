//! Complete JSON-RPC/LSP forwarding for one rust-analyzer process per project actor.
//! See ../RUST_LSP.md for session ownership, asynchronous replies and size bounds.
use crate::{
    filesystem::Streams,
    outbox,
    runtime::{Context, Host, Result, deadline},
};
use aos_core::{ActorRef, Envelope, schema};
use serde_json::{Value, json};
use smol::{
    channel::{Receiver, Sender, bounded},
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    process::{Command, Stdio},
};
use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const FRAME_LIMIT: usize = 4 * 1024 * 1024;
const INLINE_LIMIT: usize = 24 * 1024;
const PENDING_LIMIT: usize = 128;
const CHILD_LIMIT: usize = 8;
const CLOSE_GRACE: Duration = Duration::from_secs(5);

pub fn payload_schema() -> Value {
    json!({"oneOf":[schema::object(json!({"message":{"type":"object"}}), &["message"]),schema::object(json!({"stream":schema::stream_ref()}), &["stream"]) ]})
}
fn activity_definition() -> Value {
    schema::definition(
        &["outgoing"],
        schema::activity_schema(),
        "LSP lifecycle and frame metadata; no document contents",
    )
}
pub fn description() -> Value {
    schema::description(
        "rust-lsp-factory",
        "Opens Rust projects under the configured root as independent rust-analyzer child actors.",
        BTreeMap::from([
            (
                "lsp.open".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(
                        json!({"project":{"type":"string"},"name":{"type":"string","minLength":1,"maxLength":64}}),
                        &["project", "name"],
                    ),
                    "Open one native project; caller owns the returned LSP conversation",
                ),
            ),
            (
                "lsp.opened".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"address":{"type":"string"},"rootUri":{"type":"string"},"pid":{"type":"integer"}}),
                        &["address", "rootUri", "pid"],
                    ),
                    "Child address and native LSP workspace URI; not a portable filesystem reference",
                ),
            ),
            ("activity".into(), activity_definition()),
        ]),
    )
}
pub fn child_description() -> Value {
    schema::description(
        "rust-lsp",
        "Bidirectional rust-analyzer LSP session. lsp.send accepts any JSON-RPC method, notification or response; later lsp.message messages go to the opening actor. Large JSON uses named byte streams. See RUST_LSP.md.",
        BTreeMap::from([
            (
                "lsp.send".into(),
                schema::definition(
                    &["incoming"],
                    payload_schema(),
                    "Queue a client JSON-RPC object inline or as a completed JSON upload",
                ),
            ),
            (
                "lsp.accepted".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(json!({"queued":{"const":true}}), &["queued"]),
                    "Accepted into bounded writer queue; not LSP completion",
                ),
            ),
            (
                "lsp.message".into(),
                schema::definition(
                    &["outgoing"],
                    payload_schema(),
                    "An unchanged server JSON-RPC object, including server requests and diagnostics",
                ),
            ),
            (
                "lsp.close".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({}), &[]),
                    "Perform LSP shutdown then exit; force termination after five seconds",
                ),
            ),
            (
                "lsp.closed".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"forced":{"type":"boolean"},"success":{"type":"boolean"}}),
                        &["forced", "success"],
                    ),
                    "Process reaped and child removed; forced indicates grace period expired",
                ),
            ),
            (
                "lsp.terminated".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"forced":{"type":"boolean"},"success":{"type":"boolean"},"reason":{"type":"string"}}),
                        &["forced", "success", "reason"],
                    ),
                    "Session ended; pending requests have explicit failure responses",
                ),
            ),
            ("activity".into(), activity_definition()),
        ]),
    )
}
fn activity(ctx: &Context, cause: &Envelope, phase: &str, detail: &str, data: Value) {
    ctx.publish("activity",json!({"phase":phase,"detail":detail,"requester":cause.from,"request":cause.id,"entry":null,"data":data}),cause);
}
fn frame_summary(value: &Value) -> Value {
    json!({"method":value.get("method"),"id":value.get("id"),"errorCode":value.get("error").and_then(|e| e.get("code")),"bytes":serde_json::to_vec(value).map_or(0,|v|v.len())})
}
fn cleanup(ctx: &Context, feeds: &[Arc<Context>]) {
    for feed in feeds {
        let _ = ctx.host.remove(&feed.actor);
    }
    let _ = ctx.host.remove(&ctx.actor);
}
type Registered = (Arc<Context>, crate::delivery::Inbox, Vec<Arc<Context>>);
fn register(
    host: &Arc<Host>,
    address: &str,
    description: Value,
    state: Value,
) -> Result<Registered> {
    let (ctx, inbox) = host.register(address, false, description, state)?;
    match outbox::start(host, &ctx) {
        Ok(feeds) => Ok((ctx, inbox, feeds)),
        Err(error) => {
            // outbox::start rolls back only its own partial registrations.
            let _ = host.remove(&ctx.actor);
            Err(error)
        }
    }
}
fn project_root(root: &Path, relative: &str) -> Result<PathBuf> {
    let path = Path::new(relative);
    if path
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err("project must be root-relative without traversal".into());
    }
    let resolved = root
        .join(path)
        .canonicalize()
        .map_err(|e| format!("open project: {e}"))?;
    if !resolved.starts_with(root) || !resolved.is_dir() {
        return Err("project must be a directory under the configured root".into());
    }
    Ok(resolved)
}

pub struct Running {
    stop: Sender<()>,
    done: Receiver<()>,
}
impl Running {
    pub async fn shutdown(self) -> Result<()> {
        let _ = self.stop.try_send(());
        deadline(Duration::from_secs(8), async {
            self.done.recv().await.map_err(|e| e.to_string())
        })
        .await
    }
}
struct Session {
    actor: ActorRef,
    stop: Sender<()>,
    done: Receiver<()>,
}

pub fn start(
    host: &Arc<Host>,
    root: &Path,
    server: &Path,
    streams: Arc<Streams>,
) -> Result<Running> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err("configured LSP root must be a directory".into());
    }
    // Resolve explicit paths before switching the subprocess cwd to a project.
    let server = if server.components().count() > 1 {
        server
            .canonicalize()
            .map_err(|e| format!("server executable: {e}"))?
    } else {
        server.to_path_buf()
    };
    let (ctx, inbox, feeds) = register(
        host,
        &host.address("rust/lsp"),
        description(),
        json!({"phase":"running","children":0,"opened":0}),
    )?;
    let (stop, stopping) = bounded(1);
    let (done, finished) = bounded(1);
    let (completed, completions) = bounded::<(String, String)>(CHILD_LIMIT);
    smol::spawn(async move {
        let mut children = BTreeMap::<String, Session>::new();
        loop {
            enum Input {
                Message(crate::delivery::Delivery),
                Finished((String, String)),
                Stop,
            }
            let next = smol::future::race(
                async {
                    match inbox.recv().await {
                        Ok(m) => Input::Message(m),
                        Err(_) => Input::Stop,
                    }
                },
                smol::future::race(
                    async {
                        match completions.recv().await {
                            Ok(n) => Input::Finished(n),
                            Err(_) => Input::Stop,
                        }
                    },
                    async {
                        let _ = stopping.recv().await;
                        Input::Stop
                    },
                ),
            )
            .await;
            match next {
                Input::Stop => break,
                Input::Finished((name, id)) => {
                    if children
                        .get(&name)
                        .is_some_and(|child| child.actor.id == id)
                    {
                        children.remove(&name);
                    }
                    let cause = ctx.host.envelope(
                        &ctx.actor,
                        &ctx.actor.address,
                        "health",
                        json!({}),
                        None,
                        false,
                    );
                    ctx.mutate_state(&cause, |s| s["children"] = json!(children.len()));
                }
                Input::Message(message) => {
                    match ctx.validate(&message).and_then(|()| ctx.common(&message)) {
                        Ok(true) => continue,
                        Err(e) => {
                            ctx.error(&message, "invalid-message", e);
                            continue;
                        }
                        Ok(false) => {}
                    }
                    let result: Result<()> = (|| {
                        let name = message.message.payload["name"]
                            .as_str()
                            .ok_or("missing name")?;
                        if !aos_core::routing::valid_segment(name) || name.starts_with('_') {
                            return Err("child name must be one nonreserved actor segment".into());
                        }
                        children.retain(|_, child| {
                            ctx.host
                                .record(&child.actor.address)
                                .is_ok_and(|r| r.actor == child.actor)
                        });
                        if children.len() >= CHILD_LIMIT {
                            return Err("LSP child limit reached".into());
                        }
                        if children.contains_key(name) {
                            return Err("child name is already open".into());
                        }
                        let project = project_root(
                            &root,
                            message.message.payload["project"]
                                .as_str()
                                .ok_or("missing project")?,
                        )?;
                        let root_uri = url::Url::from_directory_path(&project)
                            .map_err(|_| "project path cannot become a file URI")?
                            .to_string();
                        let address = format!("{}/{name}", ctx.actor.address);
                        let (session, pid) = start_session(
                            &ctx.host,
                            &address,
                            &project,
                            &server,
                            streams.clone(),
                            message.envelope(),
                        )?;
                        if let Err(error) = ctx.reply(
                            &message,
                            "lsp.opened",
                            json!({"address":address,"rootUri":root_uri,"pid":pid}),
                        ) {
                            let _ = session.stop.try_send(());
                            return Err(error);
                        }
                        let waiting = session.done.clone();
                        let completed = completed.clone();
                        let name_owned = name.to_owned();
                        let actor_id = session.actor.id.clone();
                        smol::spawn(async move {
                            let _ = waiting.recv().await;
                            let _ = completed.send((name_owned, actor_id)).await;
                        })
                        .detach();
                        children.insert(name.into(), session);
                        ctx.mutate_state(&message, |s| {
                            s["children"] = json!(children.len());
                            s["opened"] = json!(s["opened"].as_u64().unwrap() + 1);
                        });
                        activity(
                            &ctx,
                            &message,
                            "lsp.opened",
                            "Rust language-server child started",
                            json!({"address":address,"pid":pid}),
                        );
                        Ok(())
                    })();
                    if let Err(error) = result {
                        ctx.error(&message, "lsp-open-failed", error);
                    }
                }
            }
        }
        for child in children.values() {
            let _ = child.stop.try_send(());
        }
        // Completion receivers are shared with the factory's retirement tasks;
        // channel close also signals that the child completed its cleanup.
        for (_, child) in children {
            let _ = child.done.recv().await;
        }
        cleanup(&ctx, &feeds);
        let _ = done.send(()).await;
    })
    .detach();
    Ok(Running {
        stop,
        done: finished,
    })
}

#[derive(Debug)]
enum BackendEvent {
    Frame(Value),
    Failed(String),
}
struct Backend {
    input: Sender<Value>,
    events: Receiver<BackendEvent>,
    stop: Sender<()>,
    done: Receiver<Result<bool>>,
    pid: u32,
}
async fn read_frame(reader: &mut (impl AsyncRead + Unpin)) -> Result<Option<Value>> {
    let mut header = Vec::new();
    loop {
        let mut byte = [0];
        let count = reader.read(&mut byte).await.map_err(|e| e.to_string())?;
        if count == 0 {
            return if header.is_empty() {
                Ok(None)
            } else {
                Err("LSP disconnected within a header".into())
            };
        }
        header.push(byte[0]);
        if header.len() > 8192 {
            return Err("LSP header exceeds 8 KiB".into());
        }
        if header.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    if !header.is_ascii() {
        return Err("LSP header must be ASCII".into());
    }
    let header = std::str::from_utf8(&header).map_err(|_| "LSP header must be ASCII")?;
    let mut length = None;
    for line in header.trim_end().split("\r\n") {
        let (key, value) = line.split_once(':').ok_or("malformed LSP header")?;
        if key.eq_ignore_ascii_case("Content-Length") {
            if length.is_some() {
                return Err("duplicate LSP Content-Length".into());
            }
            length = Some(
                value
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| "invalid LSP Content-Length")?,
            );
        }
    }
    let length = length.ok_or("missing LSP Content-Length")?;
    if length > FRAME_LIMIT {
        return Err("LSP frame exceeds 4 MiB".into());
    }
    let mut body = vec![0; length];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|e| format!("LSP body interrupted: {e}"))?;
    let value: Value =
        serde_json::from_slice(&body).map_err(|e| format!("invalid LSP JSON: {e}"))?;
    validate_rpc(&value)?;
    Ok(Some(value))
}
async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > FRAME_LIMIT {
        return Err("LSP frame exceeds 4 MiB".into());
    }
    writer
        .write_all(format!("Content-Length: {}\r\n\r\n", bytes.len()).as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    writer.write_all(&bytes).await.map_err(|e| e.to_string())?;
    writer.flush().await.map_err(|e| e.to_string())
}
fn rpc_id(value: &Value) -> Result<String> {
    if value.is_string() || value.is_i64() || value.is_u64() {
        Ok(value.to_string())
    } else {
        Err("JSON-RPC id must be a string or integer".into())
    }
}
fn validate_rpc(value: &Value) -> Result<()> {
    if !value.is_object() || value["jsonrpc"] != "2.0" {
        return Err("expected one JSON-RPC 2.0 object, not a batch".into());
    }
    if let Some(method) = value.get("method") {
        if !method.as_str().is_some_and(|s| !s.is_empty())
            || value.get("result").is_some()
            || value.get("error").is_some()
        {
            return Err("malformed JSON-RPC method".into());
        }
        if let Some(id) = value.get("id") {
            rpc_id(id)?;
        }
    } else {
        let id = value.get("id").ok_or("JSON-RPC response needs id")?;
        if !id.is_null() {
            rpc_id(id)?;
        }
        if value.get("result").is_some() == value.get("error").is_some() {
            return Err("response needs exactly one result or error".into());
        }
        if let Some(error) = value.get("error")
            && (!error["code"].is_i64() || !error["message"].is_string())
        {
            return Err("malformed JSON-RPC error".into());
        }
    }
    Ok(())
}
fn backend(server: &Path, project: &Path) -> Result<Backend> {
    let mut child = Command::new(server)
        .current_dir(project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("start rust-analyzer: {e}"))?;
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or("missing LSP stdin")?;
    let stdout = child.stdout.take().ok_or("missing LSP stdout")?;
    let (input, commands) = bounded::<Value>(32);
    let (events, received) = bounded(64);
    let errors = events.clone();
    let writer = smol::spawn(async move {
        while let Ok(value) = commands.recv().await {
            if let Err(error) = write_frame(&mut stdin, &value).await {
                let _ = errors.send(BackendEvent::Failed(error)).await;
                break;
            }
        }
    });
    let reader = smol::spawn(async move {
        let mut reader = BufReader::new(stdout);
        loop {
            let event = match read_frame(&mut reader).await {
                Ok(Some(value)) => BackendEvent::Frame(value),
                Ok(None) => BackendEvent::Failed("LSP stdout closed".into()),
                Err(error) => BackendEvent::Failed(error),
            };
            let terminal = matches!(event, BackendEvent::Failed(_));
            if events.send(event).await.is_err() || terminal {
                break;
            }
        }
    });
    let (stop, stopping) = bounded(1);
    let (done, finished) = bounded(1);
    smol::spawn(async move {
        let result = smol::future::race(
            async {
                child
                    .status()
                    .await
                    .map(|s| s.success())
                    .map_err(|e| e.to_string())
            },
            async {
                let _ = stopping.recv().await;
                Err("process stop requested".into())
            },
        )
        .await;
        let result = if result.is_err() {
            let _ = child.kill();
            child
                .status()
                .await
                .map(|s| s.success())
                .map_err(|e| e.to_string())
        } else {
            result
        };
        // Dropping these tasks closes both pipes, even if queues were full.
        drop(writer);
        drop(reader);
        let _ = done.send(result).await;
    })
    .detach();
    Ok(Backend {
        input,
        events: received,
        stop,
        done: finished,
        pid,
    })
}

struct PendingRequest {
    cause: crate::delivery::Delivery,
    method: String,
}
struct SessionState {
    pending: BTreeMap<String, PendingRequest>,
    server_pending: BTreeMap<String, Value>,
    owner: ActorRef,
    opening: Envelope,
    closing: Option<(crate::delivery::Delivery, Instant)>,
    shutdown_id: String,
    shutdown_seen: bool,
    exit_sent: bool,
    exit_started: Option<Instant>,
}
fn output(
    ctx: &Arc<Context>,
    streams: &Streams,
    value: Value,
    cause: &Envelope,
    owner: &ActorRef,
) -> Result<()> {
    let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    let payload = if bytes.len() > INLINE_LIMIT {
        let stream = streams.register_bytes_for(bytes, cause, "lsp-json", ctx.clone())?;
        json!({"stream":stream})
    } else {
        json!({"message":value})
    };
    ctx.send(&owner.address, "lsp.message", payload, Some(cause))
}
fn send_client(
    ctx: &Context,
    streams: &Streams,
    backend: &Backend,
    state: &mut SessionState,
    request: &crate::delivery::Delivery,
) -> Result<()> {
    if request.from != state.owner {
        return Err("LSP conversation belongs to its opening actor instance".into());
    }
    let value = if let Some(stream) = request.message.payload.get("stream") {
        let bytes =
            streams.consume_upload(stream["name"].as_str().ok_or("missing stream name")?)?;
        serde_json::from_slice(&bytes).map_err(|e| format!("invalid uploaded JSON: {e}"))?
    } else {
        request.message.payload["message"].clone()
    };
    validate_rpc(&value)?;
    if serde_json::to_vec(&value).map_err(|e| e.to_string())?.len() > FRAME_LIMIT {
        return Err("LSP frame exceeds 4 MiB".into());
    }
    let id = value
        .get("id")
        .filter(|id| !id.is_null())
        .map(rpc_id)
        .transpose()?;
    let method = value.get("method").and_then(Value::as_str);
    if state.closing.is_some() && method.is_some() {
        return Err("LSP session is closing; only server-request responses remain accepted".into());
    }
    if let Some(id) = id.as_ref() {
        if method.is_some() {
            if state.pending.contains_key(id)
                || value["id"].as_str() == Some(state.shutdown_id.as_str())
            {
                return Err("duplicate or reserved client request id".into());
            }
            if state.pending.len() >= PENDING_LIMIT {
                return Err("too many pending LSP client requests".into());
            }
        } else if !state.server_pending.contains_key(id) {
            return Err("response id has no pending server request".into());
        }
    }
    backend
        .input
        .try_send(value.clone())
        .map_err(|e| format!("LSP writer queue unavailable: {e}"))?;
    if let Some(id) = id {
        if let Some(method) = method {
            state.pending.insert(
                id,
                PendingRequest {
                    cause: request.clone(),
                    method: method.to_owned(),
                },
            );
        } else {
            state.server_pending.remove(&id);
        }
    }
    if method == Some("exit") {
        state.exit_sent = true;
        state.exit_started = Some(Instant::now());
    }
    ctx.mutate_state(request, |s| {
        s["sent"] = json!(s["sent"].as_u64().unwrap() + 1);
        s["pendingRequests"] = json!(state.pending.len());
        s["serverRequests"] = json!(state.server_pending.len());
        if method == Some("initialized") {
            s["phase"] = json!("initialized");
        }
    });
    activity(
        ctx,
        request,
        "lsp.sent",
        "Queued client protocol frame",
        frame_summary(&value),
    );
    ctx.reply(request, "lsp.accepted", json!({"queued":true}))
}
fn receive_server(
    ctx: &Arc<Context>,
    streams: &Streams,
    backend: &Backend,
    state: &mut SessionState,
    value: Value,
) -> Result<()> {
    let mut cause = state.opening.clone();
    let mut delivery = None;
    if value.get("method").is_some() {
        if let Some(id) = value.get("id") {
            let key = rpc_id(id)?;
            if state.server_pending.contains_key(&key)
                || state.server_pending.len() >= PENDING_LIMIT
            {
                return Err("duplicate or excessive server request ids".into());
            }
            state.server_pending.insert(key, id.clone());
        }
    } else if value["id"] == state.shutdown_id {
        state.shutdown_seen = true;
        backend
            .input
            .try_send(json!({"jsonrpc":"2.0","method":"exit"}))
            .map_err(|e| e.to_string())?;
        state.exit_sent = true;
        state.exit_started = Some(Instant::now());
        return Ok(());
    } else if !value["id"].is_null() {
        let key = rpc_id(&value["id"])?;
        let pending = state
            .pending
            .remove(&key)
            .ok_or("server response id has no pending client request")?;
        if pending.method == "shutdown" {
            state.shutdown_seen = true;
        }
        cause = pending.cause.envelope();
        delivery = Some(pending.cause);
    }
    let _delivery = delivery;
    output(ctx, streams, value.clone(), &cause, &state.owner)?;
    ctx.mutate_state(&cause, |s| {
        s["received"] = json!(s["received"].as_u64().unwrap() + 1);
        s["pendingRequests"] = json!(state.pending.len());
        s["serverRequests"] = json!(state.server_pending.len());
    });
    activity(
        ctx,
        &cause,
        "lsp.received",
        "Forwarded server protocol frame",
        frame_summary(&value),
    );
    Ok(())
}
fn start_session(
    host: &Arc<Host>,
    address: &str,
    project: &Path,
    server: &Path,
    streams: Arc<Streams>,
    opening: Envelope,
) -> Result<(Session, u32)> {
    let (ctx, inbox, feeds) = register(
        host,
        address,
        child_description(),
        json!({"phase":"starting","pid":null,"sent":0,"received":0,"pendingRequests":0,"serverRequests":0,"lastError":null}),
    )?;
    let backend = match backend(server, project) {
        Ok(b) => b,
        Err(e) => {
            cleanup(&ctx, &feeds);
            return Err(e);
        }
    };
    let pid = backend.pid;
    let actor = ctx.actor.clone();
    ctx.mutate_state(&opening, |s| {
        s["phase"] = json!("running");
        s["pid"] = json!(pid);
    });
    let (stop, stopping) = bounded(1);
    let (done, finished) = bounded(1);
    smol::spawn(async move {
        let mut state=SessionState{pending:BTreeMap::new(),server_pending:BTreeMap::new(),owner:opening.from.clone(),opening:opening.clone(),closing:None,shutdown_id:format!("aos-close-{}",ctx.actor.id),shutdown_seen:false,exit_sent:false,exit_started:None};
        let mut forced=false;
        let mut terminal=None;
        let mut reason="LSP process exited".to_owned();
        loop {
            if state.closing.as_ref().is_some_and(|(_,started)|started.elapsed()>=CLOSE_GRACE) || state.exit_started.is_some_and(|started|started.elapsed()>=CLOSE_GRACE) {forced=true;reason="LSP close grace period expired".into();break;}
            enum Input {Actor(crate::delivery::Delivery), Backend(BackendEvent), Exit(Result<bool>), Stop, Tick}
            let input=smol::future::race(async {match inbox.recv().await {Ok(m)=>Input::Actor(m),Err(_)=>Input::Stop}},smol::future::race(async {match backend.events.recv().await {Ok(m)=>Input::Backend(m),Err(_)=>std::future::pending().await}},smol::future::race(async {Input::Exit(backend.done.recv().await.unwrap_or_else(|e|Err(e.to_string())))},smol::future::race(async {let _=stopping.recv().await;Input::Stop},async {smol::Timer::after(Duration::from_millis(100)).await;Input::Tick})))).await;
            match input {
                Input::Exit(result)=>{terminal=Some(result);break;},
                Input::Stop=>{forced=true;reason="Factory stopped the LSP session".into();break;},
                Input::Tick=>{
                    if state.closing.as_ref().is_some_and(|(_,started)|started.elapsed()>=CLOSE_GRACE) || state.exit_started.is_some_and(|started|started.elapsed()>=CLOSE_GRACE) {forced=true;reason="LSP close grace period expired".into();break;}
                    // Losing the owning peer cannot leave a subprocess indefinitely.
                    let owner_host=state.owner.address.split('/').nth(1).map(|h|format!("/{h}")).unwrap_or_default();
                    if (owner_host!=ctx.host.namespace && ctx.host.peer(&owner_host).is_err()) || (owner_host==ctx.host.namespace && !ctx.host.record(&state.owner.address).is_ok_and(|r|r.actor==state.owner)) {forced=true;reason="LSP owner actor or host disconnected".into();break;}
                },
                Input::Backend(BackendEvent::Failed(error))=>{
                    if state.exit_sent && error=="LSP stdout closed" {continue;}
                    reason=error;break;
                },
                Input::Backend(BackendEvent::Frame(value))=>if let Err(error)=receive_server(&ctx,&streams,&backend,&mut state,value) {reason=error;break;},
                Input::Actor(message)=>{
                    match ctx.validate(&message).and_then(|()|ctx.common(&message)) {Ok(true)=>continue,Err(error)=>{ctx.error(&message,"invalid-message",error);continue;},Ok(false)=>{}}
                    let result=if message.message.kind=="lsp.close" {
                        if message.from!=state.owner {Err("LSP conversation belongs to its opening actor instance".into())}
                        else if state.closing.is_some() {Err("LSP session is already closing".into())}
                        else {
                            let frame=if state.shutdown_seen {json!({"jsonrpc":"2.0","method":"exit"})}else{json!({"jsonrpc":"2.0","id":state.shutdown_id,"method":"shutdown"})};
                            match backend.input.try_send(frame) {Ok(())=>{state.exit_sent=state.shutdown_seen;if state.exit_sent {state.exit_started=Some(Instant::now());}state.closing=Some((message.clone(),Instant::now()));ctx.mutate_state(&message,|s|s["phase"]=json!("closing"));Ok(())},Err(e)=>Err(e.to_string())}
                        }
                    }else {send_client(&ctx,&streams,&backend,&mut state,&message)};
                    if let Err(error)=result {ctx.error(&message,"lsp-rejected",error);}
                }
            }
        }
        let status=match terminal {Some(result)=>result,None=>{let _=backend.stop.try_send(()); backend.done.recv().await.unwrap_or_else(|e|Err(e.to_string()))}};
        let success=status.unwrap_or(false) && state.exit_sent && !forced;
        if !success {ctx.mutate_state(&opening,|s|{s["phase"]=json!("failed");s["lastError"]=json!(reason);});}
        for (id,pending) in &state.pending {
            let value=json!({"jsonrpc":"2.0","id":serde_json::from_str::<Value>(id).unwrap(),"error":{"code":-32097,"message":reason}});
            let _=output(&ctx,&streams,value,&pending.cause,&state.owner);
        }
        activity(&ctx,&opening,"lsp.terminated","Language-server session ended",json!({"success":success,"forced":forced,"pendingFailed":state.pending.len(),"reason":reason}));

        // Let already-queued observation records reach the outboxes before
        // unregistering. This remains best effort under the bounded runtime.
        for feed in &feeds {
            let _=deadline(Duration::from_millis(300),async {ctx.call(&feed.actor.address,"health",json!({}),Some(&opening)).await.map(|_|())}).await;
        }
        // Remove registry records before acknowledging close completion.
        for feed in &feeds {let _=ctx.host.remove(&feed.actor);}
        let _=ctx.send(&state.owner.address,"lsp.terminated",json!({"success":success,"forced":forced,"reason":reason}),Some(&opening));
        if let Some((request,_))=state.closing {let _=ctx.reply(&request,"lsp.closed",json!({"success":success,"forced":forced}));}
        let _=ctx.host.remove(&ctx.actor);
        let _=done.send(()).await;
    }).detach();
    Ok((
        Session {
            actor,
            stop,
            done: finished,
        },
        pid,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_registration_and_spawn_preserve_existing_actors() {
        let host = Host::new_trusted("/test");
        let (existing, _) = host
            .register(
                "/test/rust/lsp/collision/_events",
                true,
                schema::description("existing", "Owned elsewhere", BTreeMap::new()),
                json!({}),
            )
            .unwrap();
        assert!(
            register(
                &host,
                "/test/rust/lsp/collision",
                child_description(),
                json!({})
            )
            .is_err()
        );
        assert_eq!(
            host.record(&existing.actor.address).unwrap().actor,
            existing.actor
        );
        assert!(host.record("/test/rust/lsp/collision").is_err());
        assert!(
            host.record("/test/rust/lsp/collision/_state-changes")
                .is_err()
        );
        let root = tempfile::tempdir().unwrap();
        let streams =
            crate::filesystem::start(&host, root.path(), "ws://127.0.0.1:1".into(), false).unwrap();
        let opening = host.envelope(
            &existing.actor,
            "/test/rust/lsp",
            "lsp.open",
            json!({}),
            None,
            false,
        );
        let before = host.records().len();
        assert!(
            start_session(
                &host,
                "/test/rust/lsp/bad",
                root.path(),
                &root.path().join("missing-server"),
                streams,
                opening
            )
            .is_err()
        );
        assert_eq!(host.records().len(), before);
    }
    #[test]
    fn stopping_factory_reaps_its_child_and_removes_all_registrations() {
        smol::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let host = Host::new_trusted("/test");
            let streams =
                crate::filesystem::start(&host, root.path(), "ws://127.0.0.1:1".into(), false)
                    .unwrap();
            let (client, _) = host
                .register(
                    "/test/client",
                    false,
                    schema::description("client", "Factory cleanup owner", BTreeMap::new()),
                    json!({}),
                )
                .unwrap();
            let output = std::process::Command::new("rustup")
                .args(["which", "rust-analyzer"])
                .output()
                .unwrap();
            assert!(output.status.success());
            let server = PathBuf::from(String::from_utf8(output.stdout).unwrap().trim());
            let running = start(&host, root.path(), &server, streams).unwrap();
            let opened = client
                .call(
                    "/test/rust/lsp",
                    "lsp.open",
                    json!({"project":".","name":"child"}),
                    None,
                )
                .await
                .unwrap();
            let pid = opened.message.payload["pid"].as_u64().unwrap();
            running.shutdown().await.unwrap();
            assert!(
                !host
                    .records()
                    .iter()
                    .any(|r| r.actor.address.starts_with("/test/rust/lsp"))
            );
            #[cfg(target_os = "linux")]
            assert!(!PathBuf::from(format!("/proc/{pid}")).exists());
        });
    }
    #[test]
    fn framing_preserves_extension_payloads_and_rejects_invalid_frames() {
        smol::block_on(async {
            let value = json!({"jsonrpc":"2.0","id":"unicode-id","method":"custom/extension","params":{"text":"Zürich 🚀","arbitrary":[1,null]}});
            let mut bytes = Vec::new();
            write_frame(&mut bytes, &value).await.unwrap();
            assert_eq!(read_frame(&mut &bytes[..]).await.unwrap(), Some(value));
            for input in [
                b"Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}".as_slice(),
                b"Content-Length: 99999999\r\n\r\n",
                b"Content-Length: 100\r\n\r\n{}",
                b"Content-Length: 2\r\n\r\n{}",
            ] {
                assert!(read_frame(&mut &input[..]).await.is_err());
            }
            assert!(validate_rpc(&json!({"jsonrpc":"2.0","id":2.5,"method":"x"})).is_err());
        });
    }
}
