//! The code editor of the App: one project that the operator chose, which the
//! user and their agents read, review and edit together. The session is a
//! TypeScript actor. This module gives it the folder, git and the language
//! server, lets screens follow it, and brings its news into conversations.
use crate::{
    app_chat::Chat,
    authorization::access,
    js_host::JavaScript,
    process_actor::Profile,
    process_sandbox::Sandbox,
    runtime::{Context, Host, Result},
};
use aos_core::{ActorRef, Envelope, schema};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use smol::channel::{Receiver, Sender, bounded};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

pub const PATH: &str = "editor";
const LINK: &str = "editor-link";
const FILES: &str = "filesystem/editor";
const STATE: &str = "filesystem/_editor";
pub const ACTIONS: [&str; 4] = [
    "editor.read",
    "editor.act",
    "editor.subscribe",
    "editor.unsubscribe",
];
pub const ROLES: [(&str, &str, &str, &str); 3] = [
    (
        "editor-reader",
        "Read the project in the code editor, and what the user looks at and selects there.",
        PATH,
        "editor.read",
    ),
    (
        "editor-reviewer",
        "Point at code in the editor, comment on it and propose changes that the user decides on.",
        PATH,
        "editor.review",
    ),
    (
        "editor-writer",
        "Change and save the files of the project in the code editor.",
        PATH,
        "editor.write",
    ),
];

/// The folder that `--project` names.
pub struct Project {
    root: PathBuf,
    scope_key: String,
}

impl Project {
    pub fn parse(args: &[String]) -> Result<Option<Self>> {
        let mut flags = args.iter().enumerate().filter(|(_, s)| *s == "--project");
        let Some((i, _)) = flags.next() else {
            return Ok(None);
        };
        let root = args
            .get(i + 1)
            .filter(|v| !v.starts_with("--") && !v.is_empty() && flags.next().is_none())
            .ok_or("Expected one --project FOLDER")?;
        let root = Path::new(root)
            .canonicalize()
            .map_err(|e| format!("Cannot open the project {root}: {e}"))?;
        if !root.is_dir() {
            return Err(format!("The project is not a folder: {}", root.display()));
        }
        // What a user allowed for one project does not count for another one
        // that this server is started with later.
        let scope_key = format!("{:x}", Sha256::digest(root.as_os_str().as_encoded_bytes()));
        Ok(Some(Self { root, scope_key }))
    }

    /// The programs that the session runs, for the process service. They have
    /// the rights of the server, as in an editor that trusts its workspace.
    pub fn profiles(&self, bundle: &Path) -> Result<BTreeMap<String, Profile>> {
        let bundle = bundle.canonicalize().map_err(|e| e.to_string())?;
        let node = |script: &str, arguments: &[&str]| {
            (
                "node",
                std::iter::once(bundle.join(script).to_string_lossy().into_owned())
                    .chain(arguments.iter().map(|s| (*s).to_owned()))
                    .collect(),
            )
        };
        Ok([
            ("git", ("git", vec![])),
            (
                "typescript-language-server",
                node(
                    "node_modules/typescript-language-server/lib/cli.mjs",
                    &["--stdio"],
                ),
            ),
            (
                "typescript-syntax",
                node("runtime/languages/typescript-syntax.mjs", &[]),
            ),
        ]
        .into_iter()
        .map(|(name, (program, arguments))| {
            let profile = Profile {
                program: program.into(),
                arguments,
                cwd: self.root.clone(),
                private_cwd: false,
                sandbox: Sandbox::Unrestricted,
                environment: BTreeMap::new(),
            };
            (name.to_owned(), profile)
        })
        .collect())
    }
}

struct Listener {
    wake: Sender<()>,
    _pump: smol::Task<()>,
}

pub struct Code {
    editor: ActorRef,
    scope_key: String,
    pub session: OnceLock<Arc<Context>>,
    chat: Arc<OnceLock<Arc<Chat>>>,
    listeners: Arc<Mutex<BTreeMap<String, Listener>>>,
}

impl Code {
    pub async fn start(
        project: Project,
        service: &Arc<JavaScript>,
        host: &Arc<Host>,
        dir: &Path,
    ) -> Result<Arc<Self>> {
        let state = dir.join("editor").join(&project.scope_key[..16]);
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(&state)
            .map_err(|e| e.to_string())?;
        let streams = &service.streams;
        for (path, root) in [(FILES, project.root.as_path()), (STATE, state.as_path())] {
            crate::filesystem::mount(
                host,
                &host.address(path),
                root,
                true,
                streams.clone(),
                None,
                None,
            )?;
        }
        let chat: Arc<OnceLock<Arc<Chat>>> = Default::default();
        let listeners: Arc<Mutex<BTreeMap<String, Listener>>> = Default::default();
        let (link, inbox) = host.register(&host.address(LINK), true, description(), json!({}))?;
        let build = service
            .resolve(
                "@aos/code-editor".into(),
                "^1.0.0".into(),
                "./session".into(),
            )
            .await?;
        let name = project
            .root
            .file_name()
            .map_or_else(|| "Project".into(), |name| name.to_string_lossy());
        service
            .spawn(
                host.address(PATH),
                build,
                json!({
                    "name":name,
                    "processService":host.address("os/process"),
                    "filesystem":host.address(FILES),
                    "state":host.address(STATE),
                    "deliver":link.actor.address,
                    "screen":host.address("session"),
                }),
            )
            .await?;
        let editor = host.record(&host.address(PATH))?.actor;
        let code = Arc::new(Self {
            editor: editor.clone(),
            scope_key: project.scope_key,
            session: OnceLock::new(),
            chat: chat.clone(),
            listeners: listeners.clone(),
        });
        smol::spawn({
            let (link, editor) = (link.clone(), editor.clone());
            async move {
                // The state only names the newest cursor. It wakes the screens,
                // and each of them reads on from the cursor that it has.
                let followed = link.call(&editor, "_observe.state", json!({}), None).await;
                if let Err(error) = followed {
                    eprintln!("The code editor cannot be followed: {error}");
                }
            }
        })
        .detach();
        smol::spawn(async move {
            while let Ok(message) = inbox.recv().await {
                match link.validate(&message).and_then(|()| link.common(&message)) {
                    Ok(true) => continue,
                    Err(error) => {
                        link.error(&message, "invalid-message", error);
                        continue;
                    }
                    Ok(false) => {}
                }
                if message.from != editor {
                    link.error(&message, "editor", "Only the code editor uses this");
                } else if message.message.kind == "_observation" {
                    for listener in listeners.lock().unwrap().values() {
                        let _ = listener.wake.try_send(());
                    }
                } else {
                    if message.message.kind == "editor.who" {
                        let known = message.message.payload["agent"]
                            .as_str()
                            .and_then(|agent| chat.get()?.known_as(agent));
                        let name = known.map(|(name, _)| name);
                        let _ = link.reply(&message, "editor.told", json!({"name":name}));
                        continue;
                    }
                    match tell(&link, chat.get(), &message) {
                        Ok(()) => {
                            let _ = link.reply(&message, "editor.told", json!({}));
                        }
                        Err(error) => link.error(&message, "editor", error),
                    }
                }
            }
        })
        .detach();
        Ok(code)
    }

    pub fn target(&self, host: &Host) -> Result<access::Target> {
        let mut target = access::Target::new(
            host,
            PATH,
            vec![
                access::Action {
                    action: "editor.read",
                    title: "Read the project in the code editor",
                    effect: "Read every file of the project that the code editor shows, with text you have not saved, and see which code you look at and select. Hear about comments, decisions and saves if the agent asks for it. This shares results with the Chat provider. It grants no changes.",
                },
                access::Action {
                    action: "editor.review",
                    title: "Review code with you",
                    effect: "Point at code in the editor, move your view there while you do not type, comment, and propose changes. A proposal changes nothing until you accept it.",
                },
                access::Action {
                    action: "editor.write",
                    title: "Change the project",
                    effect: "Edit the text in the code editor and save files of the project without asking each time. You see each edit and can undo it before it is saved. Programs that watch the project may run what is saved.",
                },
            ],
        )?;
        target.scope_key = Some(self.scope_key.clone());
        Ok(target)
    }

    pub fn link(&self, chat: Arc<Chat>, session: Arc<Context>) -> Result<()> {
        if self.chat.set(chat).is_err() || self.session.set(session).is_err() {
            return Err("Duplicate code editor link".into());
        }
        Ok(())
    }

    pub fn disconnect(&self, subject: &str) {
        self.listeners.lock().unwrap().remove(subject);
    }

    /// What a signed-in screen asks. Reading and acting go on to the editor.
    pub async fn handle(self: &Arc<Self>, request: &Envelope) -> Result<Value> {
        let session = self.session.get().ok_or("No session endpoint")?;
        match request.message.kind.as_str() {
            kind @ ("editor.read" | "editor.act") => {
                let mut payload = request.message.payload.clone();
                if kind == "editor.act" {
                    payload["controller"] = json!(request.from.id);
                }
                let reply = session
                    .call(&self.editor, kind, payload, Some(request))
                    .await?;
                Ok(reply.message.payload)
            }
            "editor.unsubscribe" => {
                self.disconnect(&request.from.id);
                Ok(json!({}))
            }
            _ => self.subscribe(session, request),
        }
    }

    /// The first read, every change and the time after a lost link are the same
    /// to a screen: what is newer than its cursor.
    fn subscribe(self: &Arc<Self>, session: &Arc<Context>, request: &Envelope) -> Result<Value> {
        let target = crate::app::browser_callback(&session.host, request, "services/events")?;
        let (wake, woken) = bounded(1);
        let _ = wake.try_send(());
        let subject = request.from.id.clone();
        let feed = Feed {
            code: Arc::downgrade(self),
            session: session.clone(),
            editor: self.editor.clone(),
            subject: subject.clone(),
            target,
            listener: request.message.payload["listener"].clone(),
            cursor: request.message.payload["after"].clone(),
            wake: wake.clone(),
        };
        let pump = smol::spawn(feed.run(woken));
        let listener = Listener { wake, _pump: pump };
        self.listeners.lock().unwrap().insert(subject, listener);
        Ok(json!({}))
    }
}

struct Feed {
    code: std::sync::Weak<Code>,
    session: Arc<Context>,
    editor: ActorRef,
    subject: String,
    target: ActorRef,
    listener: Value,
    cursor: Value,
    wake: Sender<()>,
}
impl Feed {
    /// A screen that is slow, or an editor that is busy, gets the same news once
    /// more a moment later. It ends with the link of the screen, which drops this
    /// task, or when the screen may not read any more.
    async fn run(mut self, woken: Receiver<()>) {
        while woken.recv().await.is_ok() {
            if !self.allowed() {
                break;
            }
            if let Err(error) = self.catch_up().await {
                eprintln!("News of the code editor did not arrive: {error}");
                smol::Timer::after(Duration::from_secs(1)).await;
                let _ = self.wake.try_send(());
            }
        }
        // Never remove a later subscription of the same screen.
        if let Some(code) = self.code.upgrade() {
            let mut listeners = code.listeners.lock().unwrap();
            if listeners
                .get(&self.subject)
                .is_some_and(|l| l.wake.same_channel(&self.wake))
            {
                listeners.remove(&self.subject);
            }
        }
    }
    /// Only the user sees what a conversation is about. Agents that read the
    /// same entries get no titles.
    fn name(&self, page: &mut Value) {
        let code = self.code.upgrade();
        let chat = code.as_ref().and_then(|code| code.chat.get());
        let entries = page["entries"].as_object_mut();
        for (key, entry) in entries.into_iter().flatten() {
            if let Some(address) = key.strip_prefix("agent/")
                && entry.is_object()
                && let Some((_, title)) = chat.and_then(|chat| chat.known_as(address))
            {
                entry["title"] = title.into();
            }
        }
    }
    fn allowed(&self) -> bool {
        let authorization = &self.session.host.authorization;
        authorization
            .require_message(&self.subject, &self.session.actor, "editor.subscribe")
            .is_ok()
    }
    async fn catch_up(&mut self) -> Result<()> {
        while self.allowed() {
            let mut query = json!({"op":"state"});
            if self.cursor.is_string() {
                query["after"] = self.cursor.clone();
            }
            let mut page = self
                .session
                .call(&self.editor, "editor.read", query, None)
                .await?
                .message
                .payload;
            let news = page["entries"].as_object().is_some_and(|e| !e.is_empty());
            if news || page["piece"].is_object() || page["reset"] == true {
                self.name(&mut page);
                let payload = json!({"app":"editor","action":"editor.subscribe","path":"session","listener":self.listener,"data":page});
                self.session
                    .call(&self.target, "app.event", payload, None)
                    .await?;
            }
            self.cursor = page["cursor"].clone();
            if page["more"] != true {
                break;
            }
        }
        Ok(())
    }
}

/// Prompt the conversation of an agent that follows the review.
fn tell(link: &Arc<Context>, chat: Option<&Arc<Chat>>, message: &Envelope) -> Result<()> {
    let payload = &message.message.payload;
    let agent = link
        .host
        .record(payload["to"].as_str().ok_or("Expected an agent")?)?
        .actor;
    let text = payload["text"].as_str().ok_or("Expected a text")?;
    let chat = chat
        .filter(|chat| chat.holds(&agent))
        .ok_or("This agent has no conversation that takes prompts")?;
    let event = link.host.envelope(
        &message.from,
        &agent,
        "editor.event",
        payload.clone(),
        Some(message),
        false,
    );
    chat.answer(
        &agent,
        payload["controller"].as_str().unwrap_or_default(),
        text.to_owned(),
        event,
    );
    Ok(())
}

fn description() -> Value {
    schema::description(
        "code-editor-link",
        "Brings news of the code editor to screens and conversations",
        BTreeMap::from([
            (
                "editor.tell".into(),
                schema::definition(
                    &["incoming"],
                    json!({"type":"object","properties":{"to":{"type":"string"},"text":{"type":"string"}},"required":["to","text"]}),
                    "Prompt an agent that follows the code editor",
                ),
            ),
            (
                "editor.who".into(),
                schema::definition(
                    &["incoming"],
                    json!({"type":"object","properties":{"agent":{"type":"string"}},"required":["agent"]}),
                    "How the user knows an agent",
                ),
            ),
            (
                "editor.told".into(),
                schema::definition(
                    &["outgoing"],
                    json!({"type":"object"}),
                    "It was passed on, or the name",
                ),
            ),
        ]),
    )
}

pub fn describe(description: &mut Value) {
    let text = || json!({"type":"string"});
    for (action, shape, note) in [
        (
            "editor.read",
            json!({"type":"object","properties":{"op":text()},"required":["op"]}),
            "Read the code editor",
        ),
        (
            "editor.act",
            json!({"type":"object","properties":{"op":text()},"required":["op"]}),
            "What the user does in the code editor",
        ),
        (
            "editor.subscribe",
            schema::object(
                json!({"callbackId":{"type":"string","minLength":1,"maxLength":256},"listener":text(),"after":text()}),
                &["callbackId", "listener"],
            ),
            "Follow the code editor from a cursor",
        ),
        (
            "editor.unsubscribe",
            schema::object(json!({"listener":text()}), &["listener"]),
            "Stop following the code editor",
        ),
    ] {
        description["messages"][action] = schema::definition(&["incoming"], shape, note);
    }
    description["messages"]["editor.result"] = schema::definition(
        &["outgoing"],
        json!({"type":"object"}),
        "What the code editor answered",
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_is_one_existing_folder_and_has_its_own_grants() {
        let args = |list: &[&str]| list.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let (a, b) = (a.path().to_str().unwrap(), b.path().to_str().unwrap());
        assert!(Project::parse(&args(&["app-serve"])).unwrap().is_none());
        for bad in [
            &["--project"][..],
            &["--project", "--port"],
            &["--project", a, "--project", b],
            &["--project", "/no/such/folder"],
        ] {
            assert!(Project::parse(&args(bad)).is_err(), "{bad:?}");
        }
        let project = |path| {
            Project::parse(&args(&["--project", path]))
                .unwrap()
                .unwrap()
        };
        assert_eq!(project(a).scope_key, project(a).scope_key);
        assert_ne!(project(a).scope_key, project(b).scope_key);
    }
}
