//! Native Cargo adapter for one host-configured project. See ../rust-compiler.md.
use crate::{
    filesystem::{self, Streams},
    outbox, registry,
    runtime::{Context, Host, Result, deadline},
    transport,
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use smol::{
    channel::{Receiver, Sender, bounded},
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command, Stdio},
};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const OPERATIONS: [&str; 7] = [
    "build", "check", "test", "clippy", "fmt", "metadata", "clean",
];
const OUTPUT_LIMIT: usize = 1024 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 60_000;

pub fn description() -> Value {
    let mut messages = BTreeMap::new();
    for operation in OPERATIONS {
        let mut properties = json!({
            "timeoutMs":{"type":"integer","minimum":1,"maximum":300000},
            "outputLimitBytes":{"type":"integer","minimum":1,"maximum":OUTPUT_LIMIT}
        });
        if operation != "fmt" {
            properties["offline"] = json!({"type":"boolean"});
            properties["locked"] = json!({"type":"boolean"});
        }
        if matches!(operation, "build" | "check" | "test" | "clippy" | "clean") {
            properties["release"] = json!({"type":"boolean"});
            properties["package"] = json!({"type":"string","minLength":1,"maxLength":256});
        }
        if matches!(operation, "build" | "check" | "test" | "clippy") {
            properties["features"] = json!({"type":"array","maxItems":64,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z0-9_./+-]+$"}});
            properties["allFeatures"] = json!({"type":"boolean"});
            properties["noDefaultFeatures"] = json!({"type":"boolean"});
        }
        if operation == "fmt" {
            properties["check"] = json!({"type":"boolean"});
        }
        messages.insert(operation.into(), schema::definition(&["incoming"], schema::object(properties, &[]),
            "Execute this Cargo operation in the configured project; reply only when complete. One operation at a time; busy is an error."));
    }
    let output = schema::object(
        json!({"stream":schema::stream_ref(),"bytes":{"type":"integer","minimum":0},"totalBytes":{"type":"integer","minimum":0},"truncated":{"type":"boolean"},"readError":{"type":["string","null"]}}),
        &["stream", "bytes", "totalBytes", "truncated", "readError"],
    );
    messages.insert("cargo-complete".into(), schema::definition(&["outgoing"], schema::object(json!({
        "operation":{"enum":OPERATIONS},"success":{"type":"boolean"},"exitCode":{"type":["integer","null"]},
        "reason":{"enum":["exited","timeout","shutdown","process-error"]},"error":{"type":["string","null"]},
        "elapsedMs":{"type":"integer","minimum":0},"stdout":output,"stderr":output
    }), &["operation","success","exitCode","reason","error","elapsedMs","stdout","stderr"]),
        "Cargo completion with separate bounded stdout/stderr streams. Nonzero exit is an operation result, not a routing error."));
    messages.insert(
        "activity".into(),
        schema::definition(
            &["outgoing"],
            schema::activity_schema(),
            "Causal Cargo start/completion and stream delivery activity",
        ),
    );
    schema::description(
        "rust/compiler",
        "Runs native Cargo for one configured project. Commands execute project code with host privileges; this is not an OS sandbox. Captured output is available through named streams.",
        messages,
    )
}

fn activity(actor: &Context, cause: &Envelope, phase: &str, detail: &str, data: Value) {
    actor.publish("activity", json!({"phase":phase,"detail":detail,"requester":cause.from,"request":cause.id,"entry":null,"data":data}), cause);
}

fn arguments(operation: &str, payload: &Value) -> Vec<String> {
    let mut args = vec![operation.into()];
    for (field, flag) in [
        ("offline", "--offline"),
        ("locked", "--locked"),
        ("release", "--release"),
        ("allFeatures", "--all-features"),
        ("noDefaultFeatures", "--no-default-features"),
    ] {
        if payload[field] == true {
            args.push(flag.into());
        }
    }
    if let Some(package) = payload["package"].as_str() {
        args.push(format!("--package={package}"));
    }
    if let Some(features) = payload["features"].as_array().filter(|f| !f.is_empty()) {
        args.push(format!(
            "--features={}",
            features
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(",")
        ));
    }
    if operation == "metadata" {
        args.extend(["--format-version=1".into(), "--no-deps".into()]);
    }
    if operation == "fmt" && payload["check"] != false {
        args.push("--check".into());
    }
    args
}

#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    total: u64,
    error: Option<String>,
}
type Captured = Arc<Mutex<Capture>>;
async fn capture(mut pipe: impl AsyncRead + Unpin, captured: Captured, limit: usize) {
    let mut buffer = [0u8; 8192];
    loop {
        match pipe.read(&mut buffer).await {
            Ok(0) => break,
            Ok(count) => {
                let mut output = captured.lock().unwrap();
                output.total = output.total.saturating_add(count as u64);
                let remaining = limit.saturating_sub(output.bytes.len());
                output
                    .bytes
                    .extend_from_slice(&buffer[..count.min(remaining)]);
            }
            Err(error) => {
                captured.lock().unwrap().error = Some(error.to_string());
                break;
            }
        }
    }
}

struct ProcessGroup {
    pid: u32,
    active: bool,
}
impl ProcessGroup {
    fn terminate(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        #[cfg(unix)]
        // SAFETY: kill takes numeric IDs only. The child was placed in a new
        // process group with its PID; negative PID targets that owned group.
        unsafe {
            libc::kill(-(self.pid as libc::pid_t), libc::SIGKILL);
        }
    }
}
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.terminate();
    }
}

struct Completed {
    code: Option<i32>,
    success: bool,
    reason: &'static str,
    error: Option<String>,
    elapsed_ms: u64,
    stdout: Captured,
    stderr: Captured,
}
async fn execute(
    root: PathBuf,
    request: Envelope,
    cancel: Receiver<()>,
    started: Sender<(String, u32)>,
) -> Result<Completed> {
    let began = Instant::now();
    let args = arguments(&request.message.kind, &request.message.payload);
    let mut command = std::process::Command::new("cargo");
    command
        .args(args)
        .current_dir(root)
        .env("CARGO_TERM_COLOR", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child: Child = Command::from(command)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("start Cargo: {e}"))?;
    let mut group = ProcessGroup {
        pid: child.id(),
        active: true,
    };
    let _ = started.send((request.id.clone(), child.id())).await;
    let out = Arc::new(Mutex::new(Capture::default()));
    let err = Arc::new(Mutex::new(Capture::default()));
    let limit = request.message.payload["outputLimitBytes"]
        .as_u64()
        .unwrap_or(OUTPUT_LIMIT as u64) as usize;
    let read_out = smol::spawn(capture(
        child.stdout.take().ok_or("missing Cargo stdout")?,
        out.clone(),
        limit,
    ));
    let read_err = smol::spawn(capture(
        child.stderr.take().ok_or("missing Cargo stderr")?,
        err.clone(),
        limit,
    ));
    enum End {
        Exited(std::io::Result<std::process::ExitStatus>),
        Stop(&'static str),
    }
    let timeout = Duration::from_millis(
        request.message.payload["timeoutMs"]
            .as_u64()
            .unwrap_or(DEFAULT_TIMEOUT_MS),
    );
    let end = smol::future::race(
        async { End::Exited(child.status().await) },
        smol::future::race(
            async {
                let _ = cancel.recv().await;
                End::Stop("shutdown")
            },
            async {
                smol::Timer::after(timeout).await;
                End::Stop("timeout")
            },
        ),
    )
    .await;
    // A cargo exit may leave descendants holding pipes. Terminate its process
    // group before collecting EOF; a stopped command is always reaped.
    group.terminate();
    let (status, reason, mut error) = match end {
        End::Exited(Ok(status)) => (Some(status), "exited", None),
        End::Exited(Err(error)) => {
            let _ = child.kill();
            let _ = child.status().await;
            (None, "process-error", Some(error.to_string()))
        }
        End::Stop(reason) => {
            let _ = child.kill();
            match child.status().await {
                Ok(status) => (Some(status), reason, None),
                Err(error) => (None, reason, Some(error.to_string())),
            }
        }
    };
    if let Err(problem) = deadline(Duration::from_secs(2), async {
        read_out.await;
        read_err.await;
        Ok(())
    })
    .await
    {
        error = Some(format!("output collection interrupted: {problem}"));
        out.lock().unwrap().error = error.clone();
        err.lock().unwrap().error = error.clone();
    }
    if error.is_none() {
        error = out
            .lock()
            .unwrap()
            .error
            .clone()
            .or_else(|| err.lock().unwrap().error.clone());
    }
    Ok(Completed {
        code: status.and_then(|s| s.code()),
        success: reason == "exited" && status.is_some_and(|s| s.success()) && error.is_none(),
        reason,
        error,
        elapsed_ms: began.elapsed().as_millis() as u64,
        stdout: out,
        stderr: err,
    })
}

fn output(
    streams: &Streams,
    actor: &Arc<Context>,
    cause: &Envelope,
    label: &str,
    captured: &Captured,
) -> Result<Value> {
    let mut capture = captured.lock().unwrap();
    let bytes = std::mem::take(&mut capture.bytes);
    let length = bytes.len();
    let reference = streams.register_bytes_for(bytes, cause, label, actor.clone())?;
    Ok(
        json!({"stream":reference,"bytes":length,"totalBytes":capture.total,"truncated":capture.total > length as u64,"readError":capture.error}),
    )
}

pub struct Running {
    stop: Sender<()>,
    done: Receiver<Result<()>>,
}
impl Running {
    pub async fn shutdown(self) -> Result<()> {
        let _ = self.stop.send(()).await;
        deadline(Duration::from_secs(8), async {
            self.done.recv().await.map_err(|e| e.to_string())
        })
        .await?
    }
}
struct Active {
    request: Envelope,
    cancel: Sender<()>,
    task: smol::Task<()>,
}
enum Input {
    Message(Envelope),
    Completed(Result<Completed>),
    Started(String, u32),
    Stop,
}

pub fn start(host: &Arc<Host>, root: &Path, streams: Arc<Streams>) -> Result<Running> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    if !root.join("Cargo.toml").is_file() {
        return Err("compiler project must contain Cargo.toml".into());
    }
    let (actor, inbox) = host.register(&host.address("rust/compiler"), false, description(),
        json!({"phase":"idle","operation":null,"request":null,"pid":null,"completed":0,"failed":0,"lastError":null}))?;
    let feeds = match outbox::start(host, &actor) {
        Ok(feeds) => feeds,
        Err(error) => {
            let _ = host.remove(&actor.actor);
            return Err(error);
        }
    };
    let (stop, stopping) = bounded(1);
    let (done, finished) = bounded(1);
    let (result_tx, result_rx) = bounded(1);
    let (started_tx, started_rx) = bounded(1);
    smol::spawn(async move {
        let mut active: Option<Active> = None;
        let mut shutting_down = false;
        loop {
            let input = if shutting_down { match result_rx.recv().await {Ok(r)=>Input::Completed(r),Err(_)=>break} } else { smol::future::race(async { match inbox.recv().await { Ok(m)=>Input::Message(m),Err(_)=>Input::Stop } },
                smol::future::race(async { match result_rx.recv().await { Ok(r)=>Input::Completed(r),Err(_)=>std::future::pending().await } },
                smol::future::race(async { match started_rx.recv().await { Ok((request,pid))=>Input::Started(request,pid),Err(_)=>std::future::pending().await } },
                    async { if shutting_down { std::future::pending().await } else { let _=stopping.recv().await; Input::Stop } }))).await };
            match input {
                Input::Stop => {
                    if let Some(job) = &active { shutting_down=true; let _=job.cancel.try_send(()); }
                    else { break; }
                }
                Input::Started(request,pid) => { if let Some(job)=&active && job.request.id == request { actor.mutate_state(&job.request, |s| s["pid"]=json!(pid)); } }
                Input::Message(message) => {
                    match actor.validate(&message).and_then(|()| actor.common(&message)) {
                        Ok(true)=>continue, Err(error)=>{actor.error(&message,"invalid-message",error);continue;}, Ok(false)=>{}
                    }
                    if !OPERATIONS.contains(&message.message.kind.as_str()) { actor.error(&message,"unsupported-message","expected Cargo operation"); continue; }
                    if active.is_some() || shutting_down { actor.error(&message,"busy","Cargo operation already running or stopping"); continue; }
                    // JSON Schema accepts mathematically integral floats; request options
                    // deliberately require their canonical unsigned-integer encoding.
                    if ["timeoutMs","outputLimitBytes"].iter().any(|k| message.message.payload.get(*k).is_some_and(|v| v.as_u64().is_none())) { actor.error(&message,"invalid-message","limits must be unsigned integers"); continue; }
                    actor.mutate_state(&message, |s| {s["phase"]=json!("running");s["operation"]=json!(message.message.kind);s["request"]=json!(message.id);s["pid"]=Value::Null;s["lastError"]=Value::Null;});
                    activity(&actor,&message,"cargo.started","Cargo operation started",json!({"operation":message.message.kind}));
                    let (cancel,cancelled)=bounded(1);
                    let sender=result_tx.clone();let started=started_tx.clone();let project=root.clone();let request=message.clone();
                    let task=smol::spawn(async move { let result=execute(project,request,cancelled,started).await; let _=sender.send(result).await; });
                    active=Some(Active { request:message,cancel,task });
                }
                Input::Completed(result) => {
                    let Some(job)=active.take() else { continue; };
                    job.task.await;
                    let cause=&job.request;
                    let result = result.and_then(|completed| {
                        let stdout=output(&streams,&actor,cause,"cargo.stdout",&completed.stdout)?;
                        let stderr=output(&streams,&actor,cause,"cargo.stderr",&completed.stderr)?;
                        Ok(json!({"operation":cause.message.kind,"success":completed.success,"exitCode":completed.code,"reason":completed.reason,"error":completed.error,"elapsedMs":completed.elapsed_ms,"stdout":stdout,"stderr":stderr}))
                    });
                    let (success, error) = match &result { Ok(p)=>(p["success"]==true,p["error"].clone()),Err(e)=>(false,json!(e)) };
                    actor.mutate_state(cause, |s| {s["phase"]=json!("idle");s["pid"]=Value::Null;s["request"]=Value::Null;s["completed"]=json!(s["completed"].as_u64().unwrap()+1);if !success {s["failed"]=json!(s["failed"].as_u64().unwrap()+1);}s["lastError"]=error;});
                    activity(&actor,cause,"cargo.completed","Cargo operation finished",json!({"operation":cause.message.kind,"success":success}));
                    match result { Ok(payload)=>{ if let Err(e)=actor.reply(cause,"cargo-complete",payload) { eprintln!("Cargo completion delivery failed: {e}"); } },Err(e)=>actor.error(cause,"cargo-failed",e) }
                    if shutting_down { break; }
                }
            }
        }
        for feed in feeds { let _=actor.host.remove(&feed.actor); }
        let result=actor.host.remove(&actor.actor);
        let _=done.send(result).await;
    }).detach();
    Ok(Running {
        stop,
        done: finished,
    })
}

/// Dedicated command-line host. Closing stdin or sending a line requests clean
/// process shutdown; disconnected remote clients do not stop an active command.
pub async fn serve(root: &Path) -> Result<()> {
    let host = Host::new("/compiler");
    registry::start(&host)?;
    let listener = smol::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let endpoint = format!("ws://{}", listener.local_addr().map_err(|e| e.to_string())?);
    let streams = filesystem::start(&host, root, endpoint.clone(), false)?;
    let compiler = start(&host, root, streams.clone())?;
    println!(
        "{}",
        json!({"event":"ready","endpoint":endpoint,"actor":"/compiler/rust/compiler","pid":std::process::id()})
    );
    use std::io::Write;
    std::io::stdout().flush().map_err(|e| e.to_string())?;
    let result = smol::future::race(transport::serve(host, listener, streams), async {
        let mut input = smol::Unblock::new(std::io::stdin());
        let mut byte = [0u8; 1];
        input
            .read(&mut byte)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    })
    .await;
    let cleanup = compiler.shutdown().await;
    result.and(cleanup)?;
    println!("{}", json!({"event":"compiler-stopped"}));
    Ok(())
}
