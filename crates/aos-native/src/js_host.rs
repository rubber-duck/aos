//! Host adapter for the portable @aos bridge. A dedicated V8 isolate/thread per
//! actor; asynchronous host operations never execute inside V8 callbacks.
use crate::{
    actors,
    js_vm::Vm,
    packages::{Build, Package, Packages},
    process_actor::Processes,
    runtime::{Context, Host, Outbound, Result, deadline},
    transport,
};
use aos_core::{Envelope, schema};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use smol::channel::{Receiver, Sender, bounded};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

// A partial spool belongs to one live delivery. No ticket is exposed before
// the last chunk, and dropping the delivery or actor discards unfinished data.
fn publish_text_part(
    publications: &mut BTreeMap<String, std::fs::File>,
    args: &Value,
    cause: &Envelope,
    actor: &Arc<Context>,
    streams: &crate::filesystem::Streams,
) -> Result<Value> {
    use std::io::{Seek, Write};
    actor
        .host
        .authorization
        .require_host(&actor.actor.id, "stream.transfer")?;
    let text = args["text"].as_str().ok_or("missing text")?;
    if text.len() > 2 * 1024 * 1024 {
        return Err("text part exceeds 2 MiB".into());
    }
    let mut file = if args["first"] == true {
        if publications.contains_key(&cause.id) {
            return Err("A text publication is already in progress for this delivery".into());
        }
        tempfile::tempfile().map_err(|e| e.to_string())?
    } else {
        publications
            .remove(&cause.id)
            .ok_or("No pending text publication")?
    };
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    if args["last"] != true {
        publications.insert(cause.id.clone(), file);
        return Ok(Value::Null);
    }
    file.rewind().map_err(|e| e.to_string())?;
    Ok(json!(streams.register_text_file(
        file,
        cause,
        actor.clone()
    )?))
}

enum Input {
    Message(crate::delivery::Delivery),
    Result(Value),
    Reply(Box<Result<Envelope>>),
    Stop,
    Timer,
}

async fn next_input(
    inbox: &crate::delivery::Inbox,
    results: &Receiver<Value>,
    replies: &Receiver<Result<Envelope>>,
    stopping: &Receiver<()>,
    stopping_at: Option<Instant>,
    delay: Option<u64>,
) -> Input {
    use smol::future::race;
    let timer = delay.map(|ms| Instant::now() + Duration::from_millis(ms));
    let limit = stopping_at.map(|start| start + Duration::from_secs(5));
    let wake = limit.into_iter().chain(timer).min();
    let lifecycle = async {
        if stopping_at.is_some() {
            std::future::pending::<()>().await;
        }
        let _ = stopping.recv().await;
        Input::Stop
    };
    let message = async {
        match inbox.recv_queued().await {
            Ok(message) => Input::Message(message),
            Err(_) if stopping_at.is_some() => std::future::pending().await,
            Err(_) => Input::Stop,
        }
    };
    let result = async { Input::Result(results.recv().await.expect("actor holds result sender")) };
    let timer = async {
        crate::runtime::wait_until(wake).await;
        Input::Timer
    };
    let reply = async {
        Input::Reply(Box::new(
            replies.recv().await.expect("actor holds reply sender"),
        ))
    };
    race(race(message, race(result, reply)), race(lifecycle, timer)).await
}

struct Running {
    provider: bool,
    managed: Option<crate::app_state::ManagedRecord>,
    stop: Sender<()>,
    done: Receiver<()>,
    context: Arc<Context>,
    package: String,
}
/// Launcher-owned message handlers sharing a JS actor's identity and mailbox.
/// These cannot be installed by a package, actor message or launch options.
pub(crate) struct NativeProtocol {
    pub managed: crate::app_state::ManagedRecord,
    pub messages: BTreeMap<String, Value>,
    pub inbox: Sender<crate::delivery::Delivery>,
}
#[derive(Clone)]
struct SessionOwner {
    actor: aos_core::ActorRef,
    link: Option<Sender<Outbound>>,
}
#[derive(Default)]
struct InitialAuthority {
    session_owner: Option<SessionOwner>,
    native: Option<NativeProtocol>,
    profiles: Option<Vec<String>>,
    trusted: bool,
    grants: Vec<InitialGrant>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InitialGrant {
    pub role: String,
    pub expected_revision: u64,
    pub scope: aos_core::authorization::Scope,
}
impl InitialGrant {
    pub(crate) fn install(
        &self,
        policy: &mut aos_core::authorization::Authorization,
        subject: &str,
    ) -> Result<aos_core::authorization::Binding> {
        policy.require_active_revision(&self.role, self.expected_revision)?;
        policy.assign_authorized("$host", subject, &self.role, self.scope.clone(), true)
    }
}
pub struct JavaScript {
    provider_dir: std::path::PathBuf,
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
        state: &Path,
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
            provider_dir: state.join("providers"),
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
                ..Default::default()
            },
            None,
        )
        .await
        .map(|actor| actor.address)
    }
    pub(crate) async fn spawn_scoped(
        self: &Arc<Self>,
        address: String,
        build: Build,
        options: Value,
        grants: Vec<InitialGrant>,
        profiles: Vec<String>,
        native: Option<NativeProtocol>,
    ) -> Result<String> {
        self.launch(
            address,
            build,
            options,
            InitialAuthority {
                session_owner: None,
                trusted: false,
                grants,
                profiles: Some(profiles),
                native,
            },
            None,
        )
        .await
        .map(|actor| actor.address)
    }
    async fn launch(
        self: &Arc<Self>,
        address: String,
        build: Build,
        options: Value,
        authority: InitialAuthority,
        previous_subject: Option<String>,
    ) -> Result<aos_core::ActorRef> {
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
        if result.is_err() {
            let _ = cancel_start.try_send(());
        }
        result
    }
    #[allow(clippy::too_many_arguments)]
    async fn run(
        self: Arc<Self>,
        address: String,
        build: Build,
        mut options: Value,
        authority: InitialAuthority,
        previous_subject: Option<String>,
        stop: Sender<()>,
        stopping: Receiver<()>,
        done: Receiver<()>,
        ready: Sender<Result<aos_core::ActorRef>>,
    ) -> Result<()> {
        let mut vm = Vm::new();
        vm.eval(&self.bridge)?;
        let metadata: Value = serde_json::from_str(&vm.eval(&format!(
            "JSON.stringify(__aosLoad({}))",
            serde_json::to_string(&build).unwrap()
        ))?)
        .map_err(|e| e.to_string())?;
        let mut description = description(&metadata["description"])?;
        if let Some(native) = &authority.native {
            for (name, definition) in &native.messages {
                if !description["messages"][name].is_null() {
                    return Err(format!("Duplicate native handler: {name}"));
                }
                description["messages"][name] = definition.clone();
            }
        }
        if !metadata["state"].is_object() {
            return Err("actor inspection view must be an object".into());
        }
        // The operator launches a session at a stable managed-state slot.
        // Chat supplies a separate workspace-scoped slot for its children.
        // Catalog probes and other exports must never inherit these mounts.
        let provider = matches!(
            build.package.as_str(),
            "@aos/codex" | "@aos/claude" | "@aos/agy" | "@aos/muse"
        ) && build.entry == format!("/{}@{}/index.ts", build.package, build.version);
        let mount = if provider && authority.native.is_none() && options["persistent"] != false {
            let key = Sha256::digest(format!("{address}\0package:{}", build.package));
            let home = self.provider_dir.join(format!("actor-{key:x}"));
            options["nativeStorage"] = json!(true);
            Some(crate::process_sandbox::providers::session_mount(
                &build.package,
                &home,
            )?)
        } else {
            None
        };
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
                grant.install(&mut policy, &ctx.actor.id)?;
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
        if let Some(profiles) = authority.profiles {
            self.processes.restrict_profiles(&ctx.actor, profiles);
        }
        // A watch owns only this registration's stop sender. Dropping the
        // task on exit cancels it, even when the address is immediately reused.
        let _owner_watch = authority.session_owner.clone().map(|owner| {
            let host = self.host.clone();
            let stop = stop.clone();
            smol::spawn(async move {
                match owner.link {
                    Some(link) => {
                        smol::future::or(link.closed(), host.owner_gone(&owner.actor)).await
                    }
                    None => host.owner_gone(&owner.actor).await,
                }
                let _ = stop.try_send(());
            })
        });
        self.actors.lock().unwrap().insert(
            address.clone(),
            Running {
                provider,
                managed: authority.native.as_ref().map(|n| n.managed.clone()),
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
        let mut publications = BTreeMap::<String, std::fs::File>::new();
        let mut completed_handlers = std::collections::BTreeSet::new();
        let mut references = BTreeMap::new();
        references.insert(init.id.clone(), 1usize);
        let (completed, results) = bounded::<Value>(128);
        let (return_path, replies) = bounded(256);
        let mut jobs = Vec::<smol::Task<()>>::new();
        let mut restart: Option<Build> = None;
        let mut stopping_at = None;
        let result:Result<()> = async {
            if let Some((profile, mount)) = mount {
                self.processes.bind_journal(&ctx.actor, profile, mount)?;
            }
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
                        "publish-text-part" => {
                            let result = publish_text_part(&mut publications, &operation["args"], &cause, &ctx, &self.streams);
                            let reply = match result {
                                Ok(value) => json!({"id":id,"value":value}),
                                Err(error) => json!({"id":id,"error":error}),
                            };
                            vm.eval(&format!("__aosComplete({reply});'ok'"))?;
                        },
                        "dispatch" => {
                            let result = match ctx.dispatch(&operation["args"], &cause, &return_path) {
                                Ok(value) => json!({"id":id,"value":value}),
                                Err(error) => json!({"id":id,"error":error}),
                            };
                            vm.eval(&format!("__aosComplete({result});'ok'"))?;
                        },
                        "stop-self" => {vm.eval(&format!("__aosComplete({});__aosStop();'ok'",json!({"id":id,"value":null})))?;stopping_at=Some(std::time::Instant::now());},
                        "instrument"=>{let result=ctx.instrument(&cause,&operation["args"]);let response=match result{Ok(())=>json!({"id":id,"value":null}),Err(e)=>json!({"id":id,"error":e})};vm.eval(&format!("__aosComplete({response});'ok'"))?;},
                        "retain-cause"=>{ctx.host.authorization.deliveries.mark(&ctx.actor,&cause,"retained");if cause.id!=init.id {*references.entry(cause.id.clone()).or_default()+=1;}vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"value":null})))?;},
                        "release-cause"|"complete-message"=>{
                            if cause.id!=init.id && let Some(count)=references.get_mut(&cause.id) {
                                let completed = completed_handlers.contains(&cause.id);
                                let invalid = if op=="complete-message" {completed} else {*count <= if completed {0} else {1}};
                                if invalid {vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"error":"No retained delivery to release, or handler already completed"})))?;continue;}
                                if op=="complete-message" {if let Some(d)=delivery.as_ref(){d.handler_returned()}completed_handlers.insert(cause.id.clone());}
                                *count-=1;
                                if *count==0 {references.remove(&cause.id);completed_handlers.remove(&cause.id);causes.remove(&cause.id);deliveries.remove(&cause.id);}
                            }
                            vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"value":null})))?;
                        },
                        "ready"=>{let _=ready.try_send(Ok(ctx.actor.clone()));vm.eval(&format!("__aosComplete({});'ok'",json!({"id":id,"value":null})))?;},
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
                                // An admitted save can commit before its reply reaches the VM.
                                // Preserve the returned version for the next serialized save,
                                // including a cancellation cleanup checkpoint.
                                let result = match &delivery {
                                    Some(d) if name != "checkpoint" => d.run(work).await,
                                    Some(d) if d.is_cancelled() => Err("DeliveryCancelled: checkpoint not started".into()),
                                    _ => work.await,
                                };
                                let reply=match result{Ok(value)=>json!({"id":id,"value":value}),Err(error)=>json!({"id":id,"error":error})};let _=completed.send(reply).await;
                            }));
                        }
                    }
                }
                publications.retain(|id, _| causes.contains_key(id));
                jobs.retain(|job|!job.is_finished());
                if stopping_at.is_some_and(|at|at.elapsed()>=Duration::from_secs(5)){return Err("actor shutdown deadline expired".into());}
                let delay = serde_json::from_str(&vm.eval("__aosDelay()")?).map_err(|e| e.to_string())?;
                match next_input(&inbox, &results, &replies, &stopping, stopping_at, delay).await {
                    Input::Stop => {vm.eval("__aosStop();'ok'")?;stopping_at=Some(Instant::now());},
                    Input::Reply(reply)=>{
                        let message=serde_json::to_string(&(*reply)?).map_err(|e|e.to_string())?;
                        vm.eval(&format!("__aosReply({message});'ok'"))?;
                    },
                    Input::Result(reply)=>{vm.eval(&format!("__aosComplete({reply});'ok'"))?;},
                    Input::Message(message)=>{
                        let handled=ctx.validate(&message).and_then(|()|{
                            if message.message.kind=="health" {ctx.host.authorization.deliveries.begin(&ctx.actor,&message)?;ctx.reply(&message,"healthy",json!({"status":if ctx.state.lock().unwrap()["phase"]=="failed"{"degraded"}else{"ok"},"detail":"JavaScript actor; managed state saves use the storage actor; mailbox is in-memory"}))?;Ok(true)}else{ctx.common(&message)}
                        });
                        match handled {Ok(true)=>continue,Err(e)=>{ctx.error(&message,"invalid-message",e);continue;},Ok(false)=>{}}
                        if stopping_at.is_some() {ctx.error(&message,"actor-stopping","Actor is stopping");continue;}
                        if let Some(native) = &authority.native
                            && native.messages.contains_key(&message.message.kind)
                        {
                            if ctx.host.authorization.deliveries.begin(&ctx.actor, &message).is_ok()
                                && let Err(error) = native.inbox.try_send(message)
                            {
                                ctx.error(&error.into_inner(), "handler-unavailable", "Native handler unavailable");
                            }
                            continue;
                        }
                        if causes.len()>=1024 {return Err("actor causal context capacity reached; restart required".into());}
                        causes.insert(message.id.clone(),message.envelope());
                        deliveries.insert(message.id.clone(),message.clone());
                        references.insert(message.id.clone(),1);
                        vm.eval(&format!("__aosReceive({});'ok'",serde_json::to_string(&message).unwrap()))?;
                    },Input::Timer=>{}
                }
            }
        }.await;
        for message in deliveries.values() {
            if !completed_handlers.contains(&message.id) {
                self.host
                    .authorization
                    .deliveries
                    .mark(&ctx.actor, message, "unknown")
            }
        }
        drop(jobs);
        self.streams.revoke_producer(&ctx.actor, &init);
        let continuing = restart.is_some() && result.is_ok();
        let _ = self.host.remove_actor(&ctx.actor, continuing);
        self.processes.stop_owner(&ctx.actor);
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
                        InitialAuthority {
                            session_owner: authority.session_owner,
                            ..Default::default()
                        },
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
        let storage = || {
            self.actors
                .lock()
                .unwrap()
                .get(&actor.actor.address)
                .filter(|running| running.context.actor.id == actor.actor.id)
                .map(|running| {
                    (
                        format!("package:{}", running.package),
                        running.managed.clone(),
                        running.provider,
                    )
                })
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
                        Ok(json!(authority.roles_at_acceptance(resource)))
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
                .call_with_timeout(
                    crate::runtime::Target::parse(&args["to"])?,
                    text("type")?,
                    args["payload"].clone(),
                    Some(cause),
                    match args.get("timeoutMs") {
                        None => crate::runtime::REQUEST_TIMEOUT,
                        Some(value) => Duration::from_millis(
                            value
                                .as_u64()
                                .filter(|ms| (1..=86_410_000).contains(ms))
                                .ok_or("invalid call deadline")?,
                        ),
                    },
                )
                .await?
                .message
                .payload),
            "request" => {
                let reply = actor
                    .request(
                        crate::runtime::Target::parse(&args["to"])?,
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
                let id = actor
                    .send_tracked(
                        crate::runtime::Target::parse(&args["to"])?,
                        text("type")?,
                        args["payload"].clone(),
                        Some(cause),
                    )
                    .await?;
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
            "restore" | "checkpoint" => {
                let update = (op == "checkpoint").then_some(&args);
                if update.is_some() && !args["view"].is_object() {
                    return Err("actor inspection view must be an object".into());
                }
                let (slot, managed, provider) = storage()?;
                let compact = update
                    .filter(|_| provider || managed.is_some())
                    .map(|args| crate::app_state::agent_checkpoint(args, managed.is_none()));
                let update = compact.as_ref().or(update);
                let record = if let Some(managed) = managed {
                    managed.record(update)?
                } else {
                    crate::persistent_files::record_as(
                        actor,
                        &self.storage,
                        &self.streams,
                        &slot,
                        update,
                        cause,
                    )
                    .await?
                };
                if update.is_some() {
                    actor.change_state(args["view"].clone(), cause);
                }
                Ok(record)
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
                // Capture the original link before resolving the build. A new
                // connection under the same mount cannot inherit this session.
                let session_owner = if args["stopWithCaller"] == true {
                    if cause.message.kind == "lifecycle.start" {
                        return Err("Session launch requires an incoming caller".into());
                    }
                    Some(SessionOwner {
                        actor: cause.from.clone(),
                        link: self.host.consumer_link(&cause.from)?,
                    })
                } else {
                    None
                };
                let build = self
                    .resolve(
                        text("package")?.into(),
                        text("version")?.into(),
                        args["export"].as_str().unwrap_or(".").into(),
                    )
                    .await?;
                let address = format!("{}/{name}", actor.actor.address);
                let options = args.get("options").cloned().unwrap_or(json!({}));
                if args["scoped"] == true {
                    let grants = serde_json::from_value(args["grants"].clone())
                        .map_err(|e| e.to_string())?;
                    let profiles = serde_json::from_value(args["profiles"].clone())
                        .map_err(|e| e.to_string())?;
                    let authority = InitialAuthority {
                        session_owner,
                        grants,
                        profiles: Some(profiles),
                        ..Default::default()
                    };
                    return Ok(json!(
                        self.launch(address, build, options, authority, None)
                            .await?
                    ));
                }
                let authority = InitialAuthority {
                    trusted: true,
                    session_owner,
                    ..Default::default()
                };
                Ok(json!(
                    self.launch(address, build, options, authority, None)
                        .await?
                        .address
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
    pub fn start_registry(
        self: &Arc<Self>,
        launches: Option<Arc<crate::app_launch::Launches>>,
    ) -> Result<Arc<Context>> {
        let mut messages = BTreeMap::new();
        for (kind, description) in [
            (
                "packages.list",
                "List published packages. Pass search with text, prefix, limit or cursor for a page of package exports.",
            ),
            (
                "packages.publish",
                "Publish a package. Pass packages as an array to publish several that depend on each other. If they are kept in a git repository, the optional note says what changed and becomes part of the commit, which can be shared publicly.",
            ),
            ("packages.build", "Build a package"),
            ("packages.artifact", "Send a built package"),
            ("packages.spawn", "Start an actor from a package"),
        ] {
            messages.insert(
                kind.into(),
                schema::definition(&["incoming"], json!({"type":"object"}), description),
            );
        }
        if launches.is_some() {
            messages.insert("packages.launch".into(), schema::definition(
                &["incoming"],
                json!({"type":"object","properties":{"name":{"type":"string"},"version":{"type":"string"}},"required":["name","version"],"additionalProperties":false}),
                "Start a scoped actor from an exact package version in the requesting browser. The actor requests its own roles.",
            ));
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
        let registry = ctx.clone();
        let pages = Arc::new(Mutex::new(crate::registry::search::Pages::default()));
        let service = self.clone();
        smol::spawn(async move {
            while let Ok(message) = inbox.recv().await {
                if let Ok(true) = ctx.common(&message) {
                    continue;
                }
                let service = service.clone();
                let actor = ctx.clone();
                let launches = launches.clone();
                let pages = pages.clone();
                smol::spawn(async move {
                    let result: Result<Value> = async {
                        actor.validate(&message)?;
                        let p = &message.message.payload;
                        match message.message.kind.as_str() {
                            "packages.list" => {
                                let service = service.clone();
                                let list=smol::unblock(move || service.packages.lock().unwrap().list()).await;
                                match p.get("search") {
                                    Some(query)=>pages.lock().unwrap().packages(&message.from.id,query,&list),
                                    None=>Ok(json!({"packages":list})),
                                }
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
                                    p.get("packages").unwrap_or(&p["package"]).clone()
                                };
                                let sources = match source {
                                    Value::Array(sources) => sources,
                                    source => vec![source],
                                };
                                let packages = sources
                                    .into_iter()
                                    .map(|source| serde_json::from_value(source).map_err(|e| e.to_string()))
                                    .collect::<Result<Vec<Package>>>()?;
                                if packages.iter().any(|package| package.manifest.name == "@aos") {
                                    return Err("@aos is supplied by the host".into());
                                }
                                let note = p["note"].as_str().map(str::to_owned);
                                let service = service.clone();
                                smol::unblock(move || {
                                    service.packages.lock().unwrap().publish_together(packages, note.as_deref())
                                })
                                .await
                            }
                            "packages.launch" => {
                                let launches = launches.ok_or("No browser package destination")?;
                                let name = p["name"].as_str().ok_or("package name required")?.to_owned();
                                let version = p["version"].as_str().ok_or("version required")?.to_owned();
                                let build = smol::unblock(move || service.packages.lock().unwrap().published_browser(&name, &version)).await?;
                                launches.deliver(&actor,&message,build).await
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
                                    let actor=service
                                        .launch(
                                            address.clone(),
                                            build,
                                            p.get("options").cloned().unwrap_or(json!({})),
                                            InitialAuthority { trusted, grants, ..Default::default() },
                                            None,
                                        )
                                        .await?;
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
        Ok(registry)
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
