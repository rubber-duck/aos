//! Only authenticated browser controllers get grants. Each connection gets
//! the factories and the conversation actors belonging to its HTTP login.
use super::*;
use crate::delivery::Delivery;
use smol::channel::{Receiver, bounded};

pub(super) struct Endpoint {
    pub(super) actor: Arc<Context>,
    access: InitialGrant,
    bindings: BTreeMap<String, String>,
    library: Option<InitialGrant>,
    library_bindings: BTreeMap<String, String>,
    shutdown: Option<Receiver<Delivery>>,
}

fn messages(actions: &[(&str, Value)]) -> BTreeMap<String, Value> {
    actions
        .iter()
        .map(|(name, shape)| {
            (
                name.to_string(),
                schema::definition(&["incoming"], shape.clone(), name),
            )
        })
        .chain(std::iter::once(("chat.result".into(), result_schema())))
        .collect()
}

impl Endpoint {
    fn new(
        actor: Arc<Context>,
        actions: &[(&str, Value)],
        shutdown: Option<Receiver<Delivery>>,
    ) -> Result<Self> {
        let actions: Vec<_> = actions
            .iter()
            .map(|(name, _)| *name)
            .chain(["discover", "describe"])
            .collect();
        let access = actor_role(&actor.host, &actor.actor, "chat-client", &actions)?;
        Ok(Self {
            actor,
            access,
            bindings: BTreeMap::new(),
            library: None,
            library_bindings: BTreeMap::new(),
            shutdown,
        })
    }
    fn grant(&mut self, subject: &str) -> Result<()> {
        let binding = self.access.install(
            &mut self.actor.host.authorization.policy.lock().unwrap(),
            subject,
        )?;
        self.bindings.insert(subject.into(), binding.id);
        Ok(())
    }
    fn grant_library(&mut self, subject: &str) -> Result<()> {
        let grant = self
            .library
            .as_ref()
            .ok_or("Missing provider history role")?;
        let binding = grant.install(
            &mut self.actor.host.authorization.policy.lock().unwrap(),
            subject,
        )?;
        self.library_bindings.insert(subject.into(), binding.id);
        Ok(())
    }
    fn revoke(&mut self, subject: &str) {
        if let Some(binding) = self.library_bindings.remove(subject) {
            let _ = self
                .actor
                .host
                .authorization
                .policy
                .lock()
                .unwrap()
                .revoke_authorized("$host", &binding, true);
        }
        if let Some(binding) = self.bindings.remove(subject) {
            let _ = self
                .actor
                .host
                .authorization
                .policy
                .lock()
                .unwrap()
                .revoke_authorized("$host", &binding, true);
        }
    }
}
impl Drop for Endpoint {
    fn drop(&mut self) {
        let mut policy = self.actor.host.authorization.policy.lock().unwrap();
        for binding in self.bindings.values().chain(self.library_bindings.values()) {
            let _ = policy.revoke_authorized("$host", binding, true);
        }
        drop(policy);
        if let Some(channel) = &self.shutdown {
            channel.close();
        } else {
            let _ = self.actor.host.remove(&self.actor.actor);
        }
    }
}

/// What reaches a conversation from the host itself, without a message.
pub(super) enum Input {
    /// Whose hand it was, the words for the agent, and what they are about.
    Answer((String, String, Value)),
    Decision(Box<Envelope>),
    Spoken(voice::Spoken),
    /// The voice agent looks back at what was said here.
    Recall(smol::channel::Sender<Value>),
}

pub(super) struct Room {
    _membership: crate::authorization::access::Membership,
    pub(super) login: String,
    pub(super) endpoint: Endpoint,
    pub(super) feed: feed::Feed,
    pub(super) summary: Value,
    pub(super) row: Value,
    pub(super) change: u64,
    pub(super) inputs: smol::channel::Sender<Input>,
    /// The voice conversation whose partner this is. It hears of every turn.
    pub(super) voice: Option<voice::Outcome>,
    /// Wakes the conversation when a screen of its login has gone.
    nudge: smol::channel::Sender<()>,
}
#[cfg(test)]
impl Room {
    pub(super) fn for_test(login: &str, actor: Arc<Context>) -> Self {
        Self {
            _membership: crate::authorization::access::Membership::for_test(&actor.host),
            login: login.into(),
            endpoint: Endpoint::new(actor, &[], None).unwrap(),
            feed: Default::default(),
            summary: Default::default(),
            row: Default::default(),
            change: 0,
            inputs: bounded(1).0,
            voice: None,
            nudge: bounded(1).0,
        }
    }
}
#[derive(Default)]
pub(super) struct Directory {
    factories: Vec<Endpoint>,
    history_logins: std::collections::BTreeSet<String>,
    pub(super) workspaces: BTreeMap<String, String>,
    pub(super) loaded: std::collections::BTreeSet<String>,
    pub(super) clients: BTreeMap<String, String>,
    pub(super) rooms: BTreeMap<String, Room>,
    pub(super) viewers: BTreeMap<String, agents::Viewer>,
    /// When the result ended that the user last looked at, by conversation.
    pub(super) seen: BTreeMap<String, u64>,
    pub(super) changes: u64,
    pub(super) traffic: traffic::Traffic,
}

impl Chat {
    pub(super) fn factory(self: &Arc<Self>, host: &Arc<Host>, provider: Entry) -> Result<()> {
        let actions = &[
            (
                "chat.options",
                schema::object(json!({"refresh":{"type":"boolean"}}), &[]),
            ),
            (
                "chat.create",
                schema::object(
                    json!({
                        "model":{"type":"string","maxLength":64},"effort":{"type":"string","maxLength":24}
                    }),
                    &["model", "effort"],
                ),
            ),
        ];
        let mut all = actions.to_vec();
        all.extend([
            ("chat.library",schema::object(json!({
                "offset":{"type":"integer","minimum":0,"maximum":1000000},
                "query":{"type":"string","maxLength":100}
            }),&[])),
            ("chat.resume",schema::object(json!({
                "id":{"type":"string","pattern":"^[0-9a-f-]{36}$"},
                "mode":{"enum":["copy","original"]},
                "model":{"type":"string","maxLength":64},"effort":{"type":"string","maxLength":24}
            }),&["id","mode","model","effort"])),
        ]);
        let (actor, inbox) = host.register_with_authority(
            &host.address(&provider.id),
            false,
            schema::description("chat-provider", "Chat provider", messages(&all)),
            json!({}),
            false,
        )?;
        let mut endpoint = Endpoint::new(actor.clone(), actions, None)?;
        endpoint.library = Some(actor_role(
            host,
            &actor.actor,
            "chat-library",
            &["chat.library", "chat.resume"],
        )?);
        self.directory.lock().unwrap().factories.push(endpoint);
        let chat = self.clone();
        smol::spawn(async move {
            // The factory mailbox serializes refreshes and coalesces cache misses.
            let mut options = options::Cache::default();
            while let Ok(request) = inbox.recv().await {
                if let Err(e) = actor.validate(&request) {
                    actor.error(&request, "invalid-message", e);
                    continue;
                }
                let payload = &request.message.payload;
                let kind = request.message.kind.as_str();
                if matches!(kind, "chat.library" | "chat.resume")
                    && !chat.can_read_history(&request.from.id)
                {
                    actor.error(&request, "denied", "Provider history is private");
                    continue;
                }
                if kind == "chat.library" {
                    let result = history::list(&provider.package, payload, chat.fixture)
                        .await
                        .unwrap_or_else(|_| json!({"status":"unavailable"}));
                    let _ = actor.reply(&request, "chat.result", result);
                    continue;
                }
                let current = options
                    .get(&chat, &provider, payload["refresh"] == true)
                    .await;
                let result = match request.message.kind.as_str() {
                    "chat.options" => current.clone(),
                    "chat.create" | "chat.resume" if current["status"] != "ready" => {
                        json!({"status":"unavailable"})
                    }
                    "chat.create" | "chat.resume" if options::allows(current, payload) => chat
                        .create(&provider, &request)
                        .await
                        .unwrap_or_else(|_| json!({"status":"unavailable"})),
                    _ => json!({"status":"invalid"}),
                };
                let _ = actor.reply(&request, "chat.result", result);
            }
        })
        .detach();
        Ok(())
    }

    pub fn allow_history(&self, login: &str) {
        self.directory
            .lock()
            .unwrap()
            .history_logins
            .insert(login.to_owned());
    }
    pub(super) fn can_read_history(&self, subject: &str) -> bool {
        let d = self.directory.lock().unwrap();
        d.clients
            .get(subject)
            .is_some_and(|login| d.history_logins.contains(login))
    }
    pub fn connect(&self, subject: &str, login: &str, workspace: &str) -> Result<()> {
        let mut d = self.directory.lock().unwrap();
        if d.clients.contains_key(subject) {
            return Err("Duplicate controller".into());
        }
        let result = (|| {
            let library = d.history_logins.contains(login);
            for f in &mut d.factories {
                f.grant(subject)?;
                if library {
                    f.grant_library(subject)?;
                }
            }
            for room in d.rooms.values_mut().filter(|r| r.login == login) {
                room.endpoint.grant(subject)?;
            }
            Ok(())
        })();
        if result.is_err() {
            d.revoke(subject);
        } else {
            d.clients.insert(subject.into(), login.into());
            d.workspaces.insert(login.into(), workspace.into());
        }
        result
    }
    pub fn disconnect(&self, subject: &str) {
        self.directory.lock().unwrap().revoke(subject);
    }
    pub fn expire(&self, login: &str) {
        let mut d = self.directory.lock().unwrap();
        d.history_logins.remove(login);
        d.workspaces.remove(login);
        d.loaded.remove(login);
        d.clients.retain(|_, owner| owner != login);
        d.rooms.retain(|_, r| r.login != login);
    }
    pub fn list(&self, subject: &str) -> Value {
        let d = self.directory.lock().unwrap();
        let mut chats: Vec<_> = d
            .rooms
            .values()
            .filter(|r| d.clients.get(subject) == Some(&r.login))
            .map(|r| &r.summary)
            .collect();
        chats.sort_by_key(|s| std::cmp::Reverse(s["updated"].as_u64()));
        if d.clients
            .get(subject)
            .is_some_and(|login| d.history_logins.contains(login))
        {
            json!({"chats":chats,"library":true})
        } else {
            json!({"chats":chats})
        }
    }
    async fn create(self: &Arc<Self>, provider: &Entry, request: &Envelope) -> Result<Value> {
        let (login, workspace) = self.workspace(&request.from.id)?;
        self.resume(&request.from.id, &login, &workspace).await?;
        {
            let d = self.directory.lock().unwrap();
            if d.rooms.len() >= 48 || d.rooms.values().filter(|r| r.login == login).count() >= 24 {
                return Ok(json!({"status":"limit"}));
            }
        }
        let settings = &request.message.payload;
        let source = if request.message.kind == "chat.resume" {
            let source_id = &settings["id"];
            let mode = &settings["mode"];
            {
                let d = self.directory.lock().unwrap();
                if let Some(room) = d.rooms.values().find(|r| {
                    r.login == login
                        && r.summary["provider"] == provider.id
                        && &r.summary["source"] == source_id
                        && &r.summary["mode"] == mode
                }) {
                    return Ok(json!({"status":"existing","chat":room.summary}));
                }
            }
            match history::Source::load(&provider.package, settings, self.fixture).await {
                Ok(s) => Some(s),
                Err(_) => return Ok(json!({"status":"unavailable"})),
            }
        } else {
            None
        };
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
        let id = format!("{:016x}", u64::from_le_bytes(bytes));
        let mut summary = json!({"id":id,"provider":provider.id,"model":settings["model"],"effort":settings["effort"],
            "title":"New chat","updated":now(),"status":"ready","count":0});
        if let Some(source) = &source {
            source.describe(&mut summary);
        }
        let transcript = source
            .as_ref()
            .map(|s| s.messages.clone())
            .unwrap_or_default();
        let checkpoint =
            self.checkpoint(&workspace, &id, &self.slots[&provider.id].build.package, 0);
        self.install(
            &login,
            &request.from.id,
            summary,
            transcript,
            source,
            checkpoint,
            Default::default(),
        )
        .await
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn install(
        self: &Arc<Self>,
        login: &str,
        subject: &str,
        summary: Value,
        transcript: Vec<Value>,
        source: Option<history::Source>,
        checkpoint: checkpoint::Checkpoint,
        queue: queue::Queue,
    ) -> Result<Value> {
        let login = login.to_owned();
        let provider = summary["provider"].as_str().ok_or("Missing provider")?;
        let id = summary["id"].as_str().ok_or("Missing session")?.to_owned();
        let address = self
            .runtime
            .driver
            .host
            .address(&format!("{provider}/{id}"));
        let prompt = json!({"type":"string","minLength":1,"maxLength":8192});
        let source_id = json!({"type":"string","pattern":"^[0-9a-f-]{36}$"});
        let item = json!({"type":"string","pattern":"^[0-9a-f]{16}$"});
        let actions = &[
            (
                "chat.send",
                schema::object(
                    json!({"prompt":prompt,"writeTo":source_id,"key":{"type":"string","minLength":1,"maxLength":64}}),
                    &["prompt"],
                ),
            ),
            (
                "chat.stop",
                schema::object(
                    json!({"request":{"type":"string","minLength":1,"maxLength":256}}),
                    &["request"],
                ),
            ),
            (
                "chat.queue.open",
                schema::object(json!({"id":item}), &["id"]),
            ),
            (
                "chat.queue.change",
                schema::object(
                    json!({"id":item,"prompt":prompt,"writeTo":source_id}),
                    &["id"],
                ),
            ),
            (
                "chat.queue.remove",
                schema::object(json!({"id":item}), &["id"]),
            ),
            (
                "chat.queue.now",
                schema::object(json!({"id":item,"writeTo":source_id}), &["id"]),
            ),
            ("chat.queue.resume", schema::object(json!({}), &[])),
            (
                "chat.poll",
                schema::object(
                    json!({"request":{"type":"string","minLength":1,"maxLength":256},"offset":{"type":"integer","minimum":0}}),
                    &["request"],
                ),
            ),
            (
                "chat.history",
                schema::object(
                    json!({"before":{"type":"integer","minimum":0},"offset":{"type":"integer","minimum":0}}),
                    &[],
                ),
            ),
            (
                "chat.subscribe",
                schema::object(
                    json!({"callbackId":{"type":"string","minLength":1,"maxLength":256},"listener":{"type":"string","minLength":1,"maxLength":256},"after":{"type":"string","maxLength":512}}),
                    &["listener", "callbackId"],
                ),
            ),
            (
                "chat.unsubscribe",
                schema::object(
                    json!({"listener":{"type":"string","minLength":1,"maxLength":256}}),
                    &["listener"],
                ),
            ),
            ("chat.delete", schema::object(json!({}), &[])),
        ];
        let (sender, inbox) = bounded(aos_core::MAILBOX_CAPACITY);
        let native = NativeProtocol {
            managed: checkpoint.agent(),
            messages: messages(actions),
            inbox: sender,
        };
        let session = self
            .open(&address, &summary, native, &checkpoint, source.as_ref())
            .await?;
        let (inputs, told) = smol::channel::unbounded();
        let (nudge, nudged) = bounded(1);
        let stoppable = session.stoppable;
        let mut conversation = Conversation {
            queue,
            changed: false,
            asked: false,
            sends: Default::default(),
            dirty: checkpoint.version == 0 || checkpoint.interrupted,
            checkpoint,
            summary: summary.clone(),
            runtime: session,
            source,
            stages: self.stages.get().cloned(),
            outcome: None,
            messages: transcript,
        };
        if stoppable {
            conversation.summary["stop"] = json!(true);
        }
        if !conversation.queue.items().is_empty() {
            conversation.touch();
        }
        let created = conversation.summary.clone();
        let installation = (|| {
            let child = self.runtime.service.context(&address)?;
            let mut endpoint = Endpoint::new(child.clone(), actions, Some(inbox.clone()))?;
            // Launch crossed an await. Recheck login and capacity under the directory lock.
            let mut d = self.directory.lock().unwrap();
            if d.clients.get(subject) != Some(&login)
                || d.rooms.contains_key(&id)
                || d.rooms.len() >= 48
                || d.rooms.values().filter(|r| r.login == login).count() >= 24
            {
                return Err("Chat unavailable".to_string());
            }
            for (subject, owner) in &d.clients {
                if owner == &login {
                    endpoint.grant(subject)?;
                }
            }
            let host = &child.host;
            let membership = host
                .authorization
                .access
                .get()
                .ok_or("Missing access service")?
                .enroll(
                    host,
                    &login,
                    &child.actor,
                    if summary["mode"] == "original" {
                        conversation.source.as_ref().map(|_| {
                            json!([provider, self.slots[provider].build.id, summary["source"]])
                                .to_string()
                        })
                    } else {
                        Some(
                            json!([
                                "aos-chat",
                                conversation.checkpoint.record.key,
                                self.slots[provider].build.id
                            ])
                            .to_string(),
                        )
                    },
                )?;
            let decisions = inputs.clone();
            membership.decisions(move |event| {
                let _ = decisions.try_send(Input::Decision(Box::new(event)));
            })?;
            conversation.save()?;
            d.changes += 1;
            let change = d.changes;
            d.rooms.insert(
                id.clone(),
                Room {
                    _membership: membership,
                    feed: Default::default(),
                    login: login.clone(),
                    endpoint,
                    summary: conversation.summary.clone(),
                    row: agents::row(&conversation),
                    change,
                    inputs,
                    voice: None,
                    nudge,
                },
            );
            d.wake(&login);
            Ok(child)
        })();
        let child = match installation {
            Ok(child) => child,
            Err(error) => {
                conversation.close().await;
                return Err(error);
            }
        };
        if let Some(stages) = self.stages.get()
            && let Err(error) = self
                .workspace(subject)
                .and_then(|(_, workspace)| stages.adopt(&workspace, &child.actor))
        {
            eprintln!("A conversation lost its Stages: {error}");
        }
        let chat = self.clone();
        smol::spawn(async move {
            let mut deleted = false;
            loop {
                // Native commands, agent output and completion wake the same
                // serialized conversation, even with no attached viewer.
                if conversation.queue.abandon(|who| chat.authorized(&id, who)) {
                    conversation.touch();
                }
                if conversation.deliver().await {
                    let _ = conversation.save();
                    if conversation.pending() {
                        conversation.changed = false;
                        chat.update(&id, &conversation, Some(0));
                    }
                }
                if std::mem::take(&mut conversation.changed) {
                    chat.update(&id, &conversation, None);
                }
                let next = smol::future::or(
                    async { inbox.recv().await.ok().map(|m| Ok((true, m))) },
                    smol::future::or(
                        async {
                            smol::future::or(
                                conversation.runtime.inbox.recv(),
                                conversation.runtime.events.recv(),
                            )
                            .await
                            .ok()
                            .map(|m| Ok((false, m)))
                        },
                        smol::future::or(
                            async {
                                let Ok(input) = told.recv().await else {
                                    return std::future::pending().await;
                                };
                                Some(Err(Some(input)))
                            },
                            async {
                                if nudged.recv().await.is_err() {
                                    return std::future::pending().await;
                                }
                                Some(Err(None))
                            },
                        ),
                    ),
                )
                .await;
                let (command, request) = match next {
                    Some(Ok(message)) => message,
                    Some(Err(input)) => {
                        match input {
                            Some(Input::Answer(answer)) => conversation.answered(answer),
                            Some(Input::Decision(event)) => {
                                let payload = &event.message.payload;
                                let prompt = format!(
                                    "Access · {} {}",
                                    payload["role"].as_str().unwrap(),
                                    payload["status"].as_str().unwrap()
                                );
                                // An approval belongs to the requesting tab, never
                                // the approver or the most recent user prompt.
                                let controller = conversation
                                    .runtime
                                    .origins
                                    .iter()
                                    .find(|(origin, _, _)| origin == &event.correlation)
                                    .map(|(_, controller, _)| controller.clone())
                                    .unwrap_or_default();
                                conversation.answered((
                                    controller,
                                    prompt,
                                    json!({"events":[event], "decision":true}),
                                ));
                            }
                            // Access can end while the words are on their way.
                            Some(Input::Spoken(words)) => {
                                if chat.may_send(&id, &words.controller) {
                                    conversation.hear(words);
                                }
                            }
                            Some(Input::Recall(to)) => {
                                let _ = to.try_send(history::context(&conversation.messages));
                                continue;
                            }
                            None => continue,
                        }
                        let _ = conversation.save();
                        continue;
                    }
                    None => break,
                };
                if !command {
                    if let Some(offset) = conversation.receive(request).await {
                        // Only storage failures need a retry timer.
                        while conversation.save().is_err() && !inbox.is_closed() {
                            smol::Timer::after(std::time::Duration::from_secs(1)).await;
                        }
                        conversation.changed = false;
                        chat.update(&id, &conversation, Some(offset));
                        if !conversation.pending() {
                            chat.report(&id, &mut conversation);
                        }
                    }
                    continue;
                }
                // The JS host validated this delivery before handing it to
                // NativeProtocol. Cancellation can still race the second queue.
                if let Err(e) = child
                    .host
                    .authorization
                    .deliveries
                    .ensure(&child.actor, &request)
                {
                    child.error(&request, "invalid-message", e);
                    continue;
                }
                if !chat.authorized(&id, &request.from.id) {
                    child.error(&request, "denied", "Chat unavailable");
                    continue;
                }
                if matches!(
                    request.message.kind.as_str(),
                    "chat.subscribe" | "chat.unsubscribe"
                ) {
                    match chat.subscribe(&id, &conversation, &request) {
                        Ok(payload) => {
                            let _ = child.reply(&request, "chat.result", payload);
                        }
                        Err(e) => child.error(&request, "subscription", e),
                    }
                    continue;
                }
                if request.message.kind == "chat.delete" {
                    if let Err(e) = conversation.checkpoint.delete() {
                        child.error(&request, "checkpoint", e);
                        continue;
                    }
                    deleted = true;
                    {
                        let mut d = chat.directory.lock().unwrap();
                        if let Some(room) = d.rooms.remove(&id) {
                            d.seen.remove(&id);
                            d.wake(&room.login);
                        }
                    }
                    let _ = child.reply(&request, "chat.result", json!({"status":"deleted"}));
                    break;
                }
                let result = conversation.handle(&request).await;
                if let Err(e) = conversation.save() {
                    child.error(&request, "checkpoint", e);
                    continue;
                }
                if request.message.kind == "chat.send" && result["status"] == "accepted" {
                    chat.update(&id, &conversation, Some(0));
                }
                let _ = child.reply(&request, "chat.result", result);
            }
            let agent = conversation.checkpoint.agent();
            let home = conversation.checkpoint.home();
            conversation.close().await;
            if deleted {
                let _ = std::fs::remove_dir_all(home);
                let _ = agent.db.remove(&agent.key);
            }
        })
        .detach();
        Ok(json!({"status":"created","chat":created}))
    }
    /// Whether this exact registration is a conversation that takes prompts.
    pub fn holds(&self, agent: &ActorRef) -> bool {
        let d = self.directory.lock().unwrap();
        d.rooms.values().any(|r| &r.endpoint.actor.actor == agent)
    }
    /// How the user knows the agent of a conversation: its provider and title.
    pub fn known_as(&self, address: &str) -> Option<(String, String)> {
        let d = self.directory.lock().unwrap();
        let mut rooms = d.rooms.values();
        let room = rooms.find(|r| r.endpoint.actor.actor.address == address)?;
        let provider = room.summary["provider"].as_str()?;
        let entry = self.catalog.iter().find(|e| e["id"] == provider);
        let label = entry.and_then(|e| e["label"].as_str()).unwrap_or(provider);
        let title = room.summary["title"].as_str().unwrap_or_default();
        Some((label.into(), title.into()))
    }
    pub fn answer(&self, agent: &ActorRef, controller: &str, prompt: String, event: Envelope) {
        let mut d = self.directory.lock().unwrap();
        let Some(room) = d.rooms.values().find(|r| &r.endpoint.actor.actor == agent) else {
            return;
        };
        let stage = event.from.address.clone();
        let answer = (controller.to_owned(), prompt, json!({"events":[event]}));
        if room.inputs.try_send(Input::Answer(answer)).is_ok() {
            // Without a controller it was not the user.
            let namespace = &self.runtime.driver.host.namespace;
            d.show_answer(namespace, &stage, &agent.address, !controller.is_empty());
        }
    }
    /// Tell every screen of this login. Without an offset the reply is the same.
    fn update(&self, id: &str, conversation: &Conversation, offset: Option<usize>) {
        let mut d = self.directory.lock().unwrap();
        let Directory { rooms, changes, .. } = &mut *d;
        let Some(room) = rooms.get_mut(id) else {
            return;
        };
        room.summary = conversation.summary.clone();
        match offset {
            Some(offset) => room.feed.publish(conversation, offset),
            None => room.feed.refresh(conversation),
        }
        if room.describe(agents::row(conversation), changes) {
            let login = room.login.clone();
            d.wake(&login);
        }
    }
    fn authorized(&self, id: &str, subject: &str) -> bool {
        let d = self.directory.lock().unwrap();
        d.rooms
            .get(id)
            .is_some_and(|r| d.clients.get(subject) == Some(&r.login))
    }
}
impl Directory {
    fn revoke(&mut self, subject: &str) {
        self.clients.remove(subject);
        self.viewers.remove(subject);
        for f in &mut self.factories {
            f.revoke(subject);
        }
        for r in self.rooms.values_mut() {
            let _ = r.nudge.try_send(());
            r.feed.remove(subject);
            r.endpoint.revoke(subject);
        }
    }
}
