//! Server-mounted chat factories and their individually addressable children.
//! Native chat handlers and the JS provider share one server actor identity.
mod agents;
mod checkpoint;
mod directory;
mod dreams;
mod feed;
mod fixture;
mod history;
mod options;
mod queue;
mod tools;
mod traffic;
mod voice;
use crate::{
    app::{LocalHost, actor_role},
    delivery::{Delivery, Inbox},
    js_host::{InitialGrant, NativeProtocol},
    packages::Build,
    runtime::{Context, Host, Result},
};
use aos_core::{ActorRef, Envelope, schema};
use directory::Directory;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

pub const ACTIONS: [&str; 5] = [
    "chat.list",
    "app.restore",
    "app.checkpoint",
    "agents.open",
    "agents.seen",
];
fn result_schema() -> Value {
    schema::definition(
        &["outgoing"],
        json!({"type":"object"}),
        "Private chat result",
    )
}
pub fn describe(description: &mut Value) {
    description["messages"]["chat.list"] = schema::definition(
        &["incoming"],
        schema::object(json!({}), &[]),
        "List conversations for this login",
    );
    for action in ["app.restore", "app.checkpoint"] {
        description["messages"][action] = schema::definition(
            &["incoming"],
            json!({"type":"object"}),
            "Restore or save managed application state",
        );
    }
    for (action, properties, required) in [
        (
            "agents.open",
            json!({"callbackId":{"type":"string","maxLength":256}}),
            &["callbackId"][..],
        ),
        (
            "agents.seen",
            json!({"id":{"type":"string","maxLength":64},"ended":{"type":"integer","minimum":0}}),
            &["id", "ended"],
        ),
    ] {
        description["messages"][action] = schema::definition(
            &["incoming"],
            schema::object(properties, required),
            "Follow this login's agents and what the user has seen of them",
        );
    }
    description["messages"]["agents.changed"] = schema::definition(
        &["outgoing"],
        json!({"type":"object"}),
        "Add, change or remove one agent in the list",
    );
    description["messages"]["agents.messages"] = schema::definition(
        &["outgoing"],
        json!({"type":"object"}),
        "What the messages of these agents do: who asks whom, and what became of it",
    );
    description["messages"]["chat.result"] = result_schema();
}
fn now() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_millis() as u64
}
#[derive(Deserialize)]
struct Entry {
    id: String,
    label: String,
    package: String,
    profiles: Vec<String>,
    #[serde(default)]
    skills: Option<Vec<Value>>,
    #[serde(default = "default_persistent")]
    persistent: bool,
    #[serde(default)]
    discover: bool,
    #[serde(default)]
    models: Vec<String>,
    #[serde(default)]
    efforts: Vec<String>,
}
fn default_persistent() -> bool {
    true
}
struct Slot {
    persistent: bool,
    skills: Option<Vec<Value>>,
    build: Build,
    discovery: Option<Build>,
    profiles: Vec<String>,
}
struct Session {
    launches: Arc<crate::app_launch::Launches>,
    // Keep correlation for work still in flight after a provider finishes.
    origins: VecDeque<(String, String, Option<crate::app_launch::Turn>)>,
    agent: ActorRef,
    host: Arc<LocalHost>,
    client: Helper,
    inbox: Inbox,
    observer: Helper,
    events: Inbox,
    tools: tools::ToolLog,
    request: Option<String>,
    /// The turns that still wait for an answer, as the last one to end said.
    waiting: Option<Vec<String>>,
    /// Whether this agent can end a turn. Nothing offers a stop without it.
    stoppable: bool,
}

impl Session {
    async fn read_answer(&self, id: &str, name: &str, preview: &str) -> Result<String> {
        let streams = &self.host.service.streams;
        let client = &self.client.0.actor;
        let token = streams.access_ticket(name, client)?;
        let access = streams.claim_access(name, Some(&token))?;
        let ticket = streams.take(name, access.as_ref())?;
        let valid = ticket.producer.actor == self.agent
            && ticket.request.from == *client
            && ticket.request.id == id
            && ticket.request.message.kind == "review"
            && ticket.entry == "actor-text"
            && ticket.size <= 2 * 1024 * 1024;
        if !valid {
            streams.terminal(&ticket, false, "Unexpected review stream");
            return Err("Unexpected review stream".into());
        }
        let (ticket, answer) = smol::unblock(move || {
            use std::io::Read;
            let mut answer = String::new();
            let read = (&ticket.file)
                .take(ticket.size + 1)
                .read_to_string(&mut answer);
            let result = if read.ok() == Some(ticket.size as usize) {
                Ok(answer)
            } else {
                Err("Incomplete reply stream".to_owned())
            };
            (ticket, result)
        })
        .await;
        let answer = answer.and_then(|text| {
            if text.len() > preview.len() && text.starts_with(preview) {
                Ok(text)
            } else {
                Err("Mismatched reply preview".to_owned())
            }
        });
        streams.terminal(&ticket, answer.is_ok(), "Chat reply transfer");
        answer
    }

    async fn completion(&mut self, id: &str, payload: &Value) -> Result<Value> {
        let preview = payload["text"].as_str().ok_or("Missing reply")?;
        let text = if payload["truncated"] == true {
            let name = payload["textStream"]["name"]
                .as_str()
                .ok_or("Missing reply stream")?;
            self.read_answer(id, name, preview).await?
        } else {
            preview.to_owned()
        };
        Ok(json!({"status":"completed","text":text,"truncated":false}))
    }

    // Activity and completion arrive through separate mailboxes. A terminal
    // answer is authoritative, even after commentary or missing deltas.
    async fn receive(&mut self, first: Delivery, previous: &mut Value) -> Option<(Value, usize)> {
        let id = self.request.clone()?;
        let mut first = Some(first);
        let mut outcome = None;
        if first.as_ref()?.message.kind == "review-complete" {
            let event = first.take()?;
            if event.from != self.agent
                || self.client.0.validate(&event).is_err()
                || event.message.payload["request"] != id
            {
                return None;
            }

            self.request = None;
            let payload = &event.message.payload;
            self.waiting = Vec::deserialize(&payload["waiting"]).ok();
            if payload["status"] == "completed" {
                outcome = self.completion(&id, payload).await.ok();
            } else if payload["status"] == "cancelled" && payload["stopped"] == true {
                outcome = Some(json!({"status":"stopped"}));
            }
            outcome.get_or_insert_with(|| json!({"status":"failed"}));
        }
        let mut text = match previous.get_mut("text") {
            Some(Value::String(s)) => std::mem::take(s),
            _ => String::new(),
        };
        let offset = text.len();
        let mut changed = false;
        // A stopped turn has no final text. What it said so far is all there is.
        let open = outcome.as_ref().is_none_or(|o| o["status"] == "stopped");
        while let Some(event) = first.take().or_else(|| self.events.try_recv().ok()) {
            let payload = &event.message.payload["record"]["payload"];
            if event.from != self.agent
                || event.message.kind != "_observation"
                || event.message.payload["record"]["type"] != "activity"
                || self.observer.0.validate(&event).is_err()
                || payload["request"] != id
            {
                continue;
            }
            let phase = payload["phase"].as_str().unwrap_or_default();
            if phase.ends_with(".output")
                && let Some(delta) = payload["data"]["text"].as_str()
            {
                if open && !delta.is_empty() && text.len() + delta.len() <= 2 * 1024 * 1024 {
                    text.push_str(delta);
                    changed = true;
                }
            } else {
                changed |= self.tools.observe(phase, &payload["data"]);
            }
        }
        if let Some(mut result) = outcome {
            if open {
                result["text"] = Value::String(text);
                return Some((self.tools.attach(result), offset));
            }
            let keep = result["text"]
                .as_str()
                .is_some_and(|s| s.starts_with(&text));
            return Some((self.tools.attach(result), if keep { offset } else { 0 }));
        }
        if !changed {
            if !text.is_empty() {
                previous["text"] = Value::String(text);
            }
            return None;
        }
        let mut reply = self.tools.attach(json!({"status":"streaming"}));
        reply["text"] = Value::String(text);
        Some((reply, offset))
    }
    async fn send(&mut self, prompt: &str, controller: &str, input: &Value) -> Result<Value> {
        if self.request.is_some() {
            return Ok(json!({"status":"busy"}));
        }
        let client = &self.client.0;
        let mut payload = json!({"prompt":prompt});
        // Only this private client can attach the originating tab. The scope
        // stays in the runtime and is never part of a provider input.
        if !controller.is_empty() {
            payload["inboxScope"] = json!(controller);
        }
        if !input.is_null() {
            payload["inbox"] = input.clone();
        }
        let review =
            client
                .host
                .envelope(&client.actor, &self.agent, "review", payload, None, false);
        let turn = self.launches.turn(&self.agent.id, &review.id, controller);
        let reply = client.host.request_prepared(review).await?;
        if reply.from != self.agent || reply.message.kind != "review-accepted" {
            return Err("Missing agent acknowledgement".into());
        }
        let id = reply.message.payload["request"]
            .as_str()
            .ok_or("Missing request")?;
        if self.origins.len() >= 256 {
            self.origins.pop_front();
        }
        self.origins
            .push_back((id.to_owned(), controller.to_owned(), turn));
        self.request = Some(id.to_owned());
        self.tools = tools::ToolLog::default();
        Ok(json!({"status":"accepted","request":id}))
    }
    /// Ask the agent to end this turn. Its outcome still arrives on its own.
    async fn stop(&self) -> Result<()> {
        let request = self.request.as_ref().ok_or("No turn")?;
        if !self.stoppable {
            return Err("This agent cannot end a turn".into());
        }
        let client = &self.client.0;
        // The agent answers before it stops. One that does not is stuck, and
        // the conversation must stay usable for everything else.
        crate::runtime::deadline(
            Duration::from_secs(5),
            client.call(&self.agent, "review.stop", json!({"request":request}), None),
        )
        .await?;
        Ok(())
    }
}

pub fn profiles(bundle: &std::path::Path) -> Result<Vec<String>> {
    let bytes = std::fs::read(bundle.join("chat.json")).map_err(|e| e.to_string())?;
    let entries: Vec<Entry> = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok(entries
        .into_iter()
        .flat_map(|entry| entry.profiles)
        .collect())
}

fn assign(host: &Host, subject: &ActorRef, grant: InitialGrant) -> Result<()> {
    grant.install(&mut host.authorization.policy.lock().unwrap(), &subject.id)?;
    Ok(())
}

pub struct Chat {
    pub events: std::sync::OnceLock<Arc<Context>>,
    state: PathBuf,
    db: Arc<crate::app_state::Documents>,
    resuming: smol::lock::Mutex<()>,
    launches: Arc<crate::app_launch::Launches>,
    runtime: Arc<LocalHost>,
    discovery: Vec<InitialGrant>,
    fixture: bool,
    slots: BTreeMap<String, Slot>,
    pub catalog: Vec<Value>,
    directory: Mutex<Directory>,
    pub stages: std::sync::OnceLock<Arc<crate::app_stages::Stages>>,
}

impl Chat {
    pub fn contains(&self, actor: &ActorRef) -> bool {
        self.directory
            .lock()
            .unwrap()
            .rooms
            .values()
            .any(|room| room.endpoint.actor.actor == *actor)
    }

    pub fn load(
        db: crate::app_state::Documents,
        state: PathBuf,
        runtime: Arc<LocalHost>,
        bundle: PathBuf,
        fixture: bool,
        launches: Arc<crate::app_launch::Launches>,
    ) -> Result<Arc<Self>> {
        let host = &runtime.driver.host;
        let read = |file: &str| std::fs::read(bundle.join(file)).map_err(|e| e.to_string());
        let entries: Vec<Entry> =
            serde_json::from_slice(&read("chat.json")?).map_err(|e| e.to_string())?;
        if entries.len() > 16 {
            return Err("Too many chat agents".into());
        }
        let mut slots = BTreeMap::new();
        let mut catalog = Vec::new();
        for entry in &entries {
            let valid = |names: &[String], limit: usize| {
                !names.is_empty()
                    && names.len() <= 12
                    && names.iter().all(|n| {
                        !n.is_empty()
                            && n.len() <= limit
                            && n.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                    })
            };
            if !aos_core::routing::valid_segment(&entry.id)
                || entry.id.len() > 48
                || !aos_core::routing::valid_segment(&entry.package)
                || entry.label.trim().is_empty()
                || !entry
                    .label
                    .bytes()
                    .all(|b| b.is_ascii_graphic() || b == b' ')
                || entry.label.len() > 20
                || slots.contains_key(&entry.id)
                || if entry.discover {
                    !entry.models.is_empty() || !entry.efforts.is_empty()
                } else {
                    !valid(&entry.models, 48) || !valid(&entry.efforts, 20)
                }
                || entry.id == "session"
            {
                return Err("Invalid chat agent entry".into());
            }
            let load_build = |suffix: &str| -> Result<Build> {
                let build: Build =
                    serde_json::from_slice(&read(&format!("{}{suffix}.json", entry.package))?)
                        .map_err(|e| e.to_string())?;
                if build.platform != "native" || build.package != format!("@aos/{}", entry.package)
                {
                    return Err("Expected pinned native agent".into());
                }
                Ok(build)
            };
            let build = load_build("")?;
            let discovery = entry.discover.then(|| load_build(".catalog")).transpose()?;
            catalog.push(json!({"id":entry.id,"label":entry.label,"persistent":entry.persistent,"discover":entry.discover}));
            slots.insert(
                entry.id.clone(),
                Slot {
                    persistent: entry.persistent,
                    skills: entry.skills.clone(),
                    build,
                    discovery,
                    profiles: entry.profiles.clone(),
                },
            );
        }
        let service_role = |suffix: &str, actions: &[&str]| {
            actor_role(
                host,
                &host.record(&host.address(suffix))?.actor,
                "agent-runtime",
                actions,
            )
        };
        let mut discovery = vec![
            service_role(
                "_registry",
                &[
                    "registry.list",
                    "registry.search",
                    "registry.describe",
                    "discover",
                    "describe",
                ],
            )?,
            service_role("_packages", &["packages.list", "discover", "describe"])?,
            service_role(crate::app_editor::PATH, &["discover", "describe"])?,
            // Finding the screen service allows nothing on it. Reading,
            // highlighting and moving the view are roles a user approves.
            service_role("shell", &["discover", "describe"])?,
            service_role("stages", &["discover", "describe"])?,
            service_role(
                "_auth",
                &[
                    crate::authorization::access::REQUESTS.as_slice(),
                    &["discover", "describe"],
                ]
                .concat(),
            )?,
        ];
        let development = crate::app_development::PATH;
        if host.record(&host.address(development)).is_ok() {
            discovery.push(service_role(development, &["discover", "describe"])?);
        }
        let editor = crate::app_code::PATH;
        if host.record(&host.address(editor)).is_ok() {
            discovery.push(service_role(editor, &["discover", "describe"])?);
        }
        if fixture {
            discovery.push(fixture::start(host)?);
        }
        let chat = Arc::new(Self {
            events: Default::default(),
            state,
            db: Arc::new(db),
            resuming: smol::lock::Mutex::new(()),
            launches,
            runtime: runtime.clone(),
            discovery,
            fixture,
            slots,
            catalog,
            directory: Mutex::new(Directory::default()),
            stages: Default::default(),
        });
        for entry in entries {
            chat.factory(host, entry)?;
        }
        traffic::watch(&chat, host);
        Ok(chat)
    }
    async fn open(
        &self,
        address: &str,
        summary: &Value,
        native: NativeProtocol,
        checkpoint: &checkpoint::Checkpoint,
        source: Option<&history::Source>,
    ) -> Result<Session> {
        let provider = summary["provider"].as_str().ok_or("Missing provider")?;
        let slot = self.slots.get(provider).ok_or("Unknown provider")?;
        let host = &self.runtime.driver.host;
        let (client, inbox) = host.register_with_authority(
            &format!("{address}/_client"),
            true,
            schema::description(
                "chat-client",
                "Receive the terminal response for this agent",
                BTreeMap::from([
                    (
                        "inbox.ready".into(),
                        schema::definition(
                            &["incoming"],
                            schema::object(
                                json!({
                                    "origin":{"type":"string"},
                                    "kind":{"type":"string","maxLength":160}
                                }),
                                &["origin", "kind"],
                            ),
                            "A local inbox batch is ready for its originating conversation",
                        ),
                    ),
                    (
                        "review-complete".into(),
                        schema::definition(
                            &["incoming"],
                            json!({"type":"object"}),
                            "Receive a terminal reply",
                        ),
                    ),
                ]),
            ),
            json!({}),
            false,
        )?;
        let client = Helper(client);
        let (observer, events) = host.register_with_authority(
            &format!("{address}/_output"),
            true,
            schema::description(
                "chat-output",
                "Receive activity from this agent",
                BTreeMap::new(),
            ),
            json!({}),
            false,
        )?;
        let observer = Helper(observer);
        let mut options = json!({
            "processService":host.address("os/process"),
            "readOnly":true, "toolProfile":"chat","inboxClient":client.0.actor,"access":host.address("_auth"), "persistent":slot.persistent, "fixture":self.fixture
        });
        if host
            .record(&host.address(crate::app_development::PATH))
            .is_ok()
        {
            options["development"] = json!(true);
        }
        // Skill content comes only from the operator catalog. Never forward a
        // chat.create field or expose custom guides in public session metadata.
        if let Some(skills) = &slot.skills {
            options["skills"] = json!(skills);
        }
        for name in ["model", "effort"] {
            if summary[name] != "default" {
                options[name] = summary[name].clone();
            }
        }
        if let Some(source) = source {
            // Only an explicit copy may import quoted messages.
            source.configure(&mut options);
        }
        let private = summary["mode"] != "original" && summary["status"] != "conflict";
        if private {
            options["nativeStorage"] = json!(true);
            if let Some(path) = &checkpoint.resume_path {
                options["resumePath"] = json!(path);
            }
        }
        let mut grants = self.runtime.backend.clone();
        grants.extend(self.discovery.clone());
        grants.push(actor_role(
            host,
            &client.0.actor,
            "completion",
            &["review-complete", "inbox.ready"],
        )?);
        self.runtime
            .service
            .spawn_scoped(
                address.to_owned(),
                slot.build.clone(),
                options,
                grants,
                slot.profiles.clone(),
                Some(native),
            )
            .await?;
        let agent = self.runtime.service.context(address)?.actor.clone();
        let described = host.record(address)?.description;
        let stoppable = described["messages"]["review.stop"].is_object();
        let subscribe = async {
            if private {
                checkpoint.bind(&self.runtime.service.processes, &agent)?;
            } else if let Some(source) = source {
                source.bind(&self.runtime.service.processes, &agent)?;
            }
            assign(
                host,
                &agent,
                actor_role(host, &agent, "self-description", &["discover", "describe"])?,
            )?;
            assign(
                host,
                &client.0.actor,
                actor_role(
                    host,
                    &agent,
                    "chat-input",
                    if stoppable {
                        &["review", "review.stop"]
                    } else {
                        &["review"]
                    },
                )?,
            )?;
            let feed = agent.clone();
            assign(
                host,
                &observer.0.actor,
                actor_role(host, &feed, "chat-output", &["_observe.activity"])?,
            )?;
            observer
                .0
                .call(&feed, "_observe.activity", json!({}), None)
                .await
        }
        .await;
        if let Err(error) = subscribe {
            let _ = self.runtime.service.stop(address).await;
            return Err(error);
        }
        Ok(Session {
            launches: self.launches.clone(),
            origins: Default::default(),
            agent,
            host: self.runtime.clone(),
            client,
            inbox,
            observer,
            events,
            tools: tools::ToolLog::default(),
            request: None,
            waiting: None,
            stoppable,
        })
    }
}

/// Keep each terminal mailbox independent of the best-effort activity feed.
struct Helper(Arc<Context>);
impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.0.host.remove(&self.0.actor);
    }
}

// A single mailbox serializes sends and deletion. The actor starts the
// provider on first use, so creating an empty conversation is inexpensive.
struct Conversation {
    dirty: bool,
    /// Something other than a reply differs from what the screens show.
    changed: bool,
    queue: queue::Queue,
    /// The user pressed Stop during this turn.
    asked: bool,
    /// Recent sends by the key their screen gave them. Asking again after a
    /// lost answer must not send twice.
    sends: VecDeque<(String, Value)>,
    checkpoint: checkpoint::Checkpoint,
    summary: Value,
    messages: Vec<Value>,
    runtime: Session,
    source: Option<history::Source>,
    /// Where presses are kept that reach this conversation as prompts.
    stages: Option<Arc<crate::app_stages::Stages>>,
    /// Who waits for the end of the turn that runs, if it was spoken.
    outcome: Option<voice::Outcome>,
}
impl Conversation {
    fn pending(&self) -> bool {
        matches!(
            self.summary["status"].as_str(),
            Some("accepted" | "streaming")
        )
    }
    async fn receive(&mut self, event: Delivery) -> Option<usize> {
        if event.message.kind == "inbox.ready" {
            if event.from == self.runtime.agent && self.runtime.client.0.validate(&event).is_ok() {
                let payload = &event.message.payload;
                let origin = payload["origin"].as_str()?;
                // No controller fallback on disconnect or history eviction.
                let controller = self
                    .runtime
                    .origins
                    .iter()
                    .find(|(id, _, _)| id == origin)
                    .map(|(_, who, _)| who.clone())
                    .unwrap_or_default();
                let prompt = format!("Actor · {}", payload["kind"].as_str()?);
                self.answered((controller, prompt, json!({"origin":origin})));
            }
            return None;
        }
        if !self.pending() {
            return None;
        }
        let last = self.messages.last_mut()?;
        let (mut reply, offset) = self.runtime.receive(event, last).await?;
        if reply["status"] != "streaming"
            && let Some(source) = &mut self.source
        {
            let result = if reply["status"] == "stopped" {
                source.rewind().await
            } else {
                source.finish(reply["status"] == "completed").await
            };
            if result.is_err() {
                reply["status"] = json!("conflict");
            }
        }
        reply["timestamp"] = json!(now());
        let done = reply["status"] != "streaming";
        // Something else may still wait to be saved.
        self.dirty |= done;
        if done {
            self.summary["ended"] = reply["timestamp"].clone();
        }
        self.summary["status"] = reply["status"].clone();
        let status = reply["status"].as_str().unwrap_or_default().to_owned();
        *last = reply;
        // Match the native journal view. Keep the latest complete reply even
        // when older turns must leave the in-memory window.
        if done {
            let mut size = 0;
            for i in (0..self.messages.len()).rev() {
                let row = &self.messages[i];
                size += row["text"]
                    .as_str()
                    .or_else(|| row["prompt"].as_str())
                    .map_or(0, str::len);
                if size > 4 * 1024 * 1024 {
                    let drop = if row["text"].is_string() {
                        i + 1
                    } else {
                        i + 2
                    };
                    let drop = drop.min(self.messages.len().saturating_sub(2));
                    self.messages.drain(..drop);
                    self.summary["count"] = json!(self.messages.len() / 2);
                    break;
                }
            }
        }
        if done {
            self.settle(&status);
            let row = self.messages.iter().rev().nth(1);
            let line = row.and_then(|r| r["inbox"]["origin"].as_str());
            let line = line.or(self.summary["request"].as_str());
            self.over(line.unwrap_or_default(), status == "completed");
        }
        Some(offset)
    }
    async fn handle(&mut self, request: &Envelope) -> Value {
        let payload = &request.message.payload;
        match request.message.kind.as_str() {
            "chat.poll" => {
                if self.summary["request"].is_string()
                    && self.summary["request"] == payload["request"]
                {
                    self.messages
                        .last()
                        .map(|m| feed::part(m, payload["offset"].as_u64().unwrap_or(0) as usize))
                        .unwrap_or_else(|| json!({"status":"unknown"}))
                } else {
                    json!({"status":"unknown"})
                }
            }
            "chat.history" => self.history(payload),
            "chat.send" => {
                let prompt = payload["prompt"].as_str().unwrap_or_default().trim();
                if prompt.is_empty() {
                    return json!({"status":"invalid"});
                }
                let key = payload["key"].as_str();
                if let Some((_, reply)) = self.sends.iter().find(|(k, _)| Some(k.as_str()) == key) {
                    return reply.clone();
                }
                let reply = self.submit(payload, prompt, &request.from.id).await;
                if let Some(key) = key
                    && matches!(reply["status"].as_str(), Some("accepted" | "queued"))
                {
                    if self.sends.len() >= 32 {
                        self.sends.pop_front();
                    }
                    self.sends.push_back((key.to_owned(), reply.clone()));
                }
                reply
            }
            _ => self.steer(request).await,
        }
    }
    /// Send at once, or wait behind the turn that runs.
    async fn submit(&mut self, payload: &Value, prompt: &str, controller: &str) -> Value {
        if self.summary["status"] == "conflict" {
            return json!({"status":"conflict"});
        }
        if self.pending() || self.queue.flowing() {
            return self.enqueue(payload, prompt, controller);
        }
        if self.save().is_err() {
            return json!({"status":"busy"});
        }
        if !self.may_write(payload["writeTo"].as_str()) {
            return json!({"status":"conflict"});
        }
        self.say(prompt, controller, &Value::Null, false).await
    }
    async fn say(&mut self, prompt: &str, controller: &str, input: &Value, spoken: bool) -> Value {
        let Ok(mut reply) = self.runtime.send(prompt, controller, input).await else {
            return json!({"status":"unknown"});
        };
        if reply["status"] == "accepted" {
            if self.messages.is_empty() {
                self.summary["title"] = json!(
                    prompt
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(64)
                        .collect::<String>()
                );
            }
            if self.messages.len() >= 127 {
                self.messages.drain(..2);
            }
            let accepted = now();
            reply["acceptedAt"] = json!(accepted);
            let mut row = json!({"prompt":prompt,"timestamp":accepted});
            if !input.is_null() {
                row["inbox"] = input.clone();
            }
            if spoken {
                row["spoken"] = json!(true);
            }
            self.messages.push(row);
            self.messages.push(reply.clone());
            self.summary["updated"] = json!(accepted);
            self.summary["count"] = json!(self.messages.len() / 2);
            self.summary["request"] = reply["request"].clone();
            self.dirty = true;
            self.summary["status"] = reply["status"].clone();
        }
        reply
    }
    // Page by serialized bytes, even through a pair of very long messages.
    // Always leave room for the AOS envelope and authentication metadata.
    fn history(&self, query: &Value) -> Value {
        let end = query["before"]
            .as_u64()
            .map_or(self.messages.len(), |i| self.messages.len().min(i as usize));
        let offset = query["offset"].as_u64().unwrap_or(0) as usize;
        let mut rows = vec![];
        let mut bytes = 0;
        for message in self.messages[..end].iter().rev() {
            let mut row = feed::part(message, offset);
            if offset == 0 && row["next"].is_number() {
                // A live draft may grow while its snapshot is in flight.
                // Keep later deltas out of the prefix the viewer reassembles.
                row["units"] = json!(message["text"].as_str().unwrap().encode_utf16().count());
            }
            bytes += row.to_string().len() + 1;
            if !rows.is_empty() && bytes > 48 * 1024 {
                break;
            }
            rows.push(row);
            if offset > 0 {
                break;
            }
        }
        rows.reverse();
        json!({"chat":self.summary,"before":end-rows.len(),"messages":rows,"queue":self.queue.view()})
    }
    async fn close(&mut self) {
        let _ = self
            .runtime
            .host
            .service
            .stop(&self.runtime.agent.address)
            .await;
    }
}
