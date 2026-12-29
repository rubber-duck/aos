//! Runs Stages: one actor for each, which agents open with a message and then
//! change together. A Stage belongs to the workspace whose prompt opened it,
//! and every signed-in screen of that workspace draws it. What an update may
//! do is decided in stage.rs.
use crate::{
    app::actor_role,
    app_chat::Chat,
    app_launch::Launches,
    app_state::Documents,
    authorization::access,
    js_host::InitialGrant,
    runtime::{Context, Host, Result},
    stage::{Answer, Change, Outcome, Tree, fields, line},
};
use aos_core::{ActorRef, Envelope, schema};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use smol::channel::{Sender, bounded};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

const PATH: &str = "stages";
/// Rows of a live table that a screen asks for at once.
const PAGE: u64 = 8;
/// What fits into one message of 64 KiB, next to its envelope.
const ROOM: usize = 48_000;
pub const ACTIONS: [&str; 5] = [
    "stages.open",
    "stages.act",
    "stages.move",
    "stages.close",
    "stages.rows",
];
pub const ROLE: (&str, &str, &str, &str) = (
    "stage-presenter",
    "Show things in the World of the user who sends the prompt, and hear what they do with them.",
    PATH,
    "stage.open",
);
const READ: [&str; 7] = [
    "_observe.state",
    "_observe.activity",
    "stage.read",
    "stage.listen",
    "get-state",
    "discover",
    "describe",
];
const CHANGE: [&str; 3] = ["stage.update", "stage.share", "stage.close"];

#[derive(Clone, Serialize, Deserialize)]
struct Doc {
    /// Who opened it.
    agent: String,
    created: u64,
    /// Where the user put it, in cells of the grid.
    #[serde(default)]
    at: Option<[f64; 2]>,
    /// What it asks has been answered.
    #[serde(default)]
    settled: bool,
    /// A card goes away with its answer, until an agent changes it.
    #[serde(default)]
    hidden: bool,
    /// Other actors that may use it, and whether they may also change it.
    #[serde(default)]
    guests: BTreeMap<String, bool>,
    /// What each actor asked to hear, by element.
    #[serde(default)]
    listeners: BTreeMap<String, Vec<Listen>>,
    tree: Tree,
}
#[derive(Clone, Serialize, Deserialize)]
struct Listen {
    id: String,
    on: BTreeSet<String>,
}
impl Doc {
    fn card(&self) -> bool {
        self.tree.root().text("place") == "shell"
    }
    /// Listening to a group covers everything in it.
    fn listens(&self, who: &str, id: &str, event: &str) -> bool {
        self.listeners.get(who).into_iter().flatten().any(|l| {
            l.on.contains(event) && (l.id == id || self.tree.above(id).any(|above| above == l.id))
        })
    }
}

/// An actor that uses a Stage and is there right now.
struct Member {
    actor: ActorRef,
    grants: Vec<String>,
    _watch: smol::Task<()>,
}
struct Stage {
    actor: Arc<Context>,
    read: InitialGrant,
    change: InitialGrant,

    members: BTreeMap<String, Member>,
    /// Actors this Stage may already send events to.
    told: BTreeSet<String>,
    /// An element number, and the one browser that issued it.
    near: Option<(String, u64)>,
    doc: Doc,
    version: u64,
    dirty: bool,
    /// Counts what a screen has to know besides the tree.
    news: u64,
    /// Counts new data at the source of each table.
    fresh: BTreeMap<String, u64>,
    /// The grant for each source that a table uses, by the actor behind it.
    sources: BTreeMap<String, String>,
    /// What each screen tried last, if it did not count. The user reads why
    /// until something else is done.
    refusals: BTreeMap<String, Value>,
}
struct Viewer {
    workspace: String,
    wake: Sender<()>,
    _pump: smol::Task<()>,
}
type Space = BTreeMap<String, Stage>;
/// The role for one use of each actor.
type Roles = Mutex<Vec<(ActorRef, InitialGrant)>>;

pub struct Stages {
    host: Arc<Host>,
    launches: Arc<Launches>,
    documents: Documents,
    pub session: OnceLock<Arc<Context>>,
    pub chat: OnceLock<Arc<Chat>>,
    spaces: Mutex<BTreeMap<String, Space>>,
    viewers: Mutex<BTreeMap<String, Viewer>>,
    sources: Roles,
    events: Roles,
    /// Held while a document is written, so that no older one overtakes it.
    saving: Mutex<()>,
    save: Sender<()>,
}

/// An event on its way to one actor.
struct Letter {
    to: ActorRef,
    owner: bool,
    listens: bool,
}

fn stage_description() -> Value {
    let list = |note: &str| json!({"type":"array","items":fields::element(),"description":note});
    let ids = json!({"type":"array","items":{"type":"string"}});
    let mut messages = BTreeMap::new();
    for (kind, shape, note) in [
        (
            "stage.update",
            schema::object(
                json!({
                    "set":list("Changes only the fields given here. Null clears one. A new ID needs a type"),
                    "remove":ids,
                    "replace":list("Makes each of these, with its nested children, look exactly like this"),
                    "base":{"type":"integer","minimum":0,"description":"The base of the last reply you read"},
                    "if":{"type":"array","description":"Conditions that must all hold","items":schema::object(json!({
                        "id":{"type":"string"},
                        "is":{"type":"object","description":"Fields that must have these values"},
                        "since":{"type":"integer","minimum":0,"description":"It has not changed after this revision"},
                        "subtree":{"type":"boolean","description":"With since: neither has anything in it"},
                        "exists":{"type":"boolean"}
                    }), &["id"])}
                }),
                &[],
            ),
            "Change any part of this Stage, as a whole or not at all. The reply lists what others changed since your base, and the next base to send. With stage.conflict nothing was changed: decide again with what it lists, and send the base it gives.",
        ),
        (
            "stage.read",
            schema::object(
                json!({"id":{"type":"string"},"since":{"type":"integer","minimum":0},"next":{"type":"string"}}),
                &[],
            ),
            "Read this Stage, the part with this ID, or what changed since a revision. While the reply has next, send that for the rest.",
        ),
        (
            "stage.listen",
            schema::object(
                json!({"events":{"type":"array","items":schema::object(json!({
                    "id":{"type":"string"},
                    "on":{"type":"array","items":{"enum":["press","choose","type","open","focus","closed"]}}
                }), &["id","on"])}}),
                &["events"],
            ),
            "Replace your listeners, or clear them with an empty events list. Use open for a graph node (ID graph/node), item or link, focus for a graph, press for a button, choose for a choice or selectable table, type for an input. A group covers its descendants. stage covers all events including closed. A node open takes priority over graph focus.",
        ),
        (
            "stage.share",
            schema::object(
                json!({"with":{"type":"string"},"as":{"enum":["reader","editor","none"]}}),
                &["with", "as"],
            ),
            "Let another agent of the same user read this Stage, or change it too. Only the agent that opened it can do this.",
        ),
        (
            "stage.close",
            schema::object(json!({}), &[]),
            "Remove this Stage with everything on it.",
        ),
    ] {
        messages.insert(kind.into(), schema::definition(&["incoming"], shape, note));
    }
    messages.insert(
        "state-changed".into(),
        schema::definition(
            &["outgoing"],
            schema::state_delta_schema(),
            "Changed elements, each in full",
        ),
    );
    for (kind, note) in [
        ("stage.updated", "The change was made"),
        ("stage.conflict", "Nothing was changed"),
        ("stage.page", "A part of the Stage"),
        ("stage.done", "Accepted"),
        ("stage.event", "What the user did"),
    ] {
        messages.insert(
            kind.into(),
            schema::definition(&["outgoing"], json!({"type":"object"}), note),
        );
    }
    schema::description(
        "stage",
        "Something an agent shows in the World. Several agents can change it at the same time.",
        messages,
    )
}

/// The browser side of every signed-in screen uses these on its own session.
pub fn describe(description: &mut Value) {
    let name = || json!({"type":"string"});
    let number = || json!({"type":"number"});
    let count = || json!({"type":"integer","minimum":0});
    for (action, properties, required) in [
        (
            "stages.open",
            json!({"callbackId":{"type":"string","minLength":1,"maxLength":256}}),
            &["callbackId"][..],
        ),
        (
            "stages.act",
            json!({"stage":name(),"revision":count(),"id":name(),"event":name(),"value":{}}),
            &["stage", "revision", "id", "event"][..],
        ),
        (
            "stages.move",
            json!({"stage":name(),"x":number(),"z":number()}),
            &["stage", "x", "z"][..],
        ),
        ("stages.close", json!({"stage":name()}), &["stage"][..]),
        (
            "stages.rows",
            json!({"stage":name(),"element":name(),"offset":count()}),
            &["stage", "element", "offset"][..],
        ),
    ] {
        description["messages"][action] = schema::definition(
            &["incoming"],
            schema::object(properties, required),
            "Show the Stages of this workspace, or report what the user did on one",
        );
    }
    for kind in ["stages.changed", "stages.result"] {
        description["messages"][kind] = schema::definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Stages to draw on this screen",
        );
    }
}

pub fn target(host: &Host) -> Result<access::Target> {
    access::Target::new(
        host,
        PATH,
        vec![access::Action {
            action: "stage.open",
            title: "Open Stages",
            effect: "Show text, questions, tables and diagrams on the screens of this workspace, marked with the agent's name, and hear what you press, pick and type there. Nothing you do on a Stage is ever an approval. The agent can let your other agents work on a Stage it opened. A table shows only data the agent may read itself.",
        }],
    )
}

fn now() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_millis() as u64
}

impl Stages {
    pub fn start(
        host: &Arc<Host>,
        launches: Arc<Launches>,
        documents: Documents,
    ) -> Result<Arc<Self>> {
        let mut messages = BTreeMap::new();
        messages.insert(
            "stage.open".into(),
            schema::definition(
                &["incoming"],
                {
                    let mut schema = schema::object(
                        json!({
                            "title":{"type":"string","minLength":1},
                            "elements":{"type":"array","items":fields::element()},
                            "place":{"enum":["grid","shell"],"description":"grid, or shell for a card that follows the user"},
                            "size":{"enum":["small","medium","large"]},
                            "near":{"type":"integer","minimum":1,"description":"The number of an element the user sees"}
                        }),
                        &["title"],
                    );
                    schema["examples"] = json!([{
                        "title":"Pipeline",
                        "elements":[{"type":"graph","id":"map","graph":"flowchart LR\n  A[Parse] --> B[Store]"}]
                    }]);
                    schema
                },
                "Draw a diagram or show a 3D Mermaid graph, table or question on a Stage and hear what they do with it. The reply has the address of a new Stage. Send that stage.update to change any part of it.",
            ),
        );
        messages.insert(
            "stage.opened".into(),
            schema::definition(
                &["outgoing"],
                schema::object(
                    json!({"stage":{"type":"string"},"actor":schema::actor_ref(),"base":{"type":"integer"}}),
                    &["stage", "base"],
                ),
                "The address of the new Stage",
            ),
        );
        let (service, inbox) = host.register(
            &host.address(PATH),
            false,
            schema::description(
                "stage-service",
                "Show the user something in the World, and interact with them there",
                messages,
            ),
            json!({}),
        )?;
        let (save, due) = bounded(1);
        let stages = Arc::new(Self {
            host: host.clone(),
            launches,
            documents,
            session: OnceLock::new(),
            chat: OnceLock::new(),
            spaces: Mutex::default(),
            viewers: Mutex::default(),
            sources: Mutex::default(),
            events: Mutex::default(),
            saving: Mutex::default(),
            save,
        });
        let owner = stages.clone();
        smol::spawn(async move {
            while let Ok(request) = inbox.recv().await {
                let result =
                    match validate(&service, &request).and_then(|_| service.common(&request)) {
                        Ok(true) => continue,
                        Ok(false) => owner.open(&request),
                        Err(error) => Err(error),
                    };
                match result {
                    Ok(reply) => {
                        let _ = service.reply(&request, "stage.opened", reply);
                    }
                    Err(error) => service.error(&request, "stage", error),
                }
            }
        })
        .detach();
        // Progress can change many times a second. Write it a few times.
        let saver = Arc::downgrade(&stages);
        smol::spawn(async move {
            while due.recv().await.is_ok() {
                smol::Timer::after(Duration::from_millis(200)).await;
                let Some(stages) = saver.upgrade() else {
                    return;
                };
                smol::unblock(move || stages.store_all()).await;
            }
        })
        .detach();
        Ok(stages)
    }

    fn open(self: &Arc<Self>, request: &Envelope) -> Result<Value> {
        let (controller, workspace) = self.launches.screen(request)?;
        self.load(&workspace)?;
        let payload = &request.message.payload;
        let agent = &request.from;
        let mut more = Map::new();
        for field in ["place", "size"] {
            if let Some(value) = payload.get(field) {
                more.insert(field.into(), value.clone());
            }
        }
        let title = payload["title"].as_str().unwrap_or_default();
        let doc = Doc {
            agent: agent.address.clone(),
            created: now(),
            at: None,
            settled: false,
            hidden: false,
            guests: BTreeMap::new(),
            listeners: BTreeMap::new(),
            tree: Tree::new(&agent.address, title, &payload["elements"], more)?,
        };
        let id = crate::app_server::secret()?[..16].to_owned();
        let (card, base) = (doc.card(), doc.tree.revision);
        let mut stage = self.register(&workspace, &id, doc)?;
        stage.near = payload["near"].as_u64().map(|n| (controller, n));
        stage.dirty = true;
        let opened = stage.actor.actor.clone();
        let address = opened.address.clone();
        let old: Vec<_> = {
            let mut spaces = self.spaces.lock().unwrap();
            let space = spaces.entry(workspace.clone()).or_default();
            if let Err(error) = self.join(&workspace, &id, &mut stage, agent, true) {
                self.retire(&stage);
                return Err(error);
            }
            space.insert(id.clone(), stage);
            // The next question of the same agent takes the place of one that
            // has been answered.
            let done = |s: &Stage| card && s.doc.hidden && s.doc.agent == agent.address;
            space
                .iter()
                .filter(|(_, s)| done(s))
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in old {
            if let Some(stage) = self.take(&workspace, &id) {
                self.retire(&stage);
            }
        }
        self.follow_sources(&workspace, &id);
        self.changed(&workspace);
        Ok(json!({"stage":address,"actor":opened,"base":base}))
    }

    fn register(self: &Arc<Self>, workspace: &str, id: &str, mut doc: Doc) -> Result<Stage> {
        doc.tree.index();
        let (actor, inbox) = self.host.register_with_authority(
            &self.host.address(&format!("{PATH}/{id}")),
            false,
            stage_description(),
            json!({}),
            false,
        )?;

        let setup = (|| {
            let role = |name, actions: &[&str]| actor_role(&self.host, &actor.actor, name, actions);
            let read = role("stage-reader", &READ)?;
            let change = role("stage-editor", &[&READ[..], &CHANGE].concat())?;
            Ok((read, change))
        })();
        let (read, change) = match setup {
            Ok(setup) => setup,
            Err(error) => {
                let _ = self.host.remove(&actor.actor);
                return Err(error);
            }
        };
        let (stages, own) = (Arc::downgrade(self), actor.clone());
        let (workspace, id) = (workspace.to_owned(), id.to_owned());
        smol::spawn(async move {
            while let Ok(request) = inbox.recv().await {
                let Some(stages) = stages.upgrade() else {
                    break;
                };
                match stages.receive(&own, &workspace, &id, &request).await {
                    Ok(Some((kind, payload))) => {
                        let _ = own.reply(&request, kind, payload);
                    }
                    Ok(None) => (),
                    Err(error) => own.error(&request, "stage", error),
                }
                if request.message.kind == "stage.close" {
                    // Answer first. A Stage cannot reply once it is gone.
                    stages.close(&workspace, &id, false, "", &request).await;
                }
            }
        })
        .detach();
        Ok(Stage {
            actor,

            read,
            change,

            members: BTreeMap::new(),
            told: BTreeSet::new(),
            near: None,
            doc,
            version: 0,
            dirty: false,
            news: 1,
            fresh: BTreeMap::new(),
            sources: BTreeMap::new(),
            refusals: BTreeMap::new(),
        })
    }
    fn retire(&self, stage: &Stage) {
        let _ = self.host.remove(&stage.actor.actor);
    }
    fn with<T>(
        &self,
        workspace: &str,
        id: &str,
        run: impl FnOnce(&mut Stage) -> Result<T>,
    ) -> Result<T> {
        let mut spaces = self.spaces.lock().unwrap();
        let stage = spaces.get_mut(workspace).and_then(|s| s.get_mut(id));
        run(stage.ok_or("This Stage has closed")?)
    }

    /// Give this registration of an actor access to one Stage and no other.
    fn join(
        self: &Arc<Self>,
        workspace: &str,
        id: &str,
        stage: &mut Stage,
        agent: &ActorRef,
        change: bool,
    ) -> Result<()> {
        self.leave(stage, &agent.address);
        let role = if change { &stage.change } else { &stage.read };
        let grants = {
            let mut policy = self.host.authorization.policy.lock().unwrap();
            let all = std::iter::once(role);
            all.map(|role| Ok(role.install(&mut policy, &agent.id)?.id))
                .collect::<Result<_>>()?
        };
        let (stages, host, actor) = (Arc::downgrade(self), self.host.clone(), agent.clone());
        let (workspace, id) = (workspace.to_owned(), id.to_owned());
        let watch = smol::spawn(async move {
            host.owner_gone(&actor).await;
            if let Some(stages) = stages.upgrade() {
                let _ = stages.with(&workspace, &id, |stage| {
                    if stage.members.get(&actor.address).map(|m| &m.actor) == Some(&actor) {
                        stage.members.remove(&actor.address);
                        stage.news += 1;
                    }
                    Ok(())
                });
                stages.wake(&workspace);
            }
        });
        stage.members.insert(
            agent.address.clone(),
            Member {
                actor: agent.clone(),
                grants,
                _watch: watch,
            },
        );
        stage.news += 1;
        Ok(())
    }
    fn leave(&self, stage: &mut Stage, address: &str) {
        let Some(member) = stage.members.remove(address) else {
            return;
        };
        let mut policy = self.host.authorization.policy.lock().unwrap();
        for grant in &member.grants {
            let _ = policy.withdraw_binding("$host", grant);
        }
        stage.news += 1;
    }
    /// A conversation came back under the same address in the same workspace.
    pub fn adopt(self: &Arc<Self>, workspace: &str, agent: &ActorRef) -> Result<()> {
        self.load(workspace)?;
        let mut mine = Vec::new();
        if let Some(space) = self.spaces.lock().unwrap().get_mut(workspace) {
            for (id, stage) in space {
                let change = if stage.doc.agent == agent.address {
                    true
                } else if let Some(change) = stage.doc.guests.get(&agent.address) {
                    *change
                } else {
                    continue;
                };
                self.join(workspace, id, stage, agent, change)?;
                mine.push(id.clone());
            }
        }
        for id in &mine {
            self.follow_sources(workspace, id);
        }
        self.wake(workspace);
        Ok(())
    }
    /// This agent works for somebody else from now on.
    pub fn release(&self, agent: &ActorRef) {
        let mut touched = Vec::new();
        for (workspace, space) in self.spaces.lock().unwrap().iter_mut() {
            for stage in space.values_mut() {
                if stage.members.get(&agent.address).map(|m| &m.actor) == Some(agent) {
                    self.leave(stage, &agent.address);
                    touched.push(workspace.clone());
                }
            }
        }
        for workspace in touched {
            self.wake(&workspace);
        }
    }

    fn load(self: &Arc<Self>, workspace: &str) -> Result<()> {
        if self.spaces.lock().unwrap().contains_key(workspace) {
            return Ok(());
        }
        let _one = self.saving.lock().unwrap();
        if self.spaces.lock().unwrap().contains_key(workspace) {
            return Ok(());
        }
        let prefix = format!("{workspace}.");
        let mut space = Space::new();
        for key in self.documents.keys(&prefix)? {
            let id = &key[prefix.len()..];
            if id.contains('.') {
                continue;
            }
            let saved = self.documents.load(&key)?;
            // One that cannot be read must not hide the others.
            let stage = serde_json::from_value(saved["data"].clone())
                .map_err(|e| e.to_string())
                .and_then(|mut doc: Doc| {
                    doc.tree.mend();
                    self.register(workspace, id, doc)
                });
            match stage {
                Ok(mut stage) => {
                    stage.version = saved["version"].as_u64().unwrap_or(0);
                    space.insert(id.into(), stage);
                }
                Err(error) => eprintln!("Could not open a saved Stage: {error}"),
            }
        }
        self.spaces.lock().unwrap().insert(workspace.into(), space);
        Ok(())
    }
    /// Write one Stage, if it changed since the last time.
    fn store(&self, workspace: &str, id: &str) -> Result<()> {
        let _one = self.saving.lock().unwrap();
        self.write(workspace, id)
    }
    fn write(&self, workspace: &str, id: &str) -> Result<()> {
        let copy = self.with(workspace, id, |stage| {
            let dirty = std::mem::take(&mut stage.dirty);
            Ok(dirty.then(|| (stage.doc.clone(), stage.version)))
        });
        let Ok(Some((doc, version))) = copy else {
            return Ok(());
        };
        let saved = self.documents.save_bounded(
            &format!("{workspace}.{id}"),
            version,
            &json!(doc),
            usize::MAX,
        );
        self.with(workspace, id, |stage| match saved {
            Ok(saved) => {
                stage.version = saved["version"].as_u64().ok_or("Missing version")?;
                Ok(())
            }
            Err(error) => {
                stage.dirty = true;
                Err(error)
            }
        })
    }
    fn store_all(&self) {
        let due: Vec<_> = {
            let spaces = self.spaces.lock().unwrap();
            let all = spaces
                .iter()
                .flat_map(|(w, s)| s.iter().map(move |(id, s)| (w, id, s)));
            all.filter(|(_, _, s)| s.dirty)
                .map(|(w, id, _)| (w.clone(), id.clone()))
                .collect()
        };
        for (workspace, id) in due {
            if let Err(error) = self.store(&workspace, &id) {
                eprintln!("Could not save a Stage: {error}");
            }
        }
    }
    /// The login ended. Its Stages stay saved for the next one.
    pub fn expire(&self, workspace: &str) {
        let _one = self.saving.lock().unwrap();
        let ids: Vec<_> = {
            let spaces = self.spaces.lock().unwrap();
            spaces
                .get(workspace)
                .into_iter()
                .flat_map(|s| s.keys().cloned())
                .collect()
        };
        for id in ids {
            if let Err(error) = self.write(workspace, &id) {
                eprintln!("Could not save a Stage: {error}");
            }
        }
        let space = self.spaces.lock().unwrap().remove(workspace);
        for stage in space.iter().flat_map(|s| s.values()) {
            self.retire(stage);
        }
    }
    fn wake(&self, workspace: &str) {
        for viewer in self.viewers.lock().unwrap().values() {
            if viewer.workspace == workspace {
                let _ = viewer.wake.try_send(());
            }
        }
    }
    fn changed(&self, workspace: &str) {
        let _ = self.save.try_send(());
        self.wake(workspace);
    }

    async fn receive(
        self: &Arc<Self>,
        own: &Arc<Context>,
        workspace: &str,
        id: &str,
        request: &Envelope,
    ) -> Result<Option<(&'static str, Value)>> {
        validate(own, request)?;
        let kind = request.message.kind.as_str();
        let payload = &request.message.payload;
        let from = &request.from;
        if kind == "get-state" {
            let deliveries = &self.host.authorization.deliveries;
            deliveries.begin(&own.actor, request)?;
            deliveries.ensure(&own.actor, request)?;
            let state = self.with(workspace, id, |stage| {
                let tree = &stage.doc.tree;
                Ok(json!({"revision":tree.revision,"state":tree.view()}))
            })?;
            if state.to_string().len() > ROOM {
                return Err("This Stage is too large for one message. Send stage.read".into());
            }
            return Ok(Some(("state", state)));
        }
        if own.common(request)? {
            return Ok(None);
        }
        let reply = match kind {
            "_observation" if payload["signal"] == "state" => {
                self.source_changed(workspace, id, &from.address);
                return Ok(None);
            }
            "stage.update" => {
                let reply = self.with(workspace, id, |stage| update(stage, request))?;
                self.follow_sources(workspace, id);
                self.changed(workspace);
                return Ok(Some(reply));
            }
            "stage.read" => {
                let page = self.with(workspace, id, |s| s.doc.tree.read(payload, ROOM))?;
                return Ok(Some(("stage.page", page)));
            }
            "stage.listen" => {
                let events: Vec<Listen> =
                    serde_json::from_value(payload["events"].clone()).map_err(|e| e.to_string())?;
                if self.prompts(from).is_none() {
                    self.mailbox(from)?;
                }
                self.with(workspace, id, |stage| {
                    for listener in &events {
                        stage.doc.tree.check_listener(&listener.id, &listener.on)?;
                    }
                    if events.is_empty() {
                        stage.doc.listeners.remove(&from.address);
                    } else {
                        stage.doc.listeners.insert(from.address.clone(), events);
                    }
                    stage.dirty = true;
                    stage.news += 1;
                    Ok(json!({}))
                })?
            }
            "stage.share" => self.share(workspace, id, request)?,
            _ => json!({}),
        };
        self.changed(workspace);
        Ok(Some(("stage.done", reply)))
    }

    fn share(self: &Arc<Self>, workspace: &str, id: &str, request: &Envelope) -> Result<Value> {
        let payload = &request.message.payload;
        let guest = payload["with"].as_str().unwrap_or_default();
        let role = payload["as"].as_str().unwrap_or_default();
        self.with(workspace, id, |stage| {
            if stage.doc.agent != request.from.address {
                return Err("Only the agent that opened this Stage can share it".into());
            }
            if guest == stage.doc.agent {
                return Err("This Stage is already yours".into());
            }
            stage.dirty = true;
            if role == "none" {
                self.leave(stage, guest);
                stage.doc.guests.remove(guest);
                stage.doc.listeners.remove(guest);
                return Ok(json!({}));
            }
            let actor = self
                .host
                .record(guest)
                .map_err(|_| format!("There is no actor {guest} on this host"))?
                .actor;
            // A server can hold the agents of several people.
            if let Some(access) = self.host.authorization.access.get()
                && !access.together(&request.from, &actor)
            {
                return Err(format!("{guest} does not work for the same user"));
            }
            self.join(workspace, id, stage, &actor, role == "editor")?;
            stage.doc.guests.insert(guest.into(), role == "editor");
            Ok(json!({}))
        })
    }

    /// Take a Stage off every screen and out of storage. Its actor is left to
    /// the caller, who may still have something to say through it.
    fn take(&self, workspace: &str, id: &str) -> Option<Stage> {
        let _one = self.saving.lock().unwrap();
        let stage = self.spaces.lock().unwrap().get_mut(workspace)?.remove(id)?;
        if let Err(error) = self.documents.remove(&format!("{workspace}.{id}")) {
            eprintln!("Could not remove a Stage: {error}");
        }
        Some(stage)
    }
    async fn close(
        self: &Arc<Self>,
        workspace: &str,
        id: &str,
        by_user: bool,
        controller: &str,
        request: &Envelope,
    ) {
        let Some(mut stage) = self.take(workspace, id) else {
            return;
        };
        self.wake(workspace);
        let closed = Answer::closed();
        let actor = stage.actor.clone();
        let (payload, text) = tell(&stage, &closed);
        for letter in letters(&stage.doc, &stage.members, &closed) {
            // Whoever opened it knows, unless the user closed it.
            if by_user || letter.listens {
                self.deliver(
                    &actor,
                    &mut stage.told,
                    &letter,
                    controller,
                    (&payload, &text, request),
                )
                .await;
            }
        }
        let _ = self.host.remove(&actor.actor);
    }

    /// Something the user did on one of the screens.
    async fn act(
        self: &Arc<Self>,
        controller: &str,
        workspace: &str,
        request: &Envelope,
    ) -> Result<Value> {
        let payload = &request.message.payload;
        let id = self.id(payload["stage"].as_str().unwrap_or_default())?;
        let (element, event) = (
            payload["id"].as_str().unwrap_or_default(),
            payload["event"].as_str().unwrap_or_default(),
        );
        let seen = payload["revision"].as_u64().unwrap_or(0);
        let done = self.with(workspace, &id, |stage| {
            let doc = &mut stage.doc;
            let base = doc.tree.revision;
            let answer = match doc.tree.act(seen, element, event, &payload["value"]) {
                Ok(answer) => answer,
                // Opening a node confirms nothing. It can simply be tried again.
                Err(why) if matches!(event, "open" | "focus") => return Err(why),
                Err(why) => {
                    let changed = doc.tree.unseen(seen, element, event);
                    let refusal = json!({"id":element,"event":event,"observedRevision":seen,
                        "revision":base,"changed":changed,"text":why});
                    stage.refusals.insert(controller.into(), refusal);
                    stage.news += 1;
                    return Err(why);
                }
            };
            if stage.refusals.remove(controller).is_some() {
                stage.news += 1;
            }
            if answer.settles {
                doc.settled = true;
                doc.hidden = doc.card();
                stage.refusals.clear();
                stage.news += 1;
            }
            stage.dirty = true;
            publish(stage, base, &answer.change, request);
            let (mut body, text) = tell(stage, &answer);
            body["observedRevision"] = json!(seen);
            let letters = letters(&stage.doc, &stage.members, &answer);
            Ok((stage.actor.clone(), letters, stage.told.clone(), body, text))
        });
        self.wake(workspace);
        let (actor, letters, told, body, text) = done?;
        // What the user entered is on disk before an agent hears of it.
        let (stages, place, name) = (self.clone(), workspace.to_owned(), id.clone());
        smol::unblock(move || stages.store(&place, &name)).await?;
        let mut heard = told;
        for letter in letters {
            self.deliver(
                &actor,
                &mut heard,
                &letter,
                controller,
                (&body, &text, request),
            )
            .await;
        }
        let _ = self.with(workspace, &id, |stage| {
            stage.told.append(&mut heard);
            Ok(())
        });
        Ok(json!({}))
    }
    /// A conversation hears what happens as its next prompt. Any other actor
    /// takes a message.
    fn prompts(&self, agent: &ActorRef) -> Option<&Arc<Chat>> {
        self.chat.get().filter(|chat| chat.holds(agent))
    }
    fn mailbox(&self, agent: &ActorRef) -> Result<InitialGrant> {
        self.role(&self.events, agent, "stage-events", &["stage.event"])
            .map_err(|_| "Declare an incoming message stage.event to hear anything".into())
    }
    fn role(
        &self,
        roles: &Roles,
        to: &ActorRef,
        name: &str,
        actions: &[&str],
    ) -> Result<InitialGrant> {
        let mut roles = roles.lock().unwrap();
        if let Some((_, role)) = roles.iter().find(|(actor, _)| actor == to) {
            return Ok(role.clone());
        }
        let role = actor_role(&self.host, to, name, actions)?;
        roles.retain(|(actor, _)| self.host.owner_present(actor));
        roles.push((to.clone(), role.clone()));
        Ok(role)
    }
    async fn deliver(
        &self,
        actor: &Arc<Context>,
        told: &mut BTreeSet<String>,
        letter: &Letter,
        controller: &str,
        (payload, text, cause): (&Value, &str, &Envelope),
    ) {
        let agent = &letter.to;
        if let Some(chat) = self.prompts(agent) {
            // Closing something is not worth a turn, unless it was asked for.
            if payload["event"] != "closed" || letter.listens {
                let event = actor.host.envelope(
                    &actor.actor,
                    agent,
                    "stage.event",
                    payload.clone(),
                    Some(cause),
                    false,
                );
                chat.answer(agent, controller, text.to_owned(), event);
            }
            return;
        }
        let result = async {
            let grant = self.mailbox(agent)?;
            if told.insert(agent.id.clone()) {
                let mut policy = self.host.authorization.policy.lock().unwrap();
                grant.install(&mut policy, &actor.actor.id)?;
            }
            actor
                .send_tracked(agent, "stage.event", payload.clone(), None)
                .await
        }
        .await;
        // It is saved either way, and the agent can still read it.
        if let Err(error) = result
            && (letter.owner || letter.listens)
        {
            eprintln!("Could not tell {} what happened: {error}", agent.address);
        }
    }

    fn id(&self, address: &str) -> Result<String> {
        address
            .strip_prefix(&format!("{}/", self.host.address(PATH)))
            .filter(|id| !id.is_empty() && !id.contains('/'))
            .map(str::to_owned)
            .ok_or_else(|| "Unknown Stage".into())
    }

    // A Stage reads with its own narrow grant, and only while the actor that
    // named the source may read it. Nobody can show data they have no access to.
    fn source(&self, stage: &Stage, element: &str) -> Result<ActorRef> {
        const LOST: &str = "This data is not available";
        let element = stage.doc.tree.get(element).ok_or(LOST)?;
        let address = element
            .fields
            .get("source")
            .and_then(|s| s["actor"].as_str());
        let author = element
            .author("source")
            .and_then(|by| stage.members.get(by));
        let actor = self
            .host
            .record(address.ok_or(LOST)?)
            .map_err(|_| LOST)?
            .actor;
        self.host
            .authorization
            .require_message(&author.ok_or(LOST)?.actor.id, &actor, "table.read")
            .map_err(|_| "The agent may not read this data".to_owned())?;
        Ok(actor)
    }
    /// Hold one grant for each source, from the first table that uses it to the
    /// last one. A source that came back under its address is another actor.
    fn follow_sources(self: &Arc<Self>, workspace: &str, id: &str) {
        let found = self.with(workspace, id, |stage| {
            let (mut used, mut new) = (BTreeSet::new(), BTreeMap::new());
            for (id, table) in stage.doc.tree.iter() {
                let source = table.fields.get("source").map(|s| &s["actor"]);
                let Some(address) = source.and_then(Value::as_str) else {
                    continue;
                };
                let Ok(record) = self.host.record(address) else {
                    continue;
                };
                used.insert(record.actor.id.clone());
                if !stage.sources.contains_key(&record.actor.id)
                    && let Ok(source) = self.source(stage, id)
                {
                    let (_, tables) = new
                        .entry(source.id.clone())
                        .or_insert_with(|| (source, Vec::new()));
                    tables.push(id.clone());
                }
            }
            stage.sources.retain(|source, grant| {
                let keep = used.contains(source);
                if !keep {
                    let mut policy = self.host.authorization.policy.lock().unwrap();
                    let _ = policy.withdraw_binding("$host", grant);
                }
                keep
            });
            let mut followed = Vec::new();
            for (source, tables) in new.into_values() {
                let actions = ["table.read", "_observe.state", "get-state"];
                let role = self.role(&self.sources, &source, "stage-table", &actions);
                let grant = role.and_then(|role| {
                    let mut policy = self.host.authorization.policy.lock().unwrap();
                    Ok(role.install(&mut policy, &stage.actor.actor.id)?.id)
                });
                match grant {
                    Ok(grant) => stage.sources.insert(source.id.clone(), grant),
                    Err(error) => {
                        eprintln!("A Stage cannot follow {}: {error}", source.address);
                        continue;
                    }
                };
                // What a screen has is from before, or from another source.
                for id in tables {
                    *stage.fresh.entry(id).or_default() += 1;
                }
                stage.news += 1;
                followed.push(source);
            }
            Ok((stage.actor.clone(), followed))
        });
        let Ok((actor, followed)) = found else {
            return;
        };
        for source in followed {
            let actor = actor.clone();
            smol::spawn(async move {
                let _ = actor.call(&source, "_observe.state", json!({}), None).await;
            })
            .detach();
        }
    }
    fn source_changed(&self, workspace: &str, id: &str, from: &str) {
        let _ = self.with(workspace, id, |stage| {
            for (id, element) in stage.doc.tree.iter() {
                let source = element.fields.get("source");
                if source.is_some_and(|s| s["actor"] == from) {
                    *stage.fresh.entry(id.clone()).or_default() += 1;
                }
            }
            stage.news += 1;
            Ok(())
        });
        self.wake(workspace);
    }
    async fn rows(self: &Arc<Self>, workspace: &str, request: &Envelope) -> Result<Value> {
        let payload = &request.message.payload;
        let id = self.id(payload["stage"].as_str().unwrap_or_default())?;
        let element = payload["element"].as_str().unwrap_or_default();
        // The source can have come back since the Stage last changed.
        self.follow_sources(workspace, &id);
        let find = || {
            self.with(workspace, &id, |stage| {
                let source = self.source(stage, element)?;
                let fields = stage
                    .doc
                    .tree
                    .get(element)
                    .ok_or("Unknown table")?
                    .fields
                    .clone();
                Ok((stage.actor.clone(), source, fields))
            })
        };
        let (actor, source, fields) = find()?;
        let query = fields["source"].get("query").cloned();
        let columns = fields.get("columns").cloned().unwrap_or_default();
        let reply = actor
            .call(
                &source,
                "table.read",
                json!({"query":query.unwrap_or_else(|| json!({})),
                    "columns":columns,"offset":payload["offset"],"limit":PAGE}),
                None,
            )
            .await?;
        if reply.from != source || reply.message.kind != "table.rows" {
            return Err("Unexpected answer from the source".into());
        }
        // The agent may have lost access, or the table may have been
        // redirected while this source was answering.
        let (_, current, table) = find()?;
        if current != source
            || table.get("source") != fields.get("source")
            || table.get("columns") != fields.get("columns")
        {
            return Err("The table changed while reading its rows".into());
        }
        let count = columns.as_array().map_or(0, Vec::len);
        let mut rows = Vec::new();
        for row in reply.message.payload["rows"]
            .as_array()
            .ok_or("Expected rows")?
            .iter()
            .take(PAGE as usize)
        {
            let id = row["id"].as_str().filter(|id| !id.is_empty());
            let cells: Vec<_> = (0..count)
                .map(|i| match &row["cells"][i] {
                    Value::Null => String::new(),
                    Value::String(text) => line(text),
                    other => other.to_string(),
                })
                .collect();
            rows.push(json!({"id":id.ok_or("A row needs an ID")?,"cells":cells}));
        }
        Ok(
            json!({"rows":rows,"offset":payload["offset"],"total":reply.message.payload["total"].as_u64()}),
        )
    }

    /// Requests from an authenticated screen, on its session.
    pub async fn handle(self: &Arc<Self>, request: &Envelope) -> Result<Value> {
        let controller = &request.from.id;
        let workspace = self.launches.workspace(controller)?;
        let payload = &request.message.payload;
        match request.message.kind.as_str() {
            "stages.open" => {
                let callback = crate::app::browser_callback(&self.host, request, "stages")?;
                self.load(&workspace)?;
                self.view(controller, workspace, callback)?;
            }
            "stages.rows" => return self.rows(&workspace, request).await,
            "stages.act" => return self.act(controller, &workspace, request).await,
            "stages.close" => {
                let id = self.id(payload["stage"].as_str().unwrap_or_default())?;
                self.close(&workspace, &id, true, controller, request).await;
            }
            _ => {
                let id = self.id(payload["stage"].as_str().unwrap_or_default())?;
                let at = [&payload["x"], &payload["z"]].map(|n| n.as_f64().unwrap_or(0.0));
                self.with(&workspace, &id, |stage| {
                    stage.dirty |= stage.doc.at != Some(at);
                    stage.news += u64::from(stage.doc.at != Some(at));
                    stage.doc.at = Some(at);
                    Ok(())
                })?;
                self.changed(&workspace);
            }
        }
        Ok(json!({}))
    }

    // One observation path: a new screen, a reconnected one and every later
    // change all receive what differs from what that screen already has.
    fn view(
        self: &Arc<Self>,
        controller: &str,
        workspace: String,
        callback: ActorRef,
    ) -> Result<()> {
        let session = self.session.get().ok_or("Missing session")?.clone();
        let (wake, woken) = bounded(1);
        let _ = wake.try_send(());
        let (stages, name, space) = (
            Arc::downgrade(self),
            controller.to_owned(),
            workspace.clone(),
        );
        let pump = smol::spawn(async move {
            let mut sent = BTreeMap::new();
            // A screen that was away learns that it now has all there is.
            let mut all = Some(json!({"all":true}));
            while woken.recv().await.is_ok() {
                let Some(stages) = stages.upgrade() else {
                    return;
                };
                let changes = stages.differences(&space, &name, &mut sent);
                for change in changes.into_iter().chain(all.take()) {
                    if session
                        .send_tracked(&callback, "stages.changed", change, None)
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                drop(stages);
                // Settle a burst of updates into about twenty a second.
                smol::Timer::after(Duration::from_millis(50)).await;
            }
        });
        self.viewers.lock().unwrap().insert(
            controller.into(),
            Viewer {
                workspace,
                wake,
                _pump: pump,
            },
        );
        Ok(())
    }
    /// `sent` holds the revision and the news a screen has of each Stage.
    fn differences(
        &self,
        workspace: &str,
        controller: &str,
        sent: &mut BTreeMap<String, (u64, u64)>,
    ) -> Vec<Value> {
        let spaces = self.spaces.lock().unwrap();
        let empty = Space::new();
        let space = spaces.get(workspace).unwrap_or(&empty);
        let mut changes = Vec::new();
        sent.retain(|id, _| {
            let there = space.contains_key(id);
            if !there {
                changes.push(json!({"gone":self.host.address(&format!("{PATH}/{id}"))}));
            }
            there
        });
        for (id, stage) in space {
            let (doc, now) = (&stage.doc, (stage.doc.tree.revision, stage.news));
            let old = sent.insert(id.clone(), now);
            if old == Some(now) {
                continue;
            }
            // Start again if too much was removed since then.
            let old = old.map_or(0, |(revision, _)| revision);
            let news = (old > 0).then(|| doc.tree.since(old)).flatten();
            let whole = news.is_none();
            let news = news.or_else(|| doc.tree.since(0)).unwrap_or_default();
            let near = stage
                .near
                .as_ref()
                .filter(|(screen, _)| screen == controller)
                .map(|(_, number)| number);
            let owner = stage.members.contains_key(&doc.agent);
            let head = json!({
                "address":stage.actor.actor.address,"agent":doc.agent,"gone":!owner,
                "created":doc.created,"revision":now.0,"at":doc.at,"near":near,
                "waiting":!doc.settled && doc.tree.asks(),"hidden":doc.hidden,
                "refusal":stage.refusals.get(controller)
            });
            changes.extend(screen_parts(stage, head, news, whole));
        }
        changes
    }
    pub fn disconnect(&self, controller: &str) {
        self.viewers.lock().unwrap().remove(controller);
        let mut spaces = self.spaces.lock().unwrap();
        for stage in spaces.values_mut().flat_map(|s| s.values_mut()) {
            stage.refusals.remove(controller);
        }
    }
}

/// The lists in the header grow with the Stage, just like its elements.
/// Each part carries a slice of each list. Only the last needs the rest of
/// the header, which may itself include a long refusal.
fn screen_parts(stage: &Stage, head: Value, news: Change, whole: bool) -> Vec<Value> {
    let empty = || {
        json!({"stage":{"address":head["address"],"heard":[],"fresh":{}},
        "set":{}, "remove":[], "more":true, "whole":false})
    };
    let mut part = empty();
    part["whole"] = json!(whole);
    let overhead = part.to_string().len();
    let mut used = overhead;
    let mut parts = Vec::new();
    let mut reserve = |part: &mut Value, size: usize| {
        if used + size > ROOM {
            parts.push(std::mem::replace(part, empty()));
            used = overhead;
        }
        used += size;
    };
    // A serialized pair includes the key, value and enough punctuation for
    // an object entry. Each individual element is limited to 40 KB.
    for (id, fields) in news.set {
        reserve(
            &mut part,
            serde_json::to_vec(&(&id, &fields)).unwrap().len(),
        );
        part["set"][id] = fields;
    }
    for id in news.remove {
        reserve(&mut part, serde_json::to_vec(&id).unwrap().len() + 1);
        part["remove"].as_array_mut().unwrap().push(json!(id));
    }
    for (id, count) in &stage.fresh {
        reserve(&mut part, serde_json::to_vec(&(id, count)).unwrap().len());
        part["stage"]["fresh"][id] = json!(count);
    }
    for listener in stage.doc.listeners.values().flatten() {
        if listener.on.contains("open") || listener.on.contains("focus") {
            let item = json!(listener);
            reserve(&mut part, item.to_string().len() + 1);
            part["stage"]["heard"].as_array_mut().unwrap().push(item);
        }
    }
    reserve(&mut part, head.to_string().len());
    part["stage"]
        .as_object_mut()
        .unwrap()
        .extend(head.as_object().unwrap().clone());
    part["more"] = json!(false);
    parts.push(part);
    parts
}

fn validate(own: &Context, request: &Envelope) -> Result<()> {
    own.validate(request)
        .map_err(|error| fields::explain(&request.message.payload).unwrap_or(error))
}

fn update(stage: &mut Stage, request: &Envelope) -> Result<(&'static str, Value)> {
    let payload = &request.message.payload;
    let by = &request.from.address;
    let seen = payload["base"].as_u64().unwrap_or(0);
    let tree = &mut stage.doc.tree;
    let base = tree.revision;
    let change = match tree.update(by, payload)? {
        Outcome::Applied(change) => change,
        Outcome::Conflict(mut conflicts) => {
            let mut reply = tree.news(by, seen, ROOM - 8_000);
            // Removing a large group can clash with everything in it.
            let mut used = 0;
            let fits = conflicts.iter().take_while(|c| {
                used += c.to_string().len();
                used < 8_000
            });
            let fits = fits.count();
            if fits < conflicts.len() {
                reply["moreConflicts"] = json!(conflicts.len() - fits);
                conflicts.truncate(fits);
            }
            reply["conflicts"] = json!(conflicts);
            return Ok(("stage.conflict", reply));
        }
    };
    let reply = tree.news(by, seen, ROOM);
    if !change.is_empty() {
        if let Some(settled) = tree.settled(&change) {
            stage.doc.settled = settled;
            if settled {
                stage.refusals.clear();
            }
        }
        stage.doc.hidden = false;
        stage.dirty = true;
        stage.news += 1;
        // A quiet source need not emit anything when a table changes its
        // query, columns or source. Invalidate those pages independently of
        // the grant, which can be shared by several tables.
        for id in change.remove.iter().chain(change.set.keys()) {
            match tree.get(id) {
                Some(table) if table.fields.contains_key("source") => {
                    if table.written_since("source", base) || table.written_since("columns", base) {
                        stage.fresh.insert(id.clone(), stage.news);
                    }
                }
                _ => {
                    stage.fresh.remove(id);
                }
            }
        }
        publish(stage, base, &change, request);
    }
    Ok(("stage.updated", reply))
}
/// The feed reports each changed element in full, so a reader never merges.
fn publish(stage: &Stage, base: u64, change: &Change, cause: &Envelope) {
    if change.is_empty() {
        return;
    }
    let revision = stage.doc.tree.revision;
    let mut delta =
        json!({"baseRevision":base,"revision":revision,"set":change.set,"remove":change.remove});
    if delta.to_string().len() > ROOM {
        // A gap makes every reader look at the Stage again.
        delta = json!({"baseRevision":revision,"revision":revision,"set":{},"remove":[]});
    }
    stage.actor.publish("state-changed", delta, cause);
}
/// Who hears of it: whoever opened the Stage, and whoever asked.
fn letters(doc: &Doc, members: &BTreeMap<String, Member>, answer: &Answer) -> Vec<Letter> {
    let letter = |(address, member): (&String, &Member)| {
        let owner = *address == doc.agent && doc.tree.tells(answer);
        let listens = doc.listens(address, &answer.id, &answer.event);
        (owner || listens).then(|| Letter {
            to: member.actor.clone(),
            owner,
            listens,
        })
    };
    members.iter().filter_map(letter).collect()
}
fn tell(stage: &Stage, answer: &Answer) -> (Value, String) {
    let (tree, address) = (&stage.doc.tree, &stage.actor.actor.address);
    let text = tree.sentence(address, answer);
    let mut body = json!({"stage":address,"title":tree.root().text("title"),
        "revision":tree.revision,"id":answer.id,"event":answer.event,"text":text});
    if let Some(element) = tree.get(&answer.id) {
        body["label"] = json!(element.text("label"));
    }
    if let Some(value) = &answer.value {
        body["value"] = value.clone();
    }
    if let Some(values) = &answer.values {
        body["values"] = json!(values);
    }
    (body, text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worker(host: &Arc<Host>, path: &str) -> (Arc<Context>, crate::delivery::Inbox) {
        let any = schema::definition(
            &["incoming", "outgoing"],
            json!({"type":"object"}),
            "Anything",
        );
        let kinds = [
            "table.read",
            "table.rows",
            "stages.changed",
            "stage.event",
            "state-changed",
        ];
        let messages = kinds.map(|kind| (kind.to_owned(), any.clone())).into();
        host.register_with_authority(
            path,
            false,
            schema::description("test", "Test", messages),
            json!({}),
            false,
        )
        .unwrap()
    }
    fn allow(host: &Host, from: &Context, to: &ActorRef, action: &str) {
        actor_role(host, to, &format!("test-{action}"), &[action])
            .unwrap()
            .install(
                &mut host.authorization.policy.lock().unwrap(),
                &from.actor.id,
            )
            .unwrap();
    }
    async fn next(inbox: &crate::delivery::Inbox, kind: &str) -> Value {
        loop {
            let message = smol::future::or(async { inbox.recv().await.ok() }, async {
                smol::Timer::after(Duration::from_secs(5)).await;
                None
            })
            .await
            .expect(kind);
            if message.message.kind == kind {
                return message.message.payload.clone();
            }
        }
    }
    /// What a screen keeps, built only from what it was sent.
    #[derive(Default)]
    struct Screen {
        heads: BTreeMap<String, Value>,
        elements: BTreeMap<String, Map<String, Value>>,
    }
    impl Screen {
        async fn until(&mut self, inbox: &crate::delivery::Inbox, done: impl Fn(&Self) -> bool) {
            while !done(self) {
                let mut news = next(inbox, "stages.changed").await;
                if news["all"] == true {
                    continue;
                }
                if let Some(gone) = news["gone"].as_str() {
                    self.heads.remove(gone);
                    self.elements.remove(gone);
                    continue;
                }
                let name = news["stage"]["address"].as_str().unwrap().to_owned();
                let elements = self.elements.entry(name.clone()).or_default();
                if news["whole"] == true {
                    elements.clear();
                }
                if let Some(set) = news["set"].as_object_mut() {
                    elements.append(set);
                }
                for id in news["remove"].as_array().into_iter().flatten() {
                    elements.remove(id.as_str().unwrap());
                }
                if news["more"] == false {
                    self.heads.insert(name, news["stage"].take());
                }
            }
        }
    }
    struct Setup {
        host: Arc<Host>,
        stages: Arc<Stages>,
        launches: Arc<Launches>,
        screen: Arc<Context>,
        drawn: crate::delivery::Inbox,
        _session: crate::delivery::Inbox,
    }
    impl Setup {
        async fn new(dir: &std::path::Path) -> Self {
            let host = Host::with_registration_limit("/local", usize::MAX);
            let documents = Documents::open(dir, "stages").await.unwrap();
            let launches = Arc::new(Launches::default());
            launches.connect("screen", "/browser", "login", "home");
            let stages = Stages::start(&host, launches.clone(), documents).unwrap();
            let (session, mail) = worker(&host, "/local/test-session");
            stages.session.set(session.clone()).ok().unwrap();
            let (screen, drawn) = worker(&host, "/local/screen");
            allow(&host, &session, &screen.actor, "stages.changed");
            stages
                .view("screen", "home".into(), screen.actor.clone())
                .unwrap();
            Self {
                host,
                stages,
                launches,
                screen,
                drawn,
                _session: mail,
            }
        }
        fn service(&self) -> ActorRef {
            self.host.record("/local/stages").unwrap().actor
        }
        async fn user(&self, kind: &str, payload: Value) -> Result<Value> {
            let mut request = self.host.envelope(
                &self.screen.actor,
                &self.service(),
                kind,
                payload,
                None,
                true,
            );
            request.from.id = "screen".into();
            self.stages.handle(&request).await
        }
    }

    async fn ask(from: &Context, to: &str, kind: &str, payload: Value) -> Result<Value> {
        let reply = from.call(to, kind, payload, None).await?;
        Ok(json!({"type":reply.message.kind,"payload":reply.message.payload}))
    }

    // Two agents, one screen, a private data source and a restart.
    #[test]
    fn a_stage_is_shared_answered_and_survives_a_restart() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let (host, stages) = (&setup.host, &setup.stages);
            let (agent, inbox) = worker(host, "/local/agent");
            let (other, other_mail) = worker(host, "/local/other");
            let mut screen = Screen::default();

            let plan = json!({"title":"Deploy","elements":[
                {"id":"where","type":"choice","label":"Where?","options":["Staging","Production"]},
                {"id":"note","type":"input","label":"Note"},
                {"id":"go","type":"button","label":"Deploy"}]});
            let open = || ask(&agent, "/local/stages", "stage.open", plan.clone());
            assert!(open().await.is_err());
            allow(host, &agent, &setup.service(), "stage.open");
            // Without a prompt or a call there is no screen to show it on.
            assert!(open().await.is_err());
            let _call = setup.launches.call(&agent.actor.id, "screen").unwrap();
            let opened = open().await.unwrap()["payload"].clone();
            let stage = opened["stage"].as_str().unwrap().to_owned();
            screen
                .until(&setup.drawn, |s| s.heads.contains_key(&stage))
                .await;
            assert_eq!(screen.heads[&stage]["agent"], "/local/agent");
            assert_eq!(screen.heads[&stage]["waiting"], true);
            assert_eq!(screen.elements[&stage].len(), 4);

            // Nobody else can touch it, until the agent lets them.
            let retitle = json!({"set":[{"id":"stage","title":"Release"}]});
            let share = |role: &str| json!({"with":"/local/other","as":role});
            assert!(
                ask(&other, &stage, "stage.update", retitle.clone())
                    .await
                    .is_err()
            );
            assert!(ask(&other, &stage, "stage.read", json!({})).await.is_err());
            ask(&agent, &stage, "stage.share", share("reader"))
                .await
                .unwrap();
            let page = ask(&other, &stage, "stage.read", json!({})).await.unwrap();
            assert_eq!(page["payload"]["elements"].as_array().unwrap().len(), 4);
            assert!(
                ask(&other, &stage, "stage.update", retitle.clone())
                    .await
                    .is_err()
            );
            ask(&agent, &stage, "stage.share", share("editor"))
                .await
                .unwrap();
            assert!(
                ask(&other, &stage, "stage.share", share("editor"))
                    .await
                    .is_err()
            );

            // It has not read the title it wants to replace, then it has.
            let clash = ask(&other, &stage, "stage.update", retitle.clone())
                .await
                .unwrap();
            assert_eq!(clash["type"], "stage.conflict");
            assert_eq!(clash["payload"]["conflicts"][0]["by"], "/local/agent");
            let mut informed = retitle;
            informed["base"] = clash["payload"]["base"].clone();
            let done = ask(&other, &stage, "stage.update", informed).await.unwrap();
            assert_eq!(done["type"], "stage.updated");
            screen
                .until(&setup.drawn, |s| {
                    s.elements[&stage]["stage"]["title"] == "Release"
                })
                .await;

            // The user picks and types. Only the button tells the agent, and
            // the other one hears what it asked for.
            let events = json!({"events":[{"id":"where","on":["choose"]}]});
            ask(&other, &stage, "stage.listen", events).await.unwrap();
            // An impossible binding rejects the entire replacement.
            let invalid =
                json!({"events":[{"id":"go","on":["press"]},{"id":"where","on":["press"]}]});
            assert!(ask(&other, &stage, "stage.listen", invalid).await.is_err());
            let act = |revision: Value, id: &str, event: &str, value: Value| {
                setup.user(
                    "stages.act",
                    json!({"stage":stage,"revision":revision,"id":id,"event":event,"value":value}),
                )
            };
            let seen = || screen.heads[&stage]["revision"].clone();
            assert!(
                act(opened["base"].clone(), "go", "press", Value::Null)
                    .await
                    .is_err()
            );
            act(seen(), "where", "choose", json!("Staging"))
                .await
                .unwrap();
            let heard = next(&other_mail, "stage.event").await;
            assert_eq!(
                (&heard["id"], &heard["value"]),
                (&json!("where"), &json!("Staging"))
            );
            act(seen(), "note", "type", json!("Friday")).await.unwrap();
            act(seen(), "go", "press", Value::Null).await.unwrap();
            let heard = next(&inbox, "stage.event").await;
            assert_eq!(heard["event"], "press");
            assert_eq!(heard["values"], json!({"where":"Staging","note":"Friday"}));
            screen
                .until(&setup.drawn, |s| s.heads[&stage]["waiting"] == false)
                .await;
            // An agent that has not heard cannot undo what the user picked.
            let undo =
                json!({"base":opened["base"],"set":[{"id":"where","selected":"Production"}]});
            let clash = ask(&agent, &stage, "stage.update", undo).await.unwrap();
            assert_eq!(clash["payload"]["conflicts"][0]["by"], "user");
            setup
                .user("stages.move", json!({"stage":stage,"x":8,"z":-16}))
                .await
                .unwrap();
            screen
                .until(&setup.drawn, |s| s.heads[&stage]["at"][0] == 8.0)
                .await;

            // A new process finds all of it, and gives it only to the same
            // conversations when they come back.
            stages.expire("home");
            assert!(host.record(&stage).is_err());
            let setup = Setup::new(dir.path()).await;
            let (host, stages) = (&setup.host, &setup.stages);
            let (other, _mail) = worker(host, "/local/other");
            let (stranger, _none) = worker(host, "/local/stranger");
            stages.adopt("home", &stranger.actor).unwrap();
            stages.adopt("home", &other.actor).unwrap();
            assert!(
                ask(&stranger, &stage, "stage.read", json!({}))
                    .await
                    .is_err()
            );
            let state = ask(&other, &stage, "get-state", json!({})).await.unwrap();
            assert_eq!(state["payload"]["state"]["where"]["selected"], "Staging");
            let mut screen = Screen::default();
            screen
                .until(&setup.drawn, |s| s.heads.contains_key(&stage))
                .await;
            assert_eq!(screen.heads[&stage]["gone"], true);
            assert_eq!(screen.heads[&stage]["at"], json!([8.0, -16.0]));
            // A voice agent serves one person after another.
            stages.release(&other.actor);
            assert!(ask(&other, &stage, "get-state", json!({})).await.is_err());

            setup
                .user("stages.close", json!({"stage":stage}))
                .await
                .unwrap();
            screen.until(&setup.drawn, |s| s.heads.is_empty()).await;
            assert!(host.record(&stage).is_err());
            assert!(stages.documents.keys("home").unwrap().is_empty());
        });
    }

    #[test]
    fn cards_come_and_go_and_tables_show_only_what_an_agent_may_read() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let host = &setup.host;
            let (agent, inbox) = worker(host, "/local/agent");
            let (source, requests) = worker(host, "/local/jobs");
            let rows = source.clone();
            smol::spawn(async move {
                while let Ok(request) = requests.recv().await {
                    let offset = request.message.payload["offset"].as_u64().unwrap();
                    let _ = rows.reply(
                        &request,
                        "table.rows",
                        json!({"rows":[{"id":format!("job-{offset}"),"cells":["Index\nall", 7]}],"total":9}),
                    );
                }
            })
            .detach();
            allow(host, &agent, &setup.service(), "stage.open");
            let _call = setup.launches.call(&agent.actor.id, "screen").unwrap();
            let card = |label: &str| {
                json!({"title":"Jobs","place":"shell","elements":[
                    {"id":"q","type":"choice","label":label,"options":["Yes","No"]},
                    {"id":"jobs","type":"table","label":"Jobs","columns":["Name","Age"],
                        "source":{"actor":"/local/jobs"}}]})
            };
            let open = |payload: Value| ask(&agent, "/local/stages", "stage.open", payload);
            let first = open(card("Ship?")).await.unwrap()["payload"]["stage"].clone();
            let first = first.as_str().unwrap();
            let mut screen = Screen::default();
            screen
                .until(&setup.drawn, |s| s.heads.contains_key(first))
                .await;

            let read = || {
                setup.user(
                    "stages.rows",
                    json!({"stage":first,"element":"jobs","offset":0}),
                )
            };
            assert!(read().await.unwrap_err().contains("may not read"));
            allow(host, &agent, &source.actor, "table.read");
            let update = json!({"set":[{"id":"q","label":"Ship it?"}]});
            ask(&agent, first, "stage.update", update.clone())
                .await
                .unwrap();
            let page = read().await.unwrap();
            assert_eq!(
                page["rows"],
                json!([{"id":"job-0","cells":["Index all","7"]}])
            );

            // Picking an answer to another wording is refused. The right one
            // puts the card away, and the agent can bring it back.
            let pick = |revision: Value| {
                setup.user(
                    "stages.act",
                    json!({"stage":first,"revision":revision,"id":"q","event":"choose","value":"Yes"}),
                )
            };
            let old = screen.heads[first]["revision"].clone();
            assert!(pick(old).await.unwrap_err().contains("just changed"));
            screen
                .until(&setup.drawn, |s| {
                    s.elements[first]["q"]["label"] == "Ship it?"
                })
                .await;
            pick(screen.heads[first]["revision"].clone()).await.unwrap();
            assert_eq!(next(&inbox, "stage.event").await["value"], "Yes");
            screen
                .until(&setup.drawn, |s| s.heads[first]["hidden"] == true)
                .await;
            let progress = json!({"set":[{"id":"p","type":"progress","label":"Shipping"}]});
            ask(&agent, first, "stage.update", progress).await.unwrap();
            screen
                .until(&setup.drawn, |s| s.heads[first]["hidden"] == false)
                .await;
            assert_eq!(screen.heads[first]["waiting"], false);
            pick(screen.heads[first]["revision"].clone()).await.unwrap();

            // The next question takes the place of the answered one.
            open(card("Again?")).await.unwrap();
            screen
                .until(&setup.drawn, |s| {
                    !s.heads.contains_key(first) && s.heads.len() == 1
                })
                .await;

            // Any number of them, of any size.
            for i in 0..100 {
                let text = json!({"id":"t","type":"text","label":"x".repeat(30_000)});
                let elements = if i == 99 { json!([text]) } else { json!([]) };
                open(json!({"title":format!("Stage {i}"),"elements":elements}))
                    .await
                    .unwrap();
            }
            screen.until(&setup.drawn, |s| s.heads.len() == 101).await;
            let large = screen.elements.iter().find(|(_, e)| e.contains_key("t"));
            let large = &large.unwrap().0.clone();
            let more: Vec<_> = (0..2)
                .map(|i| json!({"id":format!("t{i}"),"type":"text","label":"y".repeat(20_000)}))
                .collect();
            ask(&agent, large, "stage.update", json!({"set":more}))
                .await
                .unwrap();
            screen
                .until(&setup.drawn, |s| s.elements[large].len() == 4)
                .await;
            let whole = ask(&agent, large, "get-state", json!({})).await;
            assert!(whole.unwrap_err().contains("stage.read"));
            let page = ask(&agent, large, "stage.read", json!({})).await.unwrap();
            assert!(page["payload"]["next"].is_string());
        });
    }

    /// An agent that may open Stages, and one that it opened.
    async fn opened(setup: &Setup, payload: Value) -> (Arc<Context>, String) {
        let (agent, _mail) = worker(&setup.host, "/local/agent");
        allow(&setup.host, &agent, &setup.service(), "stage.open");
        let _call = setup.launches.call(&agent.actor.id, "screen").unwrap();
        let reply = ask(&agent, "/local/stages", "stage.open", payload).await;
        let stage = reply.unwrap()["payload"]["stage"].as_str().unwrap().into();
        (agent, stage)
    }

    #[test]
    fn a_screen_gets_every_listener_and_keeps_following_other_stages() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let id = |i| format!("item-{i}-{}", "x".repeat(220));
            let items: Vec<_> = (0..135)
                .map(|i| json!({"id":id(i),"type":"item","label":"A box with some text"}))
                .collect();
            let events: Vec<_> = (0..135)
                .map(|i| json!({"id":id(i),"on":["open"]}))
                .collect();
            let (agent, stage) = opened(&setup, json!({"title":"Jobs","elements":items})).await;
            ask(&agent, &stage, "stage.listen", json!({"events":events}))
                .await
                .unwrap();

            // Both the elements and their listeners fit alone. A new screen
            // needs both, and must still get the following Stage.
            let (other, inbox) = worker(&setup.host, "/local/other");
            let session = setup.stages.session.get().unwrap();
            allow(&setup.host, session, &other.actor, "stages.changed");
            setup
                .stages
                .view("screen", "home".into(), other.actor.clone())
                .unwrap();
            let mut heard = Vec::new();
            let mut elements = 0;
            loop {
                let part = next(&inbox, "stages.changed").await;
                if part["all"] == true {
                    break;
                }
                assert_eq!(part["stage"]["address"], stage);
                assert!(part.to_string().len() <= ROOM);
                heard.extend_from_slice(part["stage"]["heard"].as_array().unwrap());
                elements += part["set"].as_object().map_or(0, Map::len);
            }
            assert_eq!(heard, events);
            assert_eq!(elements, 136);
            let _call = setup.launches.call(&agent.actor.id, "screen").unwrap();
            let opened = ask(
                &agent,
                "/local/stages",
                "stage.open",
                json!({"title":"Next","elements":[]}),
            )
            .await
            .unwrap();
            assert_eq!(
                next(&inbox, "stages.changed").await["stage"]["address"],
                opened["payload"]["stage"]
            );
        });
    }

    #[test]
    fn a_live_table_holds_one_grant_for_each_source() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let host = &setup.host;
            let source = |path: &str| {
                let (source, requests) = worker(host, path);
                let rows = source.clone();
                smol::spawn(async move {
                    while let Ok(request) = requests.recv().await {
                        let page = json!({"rows":[{"id":rows.actor.id,"cells":["x"]}],"total":1});
                        let _ = rows.reply(&request, "table.rows", page);
                    }
                })
                .detach();
                source
            };
            let jobs = source("/local/jobs");
            let logs = source("/local/logs");
            let table = |id: &str, from: &str| json!({"id":id,"type":"table","label":id,"columns":["Name"],"source":{"actor":from}});
            let (agent, stage) = opened(
                &setup,
                json!({"title":"Jobs","elements":[
                    {"id":"p","type":"progress","label":"P","value":0},table("a", "/local/jobs")]}),
            )
            .await;
            let own = host.record(&stage).unwrap().actor;
            let held = |to: &ActorRef| {
                let resource = host.authorization.resource(to).id;
                let policy = host.authorization.policy.lock().unwrap();
                policy.roles_for(&own.id, &resource).len()
            };
            let all = || host.authorization.policy.lock().unwrap().bindings.len();
            let update = |payload: Value| ask(&agent, &stage, "stage.update", payload);
            let read = |element: &str| {
                setup.user(
                    "stages.rows",
                    json!({"stage":stage,"element":element,"offset":0}),
                )
            };

            // The agent may not read it yet, so neither may the Stage.
            assert_eq!(held(&jobs.actor), 0);
            allow(host, &agent, &jobs.actor, "table.read");
            allow(host, &agent, &logs.actor, "table.read");
            update(json!({"set":[{"id":"p","value":0.1}]}))
                .await
                .unwrap();
            assert_eq!(held(&jobs.actor), 1);
            let before = all();
            for i in 0..50 {
                let set = json!({"set":[{"id":"p","value":f64::from(i) / 50.0}]});
                update(set).await.unwrap();
            }
            read("a").await.unwrap();
            // Another table of the same source needs nothing more.
            update(json!({"set":[table("b", "/local/jobs")]}))
                .await
                .unwrap();
            assert_eq!((held(&jobs.actor), all()), (1, before));
            // Neither does an update that is refused.
            let wrong = json!({"set":[table("c", "/local/logs"),{"id":"p","value":7}]});
            assert!(update(wrong).await.is_err());
            let clash = json!({"if":[{"id":"a","exists":false}],"set":[table("c", "/local/logs")]});
            assert_eq!(update(clash).await.unwrap()["type"], "stage.conflict");
            assert_eq!((held(&logs.actor), all()), (0, before));

            // It goes with the last table that uses the source.
            update(json!({"set":[{"id":"a","source":{"actor":"/local/logs"}}]}))
                .await
                .unwrap();
            assert_eq!((held(&jobs.actor), held(&logs.actor)), (1, 1));
            assert_eq!(read("a").await.unwrap()["rows"][0]["id"], logs.actor.id);
            // Switching a table to a source we already follow, or changing
            // what it asks for, must cause a new read even on a quiet source.
            let fresh = || {
                let changes = setup
                    .stages
                    .differences("home", "screen", &mut BTreeMap::new());
                changes[0]["stage"]["fresh"]["b"].clone()
            };
            let mut last = fresh();
            assert_eq!(read("b").await.unwrap()["rows"][0]["id"], jobs.actor.id);
            for change in [
                json!({"id":"b","source":{"actor":"/local/logs"}}),
                json!({"id":"b","source":{"actor":"/local/logs","query":{"level":"warn"}}}),
                json!({"id":"b","columns":["Message"]}),
            ] {
                update(json!({"set":[change]})).await.unwrap();
                let next = fresh();
                assert_ne!(last, next, "{change}");
                last = next;
                assert_eq!(read("b").await.unwrap()["rows"][0]["id"], logs.actor.id);
            }
            assert_eq!((held(&jobs.actor), held(&logs.actor)), (0, 1));
            update(json!({"remove":["b"]})).await.unwrap();
            assert_eq!((held(&jobs.actor), held(&logs.actor)), (0, 1));
            assert_eq!(all(), before);

            // A source that comes back is another actor. The agent needs
            // access to it again, and then the Stage reads that one.
            for _ in 0..3 {
                let old = host.record("/local/logs").unwrap().actor;
                host.remove(&old).unwrap();
                assert!(read("a").await.is_err());
                let logs = source("/local/logs");
                assert!(read("a").await.is_err());
                allow(host, &agent, &logs.actor, "table.read");
                assert_eq!(read("a").await.unwrap()["rows"][0]["id"], logs.actor.id);
                assert_eq!((held(&old), held(&logs.actor)), (0, 1));
            }
            setup
                .user("stages.close", json!({"stage":stage}))
                .await
                .unwrap();
            let policy = host.authorization.policy.lock().unwrap();
            assert!(!policy.bindings.values().any(|b| b.subject == own.id));
        });
    }

    #[test]
    fn a_question_at_any_depth_waits_for_an_answer() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let question = |id: &str| json!({"id":id,"type":"choice","label":"Delete it?","options":["Yes","No"]});
            let group = |id: &str, inside: Value| json!({"id":id,"type":"group","label":"Form","children":[inside]});
            let (agent, stage) = opened(
                &setup,
                json!({"title":"T","elements":[group("outer", group("inner", question("q")))]}),
            )
            .await;
            let mut screen = Screen::default();
            let mut waits = async |update: Value| {
                if !update.is_null() {
                    let done = ask(&agent, &stage, "stage.update", update).await.unwrap();
                    assert_eq!(done["type"], "stage.updated", "{done}");
                }
                let now = setup
                    .stages
                    .with("home", stage.rsplit('/').next().unwrap(), |s| {
                        Ok(s.doc.tree.revision)
                    });
                let now = now.unwrap();
                screen
                    .until(&setup.drawn, |s| {
                        s.heads
                            .get(&stage)
                            .is_some_and(|head| head["revision"] == now)
                    })
                    .await;
                screen.heads[&stage]["waiting"].clone()
            };
            assert_eq!(waits(Value::Null).await, true);
            // Writing the answer down settles it, wherever it stands.
            let answer = json!({"set":[{"id":"q","selected":"Yes"}]});
            assert_eq!(waits(answer.clone()).await, false);
            let text = json!({"set":[{"id":"t","type":"text","label":"Thanks"}]});
            assert_eq!(waits(text).await, false);
            // A new one waits, however it arrives.
            assert_eq!(
                waits(json!({"set":[group("more", question("q2"))]})).await,
                true
            );
            assert_eq!(
                waits(json!({"set":[{"id":"q2","selected":"No"}]})).await,
                false
            );
            let nested = json!({"set":[{"id":"more","children":[group("deep", question("q3"))]}]});
            assert_eq!(waits(nested).await, true);
            assert_eq!(
                waits(json!({"set":[{"id":"q3","selected":"No"}]})).await,
                false
            );
            let mut same = question("q3");
            same["label"] = json!("Really delete it?");
            let replace = json!({"replace":[group("deep", same.clone())]});
            assert_eq!(waits(replace).await, true);
            // An answer inside of a group is one too.
            same["selected"] = json!("Yes");
            let inside = json!({"set":[{"id":"deep","children":[same]}]});
            assert_eq!(waits(inside).await, false);
            assert_eq!(
                waits(json!({"set":[{"id":"q3","selected":null}]})).await,
                true
            );
            assert_eq!(
                waits(json!({"set":[{"id":"q3","selected":"No"}]})).await,
                false
            );
            // Making room between neighbours is neither.
            for i in 0..30 {
                let next = json!({"set":[{"id":format!("n{i}"),"type":"text","label":"x","after":"outer"}]});
                assert_eq!(waits(next).await, false, "{i}");
            }
        });
    }

    #[test]
    fn a_refused_press_says_why_until_something_else_is_done() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let (agent, stage) = opened(
                &setup,
                json!({"title":"Deploy","elements":[
                    {"id":"env","type":"group","label":"Staging","children":[
                        {"id":"p","type":"progress","label":"Build","value":0.1},
                        {"id":"go","type":"button","label":"Deploy"}]}]}),
            )
            .await;
            let mut screen = Screen::default();
            screen
                .until(&setup.drawn, |s| s.heads.contains_key(&stage))
                .await;
            let seen = screen.heads[&stage]["revision"].clone();
            assert!(screen.heads[&stage]["refusal"].is_null());
            let press = |revision: &Value| {
                setup.user(
                    "stages.act",
                    json!({"stage":stage,"revision":revision,"id":"go","event":"press"}),
                )
            };
            let update = |set: Value| ask(&agent, &stage, "stage.update", json!({"set":[set]}));
            update(json!({"id":"env","label":"Production"}))
                .await
                .unwrap();
            let why = press(&seen).await.unwrap_err();
            assert!(why.contains("\"Production\" just changed"), "{why}");
            screen
                .until(&setup.drawn, |s| !s.heads[&stage]["refusal"].is_null())
                .await;
            let head = &screen.heads[&stage];
            assert_eq!(head["waiting"], true);
            let refusal = json!({"id":"go","event":"press","observedRevision":seen,
                "revision":head["revision"],"changed":"env","text":why});
            assert_eq!(head["refusal"], refusal);
            // It is still there after the next report.
            update(json!({"id":"p","value":0.2})).await.unwrap();
            screen
                .until(&setup.drawn, |s| {
                    s.elements[&stage]["p"]["value"] == json!(0.2)
                })
                .await;
            assert_eq!(screen.heads[&stage]["refusal"], refusal);
            // Another report does not get in the way of the next press.
            let seen = screen.heads[&stage]["revision"].clone();
            update(json!({"id":"p","value":0.3})).await.unwrap();
            press(&seen).await.unwrap();
            screen
                .until(&setup.drawn, |s| s.heads[&stage]["waiting"] == false)
                .await;
            assert!(screen.heads[&stage]["refusal"].is_null());
        });
    }

    #[test]
    fn a_stage_saved_with_a_wrong_link_still_opens() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let (_agent, stage) = opened(
                &setup,
                json!({"title":"Map","elements":[
                    {"id":"map","type":"graph","label":"Map","graph":"flowchart LR\n a --> b\n subgraph z\n c\n end"},
                    {"id":"q","type":"choice","label":"Ship it?","options":["Yes","No"]}]}),
            )
            .await;
            let id = stage.rsplit('/').next().unwrap();
            setup.stages.expire("home");
            // What earlier versions accepted and saved.
            let key = format!("home.{id}");
            let documents = &setup.stages.documents;
            let saved = documents.load(&key).unwrap();
            let mut doc = saved["data"].clone();
            let elements = &mut doc["tree"]["elements"];
            elements["map/a"]["fields"]["to"] = json!([
                {"id":"map/b","arrow":"back","label":"rows"},
                {"id":"map/b","label":null,"dotted":true,"target":"x"},
                {"id":"map/b","label":7},{"id":"map/z"},{"id":5},"map/gone"]);
            elements["map/b"]["fields"]["status"] = json!({"a":1});
            elements["map"]["fields"]["layout"] = json!({"rows":[["a"],[]]});
            elements["q"]["fields"]["disabled"] = json!("no");
            documents
                .save_bounded(&key, saved["version"].as_u64().unwrap(), &doc, usize::MAX)
                .unwrap();

            let setup = Setup::new(dir.path()).await;
            let (agent, _mail) = worker(&setup.host, "/local/agent");
            setup.stages.adopt("home", &agent.actor).unwrap();
            let mut screen = Screen::default();
            screen
                .until(&setup.drawn, |s| s.heads.contains_key(&stage))
                .await;
            // Each link keeps what can be drawn. The rest is left out.
            let drawn = &screen.elements[&stage];
            assert_eq!(
                drawn["map/a"]["to"],
                json!([{"id":"map/b","label":"rows"},{"id":"map/b","dotted":true},
                    {"id":"map/b","label":"7"},"map/gone"])
            );
            assert_eq!(drawn["map/b"]["label"], "b");
            assert!(drawn["map/b"]["status"].is_null() && drawn["map"]["layout"].is_null());
            // It works like any other from here on.
            let act = json!({"stage":stage,"revision":screen.heads[&stage]["revision"],
                "id":"q","event":"choose","value":"Yes"});
            setup.user("stages.act", act).await.unwrap();
            let next = json!({"set":[{"id":"map/a","status":"slow"}]});
            ask(&agent, &stage, "stage.update", next).await.unwrap();
        });
    }

    #[test]
    fn a_refused_message_names_the_field() {
        smol::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let setup = Setup::new(dir.path()).await;
            let graph =
                json!({"id":"map","type":"graph","label":"Map","graph":"flowchart LR\n a --> b"});
            let (agent, stage) = opened(&setup, json!({"title":"Map","elements":[graph]})).await;
            let back = json!([{"id":"map/b","arrow":"back"}]);
            let node = json!({"id":"map/a","type":"item","label":"a","to":back});
            let group =
                json!({"id":"map/g","type":"group","label":"G","in":"map","children":[node]});
            for payload in [
                json!({"set":[{"id":"map/a","to":back}]}),
                json!({"replace":[node]}),
                json!({"set":[group]}),
            ] {
                let why = ask(&agent, &stage, "stage.update", payload)
                    .await
                    .unwrap_err();
                assert!(why.contains("map/a: to/0/arrow"), "{why}");
                assert!(why.contains("to/0/arrow: Use forward, both, none"), "{why}");
            }
            let open = json!({"title":"Map","elements":[{"id":"x","type":"item","label":"x","shape":"star"}]});
            let _call = setup.launches.call(&agent.actor.id, "screen").unwrap();
            let why = ask(&agent, "/local/stages", "stage.open", open)
                .await
                .unwrap_err();
            assert!(why.contains("x: shape"), "{why}");
            // Null clears a field, as the description says.
            for value in [json!("slow"), Value::Null] {
                let set = json!({"set":[{"id":"map/a","status":value,"detail":value}]});
                ask(&agent, &stage, "stage.update", set).await.unwrap();
            }
        });
    }
}
