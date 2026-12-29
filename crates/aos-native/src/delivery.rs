//! In-memory accepted deliveries. A queue entry and a handler lease refer to
//! the same host-owned record; the final lease release records completion.
use crate::observation::Probe;
use crate::runtime::{Host, Result};
use aos_core::{ActorRef, Envelope, MAILBOX_CAPACITY, tokens::Token};
use serde::Serialize;
use serde_json::{Value, json};
use smol::channel::{Receiver, Sender, bounded};
use std::{
    collections::{BTreeMap, VecDeque},
    ops::Deref,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
};

const HOST_CAPACITY: usize = 16_384;
type Key = (String, String);
pub use aos_core::tokens::RevokeMode;
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Status {
    Queued,
    Processing,
    CancellationRequested,
    Completed,
    Failed,
    Cancelled,
}
struct Record {
    probe: Arc<Probe>,
    envelope: Envelope,
    target: ActorRef,
    authority: Arc<Token>,
    status: Mutex<Status>,
    cancelled: AtomicBool,
    /// The sender hears of a revocation at once, through `cancellations`.
    revoked: AtomicBool,
    cancel_tx: Sender<()>,
    cancel_rx: Receiver<()>,
}
impl Record {
    fn key(&self) -> Key {
        (self.target.id.clone(), self.envelope.id.clone())
    }
    fn summary(&self) -> Value {
        json!({"id":self.envelope.id,"sender":self.envelope.from,"recipient":self.target,"type":self.envelope.message.kind,"status":*self.status.lock().unwrap(),"policyVersion":self.authority.policy_version,"token":self.authority.claims.jti})
    }
    fn cancel(&self) {
        self.probe
            .record(&self.target, &self.envelope, "cancel.requested");
        self.cancelled.store(true, Ordering::Release);
        self.cancel_tx.close();
    }
}
struct Queue {
    probe: Arc<Probe>,
    count: usize,
    actor: ActorRef,
    keys: VecDeque<Key>,
    wake: Sender<()>,
}
#[derive(Default)]
struct State {
    records: BTreeMap<Key, Arc<Record>>,
    queues: BTreeMap<String, Queue>,
    history: VecDeque<Value>,
    cancellations: Vec<Envelope>,
}
#[derive(Default)]
pub struct Deliveries {
    state: Mutex<State>,
    /// Told when a delivery ends. A dispatch may still wait for its reply.
    pub(crate) host: OnceLock<Weak<Host>>,
    /// An actor has let go of a message, or its sender waits no longer.
    pub(crate) finished: event_listener::Event,
    /// Hears of each message before the code that handles it runs.
    pub(crate) begun: OnceLock<Begun>,
}
pub(crate) type Begun = Box<dyn Fn(&ActorRef, &Envelope) + Send + Sync>;
impl Deliveries {
    pub fn open(self: &Arc<Self>, actor: ActorRef) -> Inbox {
        let (tx, rx) = bounded(1);
        self.state.lock().unwrap().queues.insert(
            actor.id.clone(),
            Queue {
                probe: Probe::new(),
                count: 0,
                actor: actor.clone(),
                keys: VecDeque::new(),
                wake: tx,
            },
        );
        Inbox {
            store: self.clone(),
            actor,
            wake: rx,
        }
    }
    pub fn probe(&self, a: &ActorRef) -> Result<Arc<Probe>> {
        self.state
            .lock()
            .unwrap()
            .queues
            .get(&a.id)
            .filter(|q| q.actor == *a)
            .map(|q| q.probe.clone())
            .ok_or_else(|| aos_core::ACTOR_GONE.into())
    }
    pub fn mark(&self, a: &ActorRef, e: &Envelope, phase: &str) {
        if let Ok(r) = self.record(a, e) {
            r.probe.record(a, e, phase)
        }
    }
    fn release(state: &mut State, r: &Record) {
        let status = *r.status.lock().unwrap();
        r.probe.record(
            &r.target,
            &r.envelope,
            match status {
                Status::Cancelled => "cancelled",
                Status::Failed => "failed",
                _ => "returned",
            },
        );
        r.probe.record(&r.target, &r.envelope, "released");
        if let Some(q) = state.queues.get_mut(&r.target.id) {
            q.count -= 1;
            q.probe.capacity(q.count, false)
        }
        if state.records.len() + 1 == HOST_CAPACITY {
            for q in state.queues.values() {
                q.probe.capacity(q.count, false)
            }
        }
    }
    pub fn accept(
        &self,
        target: &ActorRef,
        message: Envelope,
        authority: Arc<Token>,
    ) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let key = (target.id.clone(), message.id.clone());
        if state.records.contains_key(&key) {
            return Err("delivery is already outstanding".into());
        }
        // Bound all outstanding work, including JS's scheduled and retained work.
        let host_full = state.records.len() >= HOST_CAPACITY;
        if host_full
            || state
                .queues
                .get(&target.id)
                .is_some_and(|q| q.count >= MAILBOX_CAPACITY)
        {
            if message.message.kind == "_observation"
                && message.message.payload["signal"] == "state"
                && let Some(q) = state.queues.get(&target.id)
                && let Some(id) = message.message.payload["watch"].as_str()
            {
                q.probe
                    .blocked
                    .lock()
                    .unwrap()
                    .insert(id.into(), message.from.clone());
            }
            return Err("mailbox full (queued and processing deliveries)".into());
        }
        let queue = state
            .queues
            .get_mut(&target.id)
            .filter(|q| q.actor == *target)
            .ok_or("actor removed after selection")?;
        if queue.wake.is_closed() {
            return Err("inbox receiver closed".into());
        }
        queue.keys.push_back(key.clone());
        queue.count += 1;
        let probe = queue.probe.clone();
        probe.capacity(queue.count, false);
        probe.record(target, &message, "accepted");
        let wake = queue.wake.clone();
        let (cancel_tx, cancel_rx) = bounded(1);
        state.records.insert(
            key,
            Arc::new(Record {
                probe,
                envelope: message,
                target: target.clone(),
                authority,
                status: Mutex::new(Status::Queued),
                cancelled: AtomicBool::new(false),
                revoked: AtomicBool::new(false),
                cancel_tx,
                cancel_rx,
            }),
        );
        if state.records.len() == HOST_CAPACITY {
            for q in state.queues.values() {
                q.probe.capacity(q.count, true)
            }
        }
        let _ = wake.try_send(());
        Ok(())
    }
    fn pop(self: &Arc<Self>, actor: &ActorRef, begin: bool) -> Result<Option<Delivery>> {
        let mut state = self.state.lock().unwrap();
        let key = state
            .queues
            .get_mut(&actor.id)
            .ok_or("inbox closed")?
            .keys
            .pop_front();
        let Some(key) = key else {
            return Ok(None);
        };
        let record = state.records[&key].clone();
        if begin {
            *record.status.lock().unwrap() = Status::Processing;
            record
                .probe
                .record(&record.target, &record.envelope, "begin");
        }
        drop(state);
        if begin {
            self.tell_begun(&record);
        }
        Ok(Some(Delivery(
            Arc::new(Lease {
                record,
                store: Arc::downgrade(self),
            }),
            begin,
        )))
    }
    fn record(&self, actor: &ActorRef, message: &Envelope) -> Result<Arc<Record>> {
        self.state
            .lock()
            .unwrap()
            .records
            .get(&(actor.id.clone(), message.id.clone()))
            .filter(|r| r.envelope == *message)
            .cloned()
            .ok_or_else(|| "DeliveryUnavailable: no accepted delivery context".into())
    }
    pub fn ensure(&self, actor: &ActorRef, message: &Envelope) -> Result<()> {
        self.active_record(actor, message).map(drop)
    }
    fn active_record(&self, actor: &ActorRef, message: &Envelope) -> Result<Arc<Record>> {
        let record = self.record(actor, message)?;
        if record.cancelled.load(Ordering::Acquire) {
            Err("DeliveryCancelled: accepted work was cancelled".into())
        } else {
            Ok(record)
        }
    }
    fn tell_begun(&self, record: &Record) {
        if let Some(begun) = self.begun.get() {
            begun(&record.target, &record.envelope);
        }
    }
    pub fn begin(&self, actor: &ActorRef, message: &Envelope) -> Result<()> {
        // Same lock as revoke: a queued cancellation and handler start cannot pass each other.
        let state = self.state.lock().unwrap();
        let record = state
            .records
            .get(&(actor.id.clone(), message.id.clone()))
            .ok_or("DeliveryCancelled: queued work was removed")?;
        if record.envelope != *message || record.cancelled.load(Ordering::Acquire) {
            return Err("DeliveryCancelled: accepted work was cancelled".into());
        }
        *record.status.lock().unwrap() = Status::Processing;
        record
            .probe
            .record(&record.target, &record.envelope, "begin");
        let record = record.clone();
        drop(state);
        self.tell_begun(&record);
        Ok(())
    }
    pub fn authority(&self, actor: &ActorRef, message: &Envelope) -> Result<Arc<Token>> {
        Ok(self.active_record(actor, message)?.authority.clone())
    }
    pub fn failed(&self, actor: &ActorRef, message: &Envelope) {
        if let Ok(record) = self.record(actor, message) {
            *record.status.lock().unwrap() = Status::Failed;
        }
    }
    pub fn check_cause(&self, actor: &ActorRef, message: &Envelope) -> Result<()> {
        if let Ok(record) = self.record(actor, message)
            && record.cancelled.load(Ordering::Acquire)
        {
            return Err("DeliveryCancelled: operation belongs to cancelled work".into());
        }
        Ok(())
    }
    pub fn take_cancellations(&self) -> Vec<Envelope> {
        std::mem::take(&mut self.state.lock().unwrap().cancellations)
    }
    pub async fn cancelled(&self, actor: &ActorRef, message: &Envelope) -> Result<()> {
        // Subscribe without owning the record that keeps the signal open.
        let receiver = self.record(actor, message)?.cancel_rx.clone();
        let _ = receiver.recv().await;
        if self
            .record(actor, message)
            .is_ok_and(|r| r.cancelled.load(Ordering::Acquire))
        {
            Ok(())
        } else {
            Err("Delivery completed before cancellation".into())
        }
    }
    /// Wait until the recipient is through with a message. Returns whether it
    /// handled all of it.
    pub async fn over(&self, actor: &ActorRef, message: &str) -> bool {
        let key = (actor.id.clone(), message.to_owned());
        let outstanding = self.state.lock().unwrap().records.get(&key).cloned();
        if let Some(record) = outstanding {
            // The signal closes with the record, so do not keep that.
            let receiver = record.cancel_rx.clone();
            drop(record);
            let _ = receiver.recv().await;
        }
        let state = self.state.lock().unwrap();
        let ended = state.history.iter().rev().find(|r| r["id"] == message);
        ended.is_some_and(|r| r["status"] == json!(Status::Completed))
    }
    fn remember(state: &mut State, record: &Record) {
        if state.history.len() == 256 {
            state.history.pop_front();
        }
        state.history.push_back(record.summary());
    }
    fn finish(&self, record: &Record) {
        let outcome = {
            let mut state = self.state.lock().unwrap();
            if state.records.remove(&record.key()).is_none() {
                return;
            }
            let mut status = record.status.lock().unwrap();
            *status = if record.cancelled.load(Ordering::Acquire) {
                Status::Cancelled
            } else if *status == Status::Failed || std::thread::panicking() {
                Status::Failed
            } else {
                Status::Completed
            };
            // Only a revocation or a retired actor cancels work.
            let outcome = if !state.queues.contains_key(&record.target.id) {
                "actor-gone"
            } else if *status == Status::Failed {
                "failed"
            } else {
                "completed"
            };
            drop(status);
            Self::release(&mut state, record);
            Self::remember(&mut state, record);
            (!record.revoked.load(Ordering::Relaxed)).then_some(outcome)
        };
        if let Some(outcome) = outcome {
            self.ended(&record.envelope, outcome);
        }
        self.finished.notify(usize::MAX);
    }
    /// Call this without a lock on the state or the router. The host takes its own.
    fn ended(&self, message: &Envelope, outcome: &str) {
        if let Some(host) = self.host.get().and_then(Weak::upgrade) {
            host.delivery_ended(message, outcome);
        }
    }
    /// Whether the actor with the ID `actor` still has the message `id`.
    pub fn holds(&self, actor: &str, id: &str) -> bool {
        let key = (actor.to_owned(), id.to_owned());
        self.state.lock().unwrap().records.contains_key(&key)
    }
    /// Called while the policy lock is held, serializing revocation with acceptance.
    pub fn revoke(&self, binding: &str, mode: RevokeMode) -> Value {
        let mut state = self.state.lock().unwrap();
        let mut dropped = Vec::new();
        let mut running = Vec::new();
        if mode != RevokeMode::Future {
            let affected: Vec<_> = state
                .records
                .values()
                .filter(|r| r.authority.depends_on(binding))
                .cloned()
                .collect();
            for record in affected {
                let mut status = record.status.lock().unwrap();
                if *status == Status::Queued {
                    record.cancel();
                    record.revoked.store(true, Ordering::Relaxed);
                    *status = Status::Cancelled;
                    dropped.push(record.key());
                    state.cancellations.push(record.envelope.clone());
                } else if mode == RevokeMode::Running && *status == Status::Processing {
                    record.cancel();
                    record.revoked.store(true, Ordering::Relaxed);
                    *status = Status::CancellationRequested;
                    running.push(record.key());
                    state.cancellations.push(record.envelope.clone());
                }
            }
            for key in &dropped {
                if let Some(queue) = state.queues.get_mut(&key.0) {
                    queue.keys.retain(|k| k != key);
                }
                if let Some(record) = state.records.remove(key) {
                    Self::release(&mut state, &record);
                    Self::remember(&mut state, &record);
                }
            }
        }
        json!({"mode":mode,"dropped":dropped.len(),"cancellationRequested":running.len()})
    }
    /// Drops the queued work of a retired actor and returns it, so that the
    /// caller can report the end with `retired`. Work that already runs ends
    /// with its last lease.
    #[must_use]
    pub fn remove(&self, actor: &ActorRef) -> Vec<Envelope> {
        let mut dropped = Vec::new();
        let mut state = self.state.lock().unwrap();
        state.queues.remove(&actor.id);
        let keys: Vec<_> = state
            .records
            .keys()
            .filter(|(id, _)| id == &actor.id)
            .cloned()
            .collect();
        for key in keys {
            if let Some(record) = state.records.get(&key).cloned() {
                record.cancel();
                let mut status = record.status.lock().unwrap();
                if *status == Status::Queued {
                    *status = Status::Cancelled;
                    drop(status);
                    state.records.remove(&key);
                    Self::release(&mut state, &record);
                    Self::remember(&mut state, &record);
                    dropped.push(record.envelope.clone());
                } else {
                    *status = Status::CancellationRequested;
                }
            }
        }
        dropped
    }
    pub fn retired(&self, dropped: &[Envelope]) {
        for message in dropped {
            self.ended(message, "actor-gone");
        }
        self.finished.notify(usize::MAX);
    }
    pub fn inspect(&self, actor: Option<&str>) -> Value {
        let state = self.state.lock().unwrap();
        json!({"outstanding":state.records.values().filter(|r| actor.is_none_or(|id| r.target.id == id)).map(|r| r.summary()).collect::<Vec<_>>(),"recent":state.history.iter().filter(|r| actor.is_none_or(|id| r["recipient"]["id"] == id)).collect::<Vec<_>>()})
    }
}
struct Lease {
    record: Arc<Record>,
    store: Weak<Deliveries>,
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(store) = self.store.upgrade() {
            store.finish(&self.record);
        }
    }
}
/// Clones retain work responsibility. Dropping the final lease acknowledges completion.
pub struct Delivery(Arc<Lease>, bool);
impl Clone for Delivery {
    fn clone(&self) -> Self {
        // A native handler owns the original lease. Clones may keep work
        // alive after it returns. Worker handoff has explicit retain/complete.
        if self.1 {
            let r = &self.0.record;
            r.probe.record(&r.target, self, "retained")
        }
        Self(self.0.clone(), false)
    }
}
impl Drop for Delivery {
    fn drop(&mut self) {
        if self.1 && Arc::strong_count(&self.0) > 1 {
            self.handler_returned()
        }
    }
}
impl Deref for Delivery {
    type Target = Envelope;
    fn deref(&self) -> &Envelope {
        &self.0.record.envelope
    }
}
impl std::fmt::Debug for Delivery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.deref().fmt(f)
    }
}
impl Serialize for Delivery {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        self.deref().serialize(serializer)
    }
}
impl Delivery {
    pub fn handler_returned(&self) {
        let r = &self.0.record;
        r.probe.record(
            &r.target,
            self,
            if self.is_cancelled() {
                "cancelled"
            } else if std::thread::panicking()
                || matches!(*r.status.lock().unwrap(), Status::Failed)
            {
                "failed"
            } else {
                "returned"
            },
        );
    }
    pub fn envelope(&self) -> Envelope {
        self.deref().clone()
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.record.cancelled.load(Ordering::Acquire)
    }
    pub async fn cancelled(&self) {
        let _ = self.0.record.cancel_rx.recv().await;
    }
    pub async fn run<T>(&self, work: impl std::future::Future<Output = Result<T>>) -> Result<T> {
        smol::future::race(
            async {
                self.cancelled().await;
                Err(
                    "DeliveryCancelled: running work cancelled; effects may already have occurred"
                        .into(),
                )
            },
            work,
        )
        .await
    }
}
pub struct Inbox {
    store: Arc<Deliveries>,
    actor: ActorRef,
    wake: Receiver<()>,
}
impl Drop for Inbox {
    fn drop(&mut self) {
        let dropped = self.store.remove(&self.actor);
        self.store.retired(&dropped);
    }
}
impl Inbox {
    async fn receive(&self, begin: bool) -> Result<Delivery> {
        loop {
            if let Some(message) = self.store.pop(&self.actor, begin)? {
                return Ok(message);
            }
            self.wake.recv().await.map_err(|_| "inbox closed")?;
        }
    }
    pub async fn recv(&self) -> Result<Delivery> {
        self.receive(true).await
    }
    pub async fn recv_queued(&self) -> Result<Delivery> {
        self.receive(false).await
    }
    pub fn try_recv(&self) -> Result<Delivery> {
        self.store
            .pop(&self.actor, true)?
            .ok_or_else(|| "inbox empty".into())
    }
    #[cfg(test)]
    pub fn is_closed(&self) -> bool {
        self.wake.is_closed()
    }
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.store
            .state
            .lock()
            .unwrap()
            .queues
            .get(&self.actor.id)
            .map_or(0, |q| q.keys.len())
    }
    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::{Context, Host};
    use aos_core::{
        authorization::{Permission, Scope},
        schema,
    };
    struct Fixture {
        host: Arc<Host>,
        admin: Arc<Context>,
        caller: Arc<Context>,
        target: Arc<Context>,
        inbox: Inbox,
        binding: String,
        _caller_inbox: Inbox,
    }
    fn fixture() -> Fixture {
        let host = Host::new("/test");
        let description = || schema::description("test", "Delivery test", Default::default());
        let (admin, _) = host
            .register("/test/admin", false, description(), json!({}))
            .unwrap();
        let (caller, caller_inbox) = host
            .register_with_authority("/test/caller", false, description(), json!({}), false)
            .unwrap();
        let (target, inbox) = host
            .register("/test/target", false, description(), json!({}))
            .unwrap();
        let resource = host.authorization.resource(&target.actor);
        let mut policy = host.authorization.policy.lock().unwrap();
        let role = policy
            .publish_role(
                &admin.actor.id,
                "reader",
                vec![Permission {
                    resource_type: resource.resource_type,
                    action: "health".into(),
                }],
                0,
            )
            .unwrap();
        policy.activate(&admin.actor.id, &role.id, 1, None).unwrap();
        let binding = policy
            .assign(
                &admin.actor.id,
                &caller.actor.id,
                &role.id,
                Scope::Resource {
                    id: resource.id,
                    descendants: false,
                },
            )
            .unwrap()
            .id;
        drop(policy);
        Fixture {
            host,
            admin,
            caller,
            target,
            inbox,
            binding,
            _caller_inbox: caller_inbox,
        }
    }
    impl Fixture {
        fn send(&self) {
            self.caller
                .send(&self.target.actor.address, "health", json!({}), None)
                .unwrap();
        }
        fn revoke(&self, mode: &str) -> Value {
            smol::block_on(self.host.authorization.dispatch(
                &self.admin.actor,
                &self.admin.actor.id,
                "roles.revoke",
                &json!({"binding":self.binding,"mode":mode}),
            ))
            .unwrap()
        }
        fn outstanding(&self) -> Vec<Value> {
            self.host
                .authorization
                .deliveries
                .inspect(Some(&self.target.actor.id))["outstanding"]
                .as_array()
                .unwrap()
                .clone()
        }
    }
    #[test]
    fn accepted_authority_survives_policy_change_and_final_lease_completes() {
        let f = fixture();
        f.send();
        let before = f.outstanding();
        assert_eq!(before[0]["status"], "queued");
        f.revoke("future");
        assert!(
            f.caller
                .send(&f.target.actor.address, "health", json!({}), None)
                .is_err()
        );
        let message = f.inbox.try_recv().unwrap();
        f.target.validate(&message).unwrap();
        let snapshot = f
            .host
            .authorization
            .deliveries
            .authority(&f.target.actor, &message)
            .unwrap();
        assert!(
            snapshot
                .check("health", &f.host.authorization.resource(&f.target.actor).id)
                .allowed()
        );
        assert_eq!(json!(snapshot.policy_version), before[0]["policyVersion"]);
        assert_eq!(f.outstanding()[0]["status"], "processing");
        let retained = message.clone();
        drop(message);
        assert_eq!(f.outstanding().len(), 1);
        drop(retained);
        assert!(f.outstanding().is_empty());
        assert_eq!(
            f.host.authorization.deliveries.inspect(None)["recent"][0]["status"],
            "completed"
        );
    }
    #[test]
    fn unfinished_work_leaves_room_for_other_messages_and_stays_revocable() {
        let f = fixture();
        f.send();
        let running = f.inbox.try_recv().unwrap();
        let token = f.outstanding()[0]["token"].clone();
        let slow: Vec<_> = (0..9)
            .map(|i| {
                let description = schema::description("test", "Slow", Default::default());
                f.host
                    .register(&format!("/test/slow{i}"), false, description, json!({}))
                    .unwrap()
            })
            .collect();
        // Each policy change makes the next delivery use a token of its own.
        for n in 0..MAILBOX_CAPACITY {
            for (i, (actor, _)) in slow.iter().enumerate() {
                smol::block_on(f.host.authorization.dispatch(
                    &f.caller.actor,
                    &f.caller.actor.id,
                    "types.define",
                    &json!({"name":"mine","version":format!("{n}.{i}"),"actions":["x"]}),
                ))
                .unwrap();
                f.admin
                    .send(&actor.actor.address, "health", json!({}), None)
                    .unwrap();
            }
        }
        f.send();
        assert_eq!(f.outstanding().len(), 2);
        // The first token has left the cache. Its delivery still runs.
        let inspect = || {
            let tokens = f.host.authorization.tokens.lock().unwrap();
            tokens.inspect(&json!({"token":token}))
        };
        assert_eq!(inspect()["total"], 1);
        assert_eq!(inspect()["entries"][0]["revocation"]["mode"], "future");
        let result = f.revoke("running");
        assert_eq!(result["dropped"], 1);
        assert_eq!(result["cancellationRequested"], 1);
        assert!(running.is_cancelled());
        assert_eq!(inspect()["entries"][0]["revocation"]["mode"], "running");
        drop(running);
        assert_eq!(inspect()["total"], 0);
        assert!(
            slow.iter()
                .all(|(_, inbox)| inbox.len() == MAILBOX_CAPACITY)
        );
    }
    #[test]
    fn queued_revocation_removes_scheduled_work_and_releases_capacity() {
        let f = fixture();
        f.send();
        f.send();
        let scheduled = smol::block_on(f.inbox.recv_queued()).unwrap();
        let result = f.revoke("queued");
        assert_eq!(result["dropped"], 2);
        assert!(f.inbox.try_recv().is_err());
        assert!(
            f.host
                .authorization
                .deliveries
                .begin(&f.target.actor, &scheduled)
                .is_err()
        );
        assert!(scheduled.is_cancelled());
        assert!(f.outstanding().is_empty());
        for _ in 0..MAILBOX_CAPACITY {
            f.admin
                .send(&f.target.actor.address, "health", json!({}), None)
                .unwrap();
        }
        assert_eq!(f.inbox.len(), MAILBOX_CAPACITY);
    }
    #[test]
    fn a_cancelled_dispatch_reports_its_cancellation_once() {
        let f = fixture();
        let (send, recv) = bounded(256);
        let cause = f.host.envelope(
            &f.caller.actor,
            &f.caller.actor,
            "review",
            json!({}),
            None,
            false,
        );
        let args = json!({"to":f.target.actor,"type":"health","payload":{}});
        let ids = [(); 2].map(|()| f.caller.dispatch(&args, &cause, &send).unwrap());
        let running = f.inbox.try_recv().unwrap();
        // The work can end before the host has sent its report.
        let mut policy = f.host.authorization.policy.lock().unwrap();
        policy.revoke(&f.admin.actor.id, &f.binding).unwrap();
        f.host
            .authorization
            .deliveries
            .revoke(&f.binding, RevokeMode::Running);
        drop(policy);
        drop(running);
        assert!(recv.try_recv().is_err());
        f.host.report_cancellations();
        let mut told = Vec::new();
        while let Ok(reply) = recv.try_recv() {
            let reply = reply.unwrap();
            assert_eq!(reply.message.payload["code"], "delivery-cancelled");
            told.push(reply.reply_to.unwrap());
        }
        told.sort();
        assert_eq!(told, ids);
    }
    #[test]
    fn cancellation_subscription_does_not_retain_finished_work() {
        let f = fixture();
        f.send();
        let delivery = f.inbox.try_recv().unwrap();
        let message = (*delivery).clone();
        let signal = f
            .host
            .authorization
            .deliveries
            .cancelled(&f.target.actor, &message);
        let mut signal = std::pin::pin!(signal);
        smol::block_on(async {
            assert!(smol::future::poll_once(signal.as_mut()).await.is_none());
            drop(delivery);
            assert!(
                smol::future::poll_once(signal)
                    .await
                    .unwrap()
                    .unwrap_err()
                    .contains("completed")
            );
        });
    }
    #[test]
    fn running_cancellation_is_requested_until_execution_releases_its_lease() {
        let f = fixture();
        f.send();
        let running = f.inbox.try_recv().unwrap();
        assert_eq!(f.revoke("running")["cancellationRequested"], 1);
        assert_eq!(f.outstanding()[0]["status"], "cancellation-requested");
        assert!(
            smol::block_on(running.run(std::future::pending::<Result<()>>()))
                .unwrap_err()
                .contains("DeliveryCancelled")
        );
        assert!(
            f.target
                .send(&f.caller.actor.address, "health", json!({}), Some(&running))
                .is_err()
        );
        drop(running);
        assert!(f.outstanding().is_empty());
        assert_eq!(
            f.host.authorization.deliveries.inspect(None)["recent"][0]["status"],
            "cancelled"
        );
    }
    #[test]
    fn revocation_and_start_are_ordered_without_rechecking_policy() {
        for _ in 0..32 {
            let f = fixture();
            f.send();
            let scheduled = smol::block_on(f.inbox.recv_queued()).unwrap();
            let (start, revoked) = std::thread::scope(|scope| {
                let start = scope.spawn(|| {
                    f.host
                        .authorization
                        .deliveries
                        .begin(&f.target.actor, &scheduled)
                });
                let revoke = scope.spawn(|| f.revoke("queued"));
                (start.join().unwrap(), revoke.join().unwrap())
            });
            if start.is_ok() {
                assert_eq!(revoked["dropped"], 0);
                f.target.validate(&scheduled).unwrap();
            } else {
                assert_eq!(revoked["dropped"], 1);
                assert!(scheduled.is_cancelled());
            }
        }
    }
}
