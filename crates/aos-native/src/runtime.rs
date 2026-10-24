use aos_core::{
    ActorRecord, ActorRef, Envelope, Feed, FeedKind, MAILBOX_CAPACITY, MAX_CONTROL_BYTES, Message,
    Pattern, Peer, Router, Selection, StateDelta, schema,
};
use serde_json::{Value, json};
use smol::channel::{Receiver, Sender, bounded};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::Duration;

pub type Result<T> = std::result::Result<T, String>;
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
pub async fn deadline<T>(
    duration: Duration,
    future: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    smol::future::race(future, async move {
        smol::Timer::after(duration).await;
        Err("deadline expired; outcome may be unknown".into())
    })
    .await
}
struct Pending {
    source: ActorRef,
    target: String,
    sender: Sender<Envelope>,
}
// Own the waiter for the entire request future, including cancellation at await.
struct PendingRequest<'a> {
    host: &'a Host,
    id: String,
}
impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        // Keep the same lock order as route so a late reply cannot slip between
        // removing its waiter and recording that the request has ended.
        let mut pending = self.host.pending.lock().unwrap();
        pending.remove(&self.id);
        let mut completed = self.host.completed_requests.lock().unwrap();
        if completed.len() == 256 {
            completed.pop_front();
        }
        completed.push_back(self.id.clone());
    }
}
#[derive(Clone)]
struct Mailbox {
    actor: ActorRef,
    sender: Sender<Envelope>,
}
pub struct Host {
    pub namespace: String,
    pub instance: String,
    router: Mutex<Router>,
    mailboxes: Mutex<BTreeMap<String, Mailbox>>,
    peers: Mutex<BTreeMap<String, Sender<Envelope>>>,
    pending: Mutex<BTreeMap<String, Pending>>,
    completed_requests: Mutex<VecDeque<String>>,
    sequence: AtomicU64,
    pub delivered: AtomicU64,
    pub rejected: AtomicU64,
}
impl Host {
    pub fn new(namespace: &str) -> Arc<Self> {
        let instance = format!("{}-{}", &namespace[1..], std::process::id());
        Arc::new(Self {
            namespace: namespace.into(),
            router: Mutex::new(
                Router::new(namespace, &instance).expect("valid launcher host namespace"),
            ),
            instance,
            mailboxes: Mutex::new(BTreeMap::new()),
            peers: Mutex::new(BTreeMap::new()),
            pending: Mutex::new(BTreeMap::new()),
            completed_requests: Mutex::new(VecDeque::new()),
            sequence: AtomicU64::new(0),
            delivered: AtomicU64::new(0),
            rejected: AtomicU64::new(0),
        })
    }
    pub fn namespaces(&self) -> Vec<String> {
        std::iter::once(self.namespace.clone())
            .chain(self.peers.lock().unwrap().keys().cloned())
            .collect()
    }
    pub fn address(&self, suffix: &str) -> String {
        format!("{}/{}", self.namespace, suffix.trim_start_matches('/'))
    }
    fn validate_description(description: &Value) -> Result<()> {
        schema::validate_description(description)?;
        if !jsonschema::is_valid(&schema::description_schema(), description) {
            return Err("invalid actor description".into());
        }
        for message in description["messages"].as_object().unwrap().values() {
            jsonschema::meta::validate(&message["schema"])
                .map_err(|e| format!("invalid payload schema: {e}"))?;
            jsonschema::validator_for(&message["schema"])
                .map_err(|e| format!("unsupported payload schema: {e}"))?;
        }
        Ok(())
    }
    pub fn register(
        self: &Arc<Self>,
        address: &str,
        system: bool,
        description: Value,
        state: Value,
    ) -> Result<(Arc<Context>, Receiver<Envelope>)> {
        Self::validate_description(&description)?;
        if !state.is_object() {
            return Err("inspection state must be an object".into());
        }
        let mut router = self.router.lock().unwrap();
        let actor = router.register(address, system, description)?;
        let (tx, rx) = bounded(MAILBOX_CAPACITY);
        self.mailboxes.lock().unwrap().insert(
            address.into(),
            Mailbox {
                actor: actor.clone(),
                sender: tx,
            },
        );
        drop(router);
        Ok((
            Arc::new(Context {
                host: self.clone(),
                actor,
                state: Mutex::new(state),
                revision: AtomicU64::new(0),
                feeds: Mutex::new(BTreeMap::new()),
                dropped: AtomicU64::new(0),
            }),
            rx,
        ))
    }
    pub fn records(&self) -> Vec<ActorRecord> {
        self.router.lock().unwrap().records()
    }
    pub fn record(&self, address: &str) -> Result<ActorRecord> {
        self.router
            .lock()
            .unwrap()
            .record(address)
            .cloned()
            .ok_or_else(|| format!("unknown local actor: {address}"))
    }
    pub fn update_description(&self, actor: &ActorRef, description: Value) -> Result<()> {
        Self::validate_description(&description)?;
        self.router
            .lock()
            .unwrap()
            .update_description(actor, description)
    }
    pub fn remove(&self, actor: &ActorRef) -> Result<()> {
        let mut router = self.router.lock().unwrap();
        router.remove(actor)?;
        if let Some(mailbox) = self.mailboxes.lock().unwrap().remove(&actor.address) {
            mailbox.sender.close();
        }
        Ok(())
    }
    pub fn choose_alias(&self, preferred: &str) -> Result<String> {
        self.router.lock().unwrap().choose_alias(preferred)
    }
    pub fn mount(&self, peer: Peer, sender: Sender<Envelope>) -> Result<()> {
        let mut peers = self.peers.lock().unwrap();
        if !peers.is_empty() {
            return Err("native slice supports one direct control peer per host".into());
        }
        self.router.lock().unwrap().mount(peer.clone())?;
        peers.insert(peer.alias, sender);
        Ok(())
    }
    pub fn peer(&self, alias: &str) -> Result<Peer> {
        self.router
            .lock()
            .unwrap()
            .peer(alias)
            .cloned()
            .ok_or("unknown host alias".into())
    }
    pub fn native_resource_name(&self, name: &str) -> Result<String> {
        let pattern = Pattern::parse(name)?;
        if !pattern.is_exact() {
            return Err("stream name must be exact".into());
        }
        self.peer(&pattern.host)?.translate(&self.namespace, name)
    }
    pub fn close_peer(&self, alias: &str) {
        self.peers.lock().unwrap().remove(alias);
    }
    pub fn disconnect(&self, alias: &str) {
        self.close_peer(alias);
        self.router.lock().unwrap().unmount(alias);
        self.pending
            .lock()
            .unwrap()
            .retain(|_, p| !p.target.starts_with(&format!("{alias}/")));
    }
    pub fn envelope(
        &self,
        from: &ActorRef,
        to: &str,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
        reply: bool,
    ) -> Envelope {
        let id = format!(
            "{}:{}",
            from.id,
            self.sequence.fetch_add(1, Ordering::Relaxed)
        );
        Envelope {
            correlation: cause.map_or_else(|| id.clone(), |e| e.correlation.clone()),
            causation: cause.map(|e| e.id.clone()),
            reply_to: if reply {
                cause.map(|e| e.id.clone())
            } else {
                None
            },
            id,
            from: from.clone(),
            to: to.into(),
            message: Message {
                kind: kind.into(),
                payload,
            },
        }
    }
    /// Core send selects/enqueues now. It never creates a waiter or gathers replies.
    pub fn route(&self, envelope: Envelope, peer: Option<&str>) -> Result<()> {
        if serde_json::to_vec(&envelope)
            .map_err(|e| e.to_string())?
            .len()
            > MAX_CONTROL_BYTES
        {
            return Err("control message exceeds 64 KiB".into());
        }
        let selection = {
            let router = self.router.lock().unwrap();
            let known = match peer {
                Some(alias) => router.is_remote(&envelope.from, alias),
                None => router.is_local(&envelope.from),
            };
            if !known || envelope.id.is_empty() || envelope.correlation.is_empty() {
                return Err("unknown sender or invalid message identity".into());
            }
            let selected = router.select(&envelope.to)?;
            if peer.is_some() && matches!(selected, Selection::Remote(_)) {
                return Err("cross-host relaying is outside this topology".into());
            }
            selected
        };
        if let Selection::Remote(alias) = selection {
            // Translation is fallible before enqueue, so one malformed protocol
            // field cannot terminate the shared link's background writer.
            let envelope = crate::wire::encode(envelope, &self.peer(&alias)?, &self.namespace)?;
            if serde_json::to_vec(&envelope)
                .map_err(|e| e.to_string())?
                .len()
                > MAX_CONTROL_BYTES
            {
                return Err("translated control message exceeds 64 KiB".into());
            }
            let sender = self
                .peers
                .lock()
                .unwrap()
                .get(&alias)
                .cloned()
                .ok_or("peer disconnected")?;
            return self.enqueue(&sender, envelope);
        }
        let Selection::Local(recipients) = selection else {
            unreachable!()
        };
        if envelope.reply_to.is_some() && !Pattern::parse(&envelope.to)?.is_exact() {
            return Err("replies need an exact destination".into());
        }
        if let Some(reply) = &envelope.reply_to {
            let mut pending = self.pending.lock().unwrap();
            if let Some(request) = pending.get(reply) {
                let host_error = envelope.message.kind == "error"
                    && envelope.message.payload["origin"] == "host"
                    && envelope.from.address
                        == format!("{}/_registry", Pattern::parse(&request.target)?.host);
                if (!host_error && request.target != envelope.from.address)
                    || request.source.address != envelope.to
                {
                    return Err("response does not match request participants".into());
                }
                let request = pending.remove(reply).unwrap();
                request
                    .sender
                    .try_send(envelope)
                    .map_err(|e| e.to_string())?;
                self.delivered.fetch_add(1, Ordering::Relaxed);
                return Ok(());
            }
            if self.completed_requests.lock().unwrap().contains(reply) {
                self.rejected.fetch_add(1, Ordering::Relaxed);
                return Ok(());
            }
            // A reply to a send without a request waiter is an ordinary message.
        }
        let mut failures = Vec::new();
        for target in recipients {
            let mut message = envelope.clone();
            message.to = target.address.clone();
            let mailbox = self.mailboxes.lock().unwrap().get(&target.address).cloned();
            let result = mailbox
                .filter(|mailbox| mailbox.actor == target)
                .ok_or("actor removed after selection".into())
                .and_then(|mailbox| self.enqueue(&mailbox.sender, message));
            if let Err(error) = result {
                failures.push(format!("{}: {error}", target.address));
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!("partial enqueue failure: {}", failures.join(", ")))
        }
    }
    fn enqueue(&self, sender: &Sender<Envelope>, envelope: Envelope) -> Result<()> {
        match sender.try_send(envelope) {
            Ok(()) => {
                self.delivered.fetch_add(1, Ordering::Relaxed);
                Ok(())
            }
            Err(error) => {
                self.rejected.fetch_add(1, Ordering::Relaxed);
                Err(format!("mailbox unavailable: {error}"))
            }
        }
    }
    pub fn receive(&self, envelope: Envelope, alias: &str) -> Result<()> {
        if !self.router.lock().unwrap().is_remote(&envelope.from, alias) {
            return Err("sender does not belong to connected host".into());
        }
        if let Err(error) = self.route(envelope.clone(), Some(alias)) {
            let registry = self.record(&self.address("_registry"))?;
            self.route(
                self.envelope(
                    &registry.actor,
                    &envelope.from.address,
                    "error",
                    json!({"code":"routing-failed","message":error,"origin":"host"}),
                    Some(&envelope),
                    true,
                ),
                None,
            )?;
        }
        Ok(())
    }
    pub async fn request(
        &self,
        from: &ActorRef,
        to: &str,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<Envelope> {
        if !Pattern::parse(to)?.is_exact() {
            return Err("request helper requires one exact actor; use send for patterns".into());
        }
        let envelope = self.envelope(from, to, kind, payload, cause, false);
        let id = envelope.id.clone();
        let (sender, receiver) = bounded(1);
        self.pending.lock().unwrap().insert(
            id.clone(),
            Pending {
                source: from.clone(),
                target: to.into(),
                sender,
            },
        );
        let _pending = PendingRequest { host: self, id };
        let result = match self.route(envelope, None) {
            Ok(()) => {
                deadline(REQUEST_TIMEOUT, async {
                    receiver
                        .recv()
                        .await
                        .map_err(|e| format!("request interrupted: {e}"))
                })
                .await
            }
            Err(error) => Err(error),
        };
        result.map_err(|error| format!("{kind} to {to}: {error}"))
    }
}

pub struct Context {
    pub host: Arc<Host>,
    pub actor: ActorRef,
    pub state: Mutex<Value>,
    pub revision: AtomicU64,
    pub feeds: Mutex<BTreeMap<FeedKind, Feed>>,
    pub dropped: AtomicU64,
}

impl Context {
    pub fn description(&self) -> Result<Value> {
        let record = self.host.record(&self.actor.address)?;
        if record.actor != self.actor {
            return Err("actor is no longer registered".into());
        }
        Ok(record.description)
    }
    pub fn update_description(&self, description: Value) -> Result<()> {
        self.host.update_description(&self.actor, description)
    }
    pub fn send(
        &self,
        to: &str,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<()> {
        self.host.route(
            self.host
                .envelope(&self.actor, to, kind, payload, cause, false),
            None,
        )
    }
    pub fn validate(&self, message: &Envelope) -> Result<()> {
        let description = self.description()?;
        let entry = &description["messages"][&message.message.kind];
        let incoming = entry["directions"]
            .as_array()
            .is_some_and(|d| d.iter().any(|v| v == "incoming"));
        if !incoming {
            return Err(format!(
                "unsupported incoming message: {}",
                message.message.kind
            ));
        }
        if !jsonschema::is_valid(&entry["schema"], &message.message.payload) {
            return Err("payload does not match the message JSON Schema".into());
        }
        Ok(())
    }
    pub fn reply(&self, request: &Envelope, kind: &str, payload: Value) -> Result<()> {
        self.host.route(
            self.host.envelope(
                &self.actor,
                &request.from.address,
                kind,
                payload,
                Some(request),
                true,
            ),
            None,
        )
    }
    pub fn error(&self, request: &Envelope, code: &str, error: impl ToString) {
        if request.reply_to.is_some() {
            return;
        }
        if let Err(error) = self.reply(
            request,
            "error",
            json!({"code":code,"message":error.to_string(),"origin":"actor"}),
        ) {
            eprintln!("{} could not report failure: {error}", self.actor.address);
        }
    }
    pub async fn request(
        &self,
        to: &str,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<Envelope> {
        self.host
            .request(&self.actor, to, kind, payload, cause)
            .await
    }
    pub async fn call(
        &self,
        to: &str,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<Envelope> {
        let reply = self.request(to, kind, payload, cause).await?;
        if reply.message.kind == "error" {
            return Err(format!(
                "{}: {}",
                reply.message.payload["code"], reply.message.payload["message"]
            ));
        }
        Ok(reply)
    }
    pub fn publish(&self, kind: &str, payload: Value, cause: &Envelope) {
        let feed = if kind == "state-changed" {
            FeedKind::State
        } else {
            FeedKind::Events
        };
        let destination = self
            .feeds
            .lock()
            .unwrap()
            .get(&feed)
            .and_then(Feed::destination)
            .cloned();
        if let Some(destination) = destination
            && self
                .host
                .route(
                    self.host.envelope(
                        &self.actor,
                        &destination.address,
                        kind,
                        payload,
                        Some(cause),
                        false,
                    ),
                    None,
                )
                .is_err()
        {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
    pub fn mutate_state(&self, cause: &Envelope, change: impl FnOnce(&mut Value)) {
        let mut state = self.state.lock().unwrap();
        let before = state.clone();
        change(&mut state);
        if before != *state {
            let base = self.revision.fetch_add(1, Ordering::Relaxed);
            let delta = StateDelta::between(base, &before, &state);
            self.publish("state-changed", json!(delta), cause);
        }
    }
    pub fn change_state(&self, state: Value, cause: &Envelope) {
        self.mutate_state(cause, |current| *current = state);
    }
    pub fn state_view(&self) -> Value {
        let state = self.state.lock().unwrap();
        let feeds = self.feeds.lock().unwrap();
        json!({"revision":self.revision.load(Ordering::Relaxed),"state":*state,
            "observation":{"state":feeds.get(&FeedKind::State).and_then(Feed::destination).is_some(),
            "events":feeds.get(&FeedKind::Events).and_then(Feed::destination).is_some(),
            "dropped":self.dropped.load(Ordering::Relaxed)}})
    }
    pub fn common(&self, request: &Envelope) -> Result<bool> {
        match request.message.kind.as_str() {
            "get-state" => self.reply(request, "state", self.state_view())?,
            "health" => self.reply(request, "healthy", json!({"status":if self.dropped.load(Ordering::Relaxed) == 0 && self.state.lock().unwrap()["phase"] != "failed" { "ok" } else { "degraded" }, "detail":"in-memory actor; no persistence or delivery durability"}))?,
            "subscribe" => {
                let kind = FeedKind::for_subscriber(&self.actor.address, &request.from.address)?;
                self.feeds.lock().unwrap().entry(kind).or_default().subscribe(&self.actor.address, kind, &request.from)?;
                self.reply(request, "subscribed", json!({"active":true}))?;
            }
            "unsubscribe" => {
                let kind = FeedKind::for_subscriber(&self.actor.address, &request.from.address)?;
                self.feeds.lock().unwrap().entry(kind).or_default().unsubscribe(&request.from)?;
                self.reply(request, "unsubscribed", json!({"active":false}))?;
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
}

pub fn start_standard(context: Arc<Context>, inbox: Receiver<Envelope>) {
    smol::spawn(async move {
        while let Ok(message) = inbox.recv().await {
            let result = context
                .validate(&message)
                .and_then(|()| context.common(&message));
            if let Err(error) = result {
                context.error(&message, "invalid-message", error);
            }
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;
    use aos_core::schema;

    #[test]
    fn cancelling_a_request_cleans_up_and_discards_its_late_reply() {
        smol::block_on(async {
            let host = Host::new("/test");
            let description =
                || schema::description("test", "Cancellation participant", Default::default());
            let (caller, caller_inbox) = host
                .register("/test/caller", false, description(), json!({}))
                .unwrap();
            let (target, target_inbox) = host
                .register("/test/target", false, description(), json!({}))
                .unwrap();
            for _ in 0..300 {
                let mut pending =
                    Box::pin(caller.request(&target.actor.address, "health", json!({}), None));
                assert!(smol::future::poll_once(pending.as_mut()).await.is_none());
                let request = target_inbox.try_recv().unwrap();
                assert_eq!(host.pending.lock().unwrap().len(), 1);
                drop(pending);
                assert!(host.pending.lock().unwrap().is_empty());
                target.reply(&request, "healthy", json!({})).unwrap();
                assert!(
                    caller_inbox.is_empty(),
                    "cancelled replies must not become new inbox messages"
                );
            }
            assert_eq!(host.completed_requests.lock().unwrap().len(), 256);
            assert!(
                caller
                    .request("/test/missing", "health", json!({}), None)
                    .await
                    .is_err()
            );
            assert!(host.pending.lock().unwrap().is_empty());
        });
    }

    #[test]
    fn bounded_routing_rejects_forged_origins_and_discards_late_replies() {
        let host = Host::new("/test");
        let description =
            || schema::description("test", "Routing boundary participant", Default::default());
        let (caller, caller_inbox) = host
            .register("/test/caller", false, description(), json!({}))
            .unwrap();
        let (target, target_inbox) = host
            .register("/test/target", false, description(), json!({}))
            .unwrap();
        let request = host.envelope(
            &caller.actor,
            &target.actor.address,
            "get-state",
            json!({}),
            None,
            false,
        );
        let mut forged = request.clone();
        forged.from.id = "self-asserted-id".into();
        assert!(host.route(forged, None).is_err());
        let oversized = host.envelope(
            &caller.actor,
            &target.actor.address,
            "get-state",
            json!({"value":"x".repeat(MAX_CONTROL_BYTES)}),
            None,
            false,
        );
        assert!(host.route(oversized, None).is_err());
        for _ in 0..MAILBOX_CAPACITY {
            host.route(request.clone(), None).unwrap();
        }
        assert!(host.route(request.clone(), None).is_err());
        assert_eq!(target_inbox.len(), MAILBOX_CAPACITY);
        let late = host.envelope(
            &target.actor,
            &caller.actor.address,
            "state",
            json!({}),
            Some(&request),
            true,
        );
        host.completed_requests
            .lock()
            .unwrap()
            .push_back(request.id.clone());
        host.route(late, None).unwrap();
        assert!(
            caller_inbox.is_empty(),
            "unmatched replies must not become actor requests"
        );
        assert_eq!(host.rejected.load(Ordering::Relaxed), 2);
    }
}

#[cfg(test)]
mod send_tests {
    use super::*;
    #[test]
    fn description_validation_and_address_reuse_preserve_actor_identity() {
        let host = Host::new("/test");
        let description = schema::description("test", "Identity boundary", Default::default());
        let (original, _) = host
            .register("/test/actor", false, description.clone(), json!({}))
            .unwrap();
        let mut invalid = description.clone();
        invalid["messages"]["health"]["schema"] = json!({"$ref":"#/$defs/missing"});
        assert!(original.update_description(invalid).is_err());
        assert_eq!(original.description().unwrap(), description);
        host.remove(&original.actor).unwrap();
        let (replacement, _) = host
            .register("/test/actor", false, description.clone(), json!({}))
            .unwrap();
        assert_ne!(original.actor.id, replacement.actor.id);
        assert!(original.description().is_err());
        assert!(original.update_description(description).is_err());
    }

    #[test]
    fn alias_expansion_respects_the_control_message_bound_before_enqueue() {
        let host = Host::new("/test");
        let (caller, _) = host
            .register(
                "/test/caller",
                false,
                schema::description("test", "Control size boundary", Default::default()),
                json!({}),
            )
            .unwrap();
        let (sender, receiver) = bounded(MAILBOX_CAPACITY);
        host.mount(
            Peer {
                alias: "/peer".into(),
                namespace: "/longer_native_peer_name".into(),
                instance: "other".into(),
                remote_alias: "/local".into(),
            },
            sender,
        )
        .unwrap();
        let mut envelope = host.envelope(
            &caller.actor,
            "/peer/actor",
            "message",
            json!({"data":""}),
            None,
            false,
        );
        let overhead = serde_json::to_vec(&envelope).unwrap().len();
        envelope.message.payload["data"] = json!("x".repeat(MAX_CONTROL_BYTES - overhead));
        assert_eq!(
            serde_json::to_vec(&envelope).unwrap().len(),
            MAX_CONTROL_BYTES
        );
        assert!(
            host.route(envelope, None)
                .unwrap_err()
                .contains("translated")
        );
        assert!(receiver.is_empty());
        caller
            .send("/peer/actor", "message", json!({}), None)
            .unwrap();
        let transmitted = receiver.try_recv().unwrap();
        assert_eq!(transmitted.to, "/longer_native_peer_name/actor");
        assert_eq!(transmitted.from.address, "/local/caller");
    }

    #[test]
    fn send_enqueues_and_optional_replies_are_ordinary_inbox_messages() {
        smol::block_on(async {
            let host = Host::new("/test");
            let description = || schema::description("test", "Send boundary", Default::default());
            let (caller, inbox) = host
                .register("/test/caller", false, description(), json!({}))
                .unwrap();
            let (target, target_inbox) = host
                .register("/test/target", false, description(), json!({"value":1}))
                .unwrap();
            start_standard(target, target_inbox);
            caller
                .send("/test/targ*", "get-state", json!({}), None)
                .unwrap_err();
            caller
                .send("/test/*", "get-state", json!({}), None)
                .unwrap();
            assert!(host.pending.lock().unwrap().is_empty());
            let mut got_response = false;
            for _ in 0..2 {
                let message = deadline(REQUEST_TIMEOUT, async {
                    inbox.recv().await.map_err(|e| e.to_string())
                })
                .await
                .unwrap();
                if message.message.kind == "state" {
                    assert_eq!(message.message.payload["state"]["value"], 1);
                    got_response = true;
                }
            }
            assert!(got_response);
        });
    }
}
