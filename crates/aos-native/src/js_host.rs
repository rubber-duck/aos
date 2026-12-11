//! Host adapter for the portable @aos bridge. A dedicated V8 isolate/thread per
//! actor; asynchronous host operations never execute inside V8 callbacks.
use crate::{
    actors,
    js_vm::Vm,
    outbox,
    packages::{Build, Package, Packages},
    process_actor::Processes,
    runtime::{Context, Host, Result, deadline},
    transport,
};
use aos_core::{Envelope, schema};
use serde::Deserialize;
use serde_json::{Value, json};
use smol::channel::{Receiver, Sender, bounded};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

struct Running {
    stop: Sender<()>,
    done: Receiver<()>,
    context: Arc<Context>,
    package: String,
}
#[derive(Default)]
struct InitialAuthority {
    trusted: bool,
    grants: Vec<InitialGrant>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InitialGrant {
    role: String,
    scope: aos_core::authorization::Scope,
}
pub struct JavaScript {
    pub audio: Arc<crate::audio::Audio>,
    pub host: Arc<Host>,
    pub packages: Mutex<Packages>,
    pub processes: Arc<Processes>,
    pub streams: Arc<crate::filesystem::Streams>,
    bridge: String,
    actors: Mutex<BTreeMap<String, Running>>,
    storage: Arc<Context>,
}
impl JavaScript {
    pub fn new(
        host: Arc<Host>,
        packages: Packages,
        processes: Arc<Processes>,
        streams: Arc<crate::filesystem::Streams>,
        repository: &Path,
        audio: Arc<crate::audio::Audio>,
    ) -> Result<Arc<Self>> {
        let (storage, inbox) = host.register_trusted(
            &host.address("_state_runtime"),
            true,
            schema::description(
                "managed-state",
                "Internal managed-state dispatcher; no external storage commands",
                BTreeMap::new(),
            ),
            json!({}),
        )?;
        crate::runtime::start_standard(storage.clone(), inbox);
        Ok(Arc::new(Self {
            audio,
            host,
            packages: Mutex::new(packages),
            processes,
            streams,
            bridge: std::fs::read_to_string(repository.join("runtime/js/actor.js"))
                .map_err(|e| e.to_string())?,
            actors: Mutex::new(BTreeMap::new()),
            storage,
        }))
    }
    pub async fn resolve(
        self: &Arc<Self>,
        name: String,
        version: String,
        export: String,
    ) -> Result<Build> {
        let service = self.clone();
        smol::unblock(move || {
            service
                .packages
                .lock()
                .unwrap()
                .build(&name, &version, &export, "native")
        })
        .await
    }
    pub async fn spawn(
        self: &Arc<Self>,
        address: String,
        build: Build,
        options: Value,
    ) -> Result<String> {
        self.spawn_with_authority(address, build, options, true)
            .await
    }
    pub async fn spawn_with_authority(
        self: &Arc<Self>,
        address: String,
        build: Build,
        options: Value,
        trusted: bool,
    ) -> Result<String> {
        self.launch(
            address,
            build,
            options,
            InitialAuthority {
                trusted,
                grants: vec![],
            },
            None,
        )
        .await
    }
    async fn launch(
        self: &Arc<Self>,
        address: String,
        build: Build,
        options: Value,
        authority: InitialAuthority,
        previous_subject: Option<String>,
    ) -> Result<String> {
        if build.platform != "native" {
            return Err("native actor requires a native build".into());
        }
        if self.actors.lock().unwrap().len() >= 128 {
            return Err("JavaScript actor limit reached".into());
        }
        let (ready, started) = bounded(1);
        let (stop, stopping) = bounded(1);
        let (done, finished) = bounded(1);
        let service = self.clone();
        let target = address.clone();
        let cancel_start = stop.clone();
        std::thread::Builder::new()
            .name(format!("aos-js-{address}"))
            .spawn(move || {
                let result = smol::block_on(service.run(
                    target,
                    build,
                    options,
                    authority,
                    previous_subject,
                    stop,
                    stopping,
                    finished,
                    ready.clone(),
                ));
                if let Err(error) = result {
                    let _ = ready.try_send(Err(error.clone()));
                    eprintln!("JavaScript actor ended: {error}");
                }
                let _ = done.try_send(());
            })
            .map_err(|e| e.to_string())?;
        let result = deadline(Duration::from_secs(45), async {
            started.recv().await.map_err(|e| e.to_string())?
        })
        .await;
        if let Err(error) = result {
            let _ = cancel_start.try_send(());
            return Err(error);
        }
        Ok(address)
    }
    #[allow(clippy::too_many_arguments)]
    async fn run(
        self: Arc<Self>,
        address: String,
        build: Build,
        options: Value,
        authority: InitialAuthority,
        previous_subject: Option<String>,
        stop: Sender<()>,
        stopping: Receiver<()>,
        done: Receiver<()>,
        ready: Sender<Result<()>>,
    ) -> Result<()> {
        let mut vm = Vm::new();
        vm.eval(&self.bridge)?;
        let metadata: Value = serde_json::from_str(&vm.eval(&format!(
            "JSON.stringify(__aosLoad({}))",
            serde_json::to_string(&build).unwrap()
        ))?)
        .map_err(|e| e.to_string())?;
        let description = description(&metadata["description"])?;
        if !metadata["state"].is_object() {
            return Err("actor inspection view must be an object".into());
        }
        let (ctx, inbox) = self.host.register_with_authority(
            &address,
            false,
            description,
            metadata["state"].clone(),
            authority.trusted,
        )?;
        // Administrator-selected roles are installed before any actor startup code runs.
        let assigned = (|| -> Result<()> {
            let mut policy = self.host.authorization.policy.lock().unwrap();
            for grant in authority.grants {
                policy.assign_authorized("$host", &ctx.actor.id, &grant.role, grant.scope, true)?;
            }
            Ok(())
        })();
        if let Err(error) = assigned {
            let _ = self.host.remove(&ctx.actor);
            return Err(error);
        }
        if let Some(previous) = &previous_subject {
            self.host
                .authorization
                .policy
                .lock()
                .unwrap()
                .continue_subject(previous, &ctx.actor.id);
        }
        let feeds = match outbox::start(&self.host, &ctx) {
            Ok(feeds) => feeds,
            Err(error) => {
                let _ = self.host.remove(&ctx.actor);
                return Err(error);
            }
        };
        self.actors.lock().unwrap().insert(
            address.clone(),
            Running {
                stop,
                done,
                context: ctx.clone(),
                package: build.package.clone(),
            },
        );
        let init = self.host.envelope(
            &ctx.actor,
            &address,
            "lifecycle.start",
            json!({"build":build.id}),
            None,
            false,
        );
        let mut causes = BTreeMap::new();
        causes.insert(init.id.clone(), init.clone());
        let mut deliveries = BTreeMap::<String, crate::delivery::Delivery>::new();
        let mut completed_handlers = std::collections::BTreeSet::new();
        let mut references = BTreeMap::new();
        references.insert(init.id.clone(), 1usize);
        let (completed, results) = bounded::<Value>(128);
        let mut jobs = Vec::<smol::Task<()>>::new();
        let mut restart: Option<Build> = None;
        let mut stopping_at = None;
        let result:Result<()> = async {
            vm.eval(&format!("__aosStart({},{});'ok'",json!(address),options))?;
            loop {
                let operations:Vec<Value>=serde_json::from_str(&vm.eval("JSON.stringify(__aosDrain())")?).map_err(|e|e.to_string())?;
                for operation in operations {
                    let cause=if let Some(id)=operation["cause"].as_str(){match causes.get(id){Some(cause)=>cause.clone(),None=>{vm.eval(&format!("__aosComplete({});'ok'",json!({"id":operation["id"],"error":"Causal context expired; retain it for background work"})))?;continue;}}}else{init.clone()};
                    let id=operation["id"].clone();let op=operation["op"].as_str().ok_or("invalid host operation")?;
                    let delivery = deliveries.get(&cause.id).cloned();
                    if delivery.as_ref().is_some_and(|d|d.is_cancelled()) && !matches!(op,"release-cause"|"complete-message"|"handler-error"|"cancellation-wait"|"cancellation-status") {
                        vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"error":"DeliveryCancelled: accepted work was cancelled"})))?;continue;
                    }
                    match op {
                        "stop-self" => {vm.eval(&format!("__aosComplete({});__aosStop();'ok'",json!({"id":id,"value":null})))?;stopping_at=Some(std::time::Instant::now());},
                        "retain-cause"=>{if cause.id!=init.id {*references.entry(cause.id.clone()).or_default()+=1;}vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"value":null})))?;},
                        "release-cause"|"complete-message"=>{
                            if cause.id!=init.id && let Some(count)=references.get_mut(&cause.id) {
                                let completed = completed_handlers.contains(&cause.id);
                                let invalid = if op=="complete-message" {completed} else {*count <= if completed {0} else {1}};
                                if invalid {vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"error":"No retained delivery to release, or handler already completed"})))?;continue;}
                                if op=="complete-message" {completed_handlers.insert(cause.id.clone());}
                                *count-=1;
                                if *count==0 {references.remove(&cause.id);completed_handlers.remove(&cause.id);causes.remove(&cause.id);deliveries.remove(&cause.id);}
                            }
                            vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"value":null})))?;
                        },
                        "ready"=>{let _=ready.try_send(Ok(()));vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"value":null})))?;},
                        "fatal"=>return Err(operation["args"]["error"].to_string()),
                        "handler-error"=>{ctx.error(&cause,"javascript-handler",&operation["args"]["error"]);vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"value":null})))?;},
                        "stopped"=>return Ok(()),
                        "restart"=>{
                            if let Err(error) = self.host.authorization.require_host(&ctx.actor.id, "actor.restart") {
                                vm.eval(&format!("__aosComplete({});'ok'", json!({"id":id,"error":error})))?;
                                continue;
                            }
                            let candidate=if let Some(id)=operation["args"]["build"].as_str(){self.packages.lock().unwrap().artifact(id)}else{Ok(build.clone())};
                            let candidate=match candidate {
                                Ok(candidate) if candidate.package==build.package && candidate.platform=="native" => candidate,
                                result => {
                                    let error=result.err().unwrap_or_else(||"restart must select a native build of the same package".into());
                                    vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"error":error})))?;
                                    continue;
                                }
                            };
                            restart=Some(candidate);
                            vm.eval(&format!("__aosComplete({});__aosStop();'ok'",json!({"id":id,"value":null})))?;stopping_at=Some(std::time::Instant::now());
                        },
                        _=>{
                            let actor=ctx.clone();let service=self.clone();let completed=completed.clone();let name=op.to_owned();let args=operation["args"].clone();
                            // A cancellation subscription must allow the final delivery lease to close.
                            let delivery = delivery.filter(|_| !matches!(op, "cancellation-wait" | "cancellation-status"));
                            jobs.push(smol::spawn(async move {
                                let work=service.operation(&actor,&name,args,&cause);
                                let result=if let Some(delivery)=delivery {
                                    delivery.run(work).await
                                } else {work.await};
                                let reply=match result{Ok(value)=>json!({"id":id,"value":value}),Err(error)=>json!({"id":id,"error":error})};let _=completed.send(reply).await;
                            }));
                        }
                    }
                }
                jobs.retain(|job|!job.is_finished());
                if stopping.try_recv().is_ok() && stopping_at.is_none() {vm.eval("__aosStop();'ok'")?;stopping_at=Some(std::time::Instant::now());}
                if stopping_at.is_some_and(|at|at.elapsed()>Duration::from_secs(5)){return Err("actor shutdown deadline expired".into());}
                enum Input { Message(crate::delivery::Delivery), Result(Value), Tick }
                let input=smol::future::race(async {match inbox.recv_queued().await{Ok(m)=>Input::Message(m),Err(_)=>Input::Tick}},smol::future::race(async {match results.recv().await{Ok(r)=>Input::Result(r),Err(_)=>Input::Tick}},async {smol::Timer::after(Duration::from_millis(5)).await;Input::Tick})).await;
                match input {
                    Input::Result(reply)=>{vm.eval(&format!("__aosComplete({reply});'ok'"))?;},
                    Input::Message(message)=>{
                        let handled=ctx.validate(&message).and_then(|()|{
                            if message.message.kind=="health" {ctx.host.authorization.deliveries.begin(&ctx.actor,&message)?;ctx.reply(&message,"healthy",json!({"status":if ctx.state.lock().unwrap()["phase"]=="failed"{"degraded"}else{"ok"},"detail":"JavaScript actor; managed state saves use the storage actor; mailbox is in-memory"}))?;Ok(true)}else{ctx.common(&message)}
                        });
                        match handled {Ok(true)=>continue,Err(e)=>{ctx.error(&message,"invalid-message",e);continue;},Ok(false)=>{}}
                        if stopping_at.is_some() {ctx.error(&message,"actor-stopping","Actor is stopping");continue;}
                        if causes.len()>=1024 {return Err("actor causal context capacity reached; restart required".into());}
                        causes.insert(message.id.clone(),message.envelope());
                        deliveries.insert(message.id.clone(),message.clone());
                        references.insert(message.id.clone(),1);
                        vm.eval(&format!("__aosReceive({});'ok'",serde_json::to_string(&message).unwrap()))?;
                    },Input::Tick=>{}
                }
            }
        }.await;
        drop(jobs);
        self.processes.stop_owner(&ctx.actor);
        self.streams.revoke_producer(&ctx.actor, &init);
        for feed in feeds {
            let _ = self.host.remove(&feed.actor);
        }
        let continuing = restart.is_some() && result.is_ok();
        let _ = self.host.remove_actor(&ctx.actor, continuing);
        self.actors.lock().unwrap().remove(&address);
        if let Some(build) = restart
            && result.is_ok()
        {
            let service = self.clone();
            let previous = ctx.actor.id.clone();
            smol::spawn(async move {
                if let Err(e) = service
                    .launch(
                        address,
                        build,
                        options,
                        InitialAuthority::default(),
                        Some(previous.clone()),
                    )
                    .await
                {
                    service
                        .host
                        .authorization
                        .policy
                        .lock()
                        .unwrap()
                        .remove_subject(&previous);
                    eprintln!("actor restart failed: {e}");
                }
            })
            .detach();
        }
        result
    }
    async fn operation(
        self: &Arc<Self>,
        actor: &Arc<Context>,
        op: &str,
        args: Value,
        cause: &Envelope,
    ) -> Result<Value> {
        let text = |key: &str| args[key].as_str().ok_or_else(|| format!("missing {key}"));
        let storage_slot = || {
            self.actors
                .lock()
                .unwrap()
                .get(&actor.actor.address)
                .map(|running| format!("package:{}", running.package))
                .ok_or_else(|| "actor is no longer running".to_owned())
        };
        match op {
            "begin-message" => {
                self.host
                    .authorization
                    .deliveries
                    .begin(&actor.actor, cause)?;
                Ok(Value::Null)
            }
            "cancellation-status" => Ok(json!(
                self.host
                    .authorization
                    .deliveries
                    .ensure(&actor.actor, cause)
                    .is_err()
            )),
            "cancellation-wait" => {
                self.host
                    .authorization
                    .deliveries
                    .cancelled(&actor.actor, cause)
                    .await?;
                Ok(Value::Null)
            }
            "auth" => {
                let operation = text("operation")?;
                let subject = match args["as"].as_str().unwrap_or("self") {
                    "self" => &actor.actor.id,
                    "caller" if cause.message.kind != "lifecycle.start" => &cause.from.id,
                    "caller" => {
                        return Err(
                            "AuthorizationUnavailable: no incoming caller in lifecycle context"
                                .into(),
                        );
                    }
                    _ => return Err("invalid authorization subject".into()),
                };
                if args["as"] == "caller" && matches!(operation, "check" | "roles") {
                    let authority = self
                        .host
                        .authorization
                        .deliveries
                        .authority(&actor.actor, cause)?;
                    let resource = args["resource"].as_str().ok_or("resource required")?;
                    return if operation == "check" {
                        Ok(json!(authority.check(text("action")?, resource)))
                    } else {
                        Ok(json!(
                            authority
                                .bindings
                                .iter()
                                .filter(|binding| authority.grants.get(resource).is_some_and(
                                    |actions| actions.values().any(|ids| ids.contains(&binding.id))
                                ))
                                .collect::<Vec<_>>()
                        ))
                    };
                }
                let result = self
                    .host
                    .authorization
                    .dispatch(&actor.actor, subject, operation, &args)
                    .await;
                self.host.report_cancellations();
                result
            }
            "call" => Ok(actor
                .call(
                    text("to")?,
                    text("type")?,
                    args["payload"].clone(),
                    Some(cause),
                )
                .await?
                .message
                .payload),
            "request" => {
                let reply = actor
                    .request(
                        text("to")?,
                        text("type")?,
                        args["payload"].clone(),
                        Some(cause),
                    )
                    .await?;
                Ok(
                    json!({"from":reply.from,"type":reply.message.kind,"payload":reply.message.payload}),
                )
            }
            "send" => {
                let id = actor.send_tracked(
                    text("to")?,
                    text("type")?,
                    args["payload"].clone(),
                    Some(cause),
                )?;
                Ok(json!(id))
            }
            "reply" => {
                actor.reply(cause, text("type")?, args["payload"].clone())?;
                Ok(Value::Null)
            }
            "event" => {
                actor.publish("activity",json!({"phase":text("phase")?,"detail":text("detail")?,"data":args["data"],"requester":cause.from,"request":cause.id,"entry":null}),cause);
                Ok(Value::Null)
            }
            "hosts" => Ok(json!(self.host.namespaces())),
            "description" => {
                actor.update_description(description(&args["description"])?)?;
                Ok(Value::Null)
            }
            "view" => {
                if !args["state"].is_object() {
                    return Err("actor inspection view must be an object".into());
                }
                actor.change_state(args["state"].clone(), cause);
                Ok(Value::Null)
            }
            "restore" => {
                crate::persistent_files::record_as(
                    actor,
                    &self.storage,
                    &self.streams,
                    &storage_slot()?,
                    None,
                    cause,
                )
                .await
            }
            "checkpoint" => {
                if !args["view"].is_object() {
                    return Err("actor inspection view must be an object".into());
                }
                let saved = crate::persistent_files::record_as(
                    actor,
                    &self.storage,
                    &self.streams,
                    &storage_slot()?,
                    Some(&args),
                    cause,
                )
                .await?;
                actor.change_state(args["view"].clone(), cause);
                Ok(saved)
            }
            "pipe" => {
                self.host
                    .authorization
                    .require_host(&actor.actor.id, "stream.transfer")?;
                let name = text("name")?;
                let host = aos_core::Pattern::parse(name)?.host;
                let resolved = actor
                    .call(
                        &format!("{host}/_streams"),
                        "resolve",
                        json!({"name":name}),
                        Some(cause),
                    )
                    .await?;
                let bytes = args
                    .get("bytes")
                    .map(|v| {
                        serde_json::from_value::<Vec<u8>>(v.clone()).map_err(|e| e.to_string())
                    })
                    .transpose()?;
                transport::pipe_io_authorized(
                    resolved.message.payload["endpoint"]
                        .as_str()
                        .ok_or("missing endpoint")?,
                    &self.host.native_resource_name(name)?,
                    text("operation")?,
                    bytes,
                    resolved.message.payload["ticket"]
                        .as_str()
                        .map(String::from),
                )
                .await
            }
            "read-text" | "read-binary" => {
                self.host
                    .authorization
                    .require_host(&actor.actor.id, "stream.transfer")?;
                let name = text("name")?;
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
                let max_bytes = match args.get("maxBytes") {
                    Some(v) => v.as_u64().ok_or("maxBytes must be a nonnegative integer")?,
                    None => 2 * 1024 * 1024,
                };
                let mut bytes = Vec::new();
                transport::read_stream_into(
                    endpoint,
                    &self.host.native_resource_name(name)?,
                    transport::ReadOptions {
                        ticket: resolved.message.payload["ticket"]
                            .as_str()
                            .map(String::from),
                        ..Default::default()
                    },
                    &mut bytes,
                    Some(max_bytes),
                    |_| {},
                )
                .await?;
                let count = bytes.len();
                if op == "read-binary" {
                    return Ok(json!({"bytes":bytes}));
                }
                let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
                Ok(json!({"text":text,"bytes":count}))
            }
            "consume-text" => {
                self.host
                    .authorization
                    .require_host(&actor.actor.id, "stream.transfer")?;
                let name = self.host.native_resource_name(text("name")?)?;
                self.streams.require_upload_owner(&name, &actor.actor)?;
                let bytes = self.streams.consume_upload(&name)?;
                let count = bytes.len();
                let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
                Ok(json!({"text":text,"bytes":count}))
            }
            "publish-text" => {
                let bytes = text("text")?.as_bytes();
                if bytes.len() > 2 * 1024 * 1024 {
                    return Err("text stream exceeds 2 MiB".into());
                }
                Ok(json!(self.streams.register_bytes_for(
                    bytes.to_vec(),
                    cause,
                    "actor-text",
                    actor.clone()
                )?))
            }
            "upload-text" => {
                self.host
                    .authorization
                    .require_host(&actor.actor.id, "stream.transfer")?;
                let bytes = text("text")?.as_bytes();
                if bytes.len() > 2 * 1024 * 1024 {
                    return Err("text stream exceeds 2 MiB".into());
                }
                let host = text("host")?;
                if !aos_core::routing::valid_host(host) {
                    return Err("invalid upload host".into());
                }
                let service = format!("{host}/_streams");
                let reference = actor
                    .call(
                        &service,
                        "create-upload",
                        json!({"size":bytes.len()}),
                        Some(cause),
                    )
                    .await?
                    .message
                    .payload;
                let resolved = actor
                    .call(&service, "resolve", reference.clone(), Some(cause))
                    .await?;
                let name = reference["name"].as_str().ok_or("missing upload name")?;
                transport::upload_stream_authorized(
                    resolved.message.payload["endpoint"]
                        .as_str()
                        .ok_or("missing upload endpoint")?,
                    &self.host.native_resource_name(name)?,
                    bytes,
                    resolved.message.payload["ticket"]
                        .as_str()
                        .map(String::from),
                )
                .await?;
                Ok(reference)
            }
            "sleep" => {
                let ms = args["ms"].as_u64().ok_or("invalid timer")?;
                if ms > 60_000 {
                    return Err("timer exceeds 60s".into());
                }
                smol::Timer::after(Duration::from_millis(ms)).await;
                Ok(Value::Null)
            }
            "spawn" => {
                self.host
                    .authorization
                    .require_host(&actor.actor.id, "actor.spawn")?;
                if !self
                    .host
                    .authorization
                    .policy
                    .lock()
                    .unwrap()
                    .is_admin(&actor.actor.id)
                {
                    return Err("PermissionDenied: delegated child authority is not configured; spawn requires administration".into());
                }
                let name = text("name")?;
                if name.contains('/') || name.starts_with('_') || name.is_empty() {
                    return Err("child name must be one non-system path segment".into());
                }
                let build = self
                    .resolve(
                        text("package")?.into(),
                        text("version")?.into(),
                        args["export"].as_str().unwrap_or(".").into(),
                    )
                    .await?;
                Ok(json!(
                    self.spawn(
                        format!("{}/{name}", actor.actor.address),
                        build,
                        args.get("options").cloned().unwrap_or(json!({}))
                    )
                    .await?
                ))
            }
            _ => Err(format!("unsupported host operation: {op}")),
        }
    }
    pub async fn stop(&self, address: &str) -> Result<()> {
        let handle = self
            .actors
            .lock()
            .unwrap()
            .get(address)
            .map(|h| (h.stop.clone(), h.done.clone()));
        if let Some((stop, done)) = handle {
            let _ = stop.send(()).await;
            deadline(Duration::from_secs(8), async {
                done.recv().await.map_err(|e| e.to_string())
            })
            .await?;
        }
        Ok(())
    }
    pub async fn stop_all(&self) -> Result<()> {
        let names: Vec<_> = self.actors.lock().unwrap().keys().cloned().collect();
        for name in names {
            self.stop(&name).await?;
        }
        self.audio.shutdown().await;
        self.streams.media.shutdown().await;
        self.processes.shutdown().await
    }
    pub fn context(&self, address: &str) -> Result<Arc<Context>> {
        self.actors
            .lock()
            .unwrap()
            .get(address)
            .map(|h| h.context.clone())
            .ok_or_else(|| "JS actor not running".into())
    }
    pub fn start_registry(self: &Arc<Self>) -> Result<()> {
        let mut messages = BTreeMap::new();
        for kind in [
            "packages.list",
            "packages.publish",
            "packages.build",
            "packages.artifact",
            "packages.spawn",
        ] {
            messages.insert(
                kind.into(),
                schema::definition(
                    &["incoming"],
                    json!({"type":"object"}),
                    "AOS package operation",
                ),
            );
        }
        messages.insert(
            "packages.result".into(),
            schema::definition(
                &["outgoing"],
                json!({"type":"object"}),
                "Package operation result",
            ),
        );
        let (ctx, inbox) = self.host.register(
            &self.host.address("_packages"),
            true,
            schema::description(
                "packages",
                "Versioned AOS package registry, compiler and dependency graph",
                messages,
            ),
            json!({}),
        )?;
        outbox::start(&self.host, &ctx)?;
        let service = self.clone();
        smol::spawn(async move {
            while let Ok(message) = inbox.recv().await {
                if let Ok(true) = ctx.common(&message) {
                    continue;
                }
                let service = service.clone();
                let actor = ctx.clone();
                smol::spawn(async move {
                    let result: Result<Value> = async {
                        actor.validate(&message)?;
                        let p = &message.message.payload;
                        match message.message.kind.as_str() {
                            "packages.list" => {
                                let service = service.clone();
                                Ok(
                                    smol::unblock(move || json!({"packages":service.packages.lock().unwrap().list()}))
                                        .await,
                                )
                            }
                            "packages.publish" => {
                                let source = if let Some(name) = p["stream"]["name"].as_str() {
                                    // The registry's own authority cannot turn a
                                    // guessed caller-supplied name into read access.
                                    if aos_core::Pattern::parse(name)?.host == service.host.namespace {
                                        let ticket = service.streams.access_ticket(name, &message.from)?;
                                        service.streams.claim_access(name, Some(&ticket))?;
                                    } else if !service.host.authorization.policy.lock().unwrap().is_admin(&message.from.id) {
                                        return Err("PermissionDenied: remote package source streams require an authenticated transfer grant; use inline source".into());
                                    }
                                    if service.streams.is_upload(name) {
                                        service.streams.require_upload_owner(name, &message.from)?;
                                        serde_json::from_slice(&service.streams.consume_upload(name)?).map_err(|e|e.to_string())?
                                    } else {
                                    let value = service
                                        .operation(
                                            &actor,
                                            "read-text",
                                            json!({"name":name}),
                                            &message,
                                        )
                                        .await?;
                                    serde_json::from_str(
                                        value["text"].as_str().ok_or("invalid source stream")?,
                                    )
                                    .map_err(|e| e.to_string())?
                                    }
                                } else {
                                    p["package"].clone()
                                };
                                let package: Package =
                                    serde_json::from_value(source).map_err(|e| e.to_string())?;
                                if package.manifest.name == "@aos" {
                                    return Err("@aos is supplied by the host".into());
                                }
                                let service = service.clone();
                                smol::unblock(move || {
                                    service.packages.lock().unwrap().publish(package)
                                })
                                .await
                            }
                            "packages.artifact" => {
                                let build = service.packages.lock().unwrap().artifact(p["build"].as_str().ok_or("build required")?)?;
                                let bytes = serde_json::to_vec(&build).map_err(|e|e.to_string())?;
                                let stream = service.streams.register_bytes_for(bytes, &message, "package-build", actor.clone())?;
                                Ok(json!({"stream":stream,"build":build.id}))
                            }
                            "packages.build" | "packages.spawn" => {
                                let build = if let Some(id) = p["build"].as_str() {
                                    service.packages.lock().unwrap().artifact(id)?
                                } else {
                                    let name=p["name"].as_str().ok_or("package name required")?.to_owned();
                                    let version=p["version"].as_str().ok_or("version required")?.to_owned();
                                    let export=p["export"].as_str().unwrap_or(".").to_owned();
                                    let platform=p["platform"].as_str().unwrap_or("native").to_owned();
                                    if !matches!(platform.as_str(),"native"|"browser") {return Err("unsupported package platform".into());}
                                    if message.message.kind=="packages.spawn" && platform!="native" {return Err("native host cannot launch a browser build".into());}
                                    let builder=service.clone();
                                    smol::unblock(move||builder.packages.lock().unwrap().build(&name,&version,&export,&platform)).await?
                                };
                                if message.message.kind == "packages.spawn" {
                                    if !service.host.authorization.policy.lock().unwrap().is_admin(&message.from.id) {
                                        return Err("PermissionDenied: package launch requires administration".into());
                                    }
                                    let address = p["address"]
                                        .as_str()
                                        .ok_or("actor address required")?
                                        .to_owned();
                                    let id = build.id.clone();
                                    let trusted = match p["authority"].as_str().unwrap_or("administrator") {
                                        "administrator" => true,
                                        "scoped" => false,
                                        _ => return Err("authority must be scoped or administrator".into()),
                                    };
                                    let grants = serde_json::from_value(p.get("grants").cloned().unwrap_or(json!([])))
                                        .map_err(|e| format!("invalid launch grants: {e}"))?;
                                    service
                                        .launch(
                                            address.clone(),
                                            build,
                                            p.get("options").cloned().unwrap_or(json!({})),
                                            InitialAuthority { trusted, grants },
                                            None,
                                        )
                                        .await?;
                                    let actor = service.host.record(&address)?.actor;
                                    let resource = service.host.authorization.resource(&actor);
                                    Ok(json!({"address":address,"build":id,"actor":actor,"authorization":{"resource":resource}}))
                                } else {
                                    Ok(json!({"build":build.id,"graph":build.graph}))
                                }
                            }
                            _ => Err("unsupported package operation".into()),
                        }
                    }
                    .await;
                    match result {
                        Ok(value) => {
                            let _ = actor.reply(&message, "packages.result", value);
                        }
                        Err(error) => actor.error(&message, "package-failed", error),
                    }
                })
                .detach();
            }
        })
        .detach();
        Ok(())
    }
}
pub fn description(value: &Value) -> Result<Value> {
    let mut extra: BTreeMap<String, Value> =
        serde_json::from_value(value["messages"].clone()).map_err(|e| e.to_string())?;
    extra.entry("activity".into()).or_insert_with(|| {
        schema::definition(
            &["outgoing"],
            schema::activity_schema(),
            "Actor activity independent of state changes",
        )
    });
    Ok(actors::with_client_protocol(schema::description(
        value["actorType"].as_str().ok_or("actorType required")?,
        value["description"]
            .as_str()
            .ok_or("actor description required")?,
        extra,
    )))
}
