//! Native actor adapter. App-server owns model execution; AOS owns routing,
//! tools, compact inspection, independent observation feeds and turn queueing.
use crate::{
    actors, outbox, registry,
    runtime::{Context, Host, Result, deadline},
    transport,
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use smol::{
    channel::{Receiver, Sender, bounded},
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Command, Stdio},
};
use std::{
    collections::{BTreeMap, VecDeque},
    path::Path,
    sync::Arc,
    time::Duration,
};

pub const MODEL: &str = "gpt-6.1-sol";
pub const EFFORT: &str = "high";
const QUEUE_LIMIT: usize = 4;
const TOOL_LIMIT: u64 = 80;

pub fn description() -> Value {
    actors::with_client_protocol(schema::description(
        "codex",
        "Codex app-server actor. Submit review prompts; accepted work queues while a turn is active. Completion is a later ordinary message. State is compact; public output and tool activity use the event feed.",
        BTreeMap::from([
            (
                "review".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(
                        json!({"prompt":{"type":"string","minLength":1,"maxLength":8192}}),
                        &["prompt"],
                    ),
                    "Queue a review request; use available AOS actors, not direct host tools",
                ),
            ),
            (
                "review-accepted".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"request":{"type":"string"},"queued":{"type":"integer"}}),
                        &["request", "queued"],
                    ),
                    "In-memory queue acceptance, not model completion",
                ),
            ),
            (
                "review-complete".into(),
                schema::definition(
                    &["outgoing"],
                    json!({"type":"object"}),
                    "Later review text or failure, correlated to the accepted request",
                ),
            ),
            (
                "activity".into(),
                schema::definition(
                    &["outgoing"],
                    schema::activity_schema(),
                    "Public Codex lifecycle, tools, output append events and usage; excludes private reasoning",
                ),
            ),
        ]),
    ))
}
fn activity(context: &Context, cause: &Envelope, phase: &str, detail: &str, data: Value) {
    context.publish("activity", json!({"phase":phase,"detail":detail,"requester":cause.from,"request":cause.id,"entry":null,"data":data}), cause);
}
pub struct Running {
    pub context: Arc<Context>,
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
struct Backend {
    input: Sender<Value>,
    events: Receiver<Value>,
    done: Receiver<Result<()>>,
}
fn backend(script: &Path, fixture: bool, filesystem: Option<&str>, lsp: bool) -> Result<Backend> {
    let mut command = Command::new("node");
    command
        .arg(script)
        .env(
            "AOS_NATIVE_LAUNCHER",
            std::env::current_exe().map_err(|e| e.to_string())?,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if fixture {
        command.arg("--fixture");
    }
    if lsp {
        command.arg("--lsp-tools");
    }
    if let Some(address) = filesystem {
        command.arg("--filesystem").arg(address);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("start Codex harness: {e}"))?;
    let mut input = child.stdin.take().ok_or("missing harness stdin")?;
    let output = child.stdout.take().ok_or("missing harness stdout")?;
    let (send, commands) = bounded::<Value>(16);
    let (events, receive) = bounded::<Value>(128);
    let (done, completed) = bounded(1);
    let writer = smol::spawn(async move {
        while let Ok(value) = commands.recv().await {
            let stop = value["type"] == "stop";
            let line = format!("{}\n", value);
            if input.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if stop {
                break;
            }
        }
    });
    smol::spawn(async move {
        let mut reader = BufReader::new(output);
        loop {
            let mut line = String::new();
            let read = reader.read_line(&mut line).await;
            let value = match read {
                Ok(0) | Err(_) => break,
                Ok(_) if line.len() <= 256 * 1024 => match serde_json::from_str::<Value>(&line) {
                    Ok(v) => v,
                    Err(_) => break,
                },
                _ => break,
            };
            if events.send(value).await.is_err() {
                break;
            }
        }
        let _ = events
            .send(json!({"type":"failed","error":"Codex harness disconnected"}))
            .await;
        drop(writer); // Closes stdin; harness closes app-server before exiting.
        let cleanup = match deadline(Duration::from_secs(5), async {
            child.status().await.map(|_| ()).map_err(|e| e.to_string())
        })
        .await
        {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = child.kill();
                let _ = child.status().await;
                Err(format!(
                    "harness did not stop gracefully; subprocess cleanup unverified: {error}"
                ))
            }
        };
        let _ = done.send(cleanup).await;
    })
    .detach();
    Ok(Backend {
        input: send,
        events: receive,
        done: completed,
    })
}

enum Input {
    Actor(crate::delivery::Delivery),
    Backend(Value),
    Stop,
}
pub fn start(
    host: &Arc<Host>,
    script: &Path,
    fixture: bool,
    filesystem: Option<String>,
    lsp: Option<Arc<smol::lock::Mutex<crate::lsp_tools::LspTools>>>,
) -> Result<Running> {
    let (context,inbox) = host.register(&host.address("codex"), false, description(), json!({"phase":"starting","model":MODEL,"effort":EFFORT,"session":null,"turn":null,"queued":0,"turnsCompleted":0,"tools":0,"bytesRead":0,"lastError":null}))?;
    outbox::start(host, &context)?;
    let bridge = backend(script, fixture, filesystem.as_deref(), lsp.is_some())?;
    let actor = context.clone();
    let (stop, stopping) = bounded(1);
    let (done, finished) = bounded(1);
    smol::spawn(async move {
        let mut queue = VecDeque::<crate::delivery::Delivery>::new();
        let mut active: Option<crate::delivery::Delivery> = None;
        let mut ready = false;
        let mut failed = false;
        let mut turn_tools = 0;
        let mut tool_jobs=Vec::new();
        loop {
            let input = smol::future::race(async { match inbox.recv_queued().await { Ok(m)=>Input::Actor(m),Err(_)=>Input::Stop } },
                smol::future::race(async { match bridge.events.recv().await { Ok(v)=>Input::Backend(v), Err(_)=>std::future::pending().await } }, async { let _=stopping.recv().await; Input::Stop })).await;
            match input {
                Input::Stop => break,
                Input::Actor(message) => {
                    let result = actor.validate(&message).and_then(|()| actor.common(&message));
                    match result { Ok(true)=>continue, Err(error)=>{actor.error(&message,"invalid-message",error);continue;}, Ok(false)=>{} }
                    if message.message.kind != "review" { actor.error(&message,"unsupported-message","expected a review request"); continue; }
                    if failed { actor.error(&message,"session-failed","Codex session failed; create a new actor");continue; }
                    if queue.len() >= QUEUE_LIMIT { actor.error(&message,"queue-full","review queue is full");continue; }
                    queue.push_back(message.clone());
                    actor.mutate_state(&message,|s| s["queued"]=json!(queue.len()));
                    activity(&actor,&message,"codex.queued","Review accepted into the in-memory queue",json!({"queued":queue.len()}));
                    let _=actor.reply(&message,"review-accepted",json!({"request":message.id,"queued":queue.len()}));
                }
                Input::Backend(event) => {
                    if failed { continue; }
                    let cause = active.as_ref().or_else(|| queue.front()).map(|m|m.envelope()).unwrap_or_else(|| actor.host.envelope(&actor.actor,&actor.actor.address,"health",json!({}),None,false));
                    match event["type"].as_str().unwrap_or("") {
                        "ready" => {
                            ready = true;
                            actor.mutate_state(&cause,|s| {s["phase"]=json!("idle");s["session"]=event["threadId"].clone();s["auth"]=event["auth"].clone();s["policy"]=event["policy"].clone();});
                            activity(&actor,&cause,"codex.ready","Subscription-backed Codex session initialized",json!({"model":event["model"],"effort":event["effort"],"auth":event["auth"],"policy":event["policy"]}));
                        }
                        "activity" => {
                            if event["phase"] == "codex.turn-started" { actor.mutate_state(&cause,|s| s["turn"]=event["data"]["turnId"].clone()); }
                            activity(&actor,&cause,event["phase"].as_str().unwrap_or("codex.progress"),event["detail"].as_str().unwrap_or("Codex activity"),event["data"].clone());
                        }
                        "tool" => {
                            if active.is_none() { let _=bridge.input.send(json!({"type":"tool-result","id":event["id"],"success":false,"result":{"error":"no active actor request"}})).await; continue; }
                            turn_tools += 1;
                            if turn_tools > TOOL_LIMIT {
                                failed=true; ready=false; tool_jobs.clear();
                                actor.mutate_state(&cause,|s| {s["phase"]=json!("failed");s["queued"]=json!(0);s["lastError"]=json!("turn tool limit reached");});
                                activity(&actor,&cause,"codex.failed","Codex turn tool limit reached",json!({"limit":TOOL_LIMIT}));
                                for request in active.take().into_iter().chain(queue.drain(..)) {let _=actor.send(&request.from.address,"review-complete",json!({"request":request.id,"status":"failed","error":"turn tool limit reached"}),Some(&request));}
                                let _=bridge.input.send(json!({"type":"stop"})).await;
                                continue;
                            }
                            actor.mutate_state(&cause,|s| s["tools"]=json!(s["tools"].as_u64().unwrap_or(0)+1));
                            let mut logged_args=event["arguments"].clone();
                            if let Some(content)=logged_args.get_mut("content"){*content=json!({"bytes":content.as_str().map(str::len).unwrap_or(0)});}
                            activity(&actor,&cause,"codex.tool-requested","Codex requested an AOS operation",json!({"tool":event["tool"],"arguments":logged_args,"callId":event["id"]}));
                            let actor=actor.clone();let sender=bridge.input.clone();
                            let filesystem=filesystem.clone();
                            let lsp=lsp.clone();
                            tool_jobs.retain(|job: &smol::Task<()>| !job.is_finished());
                            let delivery=active.clone();
                            tool_jobs.push(smol::spawn(async move {
                                let _delivery=delivery;
                                let started=std::time::Instant::now();
                                let name=event["tool"].as_str().unwrap_or("");
                                let result = if name=="lsp_query" {
                                    match lsp {
                                        Some(helper)=>{
                                            let mut helper=helper.lock().await;
                                            let result=helper.query(&event["arguments"],&cause).await;
                                            activity(&actor,&cause,"lsp-tools.completed","Semantic query completed",json!({"success":result.is_ok(),"method":event["arguments"]["method"],"stats":helper.stats}));
                                            result
                                        },None=>Err("LSP tools are not enabled".into())
                                    }
                                } else if let Some(target)=filesystem.as_deref() {
                                    match crate::file_tools::FilesystemTools::new(&actor,target,&cause).call(name,&event["arguments"]).await {
                                        Ok(result)=>{
                                            let stats=&result.stats;
                                            actor.mutate_state(&cause,|s|{for (key,value) in [("bytesRead",stats.bytes_read),("bytesWritten",stats.bytes_written),("fileToolActorCalls",stats.actor_calls),("fileToolDownloads",stats.downloads),("fileToolUploads",stats.uploads)] {s[key]=json!(s[key].as_u64().unwrap_or(0)+value);}});
                                            activity(&actor,&cause,"file-tools.completed","Bound filesystem tool completed",json!({"tool":name,"actorCalls":stats.actor_calls,"downloads":stats.downloads,"uploads":stats.uploads,"bytesRead":stats.bytes_read,"bytesWritten":stats.bytes_written}));
                                            Ok(result.value)
                                        },Err(e)=>Err(e)
                                    }
                                } else {tool(&actor,name,&event["arguments"],&cause).await};
                                let success=result.is_ok();
                                let mut summary = match &result {Ok(v)=>json!({"tool":event["tool"],"success":true,"resultBytes":v.to_string().len()}),Err(error)=>json!({"tool":event["tool"],"success":false,"error":error})};
                                summary["callId"]=event["id"].clone();summary["elapsedMs"]=json!(started.elapsed().as_secs_f64()*1000.0);
                                activity(&actor,&cause,"codex.tool-result","AOS operation completed",summary);
                                let result=result.unwrap_or_else(|error| json!({"error":error}));
                                let _=sender.send(json!({"type":"tool-result","id":event["id"],"success":success,"result":result})).await;
                            }));
                        }
                        "completed" => {
                            let status=event["status"].as_str().unwrap_or("failed");
                            actor.mutate_state(&cause,|s| {s["phase"]=json!("idle");s["turn"]=Value::Null;s["turnsCompleted"]=json!(s["turnsCompleted"].as_u64().unwrap_or(0)+1);s["lastError"]=event["error"].clone();});
                            activity(&actor,&cause,"codex.turn-completed","Codex turn completed",json!({"status":status,"turnId":event["turnId"],"review":event["text"],"truncated":event["truncated"]}));
                            let _=actor.send(&cause.from.address,"review-complete",json!({"request":cause.id,"status":status,"text":event["text"],"error":event["error"],"truncated":event["truncated"],"elapsedMs":event["elapsedMs"]}),Some(&cause));
                            active=None;
                        }
                        "failed" => {
                            if failed { continue; }
                            failed=true; ready=false;
                            actor.mutate_state(&cause,|s| {s["phase"]=json!("failed");s["lastError"]=event["error"].clone();s["queued"]=json!(0);});
                            activity(&actor,&cause,"codex.failed","Codex session failed",json!({"error":event["error"]}));
                            for request in active.take().into_iter().chain(queue.drain(..)) { let _=actor.send(&request.from.address,"review-complete",json!({"request":request.id,"status":"failed","error":event["error"]}),Some(&request)); }
                        }
                        _ => {}
                    }
                }
            }
            if ready && !failed && active.is_none() && let Some(next)=queue.pop_front() {
                if actor.host.authorization.deliveries.begin(&actor.actor,&next).is_err() {continue;}
                actor.mutate_state(&next,|s| {s["phase"]=json!("running");s["queued"]=json!(queue.len());});
                if bridge.input.send(json!({"type":"review","prompt":next.message.payload["prompt"]})).await.is_err() { break; }
                turn_tools=0;
                active=Some(next);
            }
        }
        drop(tool_jobs);
        let _=bridge.input.send(json!({"type":"stop"})).await;
        let cleanup=deadline(Duration::from_secs(6),async {bridge.done.recv().await.map_err(|e| e.to_string())}).await.and_then(|r|r);
        let _=done.send(cleanup).await;
    }).detach();
    Ok(Running {
        context,
        stop,
        done: finished,
    })
}

async fn tool(actor: &Context, name: &str, arguments: &Value, cause: &Envelope) -> Result<Value> {
    let string = |key: &str| {
        arguments[key]
            .as_str()
            .ok_or_else(|| format!("missing string {key}"))
    };
    match name {
        "aos_discover" => {
            if let Some(host) = arguments["host"].as_str() {
                if !aos_core::routing::valid_host(host) {
                    return Err("host must be a literal namespace".into());
                }
                Ok(actor
                    .call(
                        &format!("{host}/_registry"),
                        "registry.list",
                        json!({}),
                        Some(cause),
                    )
                    .await?
                    .message
                    .payload)
            } else {
                Ok(json!({"hosts":actor.host.namespaces()}))
            }
        }
        "aos_describe" => registry::lookup(actor, string("address")?).await,
        "aos_send" => {
            let to = string("to")?;
            let kind = string("type")?;
            let payload = arguments
                .get("payload")
                .filter(|v| v.is_object())
                .ok_or("payload must be an object")?
                .clone();
            if arguments["expectReply"]
                .as_bool()
                .ok_or("expectReply must be boolean")?
            {
                let response = actor.request(to, kind, payload, Some(cause)).await?;
                Ok(
                    json!({"from":response.from,"type":response.message.kind,"payload":response.message.payload}),
                )
            } else {
                actor.send(to, kind, payload, Some(cause))?;
                Ok(json!({"enqueued":true}))
            }
        }
        "aos_read_stream" => {
            let name = string("name")?;
            let host = aos_core::Pattern::parse(name)?.host;
            let resolved = actor
                .call(
                    &format!("{host}/_streams"),
                    "resolve",
                    json!({"name":name}),
                    Some(cause),
                )
                .await?;
            let endpoint = resolved.message.payload["endpoint"]
                .as_str()
                .ok_or("missing stream endpoint")?;
            let bytes = transport::read_stream(
                endpoint,
                &actor.host.native_resource_name(name)?,
                Default::default(),
                |_| {},
            )
            .await?;
            let count = bytes.len();
            if count > 48 * 1024 {
                return Err("text tool limit is 48 KiB per stream; stream consumed".into());
            }
            let text =
                String::from_utf8(bytes).map_err(|_| "stream is not UTF-8 text".to_owned())?;
            actor.mutate_state(cause, |s| {
                s["bytesRead"] = json!(s["bytesRead"].as_u64().unwrap_or(0) + count as u64)
            });
            activity(
                actor,
                cause,
                "codex.stream-consumed",
                "Codex harness consumed bytes through a named stream",
                json!({"name":name,"bytes":count}),
            );
            let numbered = text
                .lines()
                .enumerate()
                .map(|(i, line)| format!("{}: {}", i + 1, line))
                .collect::<Vec<_>>()
                .join("\n");
            Ok(json!({"name":name,"bytes":count,"text":numbered}))
        }
        _ => Err("tool outside AOS allowlist".into()),
    }
}
