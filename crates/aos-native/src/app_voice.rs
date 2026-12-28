//! Single-operator voice gateway. Only the authenticated controller that
//! opened a conversation may update it. SDP goes to that caller alone.
use crate::{
    app::{LocalHost, actor_role},
    app_launch::{Call, Launches},
    app_stages::Stages,
    authorization::access::{Membership, REQUESTS},
    packages::Build,
    runtime::{Context, Result},
};
use aos_core::{ActorRef, Envelope, schema};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

const AGENT: &str = "/local/voice/codex";
pub const ACTIONS: [&str; 4] = [
    "voice.offer",
    "voice.connected",
    "voice.status",
    "voice.stop",
];

pub fn description(enabled: bool) -> Value {
    let mut messages = BTreeMap::new();
    if enabled {
        for action in ACTIONS {
            let args = if action == "voice.offer" {
                schema::object(
                    json!({"callbackId":{"type":"string","minLength":1,"maxLength":256},"sdp":{"type":"string","maxLength":32768,"minLength":1},"session":{"type":"string","maxLength":128,"minLength":1}}),
                    &["sdp", "callbackId"],
                )
            } else {
                schema::object(json!({}), &[])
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

struct Observation {
    callback: ActorRef,
    watch: Value,
    actor: ActorRef,
    session: String,
    revision: u64,
    gateway: Arc<Context>,
}
struct Agent {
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
    async fn stop(&mut self) {
        // Leave the login first. The next caller can be somebody else.
        self.presence = None;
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
            });
            let answer = self
                .call(kind, json!({"sdp":request.message.payload["sdp"]}))
                .await?;
            // Ignore queued updates covered by this snapshot, including teardown
            // of a previous conversation that used the same agent.
            let snapshot = source.state_view();
            if snapshot["state"]["voice"]["phase"] != "connecting" {
                return Err("Voice ended during setup".into());
            }
            self.observation.as_mut().unwrap().revision = snapshot["revision"].as_u64().unwrap();
            return Ok(json!({"sdp":answer["sdp"]}));
        }
        if self.owner.is_none() {
            return Ok(json!({"phase":"idle"}));
        }
        if kind == "voice.connected" {
            return self.call(kind, json!({})).await;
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
        Ok(Arc::new(Self(smol::lock::Mutex::new(Agent {
            host,
            build,
            fixture,
            owner: None,
            observation: None,
            launches,
            stages: None,
            presence: None,
        }))))
    }
    pub async fn show(&self, stages: Arc<Stages>) {
        self.0.lock().await.stages = Some(stages);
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
        let phase = if delta["baseRevision"] == watch.revision {
            watch.revision = revision;
            delta["set"]["voice"]["phase"].clone()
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
            snapshot.message.payload["state"]["voice"]["phase"].clone()
        };
        if phase != "idle" && phase != "failed" {
            return;
        }
        let callback = watch.callback.clone();
        let payload = json!({"session":watch.session,"phase":phase});
        if let Some(owner) = agent.owner.as_ref()
            && actor.host.owner_present(owner)
            && actor
                .host
                .authorization
                .require_message(&owner.id, &actor.actor, "voice.status")
                .is_ok()
        {
            let _ = actor
                .send_tracked(&callback, "voice.ended", payload, None)
                .await;
        }
        agent.stop().await;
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
