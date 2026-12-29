use aos_core::{
    ActorRecord, ActorRef, Envelope, MAX_CONTROL_BYTES, Message, Pattern, Peer, Router, Selection,
    StateDelta, schema,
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
const DEADLINE_EXPIRED: &str = "deadline expired; outcome may be unknown";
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
        Err(DEADLINE_EXPIRED.into())
    })
    .await
}
/// A receipt belongs to a single enqueue, even if the runtime forwards the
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

pub(crate) const OUTBOUND_FULL: &str = "outbound control queue full";

struct ControlLink {
    sender: Sender<Outbound>,
    // At most one wakeup per source, irrespective of how many deltas it
    // missed. The source still owns its watches, grants and latest revision.
    blocked: BTreeMap<String, std::sync::Weak<crate::observation::Probe>>,
}

pub struct Outbound {
    pub frame: crate::wire::OutboundFrame,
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
    kind: String,
    trace: Option<aos_core::observation::Trace>,
    sender: Sender<Result<Envelope>>,
    /// No waiting future owns a dispatch, so the end of its delivery has to
    /// free the entry when no reply came.
    dispatched: bool,
}
/// The reply that the host makes for a dispatch when its delivery ended without
/// one. No actor can send it: `outgoing`, `reply` and the router refuse names
/// that start with an underscore, also from another host.
const ENDED: &str = "_ended";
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
        let unanswered = pending.remove(&self.id);
        let mut completed = self.host.completed_requests.lock().unwrap();
        if completed.len() == 256 {
            completed.pop_front();
        }
        completed.push_back(self.id.clone());
        drop((completed, pending));
        if let Some(question) = unanswered {
            self.host.settled(&self.id, &question, Outcome::Unknown);
        }
    }
}
/// How a question or a transfer ended, as far as the host has seen it.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Answered,
    /// An error or a refusal.
    Failed,
    /// It may or may not have had an effect.
    Unknown,
}
impl Outcome {
    fn of(reply: &Envelope) -> Self {
        let payload = &reply.message.payload;
        if reply.message.kind != "error" {
            Self::Answered
        } else if payload["origin"] == "host"
            && ["delivery-cancelled", "crashed"]
                .map(Value::from)
                .contains(&payload["code"])
        {
            Self::Unknown
        } else {
            Self::Failed
        }
    }
}
/// Who sent a message that a host accepted, and to whom. Not what it says.
/// Also a transfer between two actors, from its start to its end.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Passage {
    pub message_id: String,
    pub requested: String,
    pub trace: Option<aos_core::observation::Trace>,
    pub time: f64,

    pub from: String,
    pub to: String,
    pub kind: String,
    pub reply: bool,
    /// The sender waits for an answer, and this host knows it, because it keeps
    /// the place that the answer goes to. For anything else nobody can tell.
    #[serde(default)]
    pub asks: bool,
    /// It answers somebody who waited for that, and has ended their question.
    #[serde(default)]
    pub settles: bool,
    /// How the question or the transfer `message_id` ended.
    #[serde(default)]
    pub outcome: Option<Outcome>,
    /// The recipient belongs to this peer. The message is on its link.
    pub peer: Option<String>,
}
impl Passage {
    fn between(id: &str, from: &str, to: &str, kind: &str) -> Self {
        Self {
            message_id: id.into(),
            requested: to.into(),
            trace: None,
            time: crate::observation::now().unix,
            from: from.into(),
            to: to.into(),
            kind: kind.into(),
            reply: false,
            asks: false,
            settles: false,
            outcome: None,
            peer: None,
        }
    }
}
/// A transfer that runs. If it is dropped early, its outcome is unknown.
pub struct Transfer {
    host: Arc<Host>,
    passage: Passage,
}
impl Transfer {
    pub fn end(mut self, success: bool) {
        self.passage.outcome = Some(if success {
            Outcome::Answered
        } else {
            Outcome::Failed
        });
    }
}
impl Drop for Transfer {
    fn drop(&mut self) {
        let id = &self.passage.message_id;
        self.host.transfers.lock().unwrap().remove(id);
        self.passage.outcome.get_or_insert(Outcome::Unknown);
        self.passage.time = crate::observation::now().unix;
        self.host.route_event(&self.passage, "stream.closed");
    }
}
pub struct Host {
    pub routing: OnceLock<Arc<crate::observation::Probe>>,
    pub authorization: crate::authorization::Service,
    pub trusted_peers: AtomicBool,
    trusted_subjects: Mutex<std::collections::BTreeSet<String>>,
    pub namespace: String,
    pub instance: String,
    router: Mutex<Router>,
    lifetimes: Mutex<aos_core::lifetime::Lifetimes>,
    pub(crate) health_changed: event_listener::Event,
    pub(crate) owner_watches: crate::registry::owners::Owners,
    // At most one cleanup destination per local subscriber and mounted link.
    lifetime_peers: Mutex<BTreeMap<String, std::collections::BTreeSet<String>>>,
    peers: Mutex<BTreeMap<String, ControlLink>>,
    pending: Mutex<BTreeMap<String, Pending>>,
    transfers: Mutex<std::collections::BTreeSet<String>>,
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
        let host = Arc::new(Self {
            routing: OnceLock::new(),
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
            lifetimes: Mutex::default(),
            health_changed: event_listener::Event::new(),
            owner_watches: Default::default(),
            lifetime_peers: Mutex::default(),
            pending: Mutex::new(BTreeMap::new()),
            transfers: Mutex::default(),
            completed_requests: Mutex::new(VecDeque::new()),
            sequence: AtomicU64::new(0),
            delivered: AtomicU64::new(0),
            rejected: AtomicU64::new(0),
        });
        let deliveries = &host.authorization.deliveries;
        let _ = deliveries.host.set(Arc::downgrade(&host));
        host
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
    pub(crate) fn is_local(&self, actor: &ActorRef) -> bool {
        self.router.lock().unwrap().is_local(actor)
    }
    /// Routing availability plus any confirmed registration loss. An open
    /// link alone never establishes remote presence or grants authority.
    pub fn owner_present(&self, actor: &aos_core::ActorRef) -> bool {
        let selection = self
            .router
            .lock()
            .unwrap()
            .select_target(&actor.address, Some(&actor.id));
        match selection {
            Ok(Selection::Local(_)) => true,
            Ok(Selection::Remote(_)) => !self.owner_watches.retired(actor),
            Err(_) => false,
        }
    }
    pub(crate) fn watch_owner(
        &self,
        actor: &ActorRef,
    ) -> Option<Arc<crate::registry::owners::Interest>> {
        self.owner_watches
            .acquire(actor, self.consumer_link(actor).ok()??)
    }
    pub async fn owner_gone(&self, actor: &ActorRef) {
        let interest = self.watch_owner(actor);
        loop {
            let changed = self.authorization.policy.listen();
            if interest.as_ref().is_some_and(|watch| watch.link_closed())
                || !self.owner_present(actor)
            {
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
        let description =
            schema::CompiledDescription::compile(schema::runtime_controls(description)?)?;
        if !state.is_object() {
            return Err("inspection state must be an object".into());
        }
        let mut router = self.router.lock().unwrap();
        let actor = router.register_compiled(address, system, description.clone())?;
        if let Err(error) = self
            .authorization
            .register_actor(&actor, &description, trusted)
        {
            let _ = router.remove(&actor);
            return Err(error);
        }
        let rx = self.authorization.deliveries.open(actor.clone());
        let probe = self.authorization.deliveries.probe(&actor)?;
        probe.source.lock().unwrap().describe(&description);
        drop(router);
        probe.start(self, actor.clone());
        Ok((
            Arc::new(Context {
                host: self.clone(),
                actor,
                state: Mutex::new(state),
                revision: AtomicU64::new(0),

                probe,
            }),
            rx,
        ))
    }
    pub(crate) fn registration_view<T>(
        &self,
        f: impl FnOnce(
            &mut aos_core::lifetime::Lifetimes,
            &Router,
            &aos_core::authorization::Authorization,
        ) -> T,
    ) -> T {
        let router = self.router.lock().unwrap();
        let policy = self.authorization.policy.lock().unwrap();
        f(&mut self.lifetimes.lock().unwrap(), &router, &policy)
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
        let description =
            schema::CompiledDescription::compile(schema::runtime_controls(description)?)?;
        let mut router = self.router.lock().unwrap();
        if !router.is_local(actor) {
            return Err("actor is no longer registered".into());
        }
        let probe = self.authorization.deliveries.probe(actor)?;
        self.authorization.update_actor(actor, &description)?;
        probe.source.lock().unwrap().describe(&description);
        router.update_compiled(actor, description)
    }
    pub fn remove(&self, actor: &ActorRef) -> Result<()> {
        self.remove_actor(actor, false)
    }
    pub fn remove_actor(&self, actor: &ActorRef, continuing: bool) -> Result<()> {
        let releases = self.authorization.callbacks.lock().unwrap().releases(actor);
        for (source, watch) in releases {
            if self.consumer_link(&source).ok().flatten().is_some() {
                let _ = self.route(
                    self.envelope(
                        actor,
                        &source,
                        "_unobserve",
                        json!({"watch":watch}),
                        None,
                        false,
                    ),
                    None,
                );
            }
        }
        let peers = self
            .lifetime_peers
            .lock()
            .unwrap()
            .remove(&actor.id)
            .unwrap_or_default();
        for alias in peers {
            // Release under the original identity while it is still live.
            let destination = format!("{alias}/_registry");
            let _ = self.route(
                self.envelope(
                    actor,
                    destination.as_str(),
                    aos_core::lifetime::UNSUBSCRIBE,
                    json!({"all":true}),
                    None,
                    false,
                ),
                None,
            );
        }
        let mut router = self.router.lock().unwrap();
        router.remove(actor)?;
        self.lifetimes.lock().unwrap().remove(actor);
        let dropped = self.authorization.remove(actor, continuing);
        drop(router);
        self.authorization.deliveries.retired(&dropped);
        self.give_up(|question| question.source == *actor);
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
        peers.insert(
            peer.alias,
            ControlLink {
                sender,
                blocked: Default::default(),
            },
        );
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
        if let Some(link) = self.peers.lock().unwrap().remove(alias) {
            link.sender.close();
        }
    }
    /// Capture the current control link for a remote consumer. An alias can be reused.
    pub fn consumer_link(&self, actor: &ActorRef) -> Result<Option<Sender<Outbound>>> {
        let alias = Pattern::parse(&actor.address)?.host;
        if alias == self.namespace {
            return Ok(None);
        }
        let peers = self.peers.lock().unwrap();
        let link = peers.get(&alias).ok_or("stream consumer disconnected")?;
        if !actor
            .id
            .starts_with(&format!("{}:", self.peer(&alias)?.instance))
        {
            return Err("stream consumer instance changed".into());
        }
        Ok(Some(link.sender.clone()))
    }
    pub(crate) fn wait_for_link_capacity(
        &self,
        observer: &ActorRef,
        source: &ActorRef,
        probe: &Arc<crate::observation::Probe>,
    ) {
        let Ok(route) = Pattern::parse(&observer.address) else {
            return;
        };
        let mut peers = self.peers.lock().unwrap();
        let Some(link) = peers.get_mut(&route.host) else {
            return;
        };
        // Check under the same lock as link_writable. A dequeue between
        // failed enqueue and registration must not strand the last revision.
        if link.sender.is_full() {
            link.blocked.retain(|_, p| p.strong_count() > 0);
            link.blocked
                .insert(source.id.clone(), Arc::downgrade(probe));
        } else {
            probe.wake();
        }
    }
    pub(crate) fn link_writable(&self, alias: &str) {
        let blocked = {
            let mut peers = self.peers.lock().unwrap();
            let Some(link) = peers.get_mut(alias) else {
                return;
            };
            std::mem::take(&mut link.blocked)
        };
        for probe in blocked.into_values().filter_map(|p| p.upgrade()) {
            probe.wake();
        }
    }
    pub fn disconnect(&self, alias: &str) {
        self.close_peer(alias);
        {
            let mut router = self.router.lock().unwrap();
            router.unmount(alias);
            self.lifetimes.lock().unwrap().disconnect(alias);
            self.lifetime_peers
                .lock()
                .unwrap()
                .retain(|_, destinations| {
                    destinations.remove(alias);
                    !destinations.is_empty()
                });
        }
        self.authorization
            .callbacks
            .lock()
            .unwrap()
            .forget(|a| a.address.starts_with(&format!("{alias}/")));
        self.authorization.policy.invalidate();
        self.give_up(|question| question.target.starts_with(&format!("{alias}/")));
    }
    /// Ends the questions that `lost` picks. Nobody knows what became of them.
    fn give_up(&self, lost: impl Fn(&Pending) -> bool) {
        let ended: Vec<_> = {
            let mut pending = self.pending.lock().unwrap();
            let ids: Vec<_> = pending
                .iter()
                .filter(|(_, question)| lost(question))
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| pending.remove_entry(&id))
                .collect()
        };
        for (id, question) in ended {
            self.settled(&id, &question, Outcome::Unknown);
        }
        self.authorization.deliveries.finished.notify(usize::MAX);
    }
    /// Reports how the question `id` ended. Its type is the one it was asked with.
    fn settled(&self, id: &str, question: &Pending, outcome: Outcome) {
        let Some(probe) = self.routing.get() else {
            return;
        };
        if !aos_core::observation::automatic(&question.kind)
            || !probe.traces()
            || question.trace.as_ref().is_some_and(|t| t.flags & 1 == 0)
        {
            return;
        }
        let passage = Passage {
            outcome: Some(outcome),
            trace: question.trace.clone(),
            ..Passage::between(
                id,
                &question.source.address,
                &question.target,
                &question.kind,
            )
        };
        self.route_event(&passage, "route.settled");
    }
    /// Whether an answer to the message `id` can still come, or the transfer
    /// `id` still runs. It is over once the sender has stopped waiting, or once
    /// the receiver on this host is gone or has let go of the message without an
    /// answer. `waits_changed` tells when to look again.
    pub fn awaits(&self, id: &str) -> bool {
        if self.transfers.lock().unwrap().contains(id) {
            return true;
        }
        let receiver = {
            let pending = self.pending.lock().unwrap();
            let Some(question) = pending.get(id) else {
                return false;
            };
            let here = question
                .target
                .strip_prefix(&self.namespace)
                .is_some_and(|path| path.starts_with('/'));
            question
                .target_identity
                .clone()
                .filter(|_| here)
                .map(|id| ActorRef {
                    address: question.target.clone(),
                    id,
                })
        };
        receiver.is_none_or(|actor| {
            self.is_local(&actor) && self.authorization.deliveries.holds(&actor.id, id)
        })
    }
    pub fn waits_changed(&self) -> event_listener::EventListener {
        self.authorization.deliveries.finished.listen()
    }
    /// Reports that bytes begin to run from one actor to another.
    pub fn transfer(self: &Arc<Self>, request: &Envelope, from: &str, to: &str) -> Transfer {
        let id = format!("{}:transfer:{}", self.instance, self.next_serial());
        self.transfers.lock().unwrap().insert(id.clone());
        let transfer = Transfer {
            host: self.clone(),
            passage: Passage {
                trace: request.trace.clone(),
                ..Passage::between(&id, from, to, "stream")
            },
        };
        self.route_event(&transfer.passage, "stream.opened");
        transfer
    }
    fn next_serial(&self) -> u64 {
        self.sequence.fetch_add(1, Ordering::Relaxed)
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
        let id = format!("{}:{}", from.id, self.next_serial());
        let mut trace = aos_core::observation::Trace::send(
            &id,
            &from.id,
            cause.map(|e| (e.from.id.as_str(), e.id.as_str(), e.trace.as_ref())),
        );
        // Replies and causal follow-up work must not feed transport telemetry
        // back into the observer or the collector that triggered them.
        if !aos_core::observation::automatic(kind) {
            trace.flags = 0;
        }
        Envelope {
            trace: Some(trace),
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
        self.route_selected(envelope, peer, token, false, None)
            .map(drop)
    }
    /// Local acceptance is immediate. Remote acceptance completes through
    /// the authenticated link's receipt, independently of any actor reply.
    pub fn begin_delivery(&self, envelope: Envelope) -> Result<Option<Receipt>> {
        if envelope.to_id.is_none() {
            return Err("delivery receipt requires an ActorRef".into());
        }
        self.route_selected(envelope, None, None, true, None)
    }
    pub(crate) fn begin_state_delivery(
        &self,
        envelope: Envelope,
        record: &crate::wire::StateRecord,
    ) -> Result<Option<Receipt>> {
        debug_assert_eq!(envelope.message.kind, "_observation");
        debug_assert_eq!(envelope.message.payload["signal"], "state");
        debug_assert!(envelope.to_id.is_some());
        self.route_selected(envelope, None, None, true, Some(record))
    }
    fn route_selected(
        &self,
        envelope: Envelope,
        peer: Option<&str>,
        token: Option<&str>,
        confirm: bool,
        record: Option<&crate::wire::StateRecord>,
    ) -> Result<Option<Receipt>> {
        if crate::wire::control_size(&envelope, record)? > MAX_CONTROL_BYTES {
            return Err("control message exceeds 64 KiB".into());
        }
        let attempt = self.passage(&envelope, &envelope.to, None);
        if let Some(p) = attempt.as_ref() {
            self.route_event(p, "route.attempt");
        }
        // One send span at origin, independent of how many recipients the
        // destination resolves. Enqueue success says nothing about completion.
        let send=attempt.filter(|_|peer.is_none()).and_then(|p|{
            let trace=p.trace.as_ref()?;
            let start=crate::observation::now();
            let record=json!({"name":"send","type":"span.started","operation":p.kind,"sender":envelope.from,"requested":p.requested,"messageId":p.message_id,"correlation":envelope.correlation,"causation":envelope.causation,"replyTo":envelope.reply_to,"startTime":start.unix,"time":start.unix,"traceId":trace.trace_id,"spanId":trace.span_id,"parentSpanId":trace.parent_span_id});
            self.routing.get()?.emit("traces",record.clone(),"host");
            Some((start,record))
        });
        let result = self.enqueue_selected(envelope, peer, token, confirm, record);
        if let Some((start, mut record)) = send {
            let end = crate::observation::now();
            record["type"] = json!("span.ended");
            record["time"] = json!(end.unix);
            record["durationMs"] = json!(end.mono - start.mono);
            record["outcome"] = json!(if result.is_err() {
                "failed"
            } else {
                "enqueued"
            });
            self.routing.get().unwrap().emit("traces", record, "host");
        }
        result
    }
    fn enqueue_selected(
        &self,
        envelope: Envelope,
        peer: Option<&str>,
        token: Option<&str>,
        confirm: bool,
        record: Option<&crate::wire::StateRecord>,
    ) -> Result<Option<Receipt>> {
        let selection = {
            let router = self.router.lock().unwrap();
            let known = match peer {
                Some(alias) => router.is_remote(&envelope.from, alias),
                None => router.is_local(&envelope.from),
            };
            if !known || envelope.id.is_empty() || envelope.correlation.is_empty() {
                return Err("unknown sender or invalid message identity".into());
            }
            let selected = router
                .select_target(&envelope.to, envelope.to_id.as_deref())
                .inspect_err(|_| {
                    if let Some(p) = self.passage(&envelope, &envelope.to, None) {
                        self.route_event(&p, "route.rejected")
                    }
                })?;
            if peer.is_some() && matches!(selected, Selection::Remote(_)) {
                return Err("cross-host relaying is outside this topology".into());
            }
            selected
        };
        let kind = envelope.message.kind.as_str();
        if let Some(trace) = &envelope.trace {
            trace.validate()?
        }
        if kind.starts_with('_')
            && !aos_core::observation::system(kind)
            && !aos_core::observation::control(kind)
        {
            return Err("unknown runtime control".into());
        }
        if aos_core::observation::control(kind) {
            if (kind == "shell.follow" && matches!(selection, Selection::Local(_)))
                || envelope.to_id.is_none()
            {
                return Err("observe an exact ActorRef".into());
            }
            if peer.is_none() {
                self.authorization
                    .callbacks
                    .lock()
                    .unwrap()
                    .sent(&envelope)?;
            }
        }
        if kind == "_observed" && matches!(selection, Selection::Local(_)) {
            self.authorization
                .callbacks
                .lock()
                .unwrap()
                .verify(&envelope, true)?;
        }
        // Look before anybody can answer.
        let asks = envelope.reply_to.is_none()
            && self.routing.get().is_some_and(|probe| probe.traces())
            && self.pending.lock().unwrap().contains_key(&envelope.id);
        if let Selection::Remote(alias) = selection {
            if envelope.reply_to.is_none()
                && !matches!(kind, "_observation" | "_ready" | "_unobserve")
            {
                self.authorization
                    .require_host(&envelope.from.id, "peer.send")?;
            }
            // Capture the route and link together. A concurrent remount must
            // never see the payload of an earlier instance's token request.
            let (sender, mounted) = {
                let peers = self.peers.lock().unwrap();
                let sender = peers.get(&alias).ok_or("peer disconnected")?.sender.clone();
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
            if envelope.message.kind == aos_core::lifetime::SUBSCRIBE
                && envelope.to == format!("{alias}/_registry")
            {
                self.lifetime_peers
                    .lock()
                    .unwrap()
                    .entry(envelope.from.id.clone())
                    .or_default()
                    .insert(alias.clone());
            }
            let mut passage = self.passage(&envelope, &envelope.to, Some(&alias));
            if let Some(passage) = &mut passage {
                passage.asks = asks;
            }
            let frame =
                crate::wire::OutboundFrame::translate(envelope, &mounted, &self.namespace, record)?;
            let (accepted, receipt) = if confirm {
                let (tx, rx) = bounded(1);
                (Some(tx), Some(Receipt(rx)))
            } else {
                (None, None)
            };
            self.enqueue(&sender, Outbound { frame, accepted })?;
            self.report(passage);
            return Ok(receipt);
        }
        if record.is_some() {
            return Err(aos_core::ACTOR_GONE.into());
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
                // A local reply needs no credential. The host matched both
                // registrations to the request it holds.
                if let Some(token) = token {
                    self.validate_reply_token(&envelope, &request.source, token)?;
                }
                let (question, request) = pending.remove_entry(reply).unwrap();
                let mut passage = self.passage(&envelope, &envelope.to, None);
                if let Some(passage) = &mut passage {
                    passage.settles = true;
                }
                let outcome = Outcome::of(&envelope);
                request
                    .sender
                    .try_send(Ok(envelope))
                    .map_err(|e| e.to_string())?;
                self.report(passage);
                self.settled(&question, &request, outcome);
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
            if aos_core::observation::control(kind) {
                let (reply, payload) = self.authorization.control(&message, &target, token)?;
                return self
                    .route(
                        self.envelope(&target, &message.from, reply, payload, Some(&message), true),
                        None,
                    )
                    .map(|_| None);
            }
            if kind == "_ready" {
                self.authorization.ready(&message, &target, token)?;
                let probe = self.authorization.deliveries.probe(&target)?;
                if let Some(w) = probe.watch(
                    &message.from,
                    message.message.payload["watch"]
                        .as_str()
                        .ok_or("missing watch")?,
                ) && w.signal == "state"
                {
                    let mut s = probe.source.lock().unwrap();
                    if let Some(x) = s.watches.iter_mut().find(|x| x.id == w.id) {
                        x.dirty = true
                    }
                    probe.wake()
                }
                return Ok(None);
            }
            if matches!(kind, "_observed" | "_unobserved") {
                return Ok(None);
            }
            match self.authorization.accept_token(message, &target, token) {
                Ok(()) => {
                    self.delivered.fetch_add(1, Ordering::Relaxed);
                    let mut passage = self.passage(&envelope, &target.address, None);
                    if let Some(passage) = &mut passage {
                        passage.asks = asks;
                    }
                    self.report(passage);
                }
                Err(error) => {
                    if let Some(p) = self.passage(&envelope, &target.address, None) {
                        self.route_event(&p, "route.rejected")
                    }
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
        let p = self.routing.get()?;
        if !aos_core::observation::automatic(&envelope.message.kind)
            || !p.traces()
            || envelope.trace.as_ref().is_some_and(|t| t.flags & 1 == 0)
        {
            return None;
        }
        Some(Passage {
            requested: envelope.to.clone(),
            trace: envelope.trace.clone(),
            reply: envelope.reply_to.is_some(),
            peer: peer.map(str::to_owned),
            ..Passage::between(
                &envelope.id,
                &envelope.from.address,
                to,
                &envelope.message.kind,
            )
        })
    }
    fn report(&self, passage: Option<Passage>) {
        if let Some(passage) = passage {
            let kind = if passage.peer.is_some() {
                "route.enqueued"
            } else {
                "route.accepted"
            };
            self.route_event(&passage, kind);
        }
    }
    fn route_event(&self, passage: &Passage, kind: &str) {
        if let Some(probe) = self.routing.get() {
            let mut record = json!(passage);
            record["type"] = json!(kind);
            record["operation"] = json!(passage.kind);
            if let Some(trace) = &passage.trace {
                record["traceId"] = json!(trace.trace_id);
                record["spanId"] = json!(trace.span_id);
            }
            probe.emit("traces", record, "host");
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
                if error.is_full() {
                    Err(OUTBOUND_FULL.into())
                } else {
                    Err(format!("mailbox unavailable: {error}"))
                }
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
                let token = self.authorization.tokens.lock().unwrap().issue_reply(
                    &envelope.from.id,
                    &p.source.id,
                    reply,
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
        let Some(pending) = self.pending.lock().unwrap().remove(&original.id) else {
            return;
        };
        let peer = self.peer(alias).ok();
        let envelope = Envelope {
            trace: original.trace.clone(),
            id: format!("{}:denied", original.id),
            from: ActorRef {
                id: format!(
                    "{}:transport",
                    peer.as_ref().map_or("unknown", |p| p.instance.as_str())
                ),
                address: format!("{alias}/_registry"),
            },
            to: pending.source.address.clone(),
            to_id: Some(pending.source.id.clone()),
            correlation: original.correlation.clone(),
            causation: Some(original.id.clone()),
            reply_to: Some(original.id.clone()),
            message: Message {
                kind: "error".into(),
                payload: json!({"code":"token-denied","origin":"host","message":error}),
            },
        };
        // The peer may have taken it before its receipt was lost.
        let outcome = if error == DEADLINE_EXPIRED {
            Outcome::Unknown
        } else {
            Outcome::Failed
        };
        let result = if error == aos_core::ACTOR_GONE {
            Err(error)
        } else {
            Ok(envelope)
        };
        let _ = pending.sender.try_send(result);
        self.settled(&original.id, &pending, outcome);
    }
    /// Settles a dispatch whose delivery is over. A reply has already taken the
    /// entry with it, so the sender gets either that reply or this notice.
    pub(crate) fn delivery_ended(&self, message: &Envelope, outcome: &str) {
        let mut pending = self.pending.lock().unwrap();
        // Another host chooses the IDs of its messages. Compare the participants too.
        if !pending
            .get(&message.id)
            .is_some_and(|p| p.dispatched && p.source == message.from && p.target == message.to)
        {
            return;
        }
        let dispatch = pending.remove(&message.id).unwrap();
        drop(pending);
        // It was handled, or not, and nobody said what came of it.
        self.settled(&message.id, &dispatch, Outcome::Unknown);
        let registry = self.address("_registry");
        let host = self.record(&registry).map_or_else(
            |_| ActorRef {
                id: self.instance.clone(),
                address: registry,
            },
            |record| record.actor,
        );
        let actor = json!({"address":dispatch.target,"id":dispatch.target_identity});
        let notice = self.envelope(
            &host,
            &dispatch.source,
            ENDED,
            json!({"outcome":outcome,"actor":actor}),
            Some(message),
            true,
        );
        // The dispatch reserved this place. Only a sender that is gone refuses it.
        let _ = dispatch.sender.try_send(Ok(notice));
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
                kind: kind.clone(),
                trace: envelope.trace.clone(),
                sender,
                dispatched: false,
            },
        );
        let waiting = PendingRequest { host: self, id };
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
            Err(error) => {
                // Nobody took it, so no question has begun.
                self.pending.lock().unwrap().remove(&waiting.id);
                Err(error)
            }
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

    probe: Arc<crate::observation::Probe>,
}

impl Context {
    pub fn description(&self) -> Result<Arc<schema::CompiledDescription>> {
        let router = self.host.router.lock().unwrap();
        let record = router
            .record(&self.actor.address)
            .filter(|r| r.actor == self.actor)
            .ok_or("actor is no longer registered")?;
        Ok(record.description.clone())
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
        aos_core::observation::outgoing(kind)?;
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
                    kind: envelope.message.kind.clone(),
                    trace: envelope.trace.clone(),
                    sender: replies.clone(),
                    dispatched: true,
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
        if message.message.kind == "_observation" {
            return Ok(());
        }
        // Release the router lock before running any schema code.
        self.description()?
            .validate(&message.message.kind, &message.message.payload)
    }
    pub fn reply(&self, request: &Envelope, kind: &str, payload: Value) -> Result<()> {
        if kind.starts_with('_') || request.message.kind == "_observation" {
            return Err("reserved reply type".into());
        }
        self.host
            .authorization
            .deliveries
            .mark(&self.actor, request, "reply");
        if kind != "error" {
            self.host
                .authorization
                .deliveries
                .check_cause(&self.actor, request)?;
        }
        if request.message.kind == "health"
            && kind == "healthy"
            && let Some(status) = payload["status"].as_str()
            && self.host.registration_view(|watches, router, _| {
                router.is_local(&self.actor) && watches.report(&self.actor, status)
            })
        {
            self.host.health_changed.notify(usize::MAX);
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
        if request.reply_to.is_some() || request.message.kind == "_observation" {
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
        if kind.starts_with('_') {
            return;
        }
        let signal = if kind == "state-changed" {
            "state"
        } else {
            "activity"
        };
        let mut source = self.probe.source.lock().unwrap();
        if source.interested(signal) {
            source.emit(signal,json!({"type":kind,"payload":payload,"correlation":cause.correlation,"causation":cause.id}),"actor");
            self.probe.wake();
        }
    }
    pub async fn observe(
        &self,
        address: &str,
        signal: &str,
        cause: Option<&Envelope>,
    ) -> Result<Envelope> {
        let host = Pattern::parse(address)?.host;
        let source = if host == self.host.namespace {
            self.host.record(address)?.actor
        } else {
            let desc = self
                .call(
                    &format!("{host}/_registry"),
                    "registry.describe",
                    json!({"address":address}),
                    cause,
                )
                .await?;
            serde_json::from_value(desc.message.payload["actor"].clone())
                .map_err(|e| e.to_string())?
        };
        self.call(&source, &format!("_observe.{signal}"), json!({}), cause)
            .await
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
        let s = self.probe.source.lock().unwrap();
        json!({
            "revision":self.revision.load(Ordering::Relaxed),
            "state":*state,
            "observation":{
                "state":s.interested("state"),
                "activity":s.interested("activity"),
                "observers":s.watches.len(),
                "dropped":s.drops
            }
        })
    }
    pub fn common(&self, request: &Envelope) -> Result<bool> {
        if matches!(request.message.kind.as_str(), "health" | "get-state") {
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
            "health" => self.reply(request, "healthy", json!({"status":if self.state.lock().unwrap()["phase"] != "failed" { "ok" } else { "degraded" }, "detail":"in-memory actor; no persistence or delivery durability"}))?,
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
    fn a_dispatch_without_a_reply_reports_how_its_delivery_ended() {
        let host = Host::new_trusted("/test");
        let register = |name: &str| {
            host.register(
                name,
                name.contains("/_"),
                schema::description("test", "Dispatch participant", Default::default()),
                json!({}),
            )
            .unwrap()
        };
        let (registry, _registry_inbox) = register("/test/_registry");
        let (caller, _caller_inbox) = register("/test/sender");
        let (worker, requests) = register("/test/worker");
        let (other, other_requests) = register("/test/other");
        let (send, recv) = bounded(256);
        let cause = host.envelope(
            &caller.actor,
            &caller.actor,
            "review",
            json!({}),
            None,
            false,
        );
        let dispatch = |to: &Context| {
            let args = json!({"to":to.actor,"type":"health","payload":{}});
            caller.dispatch(&args, &cause, &send).unwrap()
        };
        let ended = |id: &str, actor: &Context, outcome: &str| {
            let notice = recv.try_recv().unwrap().unwrap();
            assert_eq!(notice.reply_to.as_deref(), Some(id));
            assert_eq!(notice.from, registry.actor);
            assert_eq!(notice.message.kind, "_ended");
            assert_eq!(
                notice.message.payload,
                json!({"outcome":outcome,"actor":actor.actor})
            );
            assert!(recv.try_recv().is_err());
        };
        // More than the reply inbox holds.
        for _ in 0..300 {
            let id = dispatch(&worker);
            drop(requests.try_recv().unwrap());
            ended(&id, &worker, "completed");
        }
        let id = dispatch(&worker);
        let request = requests.try_recv().unwrap();
        host.authorization
            .deliveries
            .failed(&worker.actor, &request);
        drop(request);
        ended(&id, &worker, "failed");

        // The handler returns, but work that it started still holds the delivery.
        let id = dispatch(&worker);
        let request = requests.try_recv().unwrap();
        let later = request.clone();
        drop(request);
        assert!(recv.try_recv().is_err());
        worker.reply(&later, "healthy", json!({})).unwrap();
        drop(later);
        let reply = recv.try_recv().unwrap().unwrap();
        assert_eq!(reply.reply_to, Some(id));
        assert_eq!(reply.message.kind, "healthy");
        assert!(recv.try_recv().is_err());

        // Neither an actor nor another delivery with the same ID can end it.
        let id = dispatch(&worker);
        let request = requests.try_recv().unwrap();
        assert!(worker.reply(&request, "_ended", json!({})).is_err());
        assert!(
            worker
                .send(&caller.actor.address, "_ended", json!({}), None)
                .is_err()
        );
        let mut forged = host.envelope(
            &worker.actor,
            &caller.actor,
            "_ended",
            json!({"outcome":"completed"}),
            Some(&request),
            true,
        );
        assert!(host.route(forged.clone(), None).is_err());
        forged.id = id.clone();
        forged.reply_to = None;
        forged.to = other.actor.address.clone();
        forged.to_id = Some(other.actor.id.clone());
        forged.message.kind = "health".into();
        host.route(forged, None).unwrap();
        drop(other_requests.try_recv().unwrap());
        assert!(recv.try_recv().is_err());

        // One delivery runs and one is queued when the actor retires.
        let queued = dispatch(&worker);
        host.remove(&worker.actor).unwrap();
        ended(&queued, &worker, "actor-gone");
        drop(request);
        ended(&id, &worker, "actor-gone");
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
        let (original, inbox) = host
            .register("/test/actor", false, description.clone(), json!({}))
            .unwrap();
        let first = original.description().unwrap();
        assert!(Arc::ptr_eq(&first, &host.records()[0].description));
        assert_eq!(json!(host.records()[0])["description"], *first.json());
        assert!(first.validate("health", &json!({})).is_ok());
        assert!(first.validate("healthy", &json!({})).is_err());
        let mut invalid = description.clone();
        invalid["messages"]["health"]["schema"] = json!({"$ref":"#/$defs/missing"});
        assert!(original.update_description(invalid).is_err());
        assert_eq!(
            original.description().unwrap().json(),
            &schema::runtime_controls(description.clone()).unwrap()
        );
        assert!(Arc::ptr_eq(&first, &original.description().unwrap()));
        // The entire new declaration must compile, even outgoing entries.
        let mut invalid = description.clone();
        invalid["messages"]["healthy"]["schema"] = json!({"type":"nonsense"});
        assert!(original.update_description(invalid).is_err());
        assert!(original.update_description(Value::Null).is_err());
        assert!(Arc::ptr_eq(&first, &original.description().unwrap()));

        let mut changed = description.clone();
        changed["messages"]["health"]["schema"] = json!({"type":"string"});
        original.update_description(changed).unwrap();
        let second = original.description().unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(second.validate("health", &json!({})).is_err());
        assert!(second.validate("health", &json!("ok")).is_ok());
        assert!(first.validate("health", &json!({})).is_ok());
        drop(inbox);
        let revision = host.authorization.policy.lock().unwrap().revision;
        assert!(original.update_description(description.clone()).is_err());
        assert_eq!(host.authorization.policy.lock().unwrap().revision, revision);
        assert!(Arc::ptr_eq(&second, &original.description().unwrap()));
        host.remove(&original.actor).unwrap();
        let (replacement, _) = host
            .register("/test/actor", false, description.clone(), json!({}))
            .unwrap();
        assert_ne!(original.actor.id, replacement.actor.id);
        assert!(
            replacement
                .description()
                .unwrap()
                .validate("health", &json!({}))
                .is_ok()
        );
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
        let transmitted: Envelope =
            serde_json::from_str(&receiver.try_recv().unwrap().frame.text).unwrap();
        assert_eq!(transmitted.to, "/longer_native_peer_name/actor");
        assert_eq!(transmitted.from.address, "/local/caller");
    }

    #[test]
    fn only_a_refusal_counts_as_failed_and_not_an_actor_that_went_away() {
        let host = Host::new("/local");
        let (actor, _) = host
            .register(
                "/local/actor",
                false,
                schema::description("test", "Test", Default::default()),
                json!({}),
            )
            .unwrap();
        let of = |kind: &str, payload: Value| {
            Outcome::of(&host.envelope(&actor.actor, "/local/x", kind, payload, None, false))
        };
        assert_eq!(of("result", json!({})), Outcome::Answered);
        for code in ["crashed", "delivery-cancelled"] {
            let gone = json!({"code":code,"origin":"host"});
            assert_eq!(of("error", gone), Outcome::Unknown);
            // An actor can say anything about itself.
            assert_eq!(of("error", json!({"code":code})), Outcome::Failed);
        }
        let denied = json!({"code":"denied","origin":"host"});
        assert_eq!(of("error", denied), Outcome::Failed);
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
