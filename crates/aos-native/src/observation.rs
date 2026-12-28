//! Each registration owns its accounting and wakeup. Nothing awaits an
//! observer while holding an actor lease, the router or the policy lock.
use crate::runtime::{Host, Result};
use aos_core::{
    ActorRef, Envelope,
    observation::{Source, Time},
};
use serde_json::{Value, json};
use smol::channel::{Receiver, Sender, bounded};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, OnceLock},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

pub fn now() -> Time {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    Time {
        mono: ORIGIN.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.,
        unix: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64()
            * 1000.,
    }
}
pub struct Probe {
    pub source: Mutex<Source>,
    traces: std::sync::atomic::AtomicBool,
    wake: Sender<()>,
    rx: Receiver<()>,
    // A full receiver remembers only where to announce readiness.
    pub blocked: Mutex<BTreeMap<String, ActorRef>>,
}
impl Probe {
    pub fn new() -> Arc<Self> {
        let (wake, rx) = bounded(1);
        Arc::new(Self {
            source: Mutex::default(),
            traces: Default::default(),
            wake,
            rx,
            blocked: Mutex::default(),
        })
    }
    pub fn update_interest(&self, s: &Source) {
        self.traces
            .store(s.interested("traces"), std::sync::atomic::Ordering::Release);
    }
    pub fn traces(&self) -> bool {
        self.traces.load(std::sync::atomic::Ordering::Acquire)
    }
    pub fn wake(&self) {
        let _ = self.wake.try_send(());
    }
    pub fn record(&self, actor: &ActorRef, e: &Envelope, phase: &str) {
        let mut s = self.source.lock().unwrap();
        s.transition(actor, e, phase, now());
        if s.pending() {
            self.wake()
        }
    }
    pub fn capacity(&self, n: usize, full: bool) {
        let mut s = self.source.lock().unwrap();
        let changed = (s.full(), s.host_full);
        s.capacity(n, full);
        if changed != (s.full(), s.host_full) {
            self.wake()
        }
    }
    pub fn watch(&self, observer: &ActorRef, id: &str) -> Option<aos_core::observation::Watch> {
        self.source
            .lock()
            .unwrap()
            .watches
            .iter()
            .find(|w| &w.observer == observer && w.id == id)
            .cloned()
    }
    pub fn emit(&self, signal: &str, record: Value, provenance: &str) {
        let mut s = self.source.lock().unwrap();
        s.emit(signal, record, provenance);
        if s.pending() {
            self.wake()
        }
    }
    pub fn start(self: &Arc<Self>, host: &Arc<Host>, actor: ActorRef) {
        let weak = Arc::downgrade(host);
        let probe = Arc::downgrade(self);
        let rx = self.rx.clone();
        smol::spawn(async move {
            let mut interests = BTreeMap::new();
            let Some(mut changed) = weak
                .upgrade()
                .map(|host| host.authorization.policy.listen())
            else {
                return;
            };
            loop {
                // Stay subscribed while draining. A revocation racing the last
                // publication must also retire an otherwise idle watch.
                let invalidated = smol::future::race(
                    async {
                        (&mut changed).await;
                        true
                    },
                    async {
                        let _ = rx.recv().await;
                        false
                    },
                )
                .await;
                let (Some(host), Some(probe)) = (weak.upgrade(), probe.upgrade()) else {
                    break;
                };
                if invalidated {
                    changed = host.authorization.policy.listen();
                }
                if !host.owner_present(&actor) {
                    break;
                }
                let (watches, full, global) = {
                    let s = probe.source.lock().unwrap();
                    (s.watches.clone(), s.full(), s.host_full)
                };
                if host.registration_view(|l, r, _| {
                    r.is_local(&actor) && l.pressure(&actor, full, global)
                }) {
                    host.health_changed.notify(usize::MAX);
                }
                if !full && !global {
                    let ready = std::mem::take(&mut *probe.blocked.lock().unwrap());
                    for (watch, source) in ready {
                        let _ = host.route(
                            host.envelope(
                                &actor,
                                &source,
                                "_ready",
                                json!({"watch":watch}),
                                None,
                                false,
                            ),
                            None,
                        );
                    }
                }
                let mut removed = BTreeSet::new();
                for w in &watches {
                    let owner = interests
                        .entry(w.id.clone())
                        .or_insert_with(|| host.watch_owner(&w.observer));
                    if owner.as_ref().is_some_and(|o| o.link_closed())
                        || !host.owner_present(&w.observer)
                        || !host.authorization.permitted(&actor, w)
                    {
                        removed.insert(w.id.clone());
                    }
                }
                interests
                    .retain(|id, _| !removed.contains(id) && watches.iter().any(|w| w.id == *id));
                let batch = {
                    let mut s = probe.source.lock().unwrap();
                    s.watches.retain(|w| !removed.contains(&w.id));
                    let batch = s.drain(now());
                    probe.update_interest(&s);
                    batch
                };
                let mut records = crate::wire::StateRecords::default();
                for pending in batch {
                    let Some(w) = probe.watch(&pending.observer, &pending.watch) else {
                        continue;
                    };
                    if !host.authorization.permitted(&actor, &w) {
                        continue;
                    }
                    let (notice, record) = pending.into_parts(&actor);
                    let resync = record["type"] == "state.resync";
                    let mut event = host.envelope(
                        &actor,
                        &notice.observer,
                        "_observation",
                        notice.payload,
                        None,
                        false,
                    );
                    if let Some(id) = record["causation"].as_str() {
                        event.causation = Some(id.into());
                    }
                    if let Some(id) = record["correlation"].as_str() {
                        event.correlation = id.into();
                    }
                    // Trace and activity records can require peer-specific
                    // rewriting. Local deliveries still take an owned Value.
                    let delivery = if w.signal == "state" && !host.is_local(&notice.observer) {
                        records
                            .encode(record)
                            .and_then(|encoded| host.begin_state_delivery(event, encoded))
                    } else {
                        event.message.payload["record"] = Arc::unwrap_or_clone(record);
                        host.begin_delivery(event)
                    };
                    match delivery {
                        Ok(None) => {}
                        Ok(Some(receipt)) => {
                            let probe = Arc::downgrade(&probe);
                            smol::spawn(async move {
                                if let Err(err) = receipt.wait().await
                                    && let Some(probe) = probe.upgrade()
                                {
                                    probe.failure(&w, &err, resync)
                                }
                            })
                            .detach()
                        }
                        Err(err) => {
                            probe.failure(&w, &err, resync);
                            // The remote inbox never saw this delivery, so it
                            // cannot send _ready. Rearm on local link capacity.
                            if err == crate::runtime::OUTBOUND_FULL && w.signal == "state" {
                                host.wait_for_link_capacity(&w.observer, &actor, &probe);
                            }
                        }
                    }
                }
            }
        })
        .detach();
    }
    fn failure(&self, w: &aos_core::observation::Watch, err: &str, resync: bool) {
        let mut s = self.source.lock().unwrap();
        s.lost(&w.signal, Some(&w.id));
        if err.contains("ActorGone") || err.contains("observation ended") {
            s.watches.retain(|x| x.id != w.id);
            s.refresh();
            self.wake()
        } else if w.signal == "state" && !resync && !err.contains("full") {
            self.wake()
        }
    }
}
impl crate::runtime::Context {
    pub fn log(&self, cause: &Envelope, name: &str, severity: u8, attributes: Value) -> Result<()> {
        self.instrument(
            cause,
            &json!({"type":"log","name":name,"severity":severity,"attributes":attributes}),
        )
    }
    pub fn measure(
        &self,
        cause: &Envelope,
        kind: &str,
        name: &str,
        value: f64,
        unit: &str,
    ) -> Result<()> {
        self.instrument(
            cause,
            &json!({"type":kind,"name":name,"value":value,"unit":unit}),
        )
    }
    pub async fn span<T>(
        &self,
        cause: &Envelope,
        name: &str,
        work: impl std::future::Future<Output = Result<T>>,
    ) -> Result<T> {
        let start = now().unix;
        let id = self
            .host
            .envelope(&self.actor, &self.actor, "span", Value::Null, None, false)
            .id;
        let _ = self.instrument(
            cause,
            &json!({"type":"span.started","name":name,"id":id,"startTime":start}),
        );
        let result = work.await;
        let outcome = if result.is_ok() { "returned" } else { "failed" };
        let _ = self.instrument(
            cause,
            &json!({"type":"span.ended","name":name,"id":id,"startTime":start,"outcome":outcome}),
        );
        result
    }
    pub fn instrument(&self, cause: &Envelope, record: &Value) -> Result<()> {
        let probe = self.host.authorization.deliveries.probe(&self.actor)?;
        probe
            .source
            .lock()
            .unwrap()
            .instrument(&self.actor, cause, record, now())?;
        probe.wake();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        delivery::Inbox,
        runtime::{Context, deadline},
    };
    use aos_core::{MAILBOX_CAPACITY, schema};
    use std::time::Duration;

    fn register(host: &Arc<Host>, name: &str) -> (Arc<Context>, Inbox) {
        host.register(
            &host.address(name),
            false,
            schema::description("fixture", "Observation fixture", Default::default()),
            json!({}),
        )
        .unwrap()
    }
    async fn notice(inbox: &Inbox, kind: &str) -> Value {
        deadline(Duration::from_secs(5), async {
            loop {
                let n = inbox.recv().await?;
                assert_eq!(n.message.kind, "_observation");
                let record = &n.message.payload["record"];
                if record["type"] == kind {
                    return Ok(record.clone());
                }
            }
        })
        .await
        .unwrap()
    }
    #[test]
    fn full_target_allows_late_watch_and_full_observer_gets_last_revision() {
        smol::block_on(async {
            let h = Host::new("/test");
            let (source, work) = register(&h, "source");
            let (observer, updates) = register(&h, "observer");
            for _ in 0..MAILBOX_CAPACITY {
                observer
                    .send("/test/source", "health", json!({}), None)
                    .unwrap();
            }
            let opened = observer
                .observe("/test/source", "metrics", None)
                .await
                .unwrap();
            let m = &opened.message.payload["metrics"];
            assert_eq!(m["inboxFull"], true);
            assert_eq!(m["active"], MAILBOX_CAPACITY);
            observer
                .call(
                    &source.actor,
                    "_unobserve",
                    json!({"watch":opened.message.payload["watch"]}),
                    None,
                )
                .await
                .unwrap();
            let cause = work.recv().await.unwrap();
            for _ in 0..MAILBOX_CAPACITY {
                source
                    .send("/test/observer", "health", json!({}), None)
                    .unwrap();
            }
            let opened = observer
                .observe("/test/source", "state", None)
                .await
                .unwrap();
            source.change_state(json!({"count":1}), &cause);
            let probe = h.authorization.deliveries.probe(&source.actor).unwrap();
            deadline(Duration::from_secs(5), async {
                loop {
                    if probe.source.lock().unwrap().drops.contains_key("state") {
                        return Ok(());
                    }
                    smol::future::yield_now().await
                }
            })
            .await
            .unwrap();
            for _ in 0..MAILBOX_CAPACITY {
                assert_eq!(updates.recv().await.unwrap().message.kind, "health");
            }
            assert_eq!(notice(&updates, "state.resync").await["revision"], 1);
            assert_eq!(source.state_view()["state"]["count"], 1);
            for _ in 0..2 {
                observer
                    .call(
                        &source.actor,
                        "_unobserve",
                        json!({"watch":opened.message.payload["watch"]}),
                        None,
                    )
                    .await
                    .unwrap();
            }
            assert_eq!(source.state_view()["observation"]["observers"], 0);
        });
    }
    #[test]
    fn fanout_has_distinct_processing_spans_and_retained_work() {
        smol::block_on(async {
            let h = Host::new("/test");
            let (caller, updates) = register(&h, "observer");
            let (a, one) = register(&h, "worker/one");
            let (b, two) = register(&h, "worker/two");
            for actor in [&a, &b] {
                caller
                    .observe(&actor.actor.address, "traces", None)
                    .await
                    .unwrap();
            }
            caller
                .send("/test/worker/*", "health", json!({}), None)
                .unwrap();
            let first = one.recv().await.unwrap();
            let start = notice(&updates, "span.started").await;
            h.authorization
                .deliveries
                .mark(&a.actor, &first, "retained");
            first.handler_returned();
            let work = notice(&updates, "span.started").await;
            assert_eq!(work["parentSpanId"], start["spanId"]);
            let end = notice(&updates, "span.ended").await;
            assert_eq!(end["outcome"], "returned");
            drop(first);
            assert_eq!(notice(&updates, "span.ended").await["name"], "work");
            let second = two.recv().await.unwrap();
            h.authorization.deliveries.failed(&b.actor, &second);
            drop(second);
            let failure = notice(&updates, "span.ended").await;
            assert_eq!(failure["outcome"], "failed");
            assert_eq!(end["traceId"], failure["traceId"]);
            assert_eq!(end["messageId"], failure["messageId"]);
            assert_ne!(end["spanId"], failure["spanId"]);
            let m = caller
                .observe(&b.actor.address, "metrics", None)
                .await
                .unwrap();
            let metrics = &m.message.payload["metrics"]["operations"]["health"];
            assert_eq!(metrics["errors"], 1);
            assert_eq!(metrics["queueMs"]["count"], 1);
        });
    }
    #[test]
    fn renewal_rejects_stale_release_and_actor_cannot_forge_output() {
        smol::block_on(async {
            let h = Host::new("/test");
            let (c, events) = register(&h, "observer");
            let (s, _inbox) = register(&h, "source");
            assert!(
                c.call(&s.actor.address, "_observe.logs", json!({}), None)
                    .await
                    .is_err()
            );
            assert!(
                c.call(
                    &s.actor,
                    "_observe.state",
                    json!({"filter":{"severity":1}}),
                    None
                )
                .await
                .is_err()
            );
            let old = c.observe(&s.actor.address, "activity", None).await.unwrap();
            let current = c.observe(&s.actor.address, "activity", None).await.unwrap();
            assert_ne!(
                old.message.payload["watch"],
                current.message.payload["watch"]
            );
            c.call(
                &s.actor,
                "_unobserve",
                json!({"watch":old.message.payload["watch"]}),
                None,
            )
            .await
            .unwrap();
            s.publish("erase", json!({"x":1}), &old);
            let e = deadline(Duration::from_secs(5), events.recv())
                .await
                .unwrap();
            assert_eq!(e.message.kind, "_observation");
            assert_eq!(e.message.payload["record"]["type"], "erase");
            assert!(
                s.send(
                    &c.actor.address,
                    "_observation",
                    e.message.payload.clone(),
                    None
                )
                .is_err()
            );
            assert!(h.begin_delivery(e.envelope()).is_err());
            c.call(
                &s.actor,
                "_unobserve",
                json!({"watch":current.message.payload["watch"]}),
                None,
            )
            .await
            .unwrap();
            let mut forged = e.envelope();
            forged.message.payload["sequence"] = json!(2);
            assert!(h.begin_delivery(forged).is_err());
        });
    }
}

#[cfg(test)]
mod inspector_tests {
    use crate::{
        actors, registry,
        runtime::{Host, deadline},
    };
    use aos_core::schema;
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn inspector_links_a_single_send_to_each_processing_span() {
        smol::block_on(async {
            let host = Host::new_trusted("/local");
            let _registry = registry::start(&host).unwrap();
            let (inspect, timeline) = actors::start_observer(&host).unwrap();
            let new = |address: &str| {
                host.register(
                    address,
                    false,
                    schema::description("worker", "fixture", Default::default()),
                    json!({}),
                )
                .unwrap()
            };
            let (driver, _) = new("/local/driver");
            let (first, a) = new("/local/work/a");
            let (second, b) = new("/local/work/b");
            for source in [
                "/local/_router",
                &first.actor.address,
                &second.actor.address,
            ] {
                driver
                    .call(
                        &inspect.actor,
                        "watch",
                        json!({"source":source,"signals":["traces"]}),
                        None,
                    )
                    .await
                    .unwrap();
            }
            driver
                .send("/local/work/*", "health", json!({}), None)
                .unwrap();
            let one = a.recv().await.unwrap();
            let id = one.id.clone();
            drop(one);
            let two = b.recv().await.unwrap();
            host.authorization.deliveries.failed(&second.actor, &two);
            drop(two);
            let spans = deadline(Duration::from_secs(5), async {
                loop {
                    let spans = timeline
                        .lock()
                        .unwrap()
                        .iter()
                        .map(|m| &m.message.payload["record"])
                        .filter(|r| r["messageId"] == id && r["type"] == "span.ended")
                        .cloned()
                        .collect::<Vec<_>>();
                    if spans.len() == 3 {
                        return Ok(spans);
                    }
                    smol::future::yield_now().await;
                }
            })
            .await
            .unwrap();
            let send = spans.iter().find(|r| r["name"] == "send").unwrap();
            let handlers: Vec<_> = spans.iter().filter(|r| r["name"] == "process").collect();
            assert_eq!(handlers.len(), 2);
            assert!(handlers.iter().all(|r|r["parentSpanId"]==send["spanId"]&&r["traceId"]==send["traceId"]));
            assert_ne!(handlers[0]["spanId"], handlers[1]["spanId"]);
            assert!(
                handlers
                    .iter()
                    .any(|r| r["target"]["id"] == second.actor.id && r["outcome"] == "failed")
            );
        })
    }
}
