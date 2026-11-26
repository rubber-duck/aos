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
    channel::{Sender, bounded},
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
pub struct Processes {
    host: Arc<Host>,
    children: Mutex<BTreeMap<String, (ActorRef, Sender<()>)>>,
    profiles: BTreeMap<String, Profile>,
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
            "Wait up to 250ms for exit, otherwise return running",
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
        let sandbox = match &profile.sandbox {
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
        if let Some(sandbox) = &sandbox {
            let setup = smol::future::race(sandbox.ready(pid), async {
                loop {
                    match child.try_status() {
                        Ok(None) => {
                            smol::Timer::after(Duration::from_millis(10)).await;
                        }
                        result => {
                            return Err(format!(
                                "Sandbox launcher exited before setup completed: {result:?}"
                            ));
                        }
                    }
                }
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
        let input = child.stdin.take().ok_or("missing stdin")?;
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
        self.children
            .lock()
            .unwrap()
            .insert(address.into(), (request.from.clone(), stop));
        let status = Arc::new(Mutex::new(None::<Value>));
        let published = status.clone();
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
            *published.lock().unwrap() = Some(value.clone());
            reporter.mutate_state(&cause, |s| {
                s["phase"] = json!("exited");
                s["exit"] = value;
            });
            drop(directory);
            drop(sandbox);
        });
        let service = self.clone();
        let owner = request.from.clone();
        smol::spawn(async move {
            let mut closed_reply = None;
            loop {
                if !actor.host.owner_present(&owner) {
                    break;
                }
                let message = match smol::future::race(async { Some(inbox.recv().await) }, async {
                    smol::Timer::after(Duration::from_millis(100)).await;
                    None
                })
                .await
                {
                    Some(Ok(message)) => message,
                    Some(Err(_)) => break,
                    None => continue,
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
                    if matches!(kind, "process.close" | "process.terminate")
                        && let Some((_, stop)) =
                            service.children.lock().unwrap().get(&actor.actor.address)
                    {
                        let _ = stop.try_send(());
                    }
                    if kind != "process.status" {
                        let until = std::time::Instant::now()
                            + Duration::from_millis(if kind == "process.wait" {
                                250
                            } else {
                                5000
                            });
                        while status.lock().unwrap().is_none() && std::time::Instant::now() < until
                        {
                            smol::Timer::after(Duration::from_millis(5)).await;
                        }
                    }
                    let exit = status.lock().unwrap().clone();
                    if matches!(kind, "process.close" | "process.terminate") && exit.is_none() {
                        return Err("process cleanup deadline exceeded".into());
                    }
                    close = kind == "process.close";
                    let value = match exit {
                        Some(exit) => json!({"exit":exit,"closed":close}),
                        None => json!({"running":true}),
                    };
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
            if let Some((_, stop)) = service.children.lock().unwrap().get(&actor.actor.address) {
                let _ = stop.try_send(());
            }
            process.await;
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
        })
        .detach();
        Ok(handles)
    }
    pub fn stop_owner(&self, owner: &ActorRef) {
        for (address, (actor, stop)) in self.children.lock().unwrap().iter() {
            if actor == owner {
                let _ = stop.try_send(());
                if let Ok(record) = self.host.record(address) {
                    let _ = self.host.remove(&record.actor);
                }
            }
        }
    }
    pub fn stop_all(&self) {
        for (address, (_, stop)) in self.children.lock().unwrap().iter() {
            let _ = stop.try_send(());
            if let Ok(record) = self.host.record(address) {
                let _ = self.host.remove(&record.actor);
            }
        }
    }
    pub async fn shutdown(&self) -> Result<()> {
        self.stop_all();
        deadline(Duration::from_secs(5), async {
            loop {
                if self.children.lock().unwrap().is_empty() {
                    return Ok(());
                }
                smol::Timer::after(Duration::from_millis(10)).await;
            }
        })
        .await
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
