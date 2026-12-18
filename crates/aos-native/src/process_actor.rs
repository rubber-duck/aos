//! Native subprocesses exposed through ordinary actors. JS owns application
//! protocols; this service owns raw pipes, process exit and cleanup.
use crate::{
    filesystem::Streams,
    outbox,
    process_sandbox::{self, Launch, Prepared, Sandbox},
    runtime::{Context, Host, Result, deadline},
};
use aos_core::{ActorRef, Envelope, schema};
use serde_json::{Value, json};
use smol::{
    channel::{Receiver, Sender, bounded},
    process::{Command, Stdio},
};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

#[derive(Clone)]
pub struct Profile {
    pub program: PathBuf,
    pub arguments: Vec<String>,
    pub cwd: PathBuf,
    /// A fresh working directory is useful even for explicitly unrestricted fixtures.
    pub private_cwd: bool,
    pub sandbox: Sandbox,
    /// Host-owned environment overrides; actor callers cannot supply these.
    pub environment: BTreeMap<String, Option<String>>,
}
struct ChildSession {
    owner: ActorRef,
    stop: Sender<()>,
    done: Receiver<()>,
}
pub struct Processes {
    host: Arc<Host>,
    children: Mutex<BTreeMap<String, ChildSession>>,
    profiles: BTreeMap<String, Profile>,
    profile_limits: Mutex<BTreeMap<String, Vec<String>>>,
    journals: Mutex<BTreeMap<String, (String, process_sandbox::Mount)>>,
    streams: Arc<Streams>,
}
fn protocol_description(factory: bool) -> Value {
    let entries = [
        (
            "process.open",
            "Create a child using a host-configured executable profile",
        ),
        (
            "process.capabilities",
            "Inspect platform sandbox capabilities and host profile requirements",
        ),
        (
            "process.status",
            "Current process status; exit does not imply output EOF",
        ),
        (
            "process.wait",
            "Wait for exit up to timeoutMs (default 250ms), otherwise return running",
        ),
        (
            "process.terminate",
            "Kill and reap the process; retain output pipes until close",
        ),
        (
            "process.close",
            "Terminate, reap and release pipes and session",
        ),
    ];
    let mut extra = BTreeMap::new();
    for (name, text) in entries {
        if matches!(name, "process.open" | "process.capabilities") != factory {
            continue;
        }
        extra.insert(
            name.into(),
            schema::definition(&["incoming"], if name == "process.open" {
                schema::object(json!({"profile":{"type":"string"},"args":{"type":"array","maxItems":128,"items":{"type":"string","maxLength":4096}},"directory":{"type":"string"},"timeoutMs":{"type":"integer","minimum":1,"maximum":86400000}}), &["profile"])
            } else if name == "process.wait" {
                schema::object(json!({"timeoutMs":{"type":"integer","minimum":0,"maximum":86400000}}),&[])
            } else {schema::object(json!({}),&[])}, text),
        );
    }
    extra.insert(
        "process.result".into(),
        schema::definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Process handle with named stdin/stdout/stderr, or exit outcome",
        ),
    );
    schema::description(
        "process",
        "Native process and byte pipe service. Profiles select executables; args are passed directly without a shell. Child sessions belong to their opener.",
        extra,
    )
}
pub fn description() -> Value {
    protocol_description(false)
}
impl Processes {
    pub fn start(
        host: &Arc<Host>,
        profiles: BTreeMap<String, Profile>,
        streams: Arc<Streams>,
    ) -> Result<Arc<Self>> {
        let service = Arc::new(Self {
            host: host.clone(),
            children: Mutex::new(BTreeMap::new()),
            profiles,
            profile_limits: Mutex::default(),
            journals: Mutex::default(),
            streams,
        });
        let names: Vec<_> = service.profiles.keys().cloned().collect();
        let mut description = protocol_description(true);
        description["messages"]["process.open"]["schema"]["properties"]["profile"]["enum"] =
            json!(names);
        let (actor, inbox) = host.register(
            &host.address("os/process"),
            false,
            description,
            json!({"opened":0,"profiles":names}),
        )?;
        outbox::start(host, &actor)?;
        let retained = service.clone();
        smol::spawn(async move {
            let mut serial = 0;
            while let Ok(message) = inbox.recv().await {
                let result: Result<()> = async {
                    actor.validate(&message)?;
                    if actor.common(&message)? {
                        return Ok(());
                    }
                    if message.message.kind == "process.capabilities" {
                        let profiles: BTreeMap<_, _> = retained
                            .profiles
                            .iter()
                            .map(|(name, profile)| {
                                (
                                    name,
                                    match &profile.sandbox {
                                        Sandbox::Unrestricted => json!({"required":false}),
                                        Sandbox::Required(policy) => policy.summary(),
                                    },
                                )
                            })
                            .collect();
                        return actor.reply(
                            &message,
                            "process.result",
                            json!({"sandbox":process_sandbox::capabilities(),"profiles":profiles}),
                        );
                    }
                    if message.message.kind != "process.open" {
                        return Err("open a process first".into());
                    }
                    serial += 1;
                    let address = actor.host.address(&format!("os/process/p{serial}"));
                    let result = retained.open(&actor, &message, &address).await?;
                    actor.mutate_state(&message, |s| s["opened"] = json!(serial));
                    actor.reply(&message, "process.result", result)
                }
                .await;
                if let Err(error) = result {
                    actor.error(&message, "process-failed", error);
                }
            }
        })
        .detach();
        Ok(service)
    }
    async fn open(
        self: &Arc<Self>,
        factory: &Context,
        request: &Envelope,
        address: &str,
    ) -> Result<Value> {
        if self.children.lock().unwrap().len() >= 64 {
            return Err("process limit reached".into());
        }
        let timeout = request
            .message
            .payload
            .get("timeoutMs")
            .map(|v| {
                v.as_u64()
                    .filter(|v| *v > 0 && *v <= 86_400_000)
                    .ok_or("invalid process timeout")
            })
            .transpose()?;
        let profile = request.message.payload["profile"]
            .as_str()
            .ok_or("process profile required")?;
        if self
            .profile_limits
            .lock()
            .unwrap()
            .get(&request.from.id)
            .is_some_and(|allowed| !allowed.iter().any(|name| name == profile))
            || !self.host.owner_present(&request.from)
        {
            return Err("Process profile unavailable to this opener".into());
        }
        let journal = self
            .journals
            .lock()
            .unwrap()
            .get(&request.from.id)
            .filter(|(name, _)| name == profile)
            .map(|(_, mount)| mount.clone());
        let profile = self
            .profiles
            .get(profile)
            .ok_or("unknown process profile")?;
        let directory = if profile.private_cwd && matches!(profile.sandbox, Sandbox::Unrestricted) {
            Some(tempfile::tempdir().map_err(|e| e.to_string())?)
        } else {
            None
        };
        let mut cwd = directory
            .as_ref()
            .map(|d| d.path().to_owned())
            .map(Ok)
            .unwrap_or_else(|| profile.cwd.canonicalize().map_err(|e| e.to_string()))?;
        if let Some(project) = request.message.payload["directory"].as_str() {
            if profile.private_cwd
                || matches!(profile.sandbox, Sandbox::Required(_))
                || std::path::Path::new(project).is_absolute()
                || std::path::Path::new(project).components().any(|p| {
                    matches!(
                        p,
                        std::path::Component::ParentDir | std::path::Component::Prefix(_)
                    )
                })
            {
                return Err("invalid process project directory".into());
            }
            let root = profile.cwd.canonicalize().map_err(|e| e.to_string())?;
            cwd = root
                .join(project)
                .canonicalize()
                .map_err(|e| e.to_string())?;
            if !cwd.starts_with(root) || !cwd.is_dir() {
                return Err("process project escapes configured root".into());
            }
        }
        let mut arguments = profile.arguments.clone();
        if let Some(args) = request.message.payload.get("args") {
            let args = args
                .as_array()
                .filter(|a| a.len() <= 128)
                .ok_or("args must be an array with at most 128 entries")?;
            for arg in args {
                arguments.push(
                    arg.as_str()
                        .filter(|s| s.len() <= 4096)
                        .ok_or("process argument too long or invalid")?
                        .to_owned(),
                );
            }
        }
        let mut policy = profile.sandbox.clone();
        if let Some(mount) = journal {
            let Sandbox::Required(policy) = &mut policy else {
                return Err("Journal requires isolation".into());
            };
            // Parent data mounts must precede the read-only settings and
            // credential overlays from the provider profile.
            policy.mounts.insert(0, mount);
        }
        let sandbox = match &policy {
            Sandbox::Unrestricted => None,
            Sandbox::Required(policy) => Some(
                Prepared::new(
                    policy,
                    Launch {
                        program: profile.program.clone(),
                        args: arguments.clone(),
                        environment: profile.environment.clone(),
                        proxy: false,
                    },
                )
                .await?,
            ),
        };
        let mut native = if let Some(sandbox) = &sandbox {
            sandbox.command()?
        } else {
            std::process::Command::new(&profile.program)
        };
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            native.process_group(0);
        }
        let mut command = Command::from(native);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if sandbox.is_none() {
            command.args(&arguments).current_dir(&cwd);
            for (name, value) in &profile.environment {
                if let Some(value) = value {
                    command.env(name, value);
                } else {
                    command.env_remove(name);
                }
            }
        }
        let mut child = command.spawn().map_err(|e| format!("start process: {e}"))?;
        let pid = child.id();
        let mut group = ProcessGroup(pid);
        // status() closes any stdin still attached to the child.
        let input = child.stdin.take().ok_or("missing stdin")?;
        if let Some(sandbox) = &sandbox {
            let setup = smol::future::race(sandbox.ready(pid), async {
                let result = child.status().await;
                Err(format!(
                    "Sandbox launcher exited before setup completed: {result:?}"
                ))
            })
            .await;
            if let Err(error) = setup {
                group.terminate();
                sandbox.terminate();
                let _ = child.kill();
                let _ = child.status().await;
                use smol::io::AsyncReadExt;
                let mut details = String::new();
                if let Some(stderr) = child.stderr.take() {
                    let _ = deadline(Duration::from_secs(1), async {
                        stderr
                            .take(4096)
                            .read_to_string(&mut details)
                            .await
                            .map_err(|e| e.to_string())
                    })
                    .await;
                }
                return Err(format!("{error}: {}", details.trim()));
            }
            cwd = "/work".into();
        }
        let output = child.stdout.take().ok_or("missing stdout")?;
        let errors = child.stderr.take().ok_or("missing stderr")?;
        let isolation = match &profile.sandbox {
            Sandbox::Unrestricted => json!({"enforced":false}),
            Sandbox::Required(policy) => {
                json!({"enforced":true,"backend":"bubblewrap","policy":policy.summary()})
            }
        };
        let (actor, inbox) = factory.host.register(address, false, description(), json!({"phase":"running","pid":pid,"cwd":cwd,"rootUri":url::Url::from_directory_path(&cwd).map_err(|_|"invalid cwd")?.to_string(),"isolation":isolation}))?;
        let feeds = match factory
            .host
            .authorization
            .grant_instance(&actor.actor, &request.from.id)
            .and_then(|()| outbox::start(&factory.host, &actor))
        {
            Ok(feeds) => feeds,
            Err(error) => {
                let _ = factory.host.remove(&actor.actor);
                group.terminate();
                let _ = child.kill();
                let _ = child.status().await;
                return Err(error);
            }
        };
        let names: Vec<String> = ["stdin", "stdout", "stderr"]
            .iter()
            .map(|p| format!("{address}/{p}"))
            .collect();
        let (output, reader) = crate::byte_stream::Pipe::output(output);
        let (errors, stderr) = crate::byte_stream::Pipe::output(errors);
        let input = crate::byte_stream::Pipe::input(input);
        {
            let mut pipes = self.streams.pipes.lock().unwrap();
            for (name, pipe) in names.iter().cloned().zip([input, output, errors]) {
                self.streams.pipe_owners.lock().unwrap().insert(
                    name.clone(),
                    (
                        request.from.clone(),
                        factory.actor.clone(),
                        "process.open".into(),
                    ),
                );
                pipes.insert(name, pipe);
            }
        }
        let handles = json!({"address":address,"stdin":{"name":names[0]},"stdout":{"name":names[1]},"stderr":{"name":names[2]}});
        let (stop, stopping) = bounded(1);
        let (done_tx, done) = bounded::<()>(1);
        self.children.lock().unwrap().insert(
            address.into(),
            ChildSession {
                owner: request.from.clone(),
                stop: stop.clone(),
                done,
            },
        );
        // Closing the channel wakes every waiter, including any that attach
        // after exit. The exit result lives in the actor's inspection state.
        let (exited_tx, exited) = bounded::<()>(1);
        let reporter = actor.clone();
        let cause = request.clone();
        let process = smol::spawn(async move {
            let outcome =
                smol::future::race(async { ("exited", Some(child.status().await)) }, async {
                    smol::future::race(
                        async {
                            let _ = stopping.recv().await;
                            ("terminated", None)
                        },
                        async {
                            if let Some(ms) = timeout {
                                smol::Timer::after(Duration::from_millis(ms)).await;
                            } else {
                                std::future::pending::<()>().await;
                            }
                            ("timed-out", None)
                        },
                    )
                    .await
                })
                .await;
            group.terminate();
            if let Some(sandbox) = &sandbox {
                sandbox.terminate();
            }
            let exit = match outcome.1 {
                Some(exit) => exit,
                None => {
                    let _ = child.kill();
                    child.status().await
                }
            };
            let value = exit
                .map(|s| json!({"code":s.code(),"success":s.success(),"reason":outcome.0}))
                .unwrap_or_else(|e| json!({"error":e.to_string(),"reason":outcome.0}));
            reporter.mutate_state(&cause, |s| {
                s["phase"] = json!("exited");
                s["exit"] = value;
            });
            exited_tx.close();
            drop(directory);
            drop(sandbox);
        });
        let service = self.clone();
        let owner = request.from.clone();
        smol::spawn(async move {
            let mut waiters = Vec::<smol::Task<()>>::new();
            let mut closed_reply = None;
            loop {
                if !actor.host.owner_present(&owner) {
                    break;
                }
                let message = match smol::future::race(async { inbox.recv().await.ok() }, async {
                    actor.host.owner_gone(&owner).await;
                    None
                })
                .await
                {
                    Some(message) => message,
                    None => break,
                };
                let mut close = false;
                let result: Result<()> = async {
                    actor.validate(&message)?;
                    if actor.common(&message)? {
                        return Ok(());
                    }
                    if message.from != owner {
                        return Err("process belongs to its opener".into());
                    }
                    let kind = message.message.kind.as_str();
                    if !matches!(
                        kind,
                        "process.status" | "process.wait" | "process.terminate" | "process.close"
                    ) {
                        return Err("unsupported process operation".into());
                    }
                    if kind == "process.wait" && !exited.is_closed() {
                        // Retain the delivery while the regular mailbox remains
                        // available for termination, cancellation and close.
                        waiters.retain(|task| !task.is_finished());
                        if waiters.len() >= 128 {
                            return Err("process waiter limit reached".into());
                        }
                        let ms = message.message.payload["timeoutMs"].as_u64().unwrap_or(250);
                        let actor = actor.clone();
                        let request = message.clone();
                        let exited = exited.clone();
                        waiters.push(smol::spawn(async move {
                            let outcome = request
                                .run(async {
                                    wait_exit(&exited, Duration::from_millis(ms)).await;
                                    actor.reply(
                                        &request,
                                        "process.result",
                                        process_result(&actor, false),
                                    )
                                })
                                .await;
                            if let Err(error) = outcome {
                                actor.error(&request, "process-failed", error);
                            }
                        }));
                        return Ok(());
                    }
                    if matches!(kind, "process.close" | "process.terminate") {
                        let _ = stop.try_send(());
                        wait_exit(&exited, Duration::from_secs(5)).await;
                        if !exited.is_closed() {
                            return Err("process cleanup deadline exceeded".into());
                        }
                    }
                    close = kind == "process.close";
                    let value = process_result(&actor, close);
                    if close {
                        closed_reply = Some((message.clone(), value));
                        Ok(())
                    } else {
                        actor.reply(&message, "process.result", value)
                    }
                }
                .await;
                if let Err(error) = result {
                    actor.error(&message, "process-failed", error);
                }
                if close {
                    break;
                }
            }
            let _ = stop.try_send(());
            process.await;
            for waiter in waiters {
                waiter.await;
            }
            for name in names {
                service.streams.pipe_owners.lock().unwrap().remove(&name);
                service.streams.pipes.lock().unwrap().remove(&name);
            }
            drop(reader);
            drop(stderr);
            service
                .children
                .lock()
                .unwrap()
                .remove(&actor.actor.address);
            for feed in feeds {
                let _ = actor.host.remove(&feed.actor);
            }
            if let Some((request, value)) = closed_reply {
                let _ = actor.reply(&request, "process.result", value);
            }
            let _ = actor.host.remove(&actor.actor);
            drop(done_tx);
        })
        .detach();
        Ok(handles)
    }
    /// The launcher can narrow process.open to specific host-configured profiles.
    pub(crate) fn restrict_profiles(&self, owner: &ActorRef, profiles: Vec<String>) {
        self.profile_limits
            .lock()
            .unwrap()
            .insert(owner.id.clone(), profiles);
    }
    // Host-only, once per Chat actor. A process.open message cannot supply
    // paths or select another owner's journal.
    pub(crate) fn bind_journal(
        &self,
        owner: &ActorRef,
        name: &str,
        mount: process_sandbox::Mount,
    ) -> Result<()> {
        if !self
            .profile_limits
            .lock()
            .unwrap()
            .get(&owner.id)
            .is_none_or(|p| p.iter().any(|n| n == name))
        {
            return Err("Missing profile".into());
        }
        self.journals
            .lock()
            .unwrap()
            .insert(owner.id.clone(), (name.into(), mount));
        Ok(())
    }
    pub fn stop_owner(&self, owner: &ActorRef) {
        self.journals.lock().unwrap().remove(&owner.id);
        self.profile_limits.lock().unwrap().remove(&owner.id);
        for (address, child) in self.children.lock().unwrap().iter() {
            if &child.owner == owner {
                let _ = child.stop.try_send(());
                if let Ok(record) = self.host.record(address) {
                    let _ = self.host.remove(&record.actor);
                }
            }
        }
    }
    pub fn stop_all(&self) {
        for (address, child) in self.children.lock().unwrap().iter() {
            let _ = child.stop.try_send(());
            if let Ok(record) = self.host.record(address) {
                let _ = self.host.remove(&record.actor);
            }
        }
    }
    pub async fn shutdown(&self) -> Result<()> {
        self.stop_all();
        deadline(Duration::from_secs(5), async {
            loop {
                let next = self
                    .children
                    .lock()
                    .unwrap()
                    .values()
                    .next()
                    .map(|child| child.done.clone());
                let Some(done) = next else { return Ok(()) };
                let _ = done.recv().await;
            }
        })
        .await
    }
}

async fn wait_exit(exited: &Receiver<()>, timeout: Duration) {
    smol::future::race(
        async {
            let _ = exited.recv().await;
        },
        async {
            smol::Timer::after(timeout).await;
        },
    )
    .await;
}
fn process_result(actor: &Context, closed: bool) -> Value {
    match actor.state.lock().unwrap().get("exit") {
        Some(exit) => json!({"exit":exit,"closed":closed}),
        None => json!({"running":true}),
    }
}

struct ProcessGroup(u32);
impl ProcessGroup {
    fn terminate(&mut self) {
        if self.0 == 0 {
            return;
        }
        #[cfg(unix)]
        // SAFETY: this child was started in a fresh group whose ID is its PID.
        unsafe {
            libc::kill(-(self.0 as libc::pid_t), libc::SIGKILL);
        }
        self.0 = 0;
    }
}
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.terminate();
    }
}
pub fn command_profiles(root: &std::path::Path) -> BTreeMap<String, Profile> {
    ["cargo", "git"]
        .into_iter()
        .map(|program| {
            (
                program.into(),
                Profile {
                    program: program.into(),
                    arguments: vec![],
                    cwd: root.into(),
                    private_cwd: false,
                    sandbox: crate::process_sandbox::Sandbox::Unrestricted,
                    environment: BTreeMap::new(),
                },
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opener_profile_restrictions_are_scoped_to_the_actor_identity() {
        smol::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let host = Host::new("/local");
            let streams =
                crate::filesystem::start(&host, root.path(), "ws://127.0.0.1:0".into(), false)
                    .unwrap();
            let service = Processes::start(
                &host,
                BTreeMap::from([(
                    "other".into(),
                    Profile {
                        program: "node".into(),
                        arguments: vec!["--version".into()],
                        cwd: root.path().into(),
                        private_cwd: true,
                        sandbox: Sandbox::Unrestricted,
                        environment: BTreeMap::new(),
                    },
                )]),
                streams,
            )
            .unwrap();
            let (owner, _inbox) = host
                .register("/local/provider", false, description(), json!({}))
                .unwrap();
            service.restrict_profiles(&owner.actor, vec!["mine".into()]);
            let open = |actor: Arc<Context>| async move {
                actor
                    .call(
                        "/local/os/process",
                        "process.open",
                        json!({"profile":"other"}),
                        None,
                    )
                    .await
            };
            let error = open(owner.clone()).await.unwrap_err();
            assert!(error.contains("Process profile unavailable"), "{error}");
            host.remove(&owner.actor).unwrap();
            service.stop_owner(&owner.actor);
            let (replacement, _inbox) = host
                .register("/local/provider", false, description(), json!({}))
                .unwrap();
            assert_ne!(replacement.actor.id, owner.actor.id);
            service.restrict_profiles(&replacement.actor, vec!["other".into()]);
            open(replacement).await.unwrap();
            service.shutdown().await.unwrap();
        })
    }

    #[test]
    fn failed_process_outbox_start_rolls_back_only_new_registrations() {
        smol::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let host = Host::new_trusted("/test");
            let streams =
                crate::filesystem::start(&host, root.path(), "ws://127.0.0.1:0".into(), false)
                    .unwrap();
            let service = Processes::start(
                &host,
                BTreeMap::from([(
                    "fixture".into(),
                    Profile {
                        program: "node".into(),
                        arguments: vec![
                            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                                .join("tests/fixtures/lsp-server.mjs")
                                .to_string_lossy()
                                .into(),
                        ],
                        cwd: root.path().into(),
                        private_cwd: false,
                        sandbox: crate::process_sandbox::Sandbox::Unrestricted,
                        environment: BTreeMap::new(),
                    },
                )]),
                streams,
            )
            .unwrap();
            let (owner, _) = host
                .register("/test/owner", false, description(), json!({}))
                .unwrap();
            let (reserved, _inbox) = host
                .register(
                    "/test/os/process/p1/_events",
                    true,
                    description(),
                    json!({}),
                )
                .unwrap();
            let result = owner
                .call(
                    "/test/os/process",
                    "process.open",
                    json!({"profile":"fixture"}),
                    None,
                )
                .await;
            assert!(result.is_err());
            assert!(host.record("/test/os/process/p1").is_err());
            assert!(host.record("/test/os/process/p1/_state-changes").is_err());
            assert_eq!(
                host.record("/test/os/process/p1/_events").unwrap().actor,
                reserved.actor
            );
            assert!(service.children.lock().unwrap().is_empty());
            service.shutdown().await.unwrap();
        });
    }
}
