//! Runtime-owned observation, execution accounting and inspection views.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
/// Changed top-level fields, including explicit null values, and removed keys.
/// Views are JSON objects. Arrays/nested values are replaced only when changed;
/// actors should keep growing transcripts out of their compact inspection view.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StateDelta {
    pub base_revision: u64,
    pub revision: u64,
    pub set: Map<String, Value>,
    pub remove: Vec<String>,
}
impl StateDelta {
    pub fn between(base_revision: u64, before: &Value, after: &Value) -> Self {
        let before = before.as_object().expect("inspection view is an object");
        let after = after.as_object().expect("inspection view is an object");
        Self {
            base_revision,
            revision: base_revision + 1,
            set: after
                .iter()
                .filter(|(k, v)| before.get(*k) != Some(*v))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            remove: before
                .keys()
                .filter(|k| !after.contains_key(*k))
                .cloned()
                .collect(),
        }
    }
    /// A gap or duplicate never partially mutates the view. Query state to resync.
    pub fn apply(&self, revision: &mut u64, state: &mut Value) -> Result<()> {
        if *revision != self.base_revision
            || Some(self.revision) != self.base_revision.checked_add(1)
        {
            return Err("state revision gap; query get-state to resynchronize".into());
        }
        let state = state
            .as_object_mut()
            .ok_or("inspection view must be an object")?;
        for key in &self.remove {
            state.remove(key);
        }
        state.extend(self.set.clone());
        *revision = self.revision;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn trace_prefixes_preserve_root_and_processing_links() {
        let full = |input: &str| format!("{:x}", Sha256::digest(input.as_bytes()));
        let mut root = Trace::send("request", "sender", None);
        root.validate().unwrap();
        assert_eq!(root.trace_id, full("request")[..32]);
        assert_eq!(root.span_id, full("request")[..16]);
        assert!(root.parent_span_id.is_none());
        root.flags = 0;
        for parent in [Some(&root), None] {
            let cause = Some(("sender", "request", parent));
            let reply = Trace::send("reply", "target", cause);
            reply.validate().unwrap();
            assert_eq!(reply.span_id, full("reply")[..16]);
            assert_eq!(
                reply.parent_span_id.unwrap(),
                full("target:sender:process:request")[..16]
            );
            assert_eq!(
                reply.trace_id,
                full(if parent.is_some() {
                    "request"
                } else {
                    "sender:request"
                })[..32]
            );
            assert_eq!(reply.flags, if parent.is_some() { 0 } else { 1 });
            assert_eq!(
                Trace::send("other", "sibling", cause).trace_id,
                reply.trace_id
            );
        }
    }

    #[test]
    fn watches_share_a_positive_decision_until_policy_or_guards_change() {
        let mut policy = Authorization::default();
        policy.bootstrap("viewer");
        let actor = ActorRef {
            id: "source".into(),
            address: "/host/source".into(),
        };
        let request: Envelope = serde_json::from_value(json!({
            "from":{"address":"/host/viewer","id":"viewer"}, "id":"open",
            "to":actor.address,"to_id":actor.id,"correlation":"open",
            "message":{"type":"_observe.state","payload":{}}
        }))
        .unwrap();
        let mut source = Source::default();
        let authority = policy.resolve("viewer", &actor.id);
        source
            .control(&actor, &request, &authority, Time::default())
            .unwrap();
        let original = &source.watches[0];
        let delivery = original.clone();
        let mut guards = BTreeMap::new();
        assert_eq!(
            original.authorized_at.load(Ordering::Relaxed),
            policy.revision
        );
        policy.bootstrap("unrelated");
        assert_ne!(
            original.authorized_at.load(Ordering::Relaxed),
            policy.revision
        );
        assert!(delivery.permitted(&policy, &actor, &guards));
        assert_eq!(
            original.authorized_at.load(Ordering::Relaxed),
            policy.revision
        );
        guards.insert(
            (actor.id.clone(), "get-state".into()),
            ("read".into(), "missing".into()),
        );
        assert!(!original.permitted(&policy, &actor, &guards));
        guards.clear();
        assert!(original.permitted(&policy, &actor, &guards));
        policy.remove_subject("viewer");
        assert!(!delivery.permitted(&policy, &actor, &guards));
        assert!(!original.permitted(&policy, &actor, &guards));
    }

    #[test]
    fn trace_filters_intersect_record_types_operations_and_sampling() {
        let request = |signal: &str, filter: Value| -> Envelope {
            serde_json::from_value(json!({
                "from":{"address":"/host/viewer","id":"viewer"}, "id":"open",
                "to":"/host/_router","to_id":"router","correlation":"open",
                "message":{"type":format!("_observe.{signal}"),"payload":{"filter":filter}}
            }))
            .unwrap()
        };
        let filter = json!({
            "kinds":["route.accepted","route.enqueued"], "operations":["work","health"],
            "excludeOperations":["health"], "sample":2
        });
        let (_, f) = interest(&request("traces", filter)).unwrap();
        let matches = |kind: &str, operation: &str, id: &str| {
            f.matches(&json!({"type":kind,"operation":operation,"traceId":id}))
        };
        assert!(matches("route.accepted", "work", "00000002"));
        assert!(matches("route.enqueued", "work", "00000002"));
        assert!(!matches("route.attempt", "work", "00000002"));
        assert!(!matches("route.accepted", "health", "00000002"));
        assert!(!matches("route.accepted", "other", "00000002"));
        assert!(!matches("route.accepted", "work", "00000001"));
        for signal in ["activity", "state", "logs", "metrics"] {
            assert!(interest(&request(signal, json!({"excludeOperations":["health"]}))).is_err());
        }
    }

    #[test]
    fn only_observers_of_a_dropped_record_see_a_sequence_gap() {
        let mut source = Source::default();
        for level in [1, 9] {
            source.watches.push(Watch {
                observer: ActorRef {
                    id: level.to_string(),
                    address: format!("/test/o{level}"),
                },
                signal: "logs".into(),
                id: level.to_string(),
                request: format!("open-{level}"),
                action: "_observe.logs".into(),
                filter: Filter {
                    severity: Some(level),
                    ..Filter::default()
                },
                sequence: 0,
                grants: Default::default(),
                admin: true,
                authorized_at: Default::default(),
                dirty: false,
                skipped: 0,
                after: 0,
            });
        }
        source.refresh();
        for _ in 0..MAILBOX_CAPACITY {
            source.emit("logs", json!({"severity":9}), "actor");
        }
        source.emit("logs", json!({"severity":1}), "actor");
        assert_eq!(source.drops["logs"], 1);
        let queued = source.drain(Time::default());
        assert_eq!(queued.last().unwrap().sequence, MAILBOX_CAPACITY as u64);
        source.emit("logs", json!({"severity":9}), "actor");
        let next = source.drain(Time::default());
        assert_eq!(next[0].sequence, MAILBOX_CAPACITY as u64 + 2);
        assert_eq!(next[1].sequence, MAILBOX_CAPACITY as u64 + 1);
    }
    #[test]
    fn reconstructs_null_removal_and_detects_gap_without_mutation() {
        let mut state = json!({"phase":"idle","keep":"large unchanged value","removed":1});
        let next = json!({"phase":"running","keep":"large unchanged value","nullable":null});
        let delta = StateDelta::between(8, &state, &next);
        assert!(!delta.set.contains_key("keep"));
        let mut revision = 7;
        let original = state.clone();
        assert!(delta.apply(&mut revision, &mut state).is_err());
        assert_eq!(state, original);
        revision = 8;
        delta.apply(&mut revision, &mut state).unwrap();
        assert_eq!(state, next);
        assert_eq!(revision, 9);
        assert!(delta.apply(&mut revision, &mut state).is_err());
    }
}

use crate::{
    ActorRef, Envelope, MAILBOX_CAPACITY,
    authorization::{Authorization, ResolvedAuthority},
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

type Result<T> = std::result::Result<T, String>;
pub const ACTIONS: [&str; 6] = [
    "_observe.state",
    "_observe.activity",
    "_observe.metrics",
    "_observe.traces",
    "_observe.logs",
    "_unobserve",
];
pub fn automatic(kind: &str) -> bool {
    !kind.starts_with('_') && kind != "otlp.export"
}
pub fn control(kind: &str) -> bool {
    ACTIONS.contains(&kind) || kind == "shell.follow"
}
pub fn system(kind: &str) -> bool {
    matches!(
        kind,
        "_observation" | "_observed" | "_unobserved" | "_ready"
    )
}
pub fn outgoing(kind: &str) -> Result<()> {
    if kind.starts_with('_') && !ACTIONS.contains(&kind) {
        return Err("reserved runtime output".into());
    }
    Ok(())
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Trace {
    pub trace_id: String,
    pub span_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
    pub flags: u8,
}
// Trace and span IDs use the first 16 and 8 bytes of the existing
// digest. Encode only that prefix, once, without formatting a 64-byte string.
fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 15) as usize] as char);
    }
    out
}
fn span_id(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part.as_bytes());
    }
    hex(&hash.finalize()[..8])
}

fn process_id(target: &str, sender: &str, message: &str) -> String {
    span_id(&[target, ":", sender, ":process:", message])
}
fn trace_id(sender: &str, message: &str, parent: Option<&Trace>) -> String {
    if let Some(parent) = parent {
        return parent.trace_id.clone();
    }
    let hash = Sha256::new()
        .chain_update(sender)
        .chain_update(":")
        .chain_update(message)
        .finalize();
    hex(&hash[..16])
}
impl Trace {
    /// Link a send directly to its causal processing span, including when
    /// the first request arrived with no trace context.
    pub fn send(id: &str, source: &str, cause: Option<(&str, &str, Option<&Trace>)>) -> Self {
        let hash = Sha256::digest(id.as_bytes());
        let (trace_id, parent_span_id, flags) = match cause {
            Some((sender, message, parent)) => (
                trace_id(sender, message, parent),
                Some(process_id(source, sender, message)),
                parent.map_or(1, |p| p.flags),
            ),
            None => (hex(&hash[..16]), None, 1),
        };
        Self {
            trace_id,
            span_id: hex(&hash[..8]),
            parent_span_id,
            flags,
        }
    }
    pub fn validate(&self) -> Result<()> {
        for (s, n) in [(&self.trace_id, 32), (&self.span_id, 16)]
            .into_iter()
            .chain(self.parent_span_id.as_ref().map(|p| (p, 16)))
        {
            if s.len() != n
                || !s.bytes().all(|b| b.is_ascii_hexdigit())
                || s.bytes().all(|b| b == b'0')
            {
                return Err("invalid trace context".into());
            }
        }
        Ok(())
    }
}
pub fn process(e: &Envelope, target: &ActorRef) -> Trace {
    Trace {
        trace_id: trace_id(&e.from.id, &e.id, e.trace.as_ref()),
        span_id: process_id(&target.id, &e.from.id, &e.id),
        parent_span_id: e.trace.as_ref().map(|p| p.span_id.clone()),
        flags: e.trace.as_ref().map_or(1, |p| p.flags),
    }
}
#[derive(Default, Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Filter {
    #[serde(default)]
    kinds: BTreeSet<String>,
    #[serde(default)]
    operations: BTreeSet<String>,
    #[serde(default, rename = "excludeOperations")]
    exclude_operations: BTreeSet<String>,
    severity: Option<u8>,
    sample: Option<u32>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Open {
    #[serde(default)]
    filter: Filter,
}
fn interest(e: &Envelope) -> Result<(String, Filter)> {
    if e.to_id.is_none() || e.reply_to.is_some() {
        return Err("observe an exact ActorRef".into());
    }
    let k = e.message.kind.as_str();
    let signal = if k == "shell.follow" {
        "screen"
    } else {
        k.strip_prefix("_observe.").ok_or("unknown control")?
    };
    let f: Open = serde_json::from_value(e.message.payload.clone()).map_err(|e| e.to_string())?;
    let f = f.filter;
    if (!f.kinds.is_empty() && signal != "activity" && signal != "traces")
        || ((!f.operations.is_empty() || !f.exclude_operations.is_empty()) && signal != "traces")
        || f.severity
            .is_some_and(|s| signal != "logs" || !(1..=24).contains(&s))
        || f.sample.is_some_and(|s| signal != "traces" || s == 0)
    {
        return Err("invalid filter for signal".into());
    }
    Ok((signal.into(), f))
}
fn release(e: &Envelope) -> Result<&str> {
    if e.to_id.is_none()
        || e.reply_to.is_some()
        || e.message.payload.as_object().map(Map::len) != Some(1)
    {
        return Err("release requires an exact target and watch".into());
    }
    e.message.payload["watch"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing watch".into())
}
impl Filter {
    fn matches(&self, v: &Value) -> bool {
        (self.kinds.is_empty() || v["type"].as_str().is_some_and(|k| self.kinds.contains(k)))
            && (self.operations.is_empty()
                || v["operation"]
                    .as_str()
                    .is_some_and(|k| self.operations.contains(k)))
            && (self.exclude_operations.is_empty()
                || !v["operation"]
                    .as_str()
                    .is_some_and(|k| self.exclude_operations.contains(k)))
            && self
                .severity
                .is_none_or(|s| v["severity"].as_u64().unwrap_or_default() >= s as u64)
            && self.sample.is_none_or(|n| {
                v["traceId"]
                    .as_str()
                    .and_then(|id| id.get(..8))
                    .and_then(|x| u32::from_str_radix(x, 16).ok())
                    .is_some_and(|x| x % n == 0)
            })
    }
}
/// Host receiving notifications. Neither an ambient administrator grant nor
/// an old JWT can replace the outbound request and its exact participants.
#[derive(Default)]
pub struct Callbacks(Vec<Callback>);
struct Callback {
    observer: ActorRef,
    source: ActorRef,
    signal: String,
    filter: Filter,
    request: String,
    watch: Option<String>,
    sequence: u64,
}
impl Callbacks {
    pub fn sent(&mut self, e: &Envelope) -> Result<()> {
        let source = ActorRef {
            address: e.to.clone(),
            id: e.to_id.clone().ok_or("observation needs an ActorRef")?,
        };
        if e.message.kind == "_unobserve" {
            let watch = release(e)?;
            self.0.retain(|c| {
                c.observer != e.from || c.source != source || c.watch.as_deref() != Some(watch)
            });
            return Ok(());
        }
        let (signal, filter) = interest(e)?;
        self.0.retain(|c| {
            c.observer != e.from || c.source != source || c.signal != signal || c.filter != filter
        });
        self.0.push(Callback {
            observer: e.from.clone(),
            source,
            signal,
            filter,
            request: e.id.clone(),
            watch: None,
            sequence: 0,
        });
        Ok(())
    }
    pub fn releases(&self, observer: &ActorRef) -> Vec<(ActorRef, String)> {
        self.0
            .iter()
            .filter(|c| &c.observer == observer)
            .filter_map(|c| Some((c.source.clone(), c.watch.clone()?)))
            .collect()
    }
    pub fn forget(&mut self, matches: impl Fn(&ActorRef) -> bool) {
        self.0
            .retain(|c| !matches(&c.observer) && !matches(&c.source))
    }
    pub fn verify(&mut self, e: &Envelope, commit: bool) -> Result<()> {
        let p = &e.message.payload;
        let c = self
            .0
            .iter_mut()
            .find(|c| {
                c.source == e.from
                    && c.observer.address == e.to
                    && Some(&c.observer.id) == e.to_id.as_ref()
                    && p["signal"] == c.signal
                    && p["request"] == c.request
            })
            .ok_or("PermissionDenied: observation ended")?;
        let watch = p["watch"].as_str().ok_or("missing watch")?;
        if p["source"] != json!(e.from) || c.watch.as_ref().is_some_and(|w| w != watch) {
            return Err("stale observation".into());
        }
        if e.message.kind == "_observed" {
            if e.reply_to.as_ref() != Some(&c.request) {
                return Err("invalid observation reply".into());
            }
        } else {
            let seq = p["sequence"].as_u64().ok_or("missing sequence")?;
            if e.reply_to.is_some() || seq <= c.sequence || !p["record"].is_object() {
                return Err("duplicate or invalid observation".into());
            }
            if commit {
                c.sequence = seq
            }
        }
        if commit {
            c.watch = Some(watch.into())
        }
        Ok(())
    }
}
/// Issue a capability for one reserved data type only. Revalidate the live
/// callback separately on every acceptance, including cached remote tokens.
pub fn narrow(
    authority: &mut ResolvedAuthority,
    target: &ActorRef,
    e: &Envelope,
    mut bindings: BTreeSet<String>,
) {
    authority.administrator = false;
    authority.grants.clear();
    authority.bindings.clear();
    bindings.insert("@observation".into());
    authority
        .grants
        .entry(format!("{}::resource::actor", target.id))
        .or_default()
        .insert(e.message.kind.clone(), bindings);
}
#[derive(Clone, Debug)]
pub struct Watch {
    pub observer: ActorRef,
    pub signal: String,
    pub id: String,
    pub request: String,
    pub action: String,
    filter: Filter,
    sequence: u64,
    pub grants: BTreeSet<String>,
    pub admin: bool,
    // Snapshot and delivery copies of the same watch share only this positive
    // decision. A replacement watch receives a new grant set and revision.
    authorized_at: Arc<AtomicU64>,
    pub dirty: bool,
    // These records follow the entire queued prefix. Preserve that order
    // when the next drain advances the observer's sequence.
    skipped: u64,
    after: u64,
}
impl Watch {
    /// The caller holds the authoritative policy and guard snapshot. Guard
    /// definitions can change independently of the policy revision.
    pub fn permitted(
        &self,
        policy: &Authorization,
        source: &ActorRef,
        guards: &BTreeMap<(String, String), (String, String)>,
    ) -> bool {
        if self.authorized_at.load(Ordering::Relaxed) != policy.revision {
            if !self.still_granted(policy, source) {
                return false;
            }
            self.authorized_at.store(policy.revision, Ordering::Relaxed);
        }
        guards.is_empty()
            || std::iter::once(self.action.as_str())
                .chain((self.signal == "state").then_some("get-state"))
                .all(|k| {
                    guards
                        .get(&(source.id.clone(), k.into()))
                        .is_none_or(|(a, r)| policy.check(&self.observer.id, a, r).allowed())
                })
    }
    fn still_granted(&self, policy: &Authorization, source: &ActorRef) -> bool {
        if self.admin {
            return policy.is_admin(&self.observer.id);
        }
        let a = policy.resolve(&self.observer.id, &source.id);
        let r = format!("{}::resource::actor", source.id);
        let has = |k: &str| {
            a.grants
                .get(&r)
                .and_then(|x| x.get(k))
                .is_some_and(|set| !set.is_disjoint(&self.grants))
        };
        has(&self.action) && (self.signal != "state" || has("get-state"))
    }
}
#[derive(Clone, Copy, Debug, Default)]
pub struct Time {
    pub mono: f64,
    pub unix: f64,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Histogram {
    count: u64,
    sum: f64,
    bucket_counts: [u64; 13],
}
pub const BOUNDS: [f64; 12] = [
    0.01, 0.05, 0.1, 0.5, 1., 5., 10., 50., 100., 500., 1000., 5000.,
];
impl Histogram {
    fn add(&mut self, x: f64) {
        self.count += 1;
        self.sum += x;
        self.bucket_counts[BOUNDS.partition_point(|b| *b < x)] += 1
    }
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Measurements {
    accepted: u64,
    started: u64,
    returned: u64,
    errors: u64,
    cancelled: u64,
    cancellation_requests: u64,
    replies: u64,
    released: u64,
    queue_ms: Histogram,
    handler_ms: Histogram,
}
#[derive(Default)]
struct Work {
    accepted: f64,
    start: Option<Time>,
    retained: Option<Time>,
    done: bool,
}
#[derive(Default)]
pub struct Source {
    signals: BTreeSet<String>,
    pub watches: Vec<Watch>,
    serial: u64,
    cursor: u64,
    events: VecDeque<Event>,
    metrics_dirty: bool,
    start: f64,
    declared: BTreeSet<String>,
    operations: BTreeMap<String, Measurements>,
    active: BTreeMap<String, Work>,
    pub drops: BTreeMap<String, u64>,
    pub host_full: bool,
    pub outstanding: usize,
    revision: u64,
    instruments: BTreeMap<String, Value>,
}
struct Event {
    cursor: u64,
    signal: String,
    record: Value,
    provenance: String,
}
#[derive(Serialize)]
pub struct Notice {
    pub observer: ActorRef,
    pub payload: Value,
}
/// After matching and sequencing, share one copy of the record until the
/// adapter is ready to send. Large JSON records never need to be copied per
/// listener under the writer's lock.
pub struct Pending {
    pub observer: ActorRef,
    pub watch: String,
    signal: String,
    request: String,
    sequence: u64,
    provenance: String,
    record: std::sync::Arc<Value>,
}
impl Pending {
    /// Split the watch-specific header from the immutable event. State
    /// records can be encoded once for all matching remote destinations.
    pub fn into_parts(self, source: &ActorRef) -> (Notice, Arc<Value>) {
        let header = Notice {
            observer: self.observer,
            payload: json!({"source":source,"watch":self.watch,"signal":self.signal,"request":self.request,"sequence":self.sequence,"provenance":self.provenance}),
        };
        (header, self.record)
    }
}
impl Source {
    /// Only catalogued actions can become metric dimensions. A trusted
    /// sender can still send an invalid request to exercise schema errors.
    pub fn describe(&mut self, description: &Value) {
        self.declared = description["messages"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.iter())
            .filter(|(_, v)| {
                v["directions"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|d| d == "incoming"))
            })
            .map(|(name, _)| name.clone())
            .collect();
    }
    pub fn interested(&self, signal: &str) -> bool {
        self.signals.contains(signal)
    }
    /// The addresses of everyone who follows `signal`, each once.
    pub fn observers(&self, signal: &str) -> BTreeSet<&str> {
        self.watches
            .iter()
            .filter(|w| w.signal == signal)
            .map(|w| w.observer.address.as_str())
            .collect()
    }
    /// Host-only preflight for route records created outside the core. The
    /// source still applies the full filter (including sampling) per watch.
    pub fn trace_filters(&self) -> impl Serialize + '_ {
        self.watches
            .iter()
            .filter(|w| w.signal == "traces")
            .map(|w| &w.filter)
            .collect::<Vec<_>>()
    }
    pub fn refresh(&mut self) {
        self.signals = self.watches.iter().map(|w| w.signal.clone()).collect();
    }
    pub fn control(
        &mut self,
        source: &ActorRef,
        e: &Envelope,
        a: &ResolvedAuthority,
        t: Time,
    ) -> Result<(&'static str, Value)> {
        if e.to_id.as_ref() != Some(&source.id) {
            return Err("observe an exact registration".into());
        }
        let k = e.message.kind.as_str();
        if k == "_unobserve" {
            let id = release(e)?;
            self.watches.retain(|w| w.observer != e.from || w.id != id);
            self.refresh();
            return Ok(("_unobserved", json!({"watch":id})));
        }
        let (signal, filter) = interest(e)?;
        let resource = format!("{}::resource::actor", source.id);
        let mut grants = BTreeSet::new();
        for action in std::iter::once(k).chain((signal == "state").then_some("get-state")) {
            if !a.administrator {
                a.check(action, &resource).require()?;
            }
            if let Some(g) = a.grants.get(&resource).and_then(|m| m.get(action)) {
                grants.extend(g.iter().cloned())
            }
        }
        self.serial += 1;
        let id = format!("{}:watch:{}", source.id, self.serial);
        self.watches
            .retain(|w| w.observer != e.from || w.signal != signal || w.filter != filter);
        self.signals.insert(signal.clone());
        if self.start == 0. {
            self.start = t.unix;
        }
        let mut reply = json!({"source":source,"watch":id,"signal":signal,"request":e.id,"sequence":0,"cursor":self.cursor});
        if signal == "metrics" {
            reply["metrics"] = self.metrics(t)
        }
        self.watches.push(Watch {
            observer: e.from.clone(),
            signal,
            id,
            request: e.id.clone(),
            action: k.into(),
            filter,
            sequence: 0,
            grants,
            admin: a.administrator,
            authorized_at: Arc::new(AtomicU64::new(a.policy_version)),
            dirty: false,
            skipped: 0,
            after: self.cursor,
        });
        Ok(("_observed", reply))
    }
    pub fn full(&self) -> bool {
        self.outstanding >= MAILBOX_CAPACITY
    }
    pub fn metrics(&self, t: Time) -> Value {
        let oldest = self
            .active
            .values()
            .map(|w| t.mono - w.accepted)
            .fold(0., f64::max);
        json!({"type":"metrics","startTime":if self.start==0.{t.unix}else{self.start},"time":t.unix,"active":self.active.len(),"oldestMs":oldest,"inboxFull":self.full(),"hostFull":self.host_full,"outstanding":self.outstanding,"operations":self.operations,"boundsMs":BOUNDS,"dropped":self.drops,"instruments":self.instruments})
    }
    pub fn pending(&self) -> bool {
        !self.events.is_empty() || self.metrics_dirty
    }
    pub fn lost(&mut self, signal: &str, watch: Option<&str>) {
        *self.drops.entry(signal.into()).or_default() += 1;
        self.metrics_dirty |= signal != "metrics" && self.interested("metrics");
        if signal == "state" {
            for w in &mut self.watches {
                if w.signal == signal && watch.is_none_or(|id| w.id == id) {
                    w.dirty = true
                }
            }
        }
    }
    pub fn emit(&mut self, signal: &str, record: Value, provenance: &str) {
        if signal == "state" {
            self.revision = record["payload"]["revision"]
                .as_u64()
                .unwrap_or(self.revision)
        }
        if !self.interested(signal) {
            return;
        }
        self.cursor += 1;
        if self.events.len() >= MAILBOX_CAPACITY {
            let mut selected = false;
            for w in &mut self.watches {
                if w.signal == signal && w.filter.matches(&record) {
                    w.skipped += 1;
                    selected = true;
                }
            }
            if selected {
                self.lost(signal, None);
            }
            return;
        }
        self.events.push_back(Event {
            cursor: self.cursor,
            signal: signal.into(),
            record,
            provenance: provenance.into(),
        })
    }
    pub fn drain(&mut self, t: Time) -> Vec<Pending> {
        self.refresh();
        let mut batch = Vec::new();
        let mut push = |w: &mut Watch, r: &Arc<Value>, provenance: &str| {
            w.sequence += 1;
            batch.push(Pending {
                observer: w.observer.clone(),
                watch: w.id.clone(),
                signal: w.signal.clone(),
                request: w.request.clone(),
                sequence: w.sequence,
                provenance: provenance.into(),
                record: r.clone(),
            });
        };
        for w in &mut self.watches {
            if w.dirty {
                w.dirty = false;
                // The resync notice supersedes the queued state prefix.
                w.skipped = 0;
                w.after = self.cursor;
                push(
                    w,
                    &Arc::new(json!({"type":"state.resync","revision":self.revision})),
                    "host",
                )
            }
        }
        if std::mem::take(&mut self.metrics_dirty) && self.interested("metrics") {
            let m = Arc::new(self.metrics(t));
            for w in &mut self.watches {
                if w.signal == "metrics" {
                    push(w, &m, "host")
                }
            }
        }
        while let Some(event) = self.events.pop_front() {
            let record = Arc::new(event.record);
            for w in &mut self.watches {
                if w.after < event.cursor && w.signal == event.signal && w.filter.matches(&record) {
                    push(w, &record, &event.provenance)
                }
            }
        }
        for w in &mut self.watches {
            w.sequence += std::mem::take(&mut w.skipped);
        }
        batch
    }
    pub fn capacity(&mut self, n: usize, host_full: bool) {
        let changed = self.full() != (n >= MAILBOX_CAPACITY) || self.host_full != host_full;
        self.outstanding = n;
        self.host_full = host_full;
        self.metrics_dirty |= changed && self.interested("metrics")
    }
    pub fn transition(&mut self, source: &ActorRef, e: &Envelope, phase: &str, t: Time) {
        if !automatic(&e.message.kind) {
            return;
        }
        if self.start == 0. {
            self.start = t.unix
        }
        let op = &e.message.kind;
        let key = if self.declared.contains(op) {
            op.as_str()
        } else {
            "_undeclared"
        };
        let m = self.operations.entry(key.into()).or_default();
        let mut span = None;
        match phase {
            "accepted" => {
                m.accepted += 1;
                self.active.insert(
                    e.id.clone(),
                    Work {
                        accepted: t.mono,
                        ..Default::default()
                    },
                );
            }
            "begin" => {
                let Some(w) = self.active.get_mut(&e.id) else {
                    return;
                };
                if w.start.is_some() {
                    return;
                }
                w.start = Some(t);
                m.started += 1;
                m.queue_ms.add(t.mono - w.accepted);
                span = Some(("process", t, "span.started"));
            }
            "retained" => {
                if let Some(w) = self.active.get_mut(&e.id)
                    && w.retained.is_none()
                {
                    w.retained = Some(t);
                    span = Some(("work", t, "span.started"))
                }
            }
            "reply" => m.replies += 1,
            "cancel.requested" => m.cancellation_requests += 1,
            "released" => {
                if let Some(w) = self.active.remove(&e.id) {
                    m.released += 1;
                    if let Some(start) = w.retained {
                        span = Some(("work", start, "span.ended"))
                    }
                }
            }
            _ => {
                let Some(w) = self.active.get_mut(&e.id) else {
                    return;
                };
                if w.done {
                    return;
                }
                w.done = true;
                match phase {
                    "failed" | "unknown" => m.errors += 1,
                    "cancelled" => m.cancelled += 1,
                    _ => m.returned += 1,
                }
                if let Some(start) = w.start {
                    m.handler_ms.add(t.mono - start.mono);
                    span = Some(("process", start, "span.ended"))
                }
            }
        }
        self.metrics_dirty |= self.interested("metrics");
        if !self.interested("traces") || e.trace.as_ref().is_some_and(|p| p.flags & 1 == 0) {
            return;
        }
        let process = process(e, source);
        let mut r = json!({"type":phase,"messageId":e.id,"operation":op,"sender":e.from,"target":source,"correlation":e.correlation,"causation":e.causation,"replyTo":e.reply_to,"time":t.unix,"traceId":process.trace_id,"spanId":process.span_id});
        if let Some(w) = self.active.get(&e.id)
            && let Some(start) = w.start
        {
            r["queueMs"] = json!(start.mono - w.accepted);
        }
        if let Some((name, start, kind)) = span {
            r["type"] = json!(kind);
            r["name"] = json!(name);
            r["startTime"] = json!(start.unix);
            if name == "work" {
                r["parentSpanId"] = json!(process.span_id);
                r["spanId"] = json!(span_id(&[&process.span_id, ":work"]))
            } else {
                r["parentSpanId"] = json!(e.trace.as_ref().map(|p| &p.span_id))
            }
            if kind == "span.ended" {
                r["durationMs"] = json!(t.mono - start.mono);
                r["outcome"] = json!(phase)
            }
        }
        self.emit("traces", r, "host")
    }
    pub fn instrument(
        &mut self,
        source: &ActorRef,
        e: &Envelope,
        v: &Value,
        t: Time,
    ) -> Result<()> {
        let name = v["name"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            })
            .ok_or("invalid instrument name")?;
        let kind = v["type"].as_str().ok_or("missing instrument type")?;
        let a = &v["attributes"];
        if !a.is_null()
            && !a.as_object().is_some_and(|m| {
                m.values()
                    .all(|x| x.is_string() || x.is_boolean() || x.is_number())
            })
        {
            return Err("expected scalar attributes".into());
        }
        if self.start == 0. {
            self.start = t.unix
        }
        if (kind == "log" && !self.interested("logs"))
            || (matches!(kind, "span.started" | "span.ended")
                && (!self.interested("traces")
                    || e.trace.as_ref().is_some_and(|p| p.flags & 1 == 0)))
        {
            return Ok(());
        }
        let p = if self
            .active
            .get(&e.id)
            .is_some_and(|w| w.done && w.retained.is_some())
        {
            let mut p = process(e, source);
            p.span_id = span_id(&[&p.span_id, ":work"]);
            p
        } else {
            process(e, source)
        };
        let mut record = json!({"type":kind,"operation":name,"name":name,"time":t.unix,"attributes":a,"traceId":p.trace_id,"spanId":p.span_id,"messageId":e.id});
        match kind {
            "log" => {
                let level = v["severity"]
                    .as_u64()
                    .filter(|n| (1..=24).contains(n))
                    .ok_or("invalid severity")?;
                record["severity"] = json!(level);
                self.emit("logs", record, "actor")
            }
            "counter" | "gauge" | "histogram" => {
                let x = v["value"]
                    .as_f64()
                    .filter(|x| kind != "counter" || *x >= 0.)
                    .ok_or("invalid measurement")?;
                if !self.instruments.contains_key(name) {
                    // Instrument metadata and aggregate values must fit the metrics
                    // control frame. IDs and arbitrary attributes never become dimensions.
                    let bytes = serde_json::to_vec(&self.metrics(t))
                        .map_err(|e| e.to_string())?
                        .len();
                    if bytes + name.len() + v.to_string().len() + std::mem::size_of::<Histogram>()
                        >= crate::MAX_CONTROL_BYTES
                    {
                        return Err("metric catalog exceeds control frame".into());
                    }
                }
                let i = self
                    .instruments
                    .entry(name.into())
                    .or_insert_with(|| json!({"type":kind,"value":0,"unit":v["unit"]}));
                if i["type"] != kind || i["unit"] != v["unit"] {
                    return Err("instrument changed".into());
                }
                if kind == "histogram" {
                    let mut h: Histogram =
                        serde_json::from_value(i["value"].clone()).unwrap_or_default();
                    h.add(x);
                    i["value"] = json!(h)
                } else {
                    i["value"] = json!(if kind == "counter" {
                        i["value"].as_f64().unwrap_or_default() + x
                    } else {
                        x
                    })
                }
                self.metrics_dirty |= self.interested("metrics");
            }
            "span.started" | "span.ended" => {
                let id = v["id"].as_str().ok_or("missing span id")?;
                record["spanId"] = json!(span_id(&[&p.span_id, ":", id]));
                record["parentSpanId"] = json!(p.span_id);
                record["startTime"] = v["startTime"].clone();
                record["outcome"] = v["outcome"].clone();
                self.emit("traces", record, "actor")
            }
            _ => return Err("unknown instrument".into()),
        }
        Ok(())
    }
}
