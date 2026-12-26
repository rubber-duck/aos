use aos_core::{
    ActorRecord, ActorRef, Envelope, Feed, FeedKind, MAX_CONTROL_BYTES, Message, Pattern, Peer,
    Router, Selection, StateDelta, schema,
};
use serde_json::{Value, json};
use smol::channel::{Sender, bounded};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::time::Duration;

pub type Result<T> = std::result::Result<T, String>;
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
pub async fn wait_until(at: Option<std::time::Instant>) {
    match at {
        Some(at) => {
            smol::Timer::at(at).await;
        }
        None => std::future::pending().await,
    }
}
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
/// A receipt belongs to a single enqueue, even if an outbox forwards the
/// same publication ID to several observers. It never waits for actor code.
pub struct Receipt(smol::channel::Receiver<Result<()>>);
impl Receipt {
    pub async fn wait(self) -> Result<()> {
        deadline(REQUEST_TIMEOUT, async {
            self.0
                .recv()
                .await
                .map_err(|_| "peer disconnected before acceptance".to_string())?
        })
        .await
    }
}

/// Multiplex remote receipts alongside an actor's inbox without making
/// local publication wait on a round trip or creating a task per delivery.
pub struct Receipts<K>(
    futures_util::stream::FuturesUnordered<
        futures_util::future::BoxFuture<'static, (K, Result<()>)>,
    >,
);
impl<K: Send + 'static> Receipts<K> {
    pub fn new() -> Self {
        Self(Default::default())
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn track(&self, key: K, receipt: Receipt) {
        self.0
            .push(Box::pin(async move { (key, receipt.wait().await) }));
    }
    pub async fn next(&mut self) -> (K, Result<()>) {
        use futures_util::StreamExt;
        match self.0.next().await {
            Some(done) => done,
            None => std::future::pending().await,
        }
    }
}

pub struct Outbound {
    pub envelope: Envelope,
    pub accepted: Option<Sender<Result<()>>>,
}

pub struct Target<'a> {
    address: &'a str,
    id: Option<&'a str>,
}
impl<'a> From<&'a str> for Target<'a> {
    fn from(address: &'a str) -> Self {
        Self { address, id: None }
    }
}
impl<'a> From<&'a String> for Target<'a> {
    fn from(address: &'a String) -> Self {
        address.as_str().into()
    }
}
impl<'a> From<&'a ActorRef> for Target<'a> {
    fn from(actor: &'a ActorRef) -> Self {
        Self {
            address: &actor.address,
            id: Some(&actor.id),
        }
    }
}
impl<'a> Target<'a> {
    pub fn parse(value: &'a Value) -> Result<Self> {
        if let Some(address) = value.as_str() {
            return Ok(address.into());
        }
        let address = value["address"]
            .as_str()
            .ok_or("expected address or ActorRef")?;
        let id = value["id"].as_str().ok_or("expected ActorRef ID")?;
        Ok(Self {
            address,
            id: Some(id),
        })
    }
}
struct Pending {
    source: ActorRef,
    target: String,
    target_identity: Option<String>,
    sender: Sender<Result<Envelope>>,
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
/// Who sent a message that a host accepted, and to whom. Not what it says.
pub struct Passage {
    pub from: String,
    pub to: String,
    pub kind: String,
    pub reply: bool,
    /// The recipient belongs to this peer. The message is on its link.
    pub peer: Option<String>,
}
type Observer = Box<dyn Fn(Passage) + Send + Sync>;
pub struct Host {
    /// Told of every accepted message. It runs while a message is delivered,
    /// so it must neither wait nor send.
    pub passed: OnceLock<Observer>,
    pub authorization: crate::authorization::Service,
    pub trusted_peers: AtomicBool,
    trusted_subjects: Mutex<std::collections::BTreeSet<String>>,
    pub namespace: String,
    pub instance: String,
    router: Mutex<Router>,
    peers: Mutex<BTreeMap<String, Sender<Outbound>>>,
    pending: Mutex<BTreeMap<String, Pending>>,
    completed_requests: Mutex<VecDeque<String>>,
    sequence: AtomicU64,
    pub delivered: AtomicU64,
    pub rejected: AtomicU64,
}
impl Host {
    pub fn new(namespace: &str) -> Arc<Self> {
        Self::with_registration_limit(namespace, 256)
    }
    pub fn with_registration_limit(namespace: &str, registration_limit: usize) -> Arc<Self> {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).expect("host identity entropy unavailable");
        let instance = format!(
            "{}-{}",
            &namespace[1..],
            nonce.iter().map(|b| format!("{b:02x}")).collect::<String>()
        );
        Arc::new(Self {
            passed: OnceLock::new(),
            authorization: crate::authorization::Service::new(),
            trusted_peers: AtomicBool::new(false),
            trusted_subjects: Mutex::new(std::collections::BTreeSet::new()),
            namespace: namespace.into(),
            router: Mutex::new(
                Router::new(namespace, &instance)
                    .expect("valid launcher host namespace")
                    .with_registration_limit(registration_limit),
            ),
            instance,
            peers: Mutex::new(BTreeMap::new()),
            pending: Mutex::new(BTreeMap::new()),
            completed_requests: Mutex::new(VecDeque::new()),
            sequence: AtomicU64::new(0),
            delivered: AtomicU64::new(0),
            rejected: AtomicU64::new(0),
        })
    }
    /// Existing developer scenarios trust the connected peer as an authority.
    /// This is an explicit launcher policy, not authentication of hostile peers.
    pub fn new_trusted(namespace: &str) -> Arc<Self> {
        let host = Self::new(namespace);
        host.trusted_peers.store(true, Ordering::Relaxed);
        host
    }
    pub fn delegation_recipient(&self, actor: &ActorRef) -> Result<ActorRef> {
        self.router.lock().unwrap().delegation_recipient(actor)
    }
    /// Remote ownership can be observed only at connection granularity today.
    pub fn owner_present(&self, actor: &aos_core::ActorRef) -> bool {
        self.router
            .lock()
            .unwrap()
            .select_target(&actor.address, Some(&actor.id))
            .is_ok()
    }
    pub async fn owner_gone(&self, actor: &ActorRef) {
        loop {
            let changed = self.authorization.policy.listen();
            if !self.owner_present(actor) {
                return;
            }
            changed.await;
        }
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
    ) -> Result<(Arc<Context>, crate::delivery::Inbox)> {
        self.register_with_authority(address, system, description, state, true)
    }
    pub fn register_trusted(
        self: &Arc<Self>,
        address: &str,
        system: bool,
        description: Value,
        state: Value,
    ) -> Result<(Arc<Context>, crate::delivery::Inbox)> {
        self.register(address, system, description, state)
    }
    /// Only trusted launcher code selects bootstrap authority. Actor SDK callers
    /// cannot provide this flag through a JSON operation.
    pub fn register_with_authority(
        self: &Arc<Self>,
        address: &str,
        system: bool,
        description: Value,
        state: Value,
        trusted: bool,
    ) -> Result<(Arc<Context>, crate::delivery::Inbox)> {
        Self::validate_description(&description)?;
        if !state.is_object() {
            return Err("inspection state must be an object".into());
        }
        let mut router = self.router.lock().unwrap();
        let actor = router.register(address, system, description.clone())?;
        if let Err(error) = self
            .authorization
            .register_actor(&actor, &description, trusted)
        {
            let _ = router.remove(&actor);
            return Err(error);
        }
        let rx = self.authorization.deliveries.open(actor.clone());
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
        let mut router = self.router.lock().unwrap();
        if !router.is_local(actor) {
            return Err("actor is no longer registered".into());
        }
        self.authorization.update_actor(actor, &description)?;
        router.update_description(actor, description)
    }
    pub fn remove(&self, actor: &ActorRef) -> Result<()> {
        self.remove_actor(actor, false)
    }
    pub fn remove_actor(&self, actor: &ActorRef, continuing: bool) -> Result<()> {
        let mut router = self.router.lock().unwrap();
        router.remove(actor)?;
        self.authorization.remove(actor, continuing);
        drop(router);
        self.pending
            .lock()
            .unwrap()
            .retain(|_, p| p.source != *actor);
        Ok(())
    }
    pub fn choose_alias(&self, preferred: &str) -> Result<String> {
        self.router.lock().unwrap().choose_alias(preferred)
    }
    pub fn mount(&self, peer: Peer, sender: Sender<Outbound>) -> Result<()> {
        let mut peers = self.peers.lock().unwrap();
        if peers.len() >= 8 {
            return Err("host supports at most eight direct control peers".into());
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
        if pattern.host == self.namespace {
            return Ok(name.to_owned());
        }
        self.peer(&pattern.host)?.translate(&self.namespace, name)
    }
    pub fn close_peer(&self, alias: &str) {
        if let Some(sender) = self.peers.lock().unwrap().remove(alias) {
            sender.close();
        }
    }
    /// Capture the current control link for a remote consumer. An alias can be reused.
    pub fn consumer_link(&self, actor: &ActorRef) -> Result<Option<Sender<Outbound>>> {
        let alias = Pattern::parse(&actor.address)?.host;
        if alias == self.namespace {
            return Ok(None);
        }
        let peers = self.peers.lock().unwrap();
        let sender = peers.get(&alias).ok_or("stream consumer disconnected")?;
        if !actor
            .id
            .starts_with(&format!("{}:", self.peer(&alias)?.instance))
        {
            return Err("stream consumer instance changed".into());
        }
        Ok(Some(sender.clone()))
    }
    pub fn disconnect(&self, alias: &str) {
        self.close_peer(alias);
        self.router.lock().unwrap().unmount(alias);
        self.authorization.policy.invalidate();
        self.pending
            .lock()
            .unwrap()
            .retain(|_, p| !p.target.starts_with(&format!("{alias}/")));
    }
    pub fn envelope<'a>(
        &self,
        from: &ActorRef,
        to: impl Into<Target<'a>>,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
        reply: bool,
    ) -> Envelope {
        let to = to.into();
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
            to: to.address.to_owned(),
            to_id: to.id.map(str::to_owned),
            message: Message {
                kind: kind.into(),
                payload,
            },
        }
    }
    /// Core send selects/enqueues now. It never creates a waiter or gathers replies.
    pub fn route(&self, envelope: Envelope, peer: Option<&str>) -> Result<()> {
        self.route_token(envelope, peer, None)
    }
    fn route_token(
        &self,
        envelope: Envelope,
        peer: Option<&str>,
        token: Option<&str>,
    ) -> Result<()> {
        self.route_selected(envelope, peer, token, false).map(drop)
    }
    /// Local acceptance is immediate. Remote acceptance completes through
    /// the authenticated link's receipt, independently of any actor reply.
    pub fn begin_delivery(&self, envelope: Envelope) -> Result<Option<Receipt>> {
        if envelope.to_id.is_none() {
            return Err("delivery receipt requires an ActorRef".into());
        }
        self.route_selected(envelope, None, None, true)
    }
    fn route_selected(
        &self,
        envelope: Envelope,
        peer: Option<&str>,
        token: Option<&str>,
        confirm: bool,
    ) -> Result<Option<Receipt>> {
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
            let selected = router.select_target(&envelope.to, envelope.to_id.as_deref())?;
            if peer.is_some() && matches!(selected, Selection::Remote(_)) {
                return Err("cross-host relaying is outside this topology".into());
            }
            selected
        };
        if let Selection::Remote(alias) = selection {
            if envelope.reply_to.is_none() {
                self.authorization
                    .require_host(&envelope.from.id, "peer.send")?;
            }
            // Capture the route and link together. A concurrent remount must
            // never see the payload of an earlier instance's token request.
            let (sender, mounted) = {
                let peers = self.peers.lock().unwrap();
                let sender = peers.get(&alias).ok_or("peer disconnected")?.clone();
                let router = self.router.lock().unwrap();
                if let Some(id) = envelope.to_id.as_deref() {
                    router.select_target(&envelope.to, Some(id))?;
                }
                (
                    sender,
                    router.peer(&alias).ok_or("peer disconnected")?.clone(),
                )
            };
            // Translation is fallible before enqueue, so one malformed protocol
            // field cannot terminate the shared link's background writer.
            let passage = self.passage(&envelope, &envelope.to, Some(&alias));
            let envelope = crate::wire::encode(envelope, &mounted, &self.namespace)?;
            if serde_json::to_vec(&envelope)
                .map_err(|e| e.to_string())?
                .len()
                > MAX_CONTROL_BYTES
            {
                return Err("translated control message exceeds 64 KiB".into());
            }
            let (accepted, receipt) = if confirm {
                let (tx, rx) = bounded(1);
                (Some(tx), Some(Receipt(rx)))
            } else {
                (None, None)
            };
            self.enqueue(&sender, Outbound { envelope, accepted })?;
            self.report(passage);
            return Ok(receipt);
        }
        let Selection::Local(recipients) = selection else {
            unreachable!()
        };
        if peer.is_some() && self.trusted_peers.load(Ordering::Relaxed) {
            let mut policy = self.authorization.policy.lock().unwrap();
            if self
                .trusted_subjects
                .lock()
                .unwrap()
                .insert(envelope.from.id.clone())
            {
                policy.bootstrap(&envelope.from.id);
            }
        }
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
                    || (!host_error
                        && request
                            .target_identity
                            .as_ref()
                            .is_some_and(|id| id != &envelope.from.id))
                    || request.source.address != envelope.to
                    || !self.owner_present(&request.source)
                {
                    return Err("response does not match request participants".into());
                }
                if let Some(token) = token {
                    self.validate_reply_token(&envelope, &request.source, token)?;
                } else {
                    self.authorization.tokens.lock().unwrap().issue_reply(
                        &envelope.from.id,
                        &request.source.id,
                        reply,
                        crate::authorization::token_time(),
                    )?;
                }
                let request = pending.remove(reply).unwrap();
                let passage = self.passage(&envelope, &envelope.to, None);
                request
                    .sender
                    .try_send(Ok(envelope))
                    .map_err(|e| e.to_string())?;
                self.report(passage);
                self.delivered.fetch_add(1, Ordering::Relaxed);
                return Ok(None);
            }
            if self.completed_requests.lock().unwrap().contains(reply) {
                self.rejected.fetch_add(1, Ordering::Relaxed);
                return Ok(None);
            }
            // A reply to a send without a request waiter is an ordinary message.
        }
        let mut failures = Vec::new();
        for target in recipients {
            let mut message = envelope.clone();
            message.to = target.address.clone();
            match self.authorization.accept_token(message, &target, token) {
                Ok(()) => {
                    self.delivered.fetch_add(1, Ordering::Relaxed);
                    self.report(self.passage(&envelope, &target.address, None));
                }
                Err(error) => {
                    self.rejected.fetch_add(1, Ordering::Relaxed);
                    if envelope.to_id.is_some() {
                        // Retirement can race authorization or inbox enqueue.
                        if !self.router.lock().unwrap().is_local(&target) {
                            return Err(aos_core::ACTOR_GONE.into());
                        }
                        return Err(error);
                    }
                    failures.push(format!("{}: {error}", target.address));
                }
            }
        }
        if failures.is_empty() {
            Ok(None)
        } else {
            Err(format!("partial enqueue failure: {}", failures.join(", ")))
        }
    }
    fn passage(&self, envelope: &Envelope, to: &str, peer: Option<&str>) -> Option<Passage> {
        self.passed.get()?;
        Some(Passage {
            from: envelope.from.address.clone(),
            to: to.to_owned(),
            kind: envelope.message.kind.clone(),
            reply: envelope.reply_to.is_some(),
            peer: peer.map(str::to_owned),
        })
    }
    fn report(&self, passage: Option<Passage>) {
        if let (Some(passage), Some(observer)) = (passage, self.passed.get()) {
            observer(passage);
        }
    }
    fn enqueue(&self, sender: &Sender<Outbound>, envelope: Outbound) -> Result<()> {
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
        self.receive_token(envelope, alias, None)
    }
    pub fn receive_token(
        &self,
        envelope: Envelope,
        alias: &str,
        token: Option<&str>,
    ) -> Result<()> {
        if !self.router.lock().unwrap().is_remote(&envelope.from, alias) {
            return Err("sender does not belong to connected host".into());
        }
        if let Err(error) = self.route_token(envelope.clone(), Some(alias), token) {
            let registry = self.record(&self.address("_registry"))?;
            self.route(
                self.envelope(
                    &registry.actor,
                    &envelope.from,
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
    fn validate_reply_token(
        &self,
        envelope: &Envelope,
        target: &ActorRef,
        signed: &str,
    ) -> Result<()> {
        let mut tokens = self.authorization.tokens.lock().unwrap();
        let issuer = tokens.issuer.id.clone();
        tokens.import(
            signed,
            &issuer,
            &envelope.from.id,
            &target.id,
            envelope.reply_to.as_deref(),
            crate::authorization::token_time(),
        )?;
        Ok(())
    }
    /// The transport acknowledges acceptance separately from completion. A
    /// rejected credential has enqueued no work, so it can be safely refreshed.
    pub fn accept_remote_token(&self, envelope: Envelope, alias: &str, token: &str) -> Result<()> {
        if !self.router.lock().unwrap().is_remote(&envelope.from, alias) {
            return Err("untrusted sender".into());
        }
        if !aos_core::Pattern::parse(&envelope.to)?.is_exact() {
            return Err("token delivery requires one recipient".into());
        }
        self.route_token(envelope, Some(alias), Some(token))
    }
    /// Only the transport calls this, after attributing the request to its peer.
    pub fn acquire_tokens(
        &self,
        envelope: &Envelope,
        alias: &str,
    ) -> Result<Vec<aos_core::tokens::Grant>> {
        let router = self.router.lock().unwrap();
        if !router.is_remote(&envelope.from, alias) {
            return Err("untrusted token requester".into());
        }
        let Selection::Local(targets) =
            router.select_target(&envelope.to, envelope.to_id.as_deref())?
        else {
            return Err("token request must target this host".into());
        };
        drop(router);
        if self.trusted_peers.load(Ordering::Relaxed) {
            let mut policy = self.authorization.policy.lock().unwrap();
            if self
                .trusted_subjects
                .lock()
                .unwrap()
                .insert(envelope.from.id.clone())
            {
                policy.bootstrap(&envelope.from.id);
            }
        }
        if let Some(reply) = &envelope.reply_to {
            let pending = self.pending.lock().unwrap();
            if let Some(p) = pending.get(reply) {
                let host_error = envelope.message.kind == "error"
                    && envelope.message.payload["origin"] == "host"
                    && envelope.from.address
                        == format!("{}/_registry", Pattern::parse(&p.target)?.host);
                if p.source.address != envelope.to
                    || (!host_error && p.target != envelope.from.address)
                    || (!host_error
                        && p.target_identity
                            .as_ref()
                            .is_some_and(|id| id != &envelope.from.id))
                {
                    return Err("reply authority does not match request".into());
                }
                let authority = aos_core::authorization::ResolvedAuthority {
                    administrator: false,
                    subject: envelope.from.id.clone(),
                    policy_version: 0,
                    grants: BTreeMap::new(),
                    bindings: vec![],
                };
                let token = self.authorization.tokens.lock().unwrap().issue(
                    &p.source.id,
                    authority,
                    Some(reply.clone()),
                    crate::authorization::token_time(),
                )?;
                return Ok(vec![aos_core::tokens::Grant {
                    actor: p.source.clone(),
                    token: token.signed().into(),
                }]);
            }
            if self.completed_requests.lock().unwrap().contains(reply) {
                return Ok(vec![]);
            }
        }
        let mut grants = vec![];
        let mut errors = vec![];
        for target in targets {
            match self.authorization.issue(envelope, &target) {
                Ok(token) => grants.push(aos_core::tokens::Grant {
                    actor: target,
                    token,
                }),
                Err(error) => errors.push(error),
            }
        }
        if grants.is_empty() && !errors.is_empty() {
            return Err(errors.join(", "));
        }
        Ok(grants)
    }
    pub fn transport_error(&self, original: &Envelope, alias: &str, error: String) {
        if let Some(pending) = self.pending.lock().unwrap().remove(&original.id) {
            if error == aos_core::ACTOR_GONE {
                let _ = pending.sender.try_send(Err(error));
                return;
            }
            let peer = self.peer(alias).ok();
            let envelope = Envelope {
                id: format!("{}:denied", original.id),
                from: ActorRef {
                    id: format!(
                        "{}:transport",
                        peer.as_ref().map_or("unknown", |p| p.instance.as_str())
                    ),
                    address: format!("{alias}/_registry"),
                },
                to: pending.source.address,
                to_id: Some(pending.source.id),
                correlation: original.correlation.clone(),
                causation: Some(original.id.clone()),
                reply_to: Some(original.id.clone()),
                message: Message {
                    kind: "error".into(),
                    payload: json!({"code":"token-denied","origin":"host","message":error}),
                },
            };
            let _ = pending.sender.try_send(Ok(envelope));
        }
    }
    pub fn report_cancellations(&self) {
        for message in self.authorization.deliveries.take_cancellations() {
            if message.reply_to.is_some() {
                continue;
            }
            if let Ok(record) = self
                .record(&self.address("_registry"))
                .or_else(|_| self.record(&message.to))
            {
                let _ = self.route(self.envelope(&record.actor, &message.from, "error",
                    json!({"code":"delivery-cancelled","origin":"host","message":"DeliveryCancelled: work removed or cancellation requested; prior effects may have occurred"}),
                    Some(&message), true), None);
            }
        }
    }
    /// The host can bind state to its generated request ID before routing.
    pub(crate) async fn request_prepared(&self, envelope: Envelope) -> Result<Envelope> {
        self.request_until(envelope, REQUEST_TIMEOUT).await
    }
    async fn request_until(&self, envelope: Envelope, timeout: Duration) -> Result<Envelope> {
        let to = envelope.to.clone();
        let kind = envelope.message.kind.clone();
        if !Pattern::parse(&to)?.is_exact() {
            return Err("request helper requires one exact actor; use send for patterns".into());
        }
        let id = envelope.id.clone();
        let (sender, receiver) = bounded(1);
        self.pending.lock().unwrap().insert(
            id.clone(),
            Pending {
                source: envelope.from.clone(),
                target: to.clone(),
                target_identity: envelope
                    .to_id
                    .clone()
                    .or_else(|| self.record(&to).ok().map(|r| r.actor.id)),
                sender,
            },
        );
        let _pending = PendingRequest { host: self, id };
        let result = match self.route(envelope, None) {
            Ok(()) => {
                deadline(timeout, async {
                    receiver
                        .recv()
                        .await
                        .map_err(|e| format!("request interrupted: {e}"))?
                })
                .await
            }
            Err(error) => Err(error),
        };
        match result {
            Err(error) if error == aos_core::ACTOR_GONE => Err(error),
            Err(error) => Err(format!("{kind} to {to}: {error}")),
            Ok(reply) => Ok(reply),
        }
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
    fn outgoing<'a>(
        &self,
        to: impl Into<Target<'a>>,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<Envelope> {
        if let Some(cause) = cause {
            self.host
                .authorization
                .deliveries
                .check_cause(&self.actor, cause)?;
        }
        Ok(self
            .host
            .envelope(&self.actor, to, kind, payload, cause, false))
    }
    pub fn send(
        &self,
        to: &str,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<()> {
        self.host
            .route(self.outgoing(to, kind, payload, cause)?, None)
    }
    /// Local pinned dispatch with the same one-reply authority as a request.
    /// No waiting future or caller deadline owns the reply registration.
    pub(crate) fn dispatch(
        &self,
        args: &Value,
        cause: &Envelope,
        replies: &Sender<Result<Envelope>>,
    ) -> Result<String> {
        let target: ActorRef =
            serde_json::from_value(args["to"].clone()).map_err(|e| e.to_string())?;
        let pattern = Pattern::parse(&target.address)?;
        if !pattern.is_exact() || pattern.host != self.host.namespace {
            return Err("dispatch requires a local ActorRef".into());
        }
        let envelope = self.outgoing(
            &target,
            args["type"].as_str().ok_or("missing message type")?,
            args["payload"].clone(),
            Some(cause),
        )?;
        let id = envelope.id.clone();
        {
            let mut pending = self.host.pending.lock().unwrap();
            // Reserve capacity for every accepted reply, even if the actor stalls.
            if pending.values().filter(|p| p.source == self.actor).count() + replies.len() >= 256 {
                return Err("local reply inbox capacity reached".into());
            }
            pending.insert(
                id.clone(),
                Pending {
                    source: self.actor.clone(),
                    target: target.address,
                    target_identity: Some(target.id),
                    sender: replies.clone(),
                },
            );
        }
        if let Err(error) = self.host.route(envelope, None) {
            self.host.pending.lock().unwrap().remove(&id);
            return Err(error);
        }
        Ok(id)
    }
    /// Address sends retain their dispatch semantics. ActorRef sends wait
    /// for the owning host to confirm the exact recipient.
    pub async fn send_tracked<'a>(
        &self,
        to: impl Into<Target<'a>>,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<String> {
        let envelope = self.outgoing(to, kind, payload, cause)?;
        let message = envelope.id.clone();
        if envelope.to_id.is_some() {
            if let Some(receipt) = self.host.begin_delivery(envelope)? {
                receipt.wait().await?;
            }
        } else {
            self.host.route(envelope, None)?;
        }
        Ok(message)
    }
    pub fn validate(&self, message: &Envelope) -> Result<()> {
        self.host
            .authorization
            .deliveries
            .ensure(&self.actor, message)?;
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
        if kind != "error" {
            self.host
                .authorization
                .deliveries
                .check_cause(&self.actor, request)?;
        }
        self.host.route(
            self.host.envelope(
                &self.actor,
                &request.from,
                kind,
                payload,
                Some(request),
                true,
            ),
            None,
        )
    }
    pub fn error(&self, request: &Envelope, code: &str, error: impl ToString) {
        self.host
            .authorization
            .deliveries
            .failed(&self.actor, request);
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
    pub async fn request<'a>(
        &self,
        to: impl Into<Target<'a>>,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<Envelope> {
        self.request_until(to, kind, payload, cause, REQUEST_TIMEOUT)
            .await
    }
    async fn request_until<'a>(
        &self,
        to: impl Into<Target<'a>>,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
        timeout: Duration,
    ) -> Result<Envelope> {
        let envelope = self.outgoing(to, kind, payload, cause)?;
        self.host.request_until(envelope, timeout).await
    }
    pub async fn call<'a>(
        &self,
        to: impl Into<Target<'a>>,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
    ) -> Result<Envelope> {
        self.call_with_timeout(to, kind, payload, cause, REQUEST_TIMEOUT)
            .await
    }
    pub(crate) async fn call_with_timeout<'a>(
        &self,
        to: impl Into<Target<'a>>,
        kind: &str,
        payload: Value,
        cause: Option<&Envelope>,
        timeout: Duration,
    ) -> Result<Envelope> {
        let reply = self
            .request_until(to, kind, payload, cause, timeout)
            .await?;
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
        let Some(destination) = destination else {
            return;
        };
        let event =
            self.host
                .envelope(&self.actor, &destination, kind, payload, Some(cause), false);
        if let Err(error) = self.host.route(event, None) {
            if error == aos_core::ACTOR_GONE {
                // A concurrent replacement subscription owns its own feed.
                if let Some(feed) = self.feeds.lock().unwrap().get_mut(&feed) {
                    let _ = feed.unsubscribe(&destination);
                }
            } else {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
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
        if matches!(
            request.message.kind.as_str(),
            "health" | "get-state" | "subscribe" | "unsubscribe"
        ) {
            self.host
                .authorization
                .deliveries
                .begin(&self.actor, request)?;
        }
        self.host
            .authorization
            .deliveries
            .ensure(&self.actor, request)?;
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

pub fn start_standard(context: Arc<Context>, inbox: crate::delivery::Inbox) {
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
    use aos_core::{MAILBOX_CAPACITY, schema};

    #[test]
    fn dispatch_returns_before_reply_and_pins_both_registrations() {
        let host = Host::new_trusted("/test");
        let register = |name: &str| {
            host.register(
                name,
                false,
                schema::description("test", "Dispatch participant", Default::default()),
                json!({}),
            )
            .unwrap()
        };
        let (caller, _) = register("/test/sender");
        let (worker, requests) = register("/test/worker");
        let (other, _) = register("/test/other");
        let (send, recv) = bounded(256);
        let cause = host.envelope(
            &caller.actor,
            &caller.actor,
            "review",
            json!({}),
            None,
            false,
        );
        let args = json!({"to":worker.actor,"type":"health","payload":{}});
        let id = caller.dispatch(&args, &cause, &send).unwrap();
        assert!(recv.try_recv().is_err());
        let request = requests.try_recv().unwrap();
        assert_eq!(request.id, id);
        assert!(other.reply(&request, "healthy", json!({})).is_err());
        worker.reply(&request, "healthy", json!({})).unwrap();
        let reply = recv.try_recv().unwrap().unwrap();
        assert_eq!(reply.reply_to.as_ref(), Some(&id));
        assert_eq!(reply.from, worker.actor);
        caller.dispatch(&args, &cause, &send).unwrap();
        host.remove(&worker.actor).unwrap();
        let (_, fresh) = register("/test/worker");
        assert_eq!(
            caller.dispatch(&args, &cause, &send).unwrap_err(),
            aos_core::ACTOR_GONE
        );
        assert!(fresh.try_recv().is_err());
        host.remove(&caller.actor).unwrap();
        assert!(host.pending.lock().unwrap().is_empty());
    }
    #[test]
    fn cancelling_a_request_cleans_up_and_discards_its_late_reply() {
        smol::block_on(async {
            let host = Host::new_trusted("/test");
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
        let host = Host::new_trusted("/test");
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
        for i in 0..MAILBOX_CAPACITY {
            let mut delivery = request.clone();
            delivery.id = format!("{}:{i}", request.id);
            host.route(delivery, None).unwrap();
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
    fn idle_owner_waits_wake_on_retirement_and_disconnect() {
        smol::block_on(async {
            let host = Host::new("/test");
            let description = schema::description("test", "Ownership", Default::default());
            let (owner, _inbox) = host
                .register("/test/owner", false, description.clone(), json!({}))
                .unwrap();
            let (tx, _rx) = bounded(1);
            host.mount(
                Peer {
                    alias: "/peer".into(),
                    namespace: "/elsewhere".into(),
                    instance: "remote".into(),
                    remote_alias: "/local".into(),
                },
                tx,
            )
            .unwrap();
            let remote = ActorRef {
                address: "/peer/actor".into(),
                id: "remote:1".into(),
            };
            let mut local_wait = Box::pin(host.owner_gone(&owner.actor));
            let mut peer_wait = Box::pin(host.owner_gone(&remote));
            assert!(smol::future::poll_once(local_wait.as_mut()).await.is_none());
            assert!(smol::future::poll_once(peer_wait.as_mut()).await.is_none());
            host.disconnect("/peer");
            deadline(Duration::from_secs(2), async {
                peer_wait.await;
                Ok(())
            })
            .await
            .unwrap();
            assert!(smol::future::poll_once(local_wait.as_mut()).await.is_none());
            host.remove_actor(&owner.actor, true).unwrap();
            let (_new_owner, _inbox) = host
                .register("/test/owner", false, description, json!({}))
                .unwrap();
            deadline(Duration::from_secs(2), async {
                local_wait.await;
                Ok(())
            })
            .await
            .unwrap();
        });
    }

    #[test]
    fn description_validation_and_address_reuse_preserve_actor_identity() {
        let host = Host::new_trusted("/test");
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
        let host = Host::new_trusted("/test");
        let (caller, _) = host
            .register(
                "/test/caller",
                false,
                schema::description("test", "Control size boundary", Default::default()),
                json!({}),
            )
            .unwrap();
        let (sender, receiver) = bounded(aos_core::MAILBOX_CAPACITY);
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
        let transmitted = receiver.try_recv().unwrap().envelope;
        assert_eq!(transmitted.to, "/longer_native_peer_name/actor");
        assert_eq!(transmitted.from.address, "/local/caller");
    }

    #[test]
    fn send_enqueues_and_optional_replies_are_ordinary_inbox_messages() {
        smol::block_on(async {
            let host = Host::new_trusted("/test");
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
