//! Single-operator voice gateway. Only the authenticated controller that
//! opened a conversation may update it. SDP goes to that caller alone.
//!
//! The voice speaks for the conversation in Chat that the message line names,
//! its partner. The voice agent cannot send there itself. It asks this gateway,
//! which does it for the caller, only while they talk and only for the partner.
use crate::{
    app::{LocalHost, actor_role},
    app_chat::Chat,
    app_launch::{Call, Launches},
    app_stages::Stages,
    authorization::access::{Membership, REQUESTS},
    packages::Build,
    runtime::{Context, Result},
};
use aos_core::{ActorRef, Envelope, schema};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Weak},
};

const AGENT: &str = "/local/voice/codex";
/// Where the voice agent reaches its partner.
const GATEWAY: &str = "voice";
const ASKS: [&str; 3] = ["voice.ask", "voice.work", "voice.history"];
pub const ACTIONS: [&str; 5] = [
    "voice.offer",
    "voice.connected",
    "voice.partner",
    "voice.status",
    "voice.stop",
];

pub fn description(enabled: bool) -> Value {
    let mut messages = BTreeMap::new();
    if enabled {
        // The conversation that the message line names, or nobody.
        let partner = json!({"type":["string","null"],"maxLength":128});
        for action in ACTIONS {
            let args = match action {
                "voice.offer" => schema::object(
                    json!({"callbackId":{"type":"string","minLength":1,"maxLength":256},"sdp":{"type":"string","maxLength":32768,"minLength":1},"session":{"type":"string","maxLength":128,"minLength":1},"partner":partner}),
                    &["sdp", "callbackId"],
                ),
                "voice.partner" => schema::object(json!({"partner":partner}), &["partner"]),
                _ => schema::object(json!({}), &[]),
            };
            messages.insert(
                action.into(),
                schema::definition(
                    &["incoming"],
                    args,
                    "Control this connection's Codex voice session",
                ),
            );
        }
        messages.insert(
            "voice.ended".into(),
            schema::definition(
                &["outgoing"],
                schema::object(
                    json!({"session":{"type":"string"},"phase":{"enum":["failed","idle"]}}),
                    &["session", "phase"],
                ),
                "Private terminal phase of the current browser voice connection",
            ),
        );
        messages.insert(
            "voice.turn".into(),
            schema::definition(
                &["outgoing"],
                schema::object(
                    json!({"session":{"type":"string"},"thinking":{"type":"boolean"}}),
                    &["session", "thinking"],
                ),
                "Whether the agent has the caller's words and has not answered yet",
            ),
        );
        messages.insert(
            "voice.lost".into(),
            schema::definition(
                &["outgoing"],
                schema::object(json!({"session":{"type":"string"}}), &["session"]),
                "The voice speaks for nobody in Chat any more, because the caller cannot send there",
            ),
        );
        messages.insert(
            "voice.result".into(),
            schema::definition(
                &["outgoing"],
                json!({"type":"object"}),
                "Private voice signaling result",
            ),
        );
    }
    schema::description("app-session", "Signed-in client build", messages)
}

fn gateway() -> Value {
    let shapes = [
        (
            json!({"agent":{"type":"string","maxLength":128},"prompt":{"type":"string","minLength":1,"maxLength":8192}}),
            &["agent", "prompt"][..],
            "Send what the caller said to the agent they are with. Taken is not done",
        ),
        (json!({}), &[], "What that agent does and waits for"),
        (json!({}), &[], "What was said in that conversation lately"),
    ];
    let messages = ASKS.into_iter().zip(shapes);
    let mut messages: BTreeMap<String, Value> = messages
        .map(|(name, (shape, required, note))| {
            let shape = schema::object(shape, required);
            (name.into(), schema::definition(&["incoming"], shape, note))
        })
        .collect();
    messages.insert(
        "voice.result".into(),
        schema::definition(&["outgoing"], json!({"type":"object"}), "What became of it"),
    );
    schema::description("voice", "The agent that a voice speaks for", messages)
}

struct Observation {
    callback: ActorRef,
    watch: Value,
    actor: ActorRef,
    session: String,
    revision: u64,
    gateway: Arc<Context>,
    /// What the caller's browser was told last.
    thinking: bool,
}
/// The conversation in Chat that this voice speaks for.
struct Partner {
    path: String,
    _follow: smol::Task<()>,
}
struct Agent {
    me: Weak<Voice>,
    chat: Option<(Arc<Chat>, ActorRef)>,
    /// Counts the conversations by voice. What belongs to one never reaches
    /// the next, and ends with it.
    talk: u64,
    partner: Option<Partner>,
    /// One for each message by voice that has no outcome yet.
    asked: Vec<smol::Task<()>>,
    host: Arc<LocalHost>,
    build: Build,
    fixture: bool,
    owner: Option<ActorRef>,
    observation: Option<Observation>,
    launches: Arc<Launches>,
    stages: Option<Arc<Stages>>,
    /// For the length of a conversation, the agent belongs to the caller's
    /// login and its messages reach the caller's browser. Neither outlives it.
    presence: Option<(Call, Membership)>,
}
impl Agent {
    fn path(&self) -> Option<&str> {
        self.partner.as_ref().map(|p| p.path.as_str())
    }
    async fn call(&self, kind: &str, payload: Value) -> Result<Value> {
        Ok(self
            .host
            .driver
            .call(AGENT, kind, payload, None)
            .await?
            .message
            .payload)
    }
    fn join(&mut self, controller: &str) -> Result<()> {
        let host = &self.host.driver.host;
        let Some(access) = host.authorization.access.get() else {
            return Ok(());
        };
        let agent = self.host.service.context(AGENT)?.actor.clone();
        let login = self.launches.login(controller).ok_or("Disconnected")?;
        // Approvals are saved for this operator and exact build. The next
        // conversation gets them back without asking again.
        let identity = json!(["aos-voice", self.build.id]).to_string();
        let membership = access.enroll(host, &login, &agent, Some(identity))?;
        let call = self
            .launches
            .call(&agent.id, controller)
            .ok_or("Disconnected")?;
        if let Some(stages) = &self.stages {
            stages.adopt(&self.launches.workspace(controller)?, &agent)?;
        }
        self.presence = Some((call, membership));
        Ok(())
    }
    /// What an agent in Chat does, if the caller can send to it now.
    fn work(&self, path: &str) -> Result<Value> {
        let (chat, _) = self.chat.as_ref().ok_or("No agents in Chat")?;
        chat.work(&self.owner.as_ref().ok_or("Nobody talks")?.id, path)
    }
    /// Speak for this conversation from now on. Without access it is nobody.
    fn follow(&mut self, path: &Value) -> Option<Value> {
        self.partner = None;
        let path = path.as_str()?.to_owned();
        let work = self.work(&path).ok()?;
        let (chat, _) = self.chat.clone()?;
        let owner = self.owner.as_ref()?.id.clone();
        let news = chat.follow(&owner, &path).ok()?;
        let (me, talk, of) = (self.me.clone(), self.talk, path.clone());
        let host = self.host.driver.host.clone();
        let follow = smol::spawn(async move {
            loop {
                // Access can also end while nothing happens there.
                let changed = host.authorization.policy.listen();
                let next = if chat.reaches(&owner, &of) {
                    let news = async { news.recv().await.ok().map(Some) };
                    let changed = async {
                        changed.await;
                        Some(None)
                    };
                    smol::future::or(news, changed).await
                } else {
                    None
                };
                let Some(voice) = me.upgrade() else { return };
                match next {
                    Some(None) => {}
                    Some(Some(news)) => voice.tell(talk, &of, news).await,
                    None => return voice.tell(talk, &of, json!({"outcome":"gone"})).await,
                }
            }
        });
        self.partner = Some(Partner {
            path,
            _follow: follow,
        });
        Some(work)
    }
    /// Who the voice agent asks for, if it may ask at all.
    fn asker(&self, from: &ActorRef) -> Result<(Arc<Chat>, String, String)> {
        let (chat, _) = self.chat.as_ref().ok_or("No agents in Chat")?;
        let owner = self.owner.as_ref().ok_or("Nobody talks")?;
        if &self.host.service.context(AGENT)?.actor != from {
            return Err("Only the voice agent can ask".into());
        }
        let partner = self.partner.as_ref().map(|p| p.path.clone());
        Ok((chat.clone(), owner.id.clone(), partner.unwrap_or_default()))
    }
    /// Tell the browser of the caller, as long as it may still ask.
    async fn show(&self, kind: &str, mut payload: Value) {
        let (Some(owner), Some(watch)) = (&self.owner, &self.observation) else {
            return;
        };
        let session = &watch.gateway;
        payload["session"] = json!(watch.session);
        if session.host.owner_present(owner)
            && session
                .host
                .authorization
                .require_message(&owner.id, &session.actor, "voice.status")
                .is_ok()
        {
            let _ = session
                .send_tracked(&watch.callback, kind, payload, None)
                .await;
        }
    }
    async fn stop(&mut self) {
        // Leave the login first. The next caller can be somebody else.
        self.presence = None;
        self.partner = None;
        self.asked.clear();
        if let Some(stages) = &self.stages
            && let Ok(agent) = self.host.service.context(AGENT)
        {
            stages.release(&agent.actor);
        }
        if let Some(watch) = self.observation.take() {
            let _ = watch
                .gateway
                .call(
                    &watch.actor,
                    "_unobserve",
                    json!({"watch":watch.watch}),
                    None,
                )
                .await;
        }
        if self.owner.take().is_some() && self.call("voice.stop", json!({})).await.is_err() {
            // Never hand a partially closed provider to a different controller.
            let _ = self.host.service.stop(AGENT).await;
        }
    }
    async fn handle(&mut self, actor: &Arc<Context>, request: &Envelope) -> Result<Value> {
        let kind = request.message.kind.as_str();
        if self
            .owner
            .as_ref()
            .is_some_and(|owner| owner != &request.from)
        {
            return Ok(json!({"phase":"busy"}));
        }
        if kind == "voice.stop" {
            self.stop().await;
            return Ok(json!({"phase":"idle"}));
        }
        if kind == "voice.offer" {
            if self.owner.is_some() {
                return Ok(json!({"phase":"busy"}));
            }
            let callback = crate::app::browser_callback(&actor.host, request, "voice-events")?;
            if self.host.service.context(AGENT).is_err() {
                let host = &actor.host;
                let mut grants = self.host.backend.clone();
                let mut options = json!({
                    "processService":"/local/os/process","readOnly":true,"toolProfile":"language-only","fixture":self.fixture,
                    "voice":{"browser":true,"audioService":"/local/os/audio","streamService":"/local/_streams"}
                });
                if host.authorization.access.get().is_some() {
                    // Finding these services allows nothing on them.
                    for (path, actions) in [
                        ("_registry", &["registry.describe"][..]),
                        ("shell", &[][..]),
                        ("stages", &[][..]),
                        ("_auth", &REQUESTS[..]),
                    ] {
                        let service = host.record(&host.address(path))?.actor;
                        let actions = [actions, &["discover", "describe"]].concat();
                        grants.push(actor_role(host, &service, "voice-agent", &actions)?);
                    }
                    options["voice"]["screen"] = json!({
                        "shell":host.address("shell"),"stages":host.address("stages"),"access":host.address("_auth")
                    });
                }
                if let Some((_, gateway)) = &self.chat {
                    let actions = [&ASKS[..], &["discover", "describe"]].concat();
                    grants.push(actor_role(host, gateway, "voice-agent", &actions)?);
                    options["voice"]["partners"] = json!(gateway.address);
                }
                self.host
                    .service
                    .spawn_scoped(
                        AGENT.into(),
                        self.build.clone(),
                        options,
                        grants,
                        vec!["codex".into(), "codex-voice".into()],
                        None,
                    )
                    .await?;
            }
            if !actor.host.owner_present(&request.from) {
                return Err("Voice caller disconnected".into());
            }
            self.owner = Some(request.from.clone());
            self.talk += 1;
            self.join(&request.from.id)?;
            let session = request.message.payload["session"]
                .as_str()
                .unwrap_or(&request.id)
                .to_owned();
            let source = self.host.service.context(AGENT)?;

            let opened = actor
                .call(&source.actor, "_observe.state", json!({}), None)
                .await?;
            self.observation = Some(Observation {
                callback,
                watch: opened.message.payload["watch"].clone(),
                gateway: actor.clone(),
                actor: source.actor.clone(),
                session,
                revision: 0,
                thinking: false,
            });
            let mut offer = json!({"sdp":request.message.payload["sdp"]});
            if let Some(partner) = self.follow(&request.message.payload["partner"]) {
                offer["partner"] = partner;
            }
            let answer = self.call(kind, offer).await?;
            // Ignore queued updates covered by this snapshot, including teardown
            // of a previous conversation that used the same agent.
            let snapshot = source.state_view();
            if snapshot["state"]["voice"]["phase"] != "connecting" {
                return Err("Voice ended during setup".into());
            }
            self.observation.as_mut().unwrap().revision = snapshot["revision"].as_u64().unwrap();
            return Ok(json!({"sdp":answer["sdp"],"partner":self.path()}));
        }
        if self.owner.is_none() {
            return Ok(json!({"phase":"idle"}));
        }
        if kind == "voice.connected" {
            return self.call(kind, json!({})).await;
        }
        if kind == "voice.partner" {
            let partner = self.follow(&request.message.payload["partner"]);
            self.call(kind, json!({"partner":partner})).await?;
            return Ok(json!({"partner":self.path()}));
        }
        let status = self.call("voice.status", json!({})).await?;
        let phase = &status["phase"];
        if phase == "failed" || phase == "idle" {
            self.stop().await;
        }
        Ok(json!({"phase":phase}))
    }
}

pub struct Voice(smol::lock::Mutex<Agent>);
impl Voice {
    pub fn start(
        host: Arc<LocalHost>,
        bundle: PathBuf,
        fixture: bool,
        launches: Arc<Launches>,
    ) -> Result<Arc<Self>> {
        let build: Build = serde_json::from_slice(
            &std::fs::read(bundle.join("codex.json")).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        if build.package != "@aos/codex" || build.platform != "native" {
            return Err("Expected native Codex package".into());
        }
        Ok(Arc::new_cyclic(|me| {
            Self(smol::lock::Mutex::new(Agent {
                me: me.clone(),
                chat: None,
                talk: 0,
                partner: None,
                asked: Vec::new(),
                host,
                build,
                fixture,
                owner: None,
                observation: None,
                launches,
                stages: None,
                presence: None,
            }))
        }))
    }
    pub async fn show(
        self: &Arc<Self>,
        stages: Arc<Stages>,
        chat: Option<Arc<Chat>>,
    ) -> Result<()> {
        let mut agent = self.0.lock().await;
        agent.stages = Some(stages);
        let Some(chat) = chat else {
            return Ok(());
        };
        let host = &agent.host.driver.host;
        let (actor, inbox) = host.register_with_authority(
            &host.address(GATEWAY),
            false,
            gateway(),
            json!({}),
            false,
        )?;
        agent.chat = Some((chat, actor.actor.clone()));
        let me = agent.me.clone();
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
                let Some(voice) = me.upgrade() else { return };
                let actor = actor.clone();
                // An agent can take its time. The user can stop meanwhile.
                smol::spawn(async move { voice.serve(&actor, &request).await }).detach();
            }
        })
        .detach();
        Ok(())
    }
    /// Something the voice agent wants from its partner.
    async fn serve(&self, gateway: &Context, request: &Envelope) {
        let (talk, asker) = {
            let agent = self.0.lock().await;
            (agent.talk, agent.asker(&request.from))
        };
        let (chat, owner, path) = match asker {
            Ok(asker) => asker,
            Err(error) => return gateway.error(request, "denied", error),
        };
        let payload = &request.message.payload;
        let mut news = None;
        let result = match request.message.kind.as_str() {
            // Nobody else gets words that were meant for an earlier partner.
            "voice.ask" if payload["agent"] != json!(path) => Ok(json!({"status":"elsewhere"})),
            _ if path.is_empty() => Ok(json!({"status":"nobody"})),
            "voice.ask" => {
                let prompt = payload["prompt"].as_str().unwrap_or_default().trim();
                match chat.speak(&owner, &path, prompt).await {
                    Ok((status, outcome)) => {
                        news = Some(outcome);
                        Ok(status)
                    }
                    Err(error) => Err(error),
                }
            }
            "voice.work" => chat.work(&owner, &path),
            "voice.history" => {
                let said = chat.recall(&owner, &path).await;
                said.map(|said| json!({"messages":said}))
            }
            _ => return gateway.error(request, "unsupported", "Unsupported voice request"),
        };
        let mut result = result.unwrap_or_else(|_| json!({"status":"gone"}));
        result["agent"] = json!(path);
        let status = result["status"].as_str();
        let waits = matches!(status, Some("accepted" | "queued" | "held"));
        // The voice agent hears that it was taken before what came of it.
        let _ = gateway.reply(request, "voice.result", result);
        let Some(news) = news.filter(|_| waits) else {
            return;
        };
        let mut agent = self.0.lock().await;
        if agent.talk != talk || agent.owner.is_none() {
            return;
        }
        let me = agent.me.clone();
        agent.asked.retain(|task| !task.is_finished());
        agent.asked.push(smol::spawn(async move {
            let news = news.recv().await;
            let news = news.unwrap_or_else(|_| json!({"outcome":"removed"}));
            if let Some(voice) = me.upgrade() {
                voice.tell(talk, &path, news).await;
            }
        }));
    }
    /// The voice agent hears what became of an agent in Chat, as long as this
    /// conversation goes on and the caller can still send there.
    async fn tell(&self, talk: u64, path: &str, news: Value) {
        let mut agent = self.0.lock().await;
        if agent.talk != talk || agent.owner.is_none() {
            return;
        }
        let mut told = agent.work(path);
        if let Ok(work) = &mut told {
            if news["outcome"] == "asks" && work["asks"].is_null() {
                return;
            }
            for (name, value) in news.as_object().into_iter().flatten() {
                work[name] = value.clone();
            }
        } else if agent.path() == Some(path) {
            // This can run in the task of that partner, which ends when it is
            // dropped. So that comes last.
            let _old = agent.partner.take();
            let _ = agent
                .call("voice.partner", json!({"partner":null,"lost":path}))
                .await;
            agent.show("voice.lost", json!({})).await;
            return;
        }
        let gone = json!({"agent":path,"outcome":"gone"});
        let _ = agent.call("voice.news", told.unwrap_or(gone)).await;
    }
    pub async fn disconnect(&self, subject: &str) {
        let mut agent = self.0.lock().await;
        if agent
            .owner
            .as_ref()
            .is_some_and(|owner| owner.id == subject)
        {
            agent.stop().await;
        }
    }
    pub async fn changed(&self, actor: &Context, notice: &Envelope) {
        let mut agent = self.0.lock().await;
        let r = &notice.message.payload["record"];
        let delta = if r["type"] == "state.resync" {
            r
        } else {
            &r["payload"]
        };
        let Some(watch) = agent.observation.as_mut() else {
            return;
        };
        let Some(revision) = delta["revision"].as_u64() else {
            return;
        };
        if watch.watch != notice.message.payload["watch"]
            || watch.actor != notice.from
            || revision <= watch.revision
        {
            return;
        }
        let voice = if delta["baseRevision"] == watch.revision {
            watch.revision = revision;
            delta["set"]["voice"].clone()
        } else {
            let Ok(snapshot) = actor.call(&watch.actor, "get-state", json!({}), None).await else {
                return;
            };
            if snapshot.from != watch.actor {
                return;
            }
            watch.revision = snapshot.message.payload["revision"]
                .as_u64()
                .unwrap_or(revision);
            snapshot.message.payload["state"]["voice"].clone()
        };
        let phase = &voice["phase"];
        let ended = phase == "idle" || phase == "failed";
        // The state also changes for other reasons, and then says nothing here.
        let thinking = voice["thinking"].as_bool().unwrap_or(watch.thinking);
        if !ended && thinking == watch.thinking {
            return;
        }
        watch.thinking = thinking;
        let (kind, payload) = if ended {
            ("voice.ended", json!({"phase":phase}))
        } else {
            ("voice.turn", json!({"thinking":thinking}))
        };
        agent.show(kind, payload).await;
        if ended {
            agent.stop().await;
        }
    }
    pub async fn reply(&self, actor: &Arc<Context>, request: &Envelope) {
        let mut agent = self.0.lock().await;
        let reply = match agent.handle(actor, request).await {
            Ok(reply) => reply,
            Err(_) => {
                agent.stop().await;
                json!({"phase":"failed"})
            }
        };
        if actor.reply(request, "voice.result", reply).is_err()
            && agent.owner.as_ref() == Some(&request.from)
        {
            agent.stop().await;
        }
    }
}

#[cfg(test)]
mod tests;
