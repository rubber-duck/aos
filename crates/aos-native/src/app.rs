//! Local launcher for one operator-selected, precompiled app package. The
//! controller is the parent process on stdio. No network control listener.
use crate::{
    actors, audio, filesystem,
    js_host::{InitialGrant, JavaScript},
    packages::{Build, Package, Packages},
    process_actor::Processes,
    registry,
    runtime::{self, Context, Host, Result},
    transport, websocket,
};
use aos_core::{
    ActorRef,
    authorization::{Permission, Scope},
    schema,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, io, path::Path, sync::Arc};

/// A controller may nominate only the registration at the service path
/// assigned by the host. The address prefix comes from the authenticated link.
pub(crate) fn browser_callback(
    host: &Host,
    request: &aos_core::Envelope,
    service: &str,
) -> Result<ActorRef> {
    let browser = request
        .from
        .address
        .strip_suffix("/controller")
        .ok_or("Expected browser controller")?;
    let id = request.message.payload["callbackId"]
        .as_str()
        .ok_or("Missing callback ID")?;
    let actor = ActorRef {
        id: id.into(),
        address: format!("{browser}/{service}"),
    };
    if !host.owner_present(&actor) {
        return Err(aos_core::ACTOR_GONE.into());
    }
    Ok(actor)
}

/// Read dependencies first and the app last. Use the same publication gate
/// and immutable build format as the running package service.
pub fn build(platform: &str, export: &str, catalog: bool) -> Result<()> {
    let sources: Vec<Package> = serde_json::from_reader(io::stdin()).map_err(|e| e.to_string())?;
    let state = tempfile::tempdir().map_err(|e| e.to_string())?;
    let mut registry = Packages::for_build(state.path(), Path::new("."))?;
    let root = &sources.last().ok_or("Missing application")?.manifest;
    let (name, version) = (root.name.clone(), root.version.clone());
    registry.publish_bundled(sources)?;
    if catalog {
        // Preserve the compiler-validated dependencies for a fresh server.
        let mut file =
            std::fs::File::open(state.path().join("catalog.json")).map_err(|e| e.to_string())?;
        io::copy(&mut file, &mut io::stdout()).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let build = registry.build(&name, &version, export, platform)?;
    serde_json::to_writer(io::stdout(), &build).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Operation {
    Open { options: Value },
    Call { name: String, payload: Value },
    Close,
}

#[derive(Deserialize)]
struct Request {
    window: u32,
    #[serde(flatten)]
    operation: Operation,
}

async fn handle(
    line: &str,
    service: &Arc<JavaScript>,
    driver: &Context,
    build: &Build,
) -> Result<Value> {
    let request: Request = serde_json::from_str(line).map_err(|e| e.to_string())?;
    let address = format!("/local/screen-{}", request.window);
    match request.operation {
        Operation::Open { options } => {
            service.spawn(address, build.clone(), options).await?;
            Ok(json!({"build":build.id}))
        }
        Operation::Call { name, payload } => {
            let reply = driver.call(&address, &name, payload, None).await?;
            Ok(reply.message.payload)
        }
        Operation::Close => {
            service.stop(&address).await?;
            Ok(Value::Null)
        }
    }
}

pub async fn run(bundle: &Path, path: Option<String>) -> Result<()> {
    let durable = crate::app_state::State::open(path, "native", &[bundle])?;
    let build: Build = serde_json::from_slice(
        &std::fs::read(bundle.join("screen.json")).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    if build.platform != "native" {
        return Err("Expected native package".into());
    }
    let local = start_runtime(
        Host::new("/local"),
        bundle,
        &[],
        BTreeMap::new(),
        false,
        None,
        &durable.dir,
    )
    .await?;
    let service = &local.service;
    let driver = &local.driver;
    loop {
        let line = smol::unblock(|| {
            let mut line = String::new();
            io::stdin().read_line(&mut line).map(|_| line)
        })
        .await
        .map_err(|e| e.to_string())?;
        if line.is_empty() {
            break;
        }
        let response = match handle(&line, service, driver, &build).await {
            Ok(result) => json!({"result":result}),
            Err(error) => json!({"error":error}),
        };
        println!("{response}");
    }
    service.stop_all().await
}

// Each role targets one resource instance. Only launcher code can install these.
fn role(host: &Host, resource: &str, name: &str, actions: &[&str]) -> Result<InitialGrant> {
    let mut policy = host.authorization.policy.lock().unwrap();
    let target = policy
        .resources
        .get(resource)
        .ok_or("Missing grant target")?
        .clone();
    let permissions = actions
        .iter()
        .map(|action| Permission {
            resource_type: target.resource_type.clone(),
            action: (*action).into(),
        })
        .collect();
    let role = policy.publish_role_authorized(&target.owner, name, permissions, 0, true)?;
    policy.activate_authorized(&target.owner, &role.id, 1, None, true)?;
    Ok(InitialGrant {
        role: role.id,
        expected_revision: 1,
        scope: Scope::Resource {
            id: target.id,
            descendants: false,
        },
    })
}
pub(super) fn actor_role(
    host: &Host,
    actor: &ActorRef,
    name: &str,
    actions: &[&str],
) -> Result<InitialGrant> {
    role(host, &host.authorization.resource(actor).id, name, actions)
}
/// Services owned for the lifetime of the launcher, shared by its actors.
pub struct LocalHost {
    pub service: Arc<JavaScript>,
    pub driver: Arc<Context>,
    pub backend: Vec<InitialGrant>,
    _streams: smol::Task<Result<()>>,
    _state: tempfile::TempDir,
}
impl Drop for LocalHost {
    fn drop(&mut self) {
        // Closing the launcher's mailboxes also releases the service
        // tasks which otherwise keep their contexts alive after a reset.
        for record in self.driver.host.records() {
            let _ = self.driver.host.remove(&record.actor);
        }
    }
}
pub async fn start_runtime(
    host: Arc<Host>,
    bundle: &Path,
    names: &[&str],
    mut profiles: BTreeMap<String, crate::process_actor::Profile>,
    fixture: bool,
    seed: Option<&Path>,
    dir: &Path,
) -> Result<LocalHost> {
    start_local(host, bundle, seed, dir, |state| {
        if !names.is_empty() {
            let root = bundle.canonicalize().map_err(|e| e.to_string())?;
            for &name in names {
                profiles.insert(
                    name.into(),
                    crate::process_sandbox::providers::profile(&root, state, name, fixture)?,
                );
            }
        }
        Ok(profiles)
    })
    .await
}

pub(super) async fn start_local(
    host: Arc<Host>,
    bundle: &Path,
    seed: Option<&Path>,
    dir: &Path,
    configure: impl FnOnce(&Path) -> Result<BTreeMap<String, crate::process_actor::Profile>>,
) -> Result<LocalHost> {
    let state = tempfile::tempdir().map_err(|e| e.to_string())?;
    registry::start(&host)?;
    let listener = smol::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let endpoint = format!("ws://{}", listener.local_addr().map_err(|e| e.to_string())?);
    let streams = filesystem::start(&host, state.path(), endpoint, false)?;
    crate::app_state::start(&host, streams.clone(), dir, state.path()).await?;
    let _streams = smol::spawn(transport::serve_streams(listener, streams.clone()));
    let storage = state.path().join("state");
    std::fs::create_dir(&storage).map_err(|e| e.to_string())?;
    filesystem::mount(
        &host,
        &host.address("filesystem/_state"),
        &storage,
        true,
        streams.clone(),
        None,
        None,
    )?;
    websocket::start(&host, streams.clone())?;
    let profiles = configure(state.path())?;
    let has_processes = !profiles.is_empty();
    let processes = Processes::start(&host, profiles, streams.clone())?;
    let audio = audio::Audio::start(&host, streams.clone(), true)?;
    let packages = dir.join("packages");
    let mut catalog = Packages::new(&packages, bundle)?;
    // Only the trusted native bundle can add to this private registry by
    // itself. It is refused if it does not check on its own. Without its new
    // versions the saved ones still work.
    if let Some(seed) = seed
        && let Err(error) = catalog.add_bundled(seed)
    {
        eprintln!("Bundled packages were not added: {error}");
    }
    for line in catalog.report() {
        eprintln!("Package registry: {line}");
    }
    let service = JavaScript::new(
        host.clone(),
        catalog,
        processes,
        streams,
        bundle,
        dir,
        audio,
    )?;
    let (driver, inbox) = host.register(
        &host.address("controller"),
        false,
        actors::with_client_protocol(schema::description(
            "app-controller",
            "Local app launcher",
            BTreeMap::new(),
        )),
        json!({}),
    )?;
    runtime::start_standard(driver.clone(), inbox);
    let backend = if !has_processes {
        vec![]
    } else {
        vec![
            role(
                &host,
                &host.authorization.host_resource,
                "agent-streams",
                &["stream.transfer"],
            )?,
            actor_role(
                &host,
                &host.record(&host.address("os/process"))?.actor,
                "agent-runtime",
                &["process.open"],
            )?,
            actor_role(
                &host,
                &host.record(&host.address("_streams"))?.actor,
                "agent-runtime",
                &["resolve"],
            )?,
        ]
    };
    Ok(LocalHost {
        backend,
        service,
        driver,
        _streams,
        _state: state,
    })
}
