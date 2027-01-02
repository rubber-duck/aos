//! Single-operator, loopback AOS server. The HTTP session admits a browser to
//! the control handshake. Only the authenticated controller can read the app
//! descriptor, and only for the lifetime of that link.
use crate::{
    app, app_chat, app_code, app_development,
    app_launch::Launches,
    app_stages, app_voice,
    authorization::access,
    registry,
    runtime::{self, Host, Result},
    transport,
};
use aos_core::authorization::{Permission, Scope};
use async_tungstenite::tungstenite::handshake::server::{Request, create_response, write_response};
use serde_json::json;
use smol::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

const LIFETIME: Duration = Duration::from_secs(8 * 3600);
/// A client signs in before it opens its link. Without a graphics card its
/// start alone takes up to 20 seconds.
const START: Duration = Duration::from_secs(60);
/// A selector that starts with this leads to the first workspace of a profile.
/// The rest of it tells the clients apart that were there.
const FIRST: &str = "000000000000000000000000";
#[derive(Clone)]
struct Login {
    expiry: Instant,
    login: String,
    profile: String,
    workspace: String,
    /// What the client sends to come back to its workspace. It grants nothing
    /// without the access code.
    selector: String,
    /// When the client signed in, until it has opened a link.
    starting: Option<Instant>,
}
impl Login {
    /// Whether its client has gone. A crash closes the link like a good end.
    fn left(&self, launches: &Launches) -> bool {
        self.starting.is_none_or(|at| at.elapsed() > START) && !launches.online(&self.login)
    }
}

/// The workspace of a selector, which only has meaning under its profile.
fn workspace(profile: &str, selector: &str) -> String {
    use sha2::{Digest, Sha256};
    let suffix = if selector.starts_with(FIRST) {
        ""
    } else {
        selector
    };
    format!(
        "{:x}",
        Sha256::digest(format!("chat/v1/{profile}/{suffix}").as_bytes())
    )
}
/// Sign in with the selectors a client has, the one it prefers first. Returns
/// the login, and whether it is a new one.
fn admit(
    sessions: &mut BTreeMap<String, Login>,
    launches: &Launches,
    profile: String,
    mut selectors: Vec<String>,
    token: &str,
) -> Result<(Login, bool)> {
    sessions.retain(|_, session| session.expiry > Instant::now());
    if selectors.is_empty() {
        selectors.push(format!("{FIRST}{}", &secret()?[FIRST.len()..]));
    }
    // Independent, simultaneous logins keep separate conversations.
    selectors.push(secret()?);
    for selector in selectors {
        let workspace = workspace(&profile, &selector);
        let used = sessions.iter().find(|(_, s)| s.workspace == workspace);
        let own = |s: &Login| s.selector == selector && s.left(launches);
        let (mut login, new) = match used {
            // The same client comes back. Its agents never stopped, and the
            // token it had before ends here.
            Some((token, session)) if own(session) => {
                let token = token.clone();
                (sessions.remove(&token).ok_or("Missing session")?, false)
            }
            Some(_) => continue,
            None if sessions.len() >= 128 => return Err("Session capacity reached".into()),
            None => (
                Login {
                    expiry: Instant::now(),
                    // Never use the bearer cookie as an actor address or
                    // public identifier.
                    login: secret()?,
                    profile,
                    workspace,
                    selector,
                    starting: None,
                },
                true,
            ),
        };
        login.expiry = Instant::now() + LIFETIME;
        login.starting = Some(Instant::now());
        sessions.insert(token.into(), login.clone());
        return Ok((login, new));
    }
    Err("No free workspace".into())
}

struct Server {
    launches: Arc<Launches>,
    stages: Option<Arc<app_stages::Stages>>,
    host: Arc<Host>,
    voice: Option<Arc<app_voice::Voice>>,
    chat: Option<Arc<app_chat::Chat>>,
    editor: Option<Arc<app_code::Code>>,
    directory: PathBuf,
    code: String,
    history_code: Option<String>,
    generated: bool,
    studio: Option<u16>,
    cookie_prefix: String,
    shell: Arc<crate::app_shell::Shell>,
    sessions: Mutex<BTreeMap<String, Login>>,
    role: String,
    resources: [String; 2],
    owner: String,
}
impl Server {
    fn revoke(&self, id: &str) {
        let _ = self
            .host
            .authorization
            .policy
            .lock()
            .unwrap()
            .revoke(&self.owner, id);
    }
}

pub(crate) fn secret() -> Result<String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

#[allow(clippy::too_many_arguments)]
pub async fn serve(
    path: Option<String>,
    directory: PathBuf,
    voice_bundle: Option<PathBuf>,
    chat_bundle: Option<PathBuf>,
    chat_fixture: bool,
    development: Option<app_development::Roots>,
    project: Option<app_code::Project>,
    port: u16,
) -> Result<()> {
    if project.is_some() && chat_bundle.is_none() {
        return Err("--project requires --chat-bundle".into());
    }
    // Up to 48 conversations each have an actor, two feeds, two internal
    // receivers and a provider process with its own feeds. Leave service headroom.
    let mut bundles = vec![directory.as_path()];
    bundles.extend(chat_bundle.as_deref());
    bundles.extend(voice_bundle.as_deref());
    let durable = crate::app_state::State::open(path, "server", &bundles)?;
    // There can be any number of Stages, and each has an address.
    let host = Host::with_registration_limit("/local", usize::MAX);
    let read = |file| std::fs::read(directory.join(file)).map_err(|e| e.to_string());
    let build: crate::packages::Build =
        serde_json::from_slice(&read("screen.json")?).map_err(|e| e.to_string())?;
    let world: crate::packages::Build =
        serde_json::from_slice(&read("world.json")?).map_err(|e| e.to_string())?;
    let applications: BTreeMap<String, crate::packages::Build> =
        serde_json::from_slice(&read("apps.json")?).map_err(|e| e.to_string())?;
    if build.platform != "browser"
        || world.platform != "browser"
        || applications.iter().any(|(name, app)| {
            app.platform != "browser"
                || name.starts_with('_')
                || !aos_core::routing::valid_segment(name)
        })
    {
        return Err("Expected named browser packages".into());
    }
    let apps: BTreeMap<_, _> = applications
        .into_iter()
        .map(|(name, app)| (name, app.id))
        .collect();
    // A single host owns the peer link, registry, agent identities and OS services.
    let launches = Arc::new(Launches::default());
    let _empty;
    let mut registry_context = None;
    let services = if let Some(bundle) = chat_bundle.as_ref().or(voice_bundle.as_ref()) {
        let mut names = if let Some(path) = &chat_bundle {
            app_chat::profiles(path)?
        } else {
            Vec::new()
        };
        if voice_bundle.is_some() {
            names.extend(["codex".to_owned(), "codex-voice".to_owned()]);
        }
        names.sort();
        names.dedup();
        let profiles: Vec<_> = names.iter().map(String::as_str).collect();
        let root = if chat_fixture {
            std::env::current_dir().map_err(|e| e.to_string())?
        } else {
            bundle.clone()
        };
        let seed = chat_bundle
            .as_ref()
            .map(|dir| dir.join("authoring.json"))
            .filter(|path| path.is_file());
        let programs = project
            .as_ref()
            .map(|project| project.profiles(&root))
            .transpose()?
            .unwrap_or_default();
        let runtime = app::start_runtime(
            host.clone(),
            &root,
            &profiles,
            programs,
            chat_fixture,
            seed.as_deref(),
            &durable.dir,
        )
        .await?;
        registry_context = Some(
            runtime
                .service
                .start_registry(chat_bundle.as_ref().map(|_| launches.clone()))?,
        );
        Some(Arc::new(runtime))
    } else {
        registry::start(&host)?;
        let root = tempfile::tempdir().map_err(|e| e.to_string())?;
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let endpoint = format!("ws://{}", listener.local_addr().map_err(|e| e.to_string())?);
        let streams = crate::filesystem::start(&host, root.path(), endpoint, false)?;
        crate::app_state::start(&host, streams.clone(), &durable.dir, root.path()).await?;
        _empty = (
            root,
            smol::spawn(transport::serve_streams(listener, streams)),
        );
        None
    };
    let voice = voice_bundle
        .zip(services.clone())
        .map(|(path, runtime)| {
            app_voice::Voice::start(runtime, path, chat_fixture, launches.clone())
        })
        .transpose()?;
    let policy = crate::app_state::Documents::open(&durable.dir, "auth").await?;
    // An agent in Chat or in a voice conversation can use the screen.
    let agents = chat_bundle.is_some() || voice.is_some();
    let (screen, stages) = if agents {
        let documents = crate::app_state::Documents::open(&durable.dir, "stages").await?;
        (
            Some(crate::app_screen::start(
                &host,
                launches.clone(),
                services.as_ref().unwrap().service.streams.clone(),
            )?),
            Some(app_stages::Stages::start(
                &host,
                launches.clone(),
                documents,
            )?),
        )
    } else {
        (None, None)
    };
    let screen_roles = [
        crate::app_screen::ROLES[0],
        crate::app_screen::ROLES[1],
        crate::app_screen::ROLES[2],
        crate::app_screen::ROLES[3],
        app_stages::ROLE,
    ];
    let code = match (project, &services) {
        (Some(project), Some(runtime)) => {
            Some(app_code::Code::start(project, &runtime.service, &host, &durable.dir).await?)
        }
        _ => None,
    };
    let development = development
        .map(|roots| roots.register(&host, chat_bundle.as_deref(), &directory))
        .transpose()?;
    if chat_bundle.is_some() {
        crate::app_editor::start(services.as_ref().unwrap().service.clone())?;
        let registry = access::Target::new(
            &host,
            "_packages",
            vec![
                access::Action {
                    action: "packages.publish",
                    title: "Publish packages",
                    effect: "Add immutable source versions to the shared server registry. Other sessions can see them and later builds may use them. This allows repeated publication under any permitted package name. Revoking access leaves published versions in place.",
                },
                access::Action {
                    action: "packages.launch",
                    title: "Run browser packages",
                    effect: "Run code from any published browser package in the tab sending the prompt. Each actor starts with permission to request its own roles. Revocation prevents future launches and leaves running actors in place.",
                },
                access::Action {
                    action: "packages.build",
                    title: "Build packages",
                    effect: "Compile registered source and store build artifacts on the shared server. This consumes server resources and does not permit launching code.",
                },
            ],
        )?;
        let mut targets = vec![
            registry,
            crate::app_editor::target(&host)?,
            crate::app_screen::target(&host)?,
            app_stages::target(&host)?,
        ];
        let mut roles = vec![
            (
                "registry-publisher",
                "Publish source to the shared server catalog without launching actors.",
                "_packages",
                "packages.publish",
            ),
            (
                "registry-launcher",
                "Start scoped actors in the requesting browser without granting them application permissions.",
                "_packages",
                "packages.launch",
            ),
        ];
        roles.extend(screen_roles);
        roles.extend(crate::app_editor::ROLES);
        if let Some(development) = &development {
            targets.push(development.target()?);
            roles.extend(app_development::ROLES);
        }
        if let Some(code) = &code {
            targets.push(code.target(&host)?);
            roles.extend(app_code::ROLES);
        }
        access::Manager::install(&host, policy, targets, &roles)?;
    } else if agents {
        access::Manager::install(
            &host,
            policy,
            vec![
                crate::app_screen::target(&host)?,
                app_stages::target(&host)?,
            ],
            &screen_roles,
        )?;
    } else {
        access::Manager::install(&host, policy, vec![], &[])?;
    }
    let shell = Arc::new(crate::app_shell::Shell {
        clients: Mutex::default(),
        documents: crate::app_state::Documents::open(&durable.dir, "shell").await?,
        registry: registry_context,
        service: services.as_ref().map(|s| s.service.clone()),
        launches: launches.clone(),
        apps: json!(apps),
    });
    let chat = if let Some((path, runtime)) = chat_bundle.zip(services) {
        let db = crate::app_state::Documents::open(&durable.dir, "chat").await?;
        Some(app_chat::Chat::load(
            db,
            durable.dir.clone(),
            runtime,
            path,
            chat_fixture,
            launches.clone(),
        )?)
    } else {
        None
    };
    if let (Some(development), Some(chat)) = (development, &chat) {
        development.start(chat);
    }
    let mut description = app_voice::description(voice.is_some());
    crate::app_shell::describe(&mut description);
    if chat.is_some() {
        app_chat::describe(&mut description);
    }
    if stages.is_some() {
        app_stages::describe(&mut description);
    }
    if code.is_some() {
        app_code::describe(&mut description);
    }
    // The authenticated host chooses each build's launch options and the
    // exact remote operations its browser instance may delegate.
    let mut routes = Vec::new();
    if let Some(chat) = &chat {
        routes.push(json!({"path":"_registry","actions":["registry.list","registry.describe"]}));
        routes.push(json!({"path":"session","actions":["chat.list"]}));
        for provider in &chat.catalog {
            routes.push(json!({
                "path": provider["id"], "actions":["chat.options","chat.create","chat.library","chat.resume"],
                "childActions":["chat.history","chat.send","chat.stop","chat.delete",
                    "chat.queue.open","chat.queue.change","chat.queue.remove","chat.queue.now","chat.queue.resume"],
                "childSubscriptions":["chat.subscribe","chat.unsubscribe"]
            }));
        }
    }
    let mut applications = json!({
        "chat": {
            "shortcut":"c","checkpoint": chat.is_some(), "frame":true, "shell":true,
            "options":{"agents":chat.as_ref().map(|c|&c.catalog).cloned().unwrap_or_default()},
            "routes":routes
        }
    });
    if code.is_some() {
        applications["editor"] = json!({
            "shortcut":"e","frame":"editor","shell":true,"options":{},
            "routes":[{"path":"session","actions":["editor.read","editor.act"],
                "subscriptions":["editor.subscribe","editor.unsubscribe"]}]
        });
    }
    let package_registry = chat
        .as_ref()
        .map(|_| host.record(&host.address("_packages")).map(|r| r.actor.id))
        .transpose()?;
    let (session, inbox) = host.register(
        &host.address("session"),
        false,
        description,
        json!({
            "packageRegistry":package_registry,"build":build.id,"world":world.id,"apps":apps,"voice":voice.is_some(),
            "accessSource":host.record(&host.address("_auth"))?.actor.id,
            "access":host.authorization.access.get().is_some(),"applications":applications,"launch":if chat.is_some() { "chat" } else { "" }
        }),
    )?;
    if voice.is_some() {
        session.state.lock().unwrap()["voiceSource"] = json!(session.actor.id);
    }
    if let Some(screen) = &screen {
        session.state.lock().unwrap()["screenSource"] = json!(screen.actor.id);
    }
    if let Some(stages) = &stages {
        session.state.lock().unwrap()["stageSource"] = json!(session.actor.id);
        stages
            .session
            .set(session.clone())
            .map_err(|_| "Duplicate session")?;
        if let Some(voice) = &voice {
            voice.show(stages.clone(), chat.clone()).await?;
        }
        if let Some(chat) = &chat {
            let linked = stages.chat.set(chat.clone()).is_ok();
            if !linked || chat.stages.set(stages.clone()).is_err() {
                return Err("Duplicate Stage service".into());
            }
        }
    }
    if let Some(chat) = &chat {
        session.state.lock().unwrap()["eventSource"] = json!(session.actor.id);
        chat.events
            .set(session.clone())
            .map_err(|_| "Duplicate event source")?;
        if let Some(code) = &code {
            code.link(chat.clone(), session.clone())?;
        }
        if let Some(access) = host.authorization.access.get() {
            let chat = Arc::downgrade(chat);
            let asks = move |agent: &aos_core::ActorRef| {
                if let Some(chat) = chat.upgrade() {
                    chat.asks(agent);
                }
            };
            access
                .asks
                .set(Box::new(asks))
                .map_err(|_| "Duplicate listener")?;
        }
    }
    let resource = host.authorization.resource(&session.actor);
    let registry = host
        .authorization
        .resource(&host.record(&host.address("_registry"))?.actor);
    let owner = session.actor.id.clone();
    let role = {
        let mut policy = host.authorization.policy.lock().unwrap();
        let role = policy.publish_role(
            &owner,
            "app-client",
            ["get-state", "discover", "describe"]
                .into_iter()
                .chain(crate::app_shell::ACTIONS)
                .chain(app_voice::ACTIONS.into_iter().filter(|_| voice.is_some()))
                .chain(app_chat::ACTIONS.into_iter().filter(|_| chat.is_some()))
                .chain(app_stages::ACTIONS.into_iter().filter(|_| stages.is_some()))
                .chain(app_code::ACTIONS.into_iter().filter(|_| code.is_some()))
                .map(|name| Permission {
                    action: name.into(),
                    resource_type: resource.resource_type.clone(),
                })
                .chain(
                    ["registry.list", "registry.describe", "discover", "describe"]
                        .into_iter()
                        .map(|name| Permission {
                            action: name.into(),
                            resource_type: registry.resource_type.clone(),
                        }),
                )
                .collect(),
            0,
        )?;
        policy.activate(&owner, &role.id, 1, None)?;
        role.id
    };
    serve_session(
        shell.clone(),
        session,
        inbox,
        voice.clone(),
        chat.clone(),
        stages.clone(),
        code.clone(),
    );
    let editor = code;
    let (code, generated) = match std::env::var("AOS_APP_CODE") {
        Ok(code) if (12..=256).contains(&code.len()) => (code, false),
        Ok(_) => return Err("AOS_APP_CODE must be 12 to 256 bytes".into()),
        Err(_) => (secret()?, true),
    };
    let history_code = std::env::var("AOS_APP_HISTORY_CODE").ok();
    if let Some(key) = &history_code
        && (key == &code || !(24..=256).contains(&key.len()))
    {
        return Err("AOS_APP_HISTORY_CODE must be a separate 24–256 byte secret".into());
    }
    // Only supervised development previews can be framed. Isolate their
    // session cookies from ordinary AOS and the other preview on loopback.
    let studio = std::env::var("AOS_STUDIO_PORT")
        .ok()
        .map(|s| s.parse::<u16>().map_err(|_| "Invalid studio port"))
        .transpose()?;
    let cookie_prefix = match studio {
        Some(0) => return Err("Invalid studio port".into()),
        Some(_) if port == 0 || chat.is_some() || voice.is_some() => {
            return Err("Studio previews need a fixed port and no providers".into());
        }
        Some(_) => format!("aos_dev_{port}_"),
        None => "aos_".into(),
    };
    let server = Arc::new(Server {
        studio,
        cookie_prefix,
        history_code,
        launches,
        stages,
        host,
        voice,
        chat,
        editor,
        directory,
        code,
        generated,
        shell,
        sessions: Mutex::default(),
        role,
        resources: [resource.id, registry.id],
        owner,
    });
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| e.to_string())?;
    let address = listener.local_addr().map_err(|e| e.to_string())?;
    // Keep stdout machine-readable and never print an operator-supplied code.
    println!("http://{address}/");
    if generated {
        eprintln!("AOS sign-in  http://{address}/#code={}", server.code);
    }
    loop {
        let (tcp, _) = listener.accept().await.map_err(|e| e.to_string())?;
        let server = server.clone();
        smol::spawn(async move {
            if let Err(e) = runtime::deadline(Duration::from_secs(15), serve_one(tcp, server)).await
            {
                eprintln!("App request failed: {e}");
            }
        })
        .detach();
    }
}

async fn respond(
    mut tcp: TcpStream,
    status: &str,
    mime: &str,
    headers: &str,
    body: &[u8],
) -> Result<()> {
    let header = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n{headers}\r\n",
        body.len()
    );
    tcp.write_all(header.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    tcp.write_all(body).await.map_err(|e| e.to_string())
}
async fn deny(tcp: TcpStream) -> Result<()> {
    respond(tcp, "401 Unauthorized", "text/plain", "", b"Sign in to AOS").await
}
fn content_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()? {
        "mjs" | "js" => Some("text/javascript"),
        "html" => Some("text/html; charset=utf-8"),
        "css" => Some("text/css"),
        "wasm" => Some("application/wasm"),
        "json" => Some("application/json"),
        "ippf" => Some("application/octet-stream"),
        "ttf" => Some("font/ttf"),
        "txt" => Some("text/plain"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}
async fn serve_one(mut tcp: TcpStream, server: Arc<Server>) -> Result<()> {
    // One bounded request per HTTP connection. No pipelining or chunked bodies.
    let mut buffer = vec![0; 16384];
    let mut used = 0;
    let header_end = loop {
        let count = tcp
            .read(&mut buffer[used..])
            .await
            .map_err(|e| e.to_string())?;
        if count == 0 {
            return Ok(());
        }
        used += count;
        if let Some(i) = buffer[..used].windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if used == buffer.len() {
            return deny(tcp).await;
        }
    };
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut request = httparse::Request::new(&mut headers);
    request
        .parse(&buffer[..header_end])
        .map_err(|e| e.to_string())?;
    let header = |name: &str| {
        request
            .headers
            .iter()
            .find(|h| h.name.eq_ignore_ascii_case(name))
            .and_then(|h| std::str::from_utf8(h.value).ok())
            .unwrap_or("")
    };
    let session_key = format!("{}session=", server.cookie_prefix);
    let workspace_key = format!("{}workspace=", server.cookie_prefix);
    let path = request.path.unwrap_or("");
    let host = header("Host");
    if !matches!(host.split(':').next(), Some("localhost" | "127.0.0.1")) {
        return deny(tcp).await;
    }
    let same_origin = header("Origin") == format!("http://{host}");
    if request.method == Some("POST") && path == "/login" {
        let length = header("Content-Length").parse::<usize>().unwrap_or(0);
        if !same_origin
            || !(1..=256).contains(&length)
            || !header("Transfer-Encoding").is_empty()
            || used > header_end + length
        {
            return deny(tcp).await;
        }
        let cookie_values = |prefix: &str| -> Vec<String> {
            header("Cookie")
                .split(';')
                .filter_map(|s| s.trim().strip_prefix(prefix))
                .filter(|s| s.len() == 48 && s.bytes().all(|c| c.is_ascii_hexdigit()))
                .map(str::to_owned)
                .collect()
        };
        let selectors = cookie_values(&workspace_key);
        let previous = cookie_values(&session_key).into_iter().next();
        tcp.read_exact(&mut buffer[used..header_end + length])
            .await
            .map_err(|e| e.to_string())?;
        let history = server.history_code.as_ref().is_some_and(|key| {
            bool::from(
                key.as_bytes()
                    .ct_eq(&buffer[header_end..header_end + length]),
            )
        });
        if !history
            && !bool::from(
                server
                    .code
                    .as_bytes()
                    .ct_eq(&buffer[header_end..header_end + length]),
            )
        {
            return deny(tcp).await;
        }
        let token = secret()?;
        // The loopback server has one operator per credential class. A generated
        // access code rotates on boot while the local operator stays the same.
        use sha2::{Digest, Sha256};
        let profile = if server.generated && !history {
            "local".to_string()
        } else {
            let mut digest = Sha256::new();
            digest.update(if history { "history/" } else { "app/" });
            digest.update(&buffer[header_end..header_end + length]);
            format!("{:x}", digest.finalize())
        };
        let reuse = previous.is_some_and(|previous| {
            let sessions = server.sessions.lock().unwrap();
            let session = sessions.get(&previous);
            session.is_some_and(|s| s.profile == profile && s.expiry > Instant::now())
        });
        if reuse {
            return respond(tcp, "204 No Content", "text/plain", "", b"").await;
        }
        let (session, new) = admit(
            &mut server.sessions.lock().unwrap(),
            &server.launches,
            profile,
            selectors,
            &token,
        )?;
        if new && let Some(chat) = server.chat.clone() {
            let Login {
                login,
                workspace,
                mut expiry,
                ..
            } = session.clone();
            if history {
                chat.allow_history(&login);
            }
            let server = server.clone();
            smol::spawn(async move {
                // Its client can sign in again before that, which extends it.
                loop {
                    smol::Timer::at(expiry).await;
                    let sessions = server.sessions.lock().unwrap();
                    let current = sessions.values().find(|s| s.login == login);
                    match current.filter(|s| s.expiry > expiry) {
                        Some(session) => expiry = session.expiry,
                        None => break,
                    }
                }
                // Drop agent memberships and their grants before removing
                // the workspace that records them.
                chat.expire(&login);
                server.launches.expire(&login);
                if let Some(stages) = &server.stages {
                    stages.expire(&workspace);
                }
                if let Some(manager) = server.host.authorization.access.get() {
                    manager.expire(&server.host, &login);
                }
            })
            .detach();
        }
        let cookie = format!(
            "Set-Cookie: {session_key}{token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={}\r\n\
            Set-Cookie: {workspace_key}{}; HttpOnly; SameSite=Strict; Path=/login; Max-Age=31536000\r\n",
            LIFETIME.as_secs(),
            session.selector
        );
        return respond(tcp, "204 No Content", "text/plain", &cookie, b"").await;
    }
    let expiry = header("Cookie")
        .split(';')
        .find_map(|s| s.trim().strip_prefix(&session_key))
        .and_then(|s| server.sessions.lock().unwrap().get(s).cloned())
        .filter(|s| s.expiry > Instant::now());
    if request.method == Some("POST") && path == "/screen-image" {
        let Some(Login { login, .. }) = expiry else {
            return deny(tcp).await;
        };
        let ticket = header("X-AOS-Screen");
        let length = header("Content-Length").parse::<usize>().unwrap_or(0);
        if !same_origin
            || header("Content-Type") != "image/png"
            || !header("Transfer-Encoding").is_empty()
            || !(45..=786432).contains(&length)
            || used > header_end + length
            || !server.launches.can_upload(ticket, &login)
        {
            return deny(tcp).await;
        }
        let mut bytes = buffer[header_end..used].to_vec();
        let received = bytes.len();
        bytes.resize(length, 0);
        tcp.read_exact(&mut bytes[received..])
            .await
            .map_err(|e| e.to_string())?;
        if !server.launches.upload(ticket, &login, bytes) {
            return deny(tcp).await;
        }
        return respond(tcp, "204 No Content", "text/plain", "", &[]).await;
    }
    if request.method != Some("GET") {
        return deny(tcp).await;
    }
    if path == "/package-artifact" {
        let Some(Login { login, .. }) = expiry else {
            return deny(tcp).await;
        };
        let Some(bytes) = server.launches.claim(header("X-AOS-Artifact"), &login) else {
            return deny(tcp).await;
        };
        return respond(tcp, "200 OK", "application/json", "", &bytes).await;
    }
    if let Some(subject) = path.strip_prefix("/aos?controller=") {
        let Some((subject, delegate)) = subject.split_once("&auth=") else {
            return deny(tcp).await;
        };
        let Some(Login {
            expiry,
            login,
            profile,
            workspace,
            ..
        }) = expiry
        else {
            return deny(tcp).await;
        };
        if !same_origin || header_end != used {
            return deny(tcp).await;
        }
        let mut upgrade = Request::builder().uri("/aos");
        for h in request.headers.iter() {
            upgrade = upgrade.header(h.name, h.value);
        }
        let reply = create_response(&upgrade.body(()).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        write_response(&mut out, &reply).map_err(|e| e.to_string())?;
        tcp.write_all(&out).await.map_err(|e| e.to_string())?;
        let start =
            transport::prepare_browser_link(server.host.clone(), tcp, subject, delegate, "/local")
                .await?;
        let operator = server
            .host
            .authorization
            .access
            .get()
            .map(|manager| manager.connect(&server.host, &login, delegate, expiry, &profile))
            .transpose()?;
        let mut grants = Vec::new();
        for resource in &server.resources {
            let assignment = server.host.authorization.policy.lock().unwrap().assign(
                &server.owner,
                subject,
                &server.role,
                Scope::Resource {
                    id: resource.clone(),
                    descendants: false,
                },
            );
            match assignment {
                Ok(binding) => grants.push(binding.id),
                Err(e) => {
                    for id in grants {
                        server.revoke(&id);
                    }
                    return Err(e);
                }
            }
        }
        let revoke = || {
            for id in &grants {
                server.revoke(id);
            }
        };
        if let Some(chat) = &server.chat {
            chat.connect(subject, &login, &workspace)
                .inspect_err(|_| revoke())?;
        }
        server
            .shell
            .clients
            .lock()
            .unwrap()
            .insert(subject.into(), profile);
        let connection = start().inspect_err(|_| {
            server.shell.clients.lock().unwrap().remove(subject);
            revoke();
            if let Some(chat) = &server.chat {
                chat.disconnect(subject);
            }
        })?;
        server
            .launches
            .connect(subject, &connection.alias, &login, &workspace);
        for session in server.sessions.lock().unwrap().values_mut() {
            if session.login == login {
                session.starting = None;
            }
        }
        let subject = subject.to_owned();
        smol::spawn(async move {
            let closed = async {
                let _ = connection.finished.recv().await;
            };
            let expired = async {
                smol::Timer::at(expiry).await;
                server.host.close_peer(&connection.alias);
            };
            smol::future::race(closed, expired).await;
            server.shell.clients.lock().unwrap().remove(&subject);
            server.launches.disconnect(&subject);
            if let Some(stages) = &server.stages {
                stages.disconnect(&subject);
            }
            if let Some(editor) = &server.editor {
                editor.disconnect(&subject);
            }
            for id in grants {
                server.revoke(&id);
            }
            if let Some(chat) = &server.chat {
                chat.disconnect(&subject);
            }
            if let Some(voice) = &server.voice {
                voice.disconnect(&subject).await;
            }
            // The same controller may connect again from here on. Nothing above
            // can then take away what its new link has.
            drop(operator);
        })
        .detach();
        return Ok(());
    }
    let path = path.split('?').next().unwrap_or("");
    let file = match path {
        "/" if expiry.is_none() => "login.html",
        "/" => "app.html",
        "/login.css" | "/login.mjs" | "/logo.svg" | "/logo-name.svg" | "/saira-text.ttf"
        | "/saira-wide.ttf" => &path[1..],
        _ if expiry.is_none() => return deny(tcp).await,
        _ => path.trim_start_matches('/'),
    };
    if file
        .split('/')
        .any(|p| p.is_empty() || p.starts_with('.') || p.contains('\\'))
    {
        return deny(tcp).await;
    }
    let full = server.directory.join(file);
    if let Some(mime) = content_type(&full)
        && let Ok(data) = smol::fs::read(full).await
    {
        // Browsers enforcing frame-ancestors use it in preference to
        // X-Frame-Options. Older clients continue to deny embedding.
        let mut policy = String::new();
        if path == "/"
            && let Some(parent) = server.studio
        {
            policy =
                format!("Content-Security-Policy: frame-ancestors http://127.0.0.1:{parent}\r\n");
        }
        return respond(tcp, "200 OK", mime, &policy, &data).await;
    }
    respond(tcp, "404 Not Found", "text/plain", "", b"Not found").await
}

fn serve_session(
    shell: Arc<crate::app_shell::Shell>,
    actor: Arc<runtime::Context>,
    inbox: crate::delivery::Inbox,
    voice: Option<Arc<app_voice::Voice>>,
    chat: Option<Arc<app_chat::Chat>>,
    stages: Option<Arc<app_stages::Stages>>,
    editor: Option<Arc<app_code::Code>>,
) {
    smol::spawn(async move {
        while let Ok(request) = inbox.recv().await {
            match actor
                .validate(&request)
                .and_then(|_| actor.common(&request))
            {
                Ok(true) => continue,
                Err(error) => {
                    actor.error(&request, "invalid-message", error);
                    continue;
                }
                Ok(false) => {}
            }
            let kind = request.message.kind.as_str();
            if crate::app_shell::ACTIONS.contains(&kind) {
                match shell.handle(&request).await {
                    Ok(result) => {
                        let _ = actor.reply(&request, "shell.result", result);
                    }
                    Err(error) => actor.error(&request, "session", error),
                }
            } else if let Some(chat) = &chat
                && app_chat::ACTIONS.contains(&kind)
            {
                match Box::pin(chat.session(&request)).await {
                    Ok(payload) => {
                        let _ = actor.reply(&request, "chat.result", payload);
                    }
                    Err(e) => actor.error(&request, "session", e),
                }
            } else if let Some(stages) = &stages
                && app_stages::ACTIONS.contains(&kind)
            {
                // The source of a table can take its time. Do not hold up
                // the rest of this session for it.
                let (stages, actor) = (stages.clone(), actor.clone());
                smol::spawn(async move {
                    match stages.handle(&request).await {
                        Ok(payload) => {
                            let _ = actor.reply(&request, "stages.result", payload);
                        }
                        Err(e) => actor.error(&request, "stage", e),
                    }
                })
                .detach();
            } else if let Some(editor) = &editor
                && app_code::ACTIONS.contains(&kind)
            {
                // A question to the language server can take its time, and an
                // edit must not wait for it. The first step sends the request
                // on, so they all arrive in the order in which they came.
                let (editor, actor) = (editor.clone(), actor.clone());
                let mut answer = Box::pin(async move {
                    match editor.handle(&request).await {
                        Ok(payload) => {
                            let _ = actor.reply(&request, "editor.result", payload);
                        }
                        Err(e) => actor.error(&request, "editor", e),
                    }
                });
                if smol::future::poll_once(&mut answer).await.is_none() {
                    smol::spawn(answer).detach();
                }
            } else if let Some(voice) = &voice
                && kind == "_observation"
                && request.message.payload["signal"] == "state"
            {
                voice.changed(&actor, &request).await;
            } else if let Some(voice) = &voice
                && app_voice::ACTIONS.contains(&kind)
            {
                voice.reply(&actor, &request).await;
            } else {
                actor.error(&request, "unsupported", "Unsupported session action");
            }
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_client_comes_back_to_its_login_and_two_at_once_stay_apart() {
        let launches = Launches::default();
        let mut sessions = BTreeMap::new();
        let mut sign_in = |token: &str, selectors: &[&str], profile: &str| {
            let selectors = selectors.iter().map(|s| s.to_string()).collect();
            let (login, new) =
                admit(&mut sessions, &launches, profile.into(), selectors, token).unwrap();
            assert_eq!(sessions[token].login, login.login);
            (login, new, sessions.clone())
        };
        // The first one gets the workspace that this profile always had.
        let (first, new, _) = sign_in("a", &[], "local");
        assert!(new && first.workspace == workspace("local", ""));
        // Another client starts before the first has opened its link.
        let (second, new, _) = sign_in("b", &[], "local");
        assert!(new && second.workspace != first.workspace);
        assert!(!second.selector.starts_with(FIRST));

        let started = |sessions: &mut BTreeMap<String, Login>| {
            for session in sessions.values_mut() {
                session.starting = None;
            }
        };
        started(&mut sessions);
        launches.connect("browser-1:1", "/browser", &first.login, &first.workspace);
        launches.connect(
            "browser-2:1",
            "/browser-2",
            &second.login,
            &second.workspace,
        );
        let mut sign_in = |token: &str, selectors: &[&str], profile: &str| {
            let selectors = selectors.iter().map(|s| s.to_string()).collect();
            admit(&mut sessions, &launches, profile.into(), selectors, token).unwrap()
        };
        // A client with the same selector starts while the first one runs.
        let (third, new) = sign_in("c", &[&first.selector], "local");
        assert!(new && third.workspace != first.workspace && third.login != first.login);

        // The first one crashes and starts again. Its login and its agents are
        // the same, and the token from before no longer counts.
        launches.disconnect("browser-1:1");
        // No other client gets in, however it asks.
        let forged = format!("{FIRST}{}", "f".repeat(24));
        for (selectors, profile) in [
            (vec![], "local"),
            (vec![forged.as_str()], "local"),
            (vec![first.selector.as_str()], "history"),
        ] {
            let (other, new) = sign_in("d", &selectors, profile);
            assert!(new && other.workspace != first.workspace && other.login != first.login);
        }
        let known = [first.selector.as_str(), second.selector.as_str()];
        let (again, new) = sign_in("e", &known, "local");
        assert!(!new);
        assert_eq!(
            (&again.login, &again.workspace, &again.selector),
            (&first.login, &first.workspace, &first.selector)
        );
        assert!(again.expiry > first.expiry);
        assert!(!sessions.contains_key("a") && sessions.contains_key("e"));
        // It has not opened its link yet, and the second one still runs.
        let known = known.iter().map(|s| s.to_string()).collect();
        let (next, new) = admit(&mut sessions, &launches, "local".into(), known, "f").unwrap();
        assert!(new && next.workspace != first.workspace && next.workspace != second.workspace);
    }

    #[test]
    fn a_client_finds_its_workspace_again_after_the_login_has_ended() {
        let launches = Launches::default();
        let mut sessions = BTreeMap::new();
        let mut sign_in =
            |selectors| admit(&mut sessions, &launches, "local".into(), selectors, "a").unwrap();
        let (first, _) = sign_in(vec![]);
        let (second, _) = admit(
            &mut BTreeMap::new(),
            &launches,
            "local".into(),
            vec![first.selector.clone()],
            "a",
        )
        .unwrap();
        assert_eq!(first.workspace, second.workspace);
        assert_ne!(first.login, second.login);
        let own = "a".repeat(48);
        let (third, _) = sign_in(vec![own.clone()]);
        assert_eq!(third.selector, own);
        assert_eq!(third.workspace, workspace("local", &own));
    }
}
