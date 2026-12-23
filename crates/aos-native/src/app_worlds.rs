//! Small pieces of interface an agent shows with one message.
//! A World belongs to the workspace whose prompt created it. The host keeps its
//! elements and the answer. Every signed-in screen of that workspace draws it.
use crate::{
    app::actor_role,
    app_chat::Chat,
    app_launch::Launches,
    app_state::Documents,
    authorization::access,
    js_host::InitialGrant,
    runtime::{Context, Host, Result},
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

const PATH: &str = "worlds";
const OPEN: usize = 6;
const KEPT: usize = 16;
const TOTAL: usize = 64;
const ELEMENTS: usize = 10;
const PAGE: u64 = 8;
pub const ACTIONS: [&str; 4] = [
    "worlds.open",
    "worlds.submit",
    "worlds.dismiss",
    "worlds.rows",
];
pub const ROLE: (&str, &str, &str, &str) = (
    "world-presenter",
    "Show questions, forms, progress and tables on the screen that sends the prompt.",
    PATH,
    "world.show",
);

fn element_schema() -> Value {
    let kind = |name: &str, properties: Value, required: &[&str]| {
        let mut all = json!({
            "type":{"const":name},
            "id":{"type":"string","pattern":"^[A-Za-z0-9._-]{1,40}$"},
            "label":{"type":"string","minLength":1,"maxLength":if name == "text" { 500 } else { 120 }}
        });
        all.as_object_mut()
            .unwrap()
            .extend(properties.as_object().unwrap().clone());
        schema::object(all, &[&["type", "id", "label"], required].concat())
    };
    json!({"anyOf":[
        kind("text", json!({}), &[]),
        kind("choice", json!({
            "options":{"type":"array","minItems":2,"maxItems":8,"uniqueItems":true,
                "items":{"type":"string","minLength":1,"maxLength":60}},
            "multiple":{"type":"boolean"}
        }), &["options"]),
        kind("input", json!({"kind":{"enum":["text","number","date"]}}), &[]),
        kind("progress", json!({
            "value":{"type":"number","minimum":0,"maximum":1},
            "status":{"type":"string","maxLength":40}
        }), &[]),
        kind("table", json!({
            "columns":{"type":"array","minItems":1,"maxItems":5,"uniqueItems":true,
                "items":{"type":"string","minLength":1,"maxLength":40}},
            "source":schema::object(json!({
                "actor":{"type":"string","minLength":1,"maxLength":512},"query":{"type":"object"}
            }), &["actor"]),
            "select":{"type":"boolean"}
        }), &["columns","source"]),
    ]})
}

// Labels are drawn and read by assistants. Keep each on one line, without
// characters that hide or reorder text.
fn line(text: &str) -> String {
    let plain: String = text
        .chars()
        .map(|c| match c {
            '\u{61c}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{feff}' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn clean(value: &mut Value) -> Result<()> {
    match value {
        Value::String(text) => {
            *text = line(text);
            if text.is_empty() {
                return Err("Labels need visible text".into());
            }
        }
        Value::Array(items) => {
            for item in items {
                clean(item)?;
            }
        }
        _ => (),
    }
    Ok(())
}
fn elements(input: &Value) -> Result<Vec<Value>> {
    let mut list = input.as_array().cloned().unwrap_or_default();
    let mut ids = BTreeSet::new();
    for element in &mut list {
        if !ids.insert(element["id"].as_str().unwrap_or_default().to_owned()) {
            return Err("Two elements share an ID".into());
        }
        for field in ["label", "options", "columns", "status"] {
            if let Some(value) = element.get_mut(field) {
                clean(value)?;
            }
        }
        if let Some(options) = element["options"].as_array()
            && options
                .iter()
                .filter_map(Value::as_str)
                .collect::<BTreeSet<_>>()
                .len()
                != options.len()
        {
            return Err("Two options look the same".into());
        }
    }
    Ok(list)
}

#[derive(Clone, Serialize, Deserialize)]
struct Doc {
    title: String,
    agent: String,
    elements: Vec<Value>,
    /// `open`, `answered` or `dismissed`. Only an open World is on screen.
    status: String,
    values: Value,
    /// The agent wrote down what it heard. Nobody submitted this.
    reported: bool,
    created: u64,
}
impl Doc {
    fn asks(&self) -> bool {
        self.elements.iter().any(asks)
    }
    /// Keep only what this World asked for, in the form it asked for.
    fn accept(&self, given: &Value) -> Result<Value> {
        let given = given.as_object().ok_or("Expected values")?;
        let mut values = Map::new();
        for element in self.elements.iter().filter(|e| asks(e)) {
            let id = element["id"].as_str().unwrap_or_default();
            let label = element["label"].as_str().unwrap_or_default();
            let value = given.get(id).filter(|v| !v.is_null());
            let accepted = match element["type"].as_str() {
                Some("choice") => {
                    let options = element["options"].as_array().ok_or("Missing options")?;
                    match value {
                        Some(Value::Array(picked)) if element["multiple"] == true => {
                            if picked.iter().any(|p| !options.contains(p)) {
                                return Err(format!("Unknown option for {label}"));
                            }
                            // Keep the order of the options, once each.
                            Some(json!(
                                options
                                    .iter()
                                    .filter(|o| picked.contains(o))
                                    .collect::<Vec<_>>()
                            ))
                        }
                        Some(picked) if options.contains(picked) => Some(picked.clone()),
                        Some(_) => return Err(format!("Unknown option for {label}")),
                        None if element["multiple"] == true => Some(json!([])),
                        None => return Err(format!("Choose an option for {label}")),
                    }
                }
                Some("input") => match value {
                    None => None,
                    Some(value) => {
                        let text = value
                            .as_str()
                            .map(str::trim)
                            .filter(|s| s.len() <= 4000)
                            .ok_or_else(|| format!("Shorten {label}"))?;
                        match element["kind"].as_str() {
                            _ if text.is_empty() => None,
                            Some("number") => {
                                let n = text
                                    .parse::<f64>()
                                    .ok()
                                    .filter(|n| n.is_finite())
                                    .ok_or_else(|| format!("Enter a number for {label}"))?;
                                // Write 12, not 12.0, while that is exact.
                                Some(if n.fract() == 0.0 && n.abs() < 1e15 {
                                    json!(n as i64)
                                } else {
                                    json!(n)
                                })
                            }
                            Some("date") if !date(text) => {
                                return Err(format!("Enter {label} as YYYY-MM-DD"));
                            }
                            _ => Some(json!(text)),
                        }
                    }
                },
                _ => value
                    .and_then(Value::as_str)
                    .filter(|row| row.len() <= 512)
                    .map(|row| json!(row)),
            };
            if let Some(value) = accepted {
                values.insert(id.into(), value);
            }
        }
        if values.is_empty() {
            return Err("Nothing to submit yet".into());
        }
        Ok(Value::Object(values))
    }
    /// What the user answered, for an agent that takes prompts.
    fn sentence(&self, address: &str) -> String {
        let mut text = format!("Answer to \"{}\" ({address})", self.title);
        for element in self.elements.iter().filter(|e| asks(e)) {
            let value = &self.values[element["id"].as_str().unwrap_or_default()];
            let value = match value {
                Value::Null => continue,
                Value::String(text) => text.clone(),
                Value::Array(items) if items.is_empty() => "none".into(),
                Value::Array(items) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", "),
                other => other.to_string(),
            };
            text.push_str(&format!(
                "\n{}: {value}",
                element["label"].as_str().unwrap_or_default()
            ));
        }
        text
    }
}
fn asks(element: &Value) -> bool {
    match element["type"].as_str() {
        Some("choice" | "input") => true,
        Some("table") => element["select"] == true,
        _ => false,
    }
}
fn date(text: &str) -> bool {
    let parts: Vec<_> = text.split('-').collect();
    let [year, month, day] = parts[..] else {
        return false;
    };
    let number = |s: &str, n: usize| {
        (s.len() == n && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<u32>().ok())
            .flatten()
    };
    let (Some(year), Some(month), Some(day)) = (number(year, 4), number(month, 2), number(day, 2))
    else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 => 28 + u32::from(leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return false,
    };
    (1..=days).contains(&day)
}

struct World {
    actor: Arc<Context>,
    agent: ActorRef,
    gone: bool,
    /// An element number, and the one browser that issued it.
    near: Option<(String, u64)>,
    doc: Doc,
    /// Counts what a screen has to draw again, including new table data.
    change: u64,
    /// Counts changes to the question. An answer to an older one is refused.
    version: u64,
    fresh: BTreeMap<String, u64>,
    _watch: Option<smol::Task<()>>,
}
#[derive(Default)]
struct Space {
    version: u64,
    worlds: BTreeMap<String, World>,
}
struct Viewer {
    workspace: String,
    wake: Sender<()>,
    _pump: smol::Task<()>,
}

pub struct Worlds {
    host: Arc<Host>,
    launches: Arc<Launches>,
    documents: Documents,
    pub session: OnceLock<Arc<Context>>,
    pub chat: OnceLock<Arc<Chat>>,
    spaces: Mutex<BTreeMap<String, Space>>,
    viewers: Mutex<BTreeMap<String, Viewer>>,
    sources: Mutex<BTreeMap<String, Vec<InitialGrant>>>,
}

fn world_description() -> Value {
    let mut messages = BTreeMap::new();
    for (kind, shape, note) in [
        (
            "world.update",
            schema::object(
                json!({
                    "title":{"type":"string","minLength":1,"maxLength":60},
                    "elements":{"type":"array","maxItems":ELEMENTS,"items":element_schema()},
                    "remove":{"type":"array","maxItems":ELEMENTS,"items":{"type":"string","maxLength":40}}
                }),
                &[],
            ),
            "Add or replace elements by ID, or remove them. Refused once it is answered.",
        ),
        (
            "world.record",
            schema::object(json!({"values":{"type":"object"}}), &["values"]),
            "Save an answer the user gave you in words. It is marked as reported by you.",
        ),
        (
            "world.close",
            schema::object(json!({}), &[]),
            "Remove this World and its answer.",
        ),
    ] {
        messages.insert(kind.into(), schema::definition(&["incoming"], shape, note));
    }
    messages.insert(
        "state-changed".into(),
        schema::definition(
            &["incoming", "outgoing"],
            schema::state_delta_schema(),
            "New data at the source of a table",
        ),
    );
    for kind in ["world.result", "world.answered"] {
        messages.insert(
            kind.into(),
            schema::definition(
                &["outgoing"],
                json!({"type":"object"}),
                "The answer, or the result of a change",
            ),
        );
    }
    schema::description(
        "world",
        "A question, form, progress or table on the user's screen. get-state returns its answer.",
        messages,
    )
}

/// The browser side of every signed-in screen uses these on its own session.
pub fn describe(description: &mut Value) {
    for (action, properties, required) in [
        (
            "worlds.open",
            json!({"callbackId":{"type":"string","minLength":1,"maxLength":256}}),
            &["callbackId"][..],
        ),
        (
            "worlds.submit",
            json!({"world":{"type":"string","maxLength":512},"version":{"type":"integer","minimum":1},
                "values":{"type":"object"}}),
            &["world", "version", "values"][..],
        ),
        (
            "worlds.dismiss",
            json!({"world":{"type":"string","maxLength":512}}),
            &["world"][..],
        ),
        (
            "worlds.rows",
            json!({"world":{"type":"string","maxLength":512},"element":{"type":"string","maxLength":40},
                "offset":{"type":"integer","minimum":0,"maximum":1000000}}),
            &["world", "element", "offset"][..],
        ),
    ] {
        description["messages"][action] = schema::definition(
            &["incoming"],
            schema::object(properties, required),
            "Show or answer the Worlds of this workspace",
        );
    }
    for kind in ["worlds.changed", "worlds.result"] {
        description["messages"][kind] = schema::definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Worlds to draw on this screen",
        );
    }
}

pub fn target(host: &Host) -> Result<access::Target> {
    access::Target::new(
        host,
        PATH,
        vec![access::Action {
            action: "world.show",
            title: "Show Worlds",
            effect: "Put questions, forms, progress and tables on the screens of this workspace, marked with the agent's name, and read your answers to them. An answer is never an approval. A table shows only data the agent may read itself.",
        }],
    )
}

fn now() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_millis() as u64
}

impl Worlds {
    pub fn start(
        host: &Arc<Host>,
        launches: Arc<Launches>,
        documents: Documents,
    ) -> Result<Arc<Self>> {
        let mut messages = BTreeMap::new();
        messages.insert(
            "world.show".into(),
            schema::definition(
                &["incoming"],
                schema::object(
                    json!({
                        "title":{"type":"string","minLength":1,"maxLength":60},
                        "elements":{"type":"array","minItems":1,"maxItems":ELEMENTS,"items":element_schema()},
                        "near":{"type":"integer","minimum":1}
                    }),
                    &["title", "elements"],
                ),
                "Show a small question, form, progress or table to the user. The reply has its address. A single choice submits when picked. Anything else gets one submit button. Pass near, an element number from shell.read, to show it beside that element.",
            ),
        );
        messages.insert(
            "world.shown".into(),
            schema::definition(
                &["outgoing"],
                schema::object(json!({"world":{"type":"string"}}), &["world"]),
                "The address of the new World",
            ),
        );
        let (service, inbox) = host.register(
            &host.address(PATH),
            false,
            schema::description(
                "world-service",
                "Show the user a question, form, progress or table",
                messages,
            ),
            json!({}),
        )?;
        let worlds = Arc::new(Self {
            host: host.clone(),
            launches,
            documents,
            session: OnceLock::new(),
            chat: OnceLock::new(),
            spaces: Mutex::default(),
            viewers: Mutex::default(),
            sources: Mutex::default(),
        });
        let owner = worlds.clone();
        smol::spawn(async move {
            while let Ok(request) = inbox.recv().await {
                let result = match service
                    .validate(&request)
                    .and_then(|_| service.common(&request))
                {
                    Ok(true) => continue,
                    Ok(false) => owner.show(&request),
                    Err(error) => Err(error),
                };
                match result {
                    Ok(address) => {
                        let _ = service.reply(&request, "world.shown", json!({"world":address}));
                    }
                    Err(error) => service.error(&request, "world", error),
                }
            }
        })
        .detach();
        Ok(worlds)
    }

    fn show(self: &Arc<Self>, request: &Envelope) -> Result<String> {
        let (controller, workspace) = self.launches.screen(request)?;
        self.load(&workspace)?;
        let payload = &request.message.payload;
        let doc = Doc {
            title: line(payload["title"].as_str().unwrap_or_default()),
            agent: request.from.address.clone(),
            elements: elements(&payload["elements"])?,
            status: "open".into(),
            values: json!({}),
            reported: false,
            created: now(),
        };
        if doc.title.is_empty() {
            return Err("Labels need visible text".into());
        }
        let mut spaces = self.spaces.lock().unwrap();
        let total: usize = spaces.values().map(|s| s.worlds.len()).sum();
        let space = spaces.get_mut(&workspace).ok_or("Unknown workspace")?;
        let open = space
            .worlds
            .values()
            .filter(|w| w.doc.status == "open")
            .count();
        if open >= OPEN || total >= TOTAL {
            return Err("Too many Worlds are open. Close one first.".into());
        }
        // Old answers make room for new questions.
        while space.worlds.len() >= KEPT {
            let Some(id) = space
                .worlds
                .iter()
                .filter(|(_, w)| w.doc.status != "open")
                .min_by_key(|(_, w)| w.doc.created)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.retire(space, &id);
        }
        let id = crate::app_server::secret()?[..16].to_owned();
        let near = payload["near"].as_u64().map(|n| (controller, n));
        let world = self.register(&workspace, &id, doc, near)?;
        let address = world.actor.actor.address.clone();
        space.worlds.insert(id.clone(), world);
        if let Err(error) = self
            .adopt_one(&workspace, &id, space, &request.from)
            .and_then(|_| self.save(&workspace, space))
        {
            self.retire(space, &id);
            return Err(error);
        }
        drop(spaces);
        self.follow_sources(&workspace, &id);
        self.wake(&workspace);
        Ok(address)
    }

    fn register(
        self: &Arc<Self>,
        workspace: &str,
        id: &str,
        doc: Doc,
        near: Option<(String, u64)>,
    ) -> Result<World> {
        let state = self.state(&doc);
        let (actor, inbox) = self.host.register_with_authority(
            &self.host.address(&format!("{PATH}/{id}")),
            false,
            world_description(),
            state,
            false,
        )?;
        let (worlds, own) = (Arc::downgrade(self), actor.clone());
        let (workspace, id) = (workspace.to_owned(), id.to_owned());
        smol::spawn(async move {
            while let Ok(request) = inbox.recv().await {
                let checked = own.validate(&request).and_then(|_| own.common(&request));
                let Some(worlds) = worlds.upgrade() else {
                    break;
                };
                match checked {
                    Ok(true) => continue,
                    Err(error) => {
                        own.error(&request, "invalid-message", error);
                        continue;
                    }
                    Ok(false) => (),
                }
                if request.message.kind == "state-changed" {
                    worlds.source_changed(&workspace, &id, &request.from.address);
                    continue;
                }
                if request.message.kind == "world.close" {
                    // Answer first. The World cannot reply once it is gone.
                    let _ = own.reply(&request, "world.result", json!({"status":"closed"}));
                    worlds.close(&workspace, &id);
                    break;
                }
                match worlds.change(&workspace, &id, &request) {
                    Ok(status) => {
                        let _ = own.reply(&request, "world.result", json!({"status":status}));
                    }
                    Err(error) => own.error(&request, "world", error),
                }
            }
        })
        .detach();
        Ok(World {
            actor,
            agent: ActorRef {
                id: String::new(),
                address: doc.agent.clone(),
            },
            gone: true,
            near,
            doc,
            change: 1,
            version: 1,
            fresh: BTreeMap::new(),
            _watch: None,
        })
    }

    // Give this registration of the agent access to its own World only.
    fn adopt_one(
        self: &Arc<Self>,
        workspace: &str,
        id: &str,
        space: &mut Space,
        agent: &ActorRef,
    ) -> Result<()> {
        let world = space.worlds.get_mut(id).ok_or("Unknown World")?;
        let actions = [
            "world.update",
            "world.record",
            "world.close",
            "get-state",
            "discover",
            "describe",
        ];
        // A role name is unique per owner. A returning agent is a new subject.
        let grant = actor_role(
            &self.host,
            &world.actor.actor,
            &format!("world-agent-{}", world.change),
            &actions,
        )?;
        grant.install(
            &mut self.host.authorization.policy.lock().unwrap(),
            &agent.id,
        )?;
        world.agent = agent.clone();
        world.gone = false;
        world.change += 1;
        let (worlds, host, agent) = (Arc::downgrade(self), self.host.clone(), agent.clone());
        let (workspace, id) = (workspace.to_owned(), id.to_owned());
        world._watch = Some(smol::spawn(async move {
            host.owner_gone(&agent).await;
            if let Some(worlds) = worlds.upgrade() {
                worlds.with(&workspace, &id, |w| {
                    if w.agent.id == agent.id {
                        w.gone = true;
                    }
                });
            }
        }));
        Ok(())
    }

    /// A conversation came back under the same address in the same workspace.
    pub fn adopt(self: &Arc<Self>, workspace: &str, agent: &ActorRef) -> Result<()> {
        self.load(workspace)?;
        let mut spaces = self.spaces.lock().unwrap();
        let space = spaces.get_mut(workspace).ok_or("Unknown workspace")?;
        let mine: Vec<_> = space
            .worlds
            .iter()
            .filter(|(_, w)| w.gone && w.doc.agent == agent.address)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &mine {
            self.adopt_one(workspace, id, space, agent)?;
        }
        drop(spaces);
        for id in &mine {
            self.follow_sources(workspace, id);
        }
        self.wake(workspace);
        Ok(())
    }

    /// This agent works for somebody else from now on. Register its Worlds
    /// again, so that every permission on the old ones ends with them.
    pub fn release(self: &Arc<Self>, agent: &ActorRef) {
        let mut spaces = self.spaces.lock().unwrap();
        let mut touched = Vec::new();
        for (workspace, space) in spaces.iter_mut() {
            let mine: Vec<_> = space
                .worlds
                .iter()
                .filter(|(_, w)| !w.gone && w.agent.id == agent.id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in mine {
                let Some(old) = space.worlds.remove(&id) else {
                    continue;
                };
                let _ = self.host.remove(&old.actor.actor);
                match self.register(workspace, &id, old.doc, old.near) {
                    Ok(mut world) => {
                        world.change = old.change + 1;
                        world.version = old.version;
                        world.fresh = old.fresh;
                        space.worlds.insert(id, world);
                    }
                    Err(error) => eprintln!("Could not keep a World: {error}"),
                }
                touched.push(workspace.clone());
            }
        }
        drop(spaces);
        for workspace in touched {
            self.wake(&workspace);
        }
    }

    fn load(self: &Arc<Self>, workspace: &str) -> Result<()> {
        let mut spaces = self.spaces.lock().unwrap();
        if spaces.contains_key(workspace) {
            return Ok(());
        }
        let saved = self.documents.load(workspace)?;
        let docs: BTreeMap<String, Doc> = if saved["data"].is_null() {
            BTreeMap::new()
        } else {
            serde_json::from_value(saved["data"].clone()).map_err(|e| e.to_string())?
        };
        let mut space = Space {
            version: saved["version"].as_u64().unwrap_or(0),
            worlds: BTreeMap::new(),
        };
        for (id, doc) in docs {
            let world = self.register(workspace, &id, doc, None)?;
            space.worlds.insert(id, world);
        }
        spaces.insert(workspace.into(), space);
        Ok(())
    }
    fn save(&self, workspace: &str, space: &mut Space) -> Result<()> {
        let docs: BTreeMap<_, _> = space.worlds.iter().map(|(id, w)| (id, &w.doc)).collect();
        let saved =
            self.documents
                .save_bounded(workspace, space.version, &json!(docs), 512 * 1024)?;
        space.version = saved["version"].as_u64().ok_or("Missing version")?;
        Ok(())
    }
    /// The login ended. What it was shown stays saved for the next one.
    pub fn expire(&self, workspace: &str) {
        let space = self.spaces.lock().unwrap().remove(workspace);
        for world in space.iter().flat_map(|s| s.worlds.values()) {
            let _ = self.host.remove(&world.actor.actor);
        }
    }

    fn state(&self, doc: &Doc) -> Value {
        json!({"title":doc.title,"status":doc.status,"elements":doc.elements,
            "values":doc.values,"reported":doc.reported})
    }
    fn retire(&self, space: &mut Space, id: &str) {
        if let Some(world) = space.worlds.remove(id) {
            let _ = self.host.remove(&world.actor.actor);
        }
    }
    fn with(&self, workspace: &str, id: &str, change: impl FnOnce(&mut World)) {
        if let Some(world) = self
            .spaces
            .lock()
            .unwrap()
            .get_mut(workspace)
            .and_then(|s| s.worlds.get_mut(id))
        {
            change(world);
            world.change += 1;
        }
        self.wake(workspace);
    }

    fn change(self: &Arc<Self>, workspace: &str, id: &str, request: &Envelope) -> Result<String> {
        let payload = &request.message.payload;
        let mut spaces = self.spaces.lock().unwrap();
        let space = spaces.get_mut(workspace).ok_or("Unknown workspace")?;
        let world = space.worlds.get_mut(id).ok_or("Unknown World")?;
        if world.doc.status != "open" {
            return Err(format!("This World is already {}", world.doc.status));
        }
        let previous = world.doc.clone();
        // Progress can change many times a second. It is not worth a write.
        let mut keep = true;
        if request.message.kind == "world.record" {
            world.doc.values = world.doc.accept(&payload["values"])?;
            world.doc.status = "answered".into();
            world.doc.reported = true;
        } else {
            let mut next = world.doc.clone();
            if let Some(title) = payload["title"].as_str() {
                next.title = line(title);
                if next.title.is_empty() {
                    return Err("Labels need visible text".into());
                }
            }
            if let Some(remove) = payload["remove"].as_array() {
                next.elements.retain(|e| !remove.contains(&e["id"]));
            }
            let updates = elements(&payload["elements"])?;
            keep = payload["title"].is_string()
                || payload["remove"].is_array()
                || updates.iter().any(|e| e["type"] != "progress");
            for element in updates {
                match next.elements.iter_mut().find(|e| e["id"] == element["id"]) {
                    Some(old) => *old = element,
                    None => next.elements.push(element),
                }
            }
            if next.elements.is_empty() || next.elements.len() > ELEMENTS {
                return Err(format!("A World holds 1 to {ELEMENTS} elements"));
            }
            world.doc = next;
            world.version += u64::from(keep);
        }
        world.change += 1;
        let (status, state, actor) = (
            world.doc.status.clone(),
            self.state(&world.doc),
            world.actor.clone(),
        );
        if keep && let Err(error) = self.save(workspace, space) {
            space.worlds.get_mut(id).ok_or("Unknown World")?.doc = previous;
            return Err(error);
        }
        drop(spaces);
        actor.change_state(state, request);
        self.follow_sources(workspace, id);
        self.wake(workspace);
        Ok(status)
    }
    fn close(&self, workspace: &str, id: &str) {
        let mut spaces = self.spaces.lock().unwrap();
        if let Some(space) = spaces.get_mut(workspace) {
            self.retire(space, id);
            if let Err(error) = self.save(workspace, space) {
                eprintln!("Could not save a closed World: {error}");
            }
        }
        drop(spaces);
        self.wake(workspace);
    }

    // The first answer wins, whichever screen it comes from.
    async fn finish(
        self: &Arc<Self>,
        controller: &str,
        workspace: &str,
        request: &Envelope,
    ) -> Result<Value> {
        let payload = &request.message.payload;
        let address = payload["world"].as_str().unwrap_or_default();
        let (actor, agent, doc, gone) = {
            let mut spaces = self.spaces.lock().unwrap();
            let space = spaces.get_mut(workspace).ok_or("Unknown workspace")?;
            let id = self.id(address)?;
            let world = space.worlds.get_mut(&id).ok_or("This World has closed")?;
            if world.doc.status != "open" {
                return Ok(json!({"status":world.doc.status}));
            }
            let previous = world.doc.clone();
            if request.message.kind == "worlds.submit" {
                if !world.doc.asks() {
                    return Err("This World asks for nothing".into());
                }
                if payload["version"] != world.version {
                    return Err("This just changed. Check it and submit again.".into());
                }
                world.doc.values = world.doc.accept(&payload["values"])?;
                world.doc.status = "answered".into();
            } else {
                world.doc.status = "dismissed".into();
            }
            world.change += 1;
            let result = (
                world.actor.clone(),
                world.agent.clone(),
                world.doc.clone(),
                world.gone,
            );
            if let Err(error) = self.save(workspace, space) {
                space.worlds.get_mut(&id).ok_or("Unknown World")?.doc = previous;
                return Err(error);
            }
            result
        };
        *actor.state.lock().unwrap() = self.state(&doc);
        self.wake(workspace);
        if !gone {
            self.tell(&actor, &agent, &doc, controller).await;
        }
        Ok(json!({"status":doc.status}))
    }
    async fn tell(&self, actor: &Arc<Context>, agent: &ActorRef, doc: &Doc, controller: &str) {
        let address = &actor.actor.address;
        let answered = doc.status == "answered";
        // A conversation takes an answer as its next prompt. Dismissing one is
        // not worth a turn, and the agent can still read that it happened.
        if let Some(chat) = self.chat.get()
            && chat.holds(agent)
        {
            if answered {
                chat.answer(agent, controller, doc.sentence(address));
            }
            return;
        }
        let id = address.rsplit('/').next().unwrap_or_default();
        let name = format!("world-answer-{id}");
        let grant = actor_role(&self.host, agent, &name, &["world.answered"]);
        let result = async {
            grant?.install(
                &mut self.host.authorization.policy.lock().unwrap(),
                &actor.actor.id,
            )?;
            let payload = if answered {
                json!({"world":address,"title":doc.title,"values":doc.values,"text":doc.sentence(address)})
            } else {
                json!({"world":address,"title":doc.title,"dismissed":true})
            };
            actor
                .send_tracked(agent, "world.answered", payload, None)
                .await
        }
        .await;
        // The answer is saved either way. The agent can still read it.
        if let Err(error) = result {
            eprintln!("Could not tell {} about an answer: {error}", agent.address);
        }
    }

    fn id(&self, address: &str) -> Result<String> {
        address
            .strip_prefix(&format!("{}/", self.host.address(PATH)))
            .filter(|id| !id.is_empty() && !id.contains('/'))
            .map(str::to_owned)
            .ok_or_else(|| "Unknown World".into())
    }

    // The World reads with its own narrow grant, and only while its agent may
    // read the same source. An agent cannot show data it has no access to.
    fn source(&self, agent: &ActorRef, element: &Value) -> Result<ActorRef> {
        let address = element["source"]["actor"].as_str().unwrap_or_default();
        let actor = self
            .host
            .record(address)
            .map_err(|_| "This data is not available".to_owned())?
            .actor;
        self.host
            .authorization
            .require_message(&agent.id, &actor, "table.read")
            .map_err(|_| "The agent may not read this data".to_owned())?;
        Ok(actor)
    }
    fn follow_sources(self: &Arc<Self>, workspace: &str, id: &str) {
        let (actor, agent, tables) = {
            let spaces = self.spaces.lock().unwrap();
            let Some(world) = spaces.get(workspace).and_then(|s| s.worlds.get(id)) else {
                return;
            };
            let tables: Vec<_> = world
                .doc
                .elements
                .iter()
                .filter(|e| e["type"] == "table")
                .cloned()
                .collect();
            (world.actor.clone(), world.agent.clone(), tables)
        };
        for element in tables {
            let Ok(source) = self.source(&agent, &element) else {
                continue;
            };
            // Without a feed the table still shows rows, but not updates.
            let feed = self
                .host
                .record(&format!("{}/_state-changes", source.address))
                .ok()
                .map(|record| record.actor);
            let grants = (|| {
                let mut sources = self.sources.lock().unwrap();
                if !sources.contains_key(&source.id) {
                    let mut roles = vec![actor_role(
                        &self.host,
                        &source,
                        "world-table",
                        &["table.read"],
                    )?];
                    if let Some(feed) = &feed {
                        let actions = ["subscribe", "unsubscribe"];
                        roles.push(actor_role(&self.host, feed, "world-table", &actions)?);
                    }
                    sources.insert(source.id.clone(), roles);
                }
                let mut policy = self.host.authorization.policy.lock().unwrap();
                for grant in &sources[&source.id] {
                    grant.install(&mut policy, &actor.actor.id)?;
                }
                Ok::<_, String>(())
            })();
            if let Err(error) = grants {
                eprintln!("A World cannot follow {}: {error}", source.address);
                continue;
            }
            let Some(feed) = feed else {
                continue;
            };
            let actor = actor.clone();
            smol::spawn(async move {
                let _ = actor.call(&feed, "subscribe", json!({}), None).await;
            })
            .detach();
        }
    }
    fn source_changed(&self, workspace: &str, id: &str, from: &str) {
        self.with(workspace, id, |world| {
            for element in &world.doc.elements {
                if element["type"] == "table" && element["source"]["actor"] == from {
                    let name = element["id"].as_str().unwrap_or_default().to_owned();
                    *world.fresh.entry(name).or_default() += 1;
                }
            }
        });
    }
    async fn rows(&self, workspace: &str, request: &Envelope) -> Result<Value> {
        let payload = &request.message.payload;
        let id = self.id(payload["world"].as_str().unwrap_or_default())?;
        let (actor, agent, element) = {
            let spaces = self.spaces.lock().unwrap();
            let world = spaces
                .get(workspace)
                .and_then(|s| s.worlds.get(&id))
                .ok_or("This World has closed")?;
            let element = world
                .doc
                .elements
                .iter()
                .find(|e| e["type"] == "table" && e["id"] == payload["element"])
                .ok_or("Unknown table")?;
            (world.actor.clone(), world.agent.clone(), element.clone())
        };
        let source = self.source(&agent, &element)?;
        let columns = &element["columns"];
        let reply = actor
            .call(
                &source,
                "table.read",
                json!({"query":element["source"].get("query").cloned().unwrap_or_else(|| json!({})),
                    "columns":columns,"offset":payload["offset"],"limit":PAGE}),
                None,
            )
            .await?;
        if reply.from != source || reply.message.kind != "table.rows" {
            return Err("Unexpected answer from the source".into());
        }
        // The agent may have lost access while the source was answering.
        self.source(&agent, &element)?;
        let count = columns.as_array().map_or(0, Vec::len);
        let mut rows = Vec::new();
        for row in reply.message.payload["rows"]
            .as_array()
            .ok_or("Expected rows")?
            .iter()
            .take(PAGE as usize)
        {
            let id = row["id"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 512)
                .ok_or("A row needs an ID")?;
            let cells: Vec<_> = (0..count)
                .map(|i| {
                    let text = match &row["cells"][i] {
                        Value::Null => String::new(),
                        Value::String(text) => line(text),
                        other => other.to_string(),
                    };
                    text.chars().take(120).collect::<String>()
                })
                .collect();
            rows.push(json!({"id":id,"cells":cells}));
        }
        Ok(
            json!({"rows":rows,"offset":payload["offset"],"total":reply.message.payload["total"].as_u64()}),
        )
    }

    /// Requests from an authenticated screen, on its session.
    pub async fn handle(self: &Arc<Self>, request: &Envelope) -> Result<Value> {
        let controller = &request.from.id;
        let workspace = self.launches.workspace(controller)?;
        match request.message.kind.as_str() {
            "worlds.open" => {
                let callback = crate::app::browser_callback(&self.host, request, "worlds")?;
                self.load(&workspace)?;
                self.view(controller, workspace, callback)?;
                Ok(json!({}))
            }
            "worlds.rows" => self.rows(&workspace, request).await,
            _ => self.finish(controller, &workspace, request).await,
        }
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
        let (worlds, name, space) = (
            Arc::downgrade(self),
            controller.to_owned(),
            workspace.clone(),
        );
        let pump = smol::spawn(async move {
            let mut sent: BTreeMap<String, u64> = BTreeMap::new();
            while woken.recv().await.is_ok() {
                let Some(worlds) = worlds.upgrade() else {
                    return;
                };
                for change in worlds.differences(&space, &name, &mut sent) {
                    if session
                        .send_tracked(&callback, "worlds.changed", change, None)
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                drop(worlds);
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
    fn differences(
        &self,
        workspace: &str,
        controller: &str,
        sent: &mut BTreeMap<String, u64>,
    ) -> Vec<Value> {
        let spaces = self.spaces.lock().unwrap();
        let empty = BTreeMap::new();
        let worlds = spaces.get(workspace).map_or(&empty, |s| &s.worlds);
        let mut changes = Vec::new();
        let gone: Vec<_> = sent
            .keys()
            .filter(|id| worlds.get(*id).is_none_or(|w| w.doc.status != "open"))
            .cloned()
            .collect();
        for id in gone {
            sent.remove(&id);
            changes.push(json!({"gone":self.host.address(&format!("{PATH}/{id}"))}));
        }
        for (id, world) in worlds {
            if world.doc.status != "open" || sent.get(id) == Some(&world.change) {
                continue;
            }
            sent.insert(id.clone(), world.change);
            let near = world
                .near
                .as_ref()
                .filter(|(screen, _)| screen == controller)
                .map(|(_, number)| number);
            changes.push(json!({"world":{
                "address":world.actor.actor.address,"title":world.doc.title,"agent":world.doc.agent,
                "gone":world.gone,"elements":world.doc.elements,"asks":world.doc.asks(),
                "version":world.version,
                "created":world.doc.created,"near":near,"fresh":world.fresh
            }}));
        }
        changes
    }
    fn wake(&self, workspace: &str) {
        for viewer in self.viewers.lock().unwrap().values() {
            if viewer.workspace == workspace {
                let _ = viewer.wake.try_send(());
            }
        }
    }
    pub fn disconnect(&self, controller: &str) {
        self.viewers.lock().unwrap().remove(controller);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(elements: Value) -> Doc {
        Doc {
            title: "Deploy".into(),
            agent: "/local/codex/1".into(),
            elements: super::elements(&elements).unwrap(),
            status: "open".into(),
            values: json!({}),
            reported: false,
            created: 0,
        }
    }

    #[test]
    fn answers_keep_only_what_was_asked() {
        let mut deploy = doc(json!([
            {"id":"target","type":"choice","label":"Where?","options":["Staging","Production"]},
            {"id":"extras","type":"choice","label":"Also","options":["Tag","Notify"],"multiple":true},
            {"id":"count","type":"input","kind":"number","label":"Instances"},
            {"id":"day","type":"input","kind":"date","label":"Day"},
            {"id":"done","type":"progress","label":"Build"}
        ]));
        assert!(deploy.accept(&json!({})).is_err());
        assert!(deploy.accept(&json!({"target":"Moon"})).is_err());
        assert!(
            deploy
                .accept(&json!({"target":"Staging","count":"two"}))
                .is_err()
        );
        assert!(
            deploy
                .accept(&json!({"target":"Staging","day":"2026-02-30"}))
                .is_err()
        );
        deploy.values = deploy
            .accept(
                &json!({"target":"Staging","extras":["Notify","Tag"],"count":" 3 ",
                "day":"2028-02-29","done":1,"other":"x"}),
            )
            .unwrap();
        assert_eq!(
            deploy.values,
            json!({"target":"Staging","extras":["Tag","Notify"],"count":3,"day":"2028-02-29"})
        );
        assert_eq!(
            deploy.sentence("/local/worlds/1"),
            "Answer to \"Deploy\" (/local/worlds/1)\nWhere?: Staging\nAlso: Tag, Notify\nInstances: 3\nDay: 2028-02-29"
        );
    }

    #[test]
    fn labels_stay_on_one_line_and_ids_are_unique() {
        let shown = doc(json!([{"id":"a","type":"text","label":"one\n\u{202e}two"}]));
        assert_eq!(shown.elements[0]["label"], "one two");
        assert!(!shown.asks());
        for bad in [
            json!([{"id":"a","type":"text","label":"\u{200b}"}]),
            json!([{"id":"a","type":"text","label":"x"},{"id":"a","type":"text","label":"y"}]),
            json!([{"id":"a","type":"choice","label":"x","options":["y","y\u{200b}"]}]),
        ] {
            assert!(super::elements(&bad).is_err());
        }
        let shape = element_schema();
        for (element, valid) in [
            (json!({"id":"a","type":"input","label":"x"}), true),
            (
                json!({"id":"a","type":"input","label":"x","kind":"password"}),
                false,
            ),
            (
                json!({"id":"a","type":"progress","label":"x","value":2}),
                false,
            ),
            (json!({"id":"a","type":"button","label":"x"}), false),
        ] {
            assert_eq!(jsonschema::is_valid(&shape, &element), valid, "{element}");
        }
    }

    fn worker(host: &Arc<Host>, path: &str) -> (Arc<Context>, crate::delivery::Inbox) {
        let any = schema::definition(
            &["incoming", "outgoing"],
            json!({"type":"object"}),
            "Anything",
        );
        let kinds = [
            "table.read",
            "table.rows",
            "worlds.changed",
            "world.answered",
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

    // Two agents, one screen, a private data source and a restart.
    #[test]
    fn a_world_belongs_to_one_agent_shows_only_its_data_and_survives_a_restart() {
        smol::block_on(async {
            let host = Host::new("/local");
            let dir = tempfile::tempdir().unwrap();
            let open = || async { Documents::open(dir.path(), "worlds").await.unwrap() };
            let launches = Arc::new(Launches::default());
            launches.connect("screen", "/browser", "login", "home");
            let worlds = Worlds::start(&host, launches.clone(), open().await).unwrap();
            let (session, _mail) = worker(&host, "/local/test-session");
            worlds.session.set(session.clone()).ok().unwrap();
            let (screen, drawn) = worker(&host, "/local/screen");
            allow(&host, &session, &screen.actor, "worlds.changed");
            let (agent, inbox) = worker(&host, "/local/agent");
            let (other, _other_mail) = worker(&host, "/local/other");
            let (source, requests) = worker(&host, "/local/jobs");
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

            let service = host.record("/local/worlds").unwrap().actor;
            let table = json!({"title":"Jobs","elements":[{"id":"jobs","type":"table","label":"Jobs",
                "columns":["Name","Age"],"source":{"actor":"/local/jobs"},"select":true}]});
            let show = |from: Arc<Context>| {
                let (service, table) = (service.clone(), table.clone());
                async move { from.call(&service, "world.show", table, None).await }
            };
            assert!(show(agent.clone()).await.is_err());
            allow(&host, &agent, &service, "world.show");
            // Without a prompt or a call there is no screen to show it on.
            assert!(show(agent.clone()).await.is_err());
            let _call = launches.call(&agent.actor.id, "screen").unwrap();
            let reply = show(agent.clone()).await.unwrap();
            let address = reply.message.payload["world"].as_str().unwrap().to_owned();
            let world = host.record(&address).unwrap().actor;

            worlds
                .view("screen", "home".into(), screen.actor.clone())
                .unwrap();
            let shown = next(&drawn, "worlds.changed").await["world"].clone();
            assert_eq!(shown["address"], address);
            assert_eq!(shown["agent"], "/local/agent");
            let version = shown["version"].clone();

            // Only its own agent can change it.
            let retitle = json!({"title":"Old jobs"});
            let update = |from: Arc<Context>, payload: Value| {
                let world = world.clone();
                async move { from.call(&world, "world.update", payload, None).await }
            };
            assert!(update(other.clone(), retitle.clone()).await.is_err());

            // The rows appear only while the agent may read them itself.
            let ask = |kind: &str, payload: Value| {
                let mut request = host.envelope(&screen.actor, &service, kind, payload, None, true);
                request.from.id = "screen".into();
                request
            };
            let read = ask(
                "worlds.rows",
                json!({"world":address,"element":"jobs","offset":0}),
            );
            assert!(
                worlds
                    .handle(&read)
                    .await
                    .unwrap_err()
                    .contains("may not read")
            );
            allow(&host, &agent, &source.actor, "table.read");
            update(agent.clone(), retitle).await.unwrap();
            let page = worlds.handle(&read).await.unwrap();
            assert_eq!(
                page["rows"],
                json!([{"id":"job-0","cells":["Index all","7"]}])
            );
            assert_eq!(page["total"], 9);

            // An answer to the previous wording is refused, then the first
            // current one wins and reaches the agent.
            let submit = |version: Value| {
                ask(
                    "worlds.submit",
                    json!({"world":address,"version":version,"values":{"jobs":"job-0"}}),
                )
            };
            assert!(
                worlds
                    .handle(&submit(version))
                    .await
                    .unwrap_err()
                    .contains("just changed")
            );
            let current = loop {
                let world = next(&drawn, "worlds.changed").await["world"].clone();
                if world["title"] == "Old jobs" {
                    break world["version"].clone();
                }
            };
            let done = worlds.handle(&submit(current.clone())).await.unwrap();
            assert_eq!(done["status"], "answered");
            let heard = next(&inbox, "world.answered").await;
            assert_eq!(heard["values"], json!({"jobs":"job-0"}));
            assert_eq!(next(&drawn, "worlds.changed").await["gone"], address);
            assert!(
                update(agent.clone(), json!({"title":"Late"}))
                    .await
                    .is_err()
            );

            // A new process finds the answer, and gives it to nobody until
            // the same conversation comes back.
            worlds.expire("home");
            assert!(host.record(&address).is_err());
            worlds.adopt("home", &other.actor).unwrap();
            let restored = host.record(&address).unwrap().actor;
            let state = |from: Arc<Context>| {
                let restored = restored.clone();
                async move { from.call(&restored, "get-state", json!({}), None).await }
            };
            assert!(state(agent.clone()).await.is_err());
            worlds.adopt("home", &agent.actor).unwrap();
            let saved = state(agent.clone()).await.unwrap();
            assert_eq!(
                saved.message.payload["state"]["values"],
                json!({"jobs":"job-0"})
            );
            assert!(state(other.clone()).await.is_err());

            // A voice agent serves one person after another. Releasing it
            // ends its access and leaves the answer for the next adoption.
            worlds.release(&agent.actor);
            assert!(state(agent.clone()).await.is_err());
            let again = host.record(&address).unwrap().actor;
            let denied = agent.call(&again, "get-state", json!({}), None).await;
            assert!(denied.is_err());
        });
    }
}
