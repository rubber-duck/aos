//! Browser adapter for shared routing, RBAC and router-owned JWT credentials.
use aos_core::observation::{self, Callbacks, Source, Time};
use aos_core::{
    ActorRef, Envelope, Message, Peer, Router, Selection,
    authorization::Authorization,
    schema,
    tokens::{Grant, RevokeMode, Selector, Token, TokenStore},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::Arc,
};
type Result<T> = std::result::Result<T, String>;
struct Delivery {
    envelope: Envelope,
    target: ActorRef,
    token: Arc<Token>,
    failed: bool,
    started: bool,
    cancelled: bool,
    handler_done: bool,
    retained: u32,
}
struct Wait {
    source: ActorRef,
    to: String,
    target: Option<String>,
}
const HOST_CAPACITY: usize = 4096;
pub struct BrowserCore {
    pressure_changes: BTreeMap<String, ActorRef>,
    router: Router,
    namespace: String,
    policy: Authorization,
    lifetimes: aos_core::lifetime::Lifetimes,
    trusted_peers: bool,
    remote_subjects: BTreeSet<String>,
    tokens: TokenStore,
    host_resource: String,
    deliveries: BTreeMap<String, Delivery>,
    next_notice: u64,
    guards: BTreeMap<(String, String), (String, String)>,
    waits: BTreeMap<String, Wait>,
    completed: VecDeque<String>,
    cancellations: Vec<Value>,
    history: VecDeque<Value>,
    sources: BTreeMap<String, Source>,
    callbacks: Callbacks,
    clock: Time,
    blocked: BTreeMap<String, BTreeMap<String, ActorRef>>,
}
impl BrowserCore {
    pub fn new(
        namespace: &str,
        instance: &str,
        trusted_peers: bool,
        seed: [u8; 32],
    ) -> Result<Self> {
        let mut policy = Authorization::default();
        let ty = policy.declare_type(
            "$host",
            "operations",
            "1",
            BTreeSet::from([
                "actor.spawn".into(),
                "actor.restart".into(),
                "stream.transfer".into(),
                "peer.send".into(),
            ]),
        )?;
        let resource = policy.register_resource("$host", "host", &ty.id, &ty.version, None)?;
        Ok(Self {
            pressure_changes: Default::default(),
            router: Router::new(namespace, instance)?,
            namespace: namespace.into(),
            policy,
            lifetimes: Default::default(),
            trusted_peers,
            remote_subjects: BTreeSet::new(),
            tokens: TokenStore::new(seed, instance.into()),
            host_resource: resource.id,
            deliveries: BTreeMap::new(),
            next_notice: 0,
            guards: BTreeMap::new(),
            waits: BTreeMap::new(),
            completed: VecDeque::new(),
            cancellations: vec![],
            history: VecDeque::new(),
            sources: Default::default(),
            callbacks: Default::default(),
            clock: Default::default(),
            blocked: Default::default(),
        })
    }
    fn source(&self, from: &ActorRef, peer: Option<&str>) -> Result<()> {
        if peer.map_or_else(
            || self.router.is_local(from),
            |p| self.router.is_remote(from, p),
        ) {
            Ok(())
        } else {
            Err("untrusted sender".into())
        }
    }
    fn remote_subject(&mut self, subject: &str, peer: Option<&str>) {
        if peer.is_some() && self.trusted_peers && self.remote_subjects.insert(subject.into()) {
            self.policy.bootstrap(subject);
        }
    }
    fn issue(&mut self, e: &Envelope, target: &ActorRef, now: u64) -> Result<Arc<Token>> {
        self.tokens.sync_policy(self.policy.revision, now)?;
        let special = matches!(
            e.message.kind.as_str(),
            "_observation" | "_unobserve" | "_ready"
        );
        if e.message.kind == "_observation" {
            self.callbacks.verify(e, false)?
        }
        if e.reply_to.is_none()
            && !special
            && let Some(token) =
                self.tokens
                    .cached(&e.from.id, &target.id, self.policy.revision, now)
        {
            self.check_token(&token, e, target)?;
            return Ok(token);
        }
        let mut authority = self.policy.resolve(&e.from.id, &target.id);
        if special {
            let grants = self
                .sources
                .get(&e.from.id)
                .and_then(|s| {
                    s.watches
                        .iter()
                        .find(|w| w.observer == *target && e.message.payload["watch"] == w.id)
                })
                .map(|w| w.grants.clone())
                .unwrap_or_default();
            observation::narrow(&mut authority, target, e, grants);
        }
        if !authority.administrator {
            authority
                .check(&e.message.kind, &format!("{}::resource::actor", target.id))
                .require()?;
        }
        if let Some((action, resource)) = self
            .guards
            .get(&(target.id.clone(), e.message.kind.clone()))
        {
            authority.check(action, resource).require()?;
        }
        self.tokens
            .issue(&target.id, authority, e.reply_to.clone(), now)
    }
    fn check_token(&self, t: &Token, e: &Envelope, target: &ActorRef) -> Result<()> {
        if !t.administrator {
            t.check(&e.message.kind, &format!("{}::resource::actor", target.id))
                .require()?;
        }
        if let Some((action, resource)) = self
            .guards
            .get(&(target.id.clone(), e.message.kind.clone()))
        {
            t.check(action, resource).require()?;
        }
        Ok(())
    }
    fn reply_target(&self, e: &Envelope) -> Result<Option<ActorRef>> {
        if let Some(id) = &e.reply_to
            && let Some(wait) = self.waits.get(id)
        {
            let host_error = e.message.kind == "error"
                && e.message.payload["origin"] == "host"
                && e.from.address
                    == format!(
                        "/{}/_registry",
                        wait.to.split('/').nth(1).ok_or("invalid reply target")?
                    );
            if e.to != wait.source.address
                || (!host_error
                    && (wait.to != e.from.address
                        || wait.target.as_ref().is_some_and(|id| id != &e.from.id)))
            {
                return Err("reply sender mismatch".into());
            }
            return Ok(Some(wait.source.clone()));
        }
        Ok(None)
    }
    fn summary(d: &Delivery) -> Value {
        json!({"id":d.envelope.id,"sender":d.envelope.from,"recipient":d.target,"type":d.envelope.message.kind,"token":d.token.claims.jti,"policyVersion":d.token.policy_version,"status":if d.cancelled {"cancellation-requested"} else if d.started {"processing"} else {"queued"}})
    }
    fn finish(&mut self, key: &str) -> bool {
        if let Some(d) = self.deliveries.remove(key) {
            if let Some(s) = self.sources.get_mut(&d.target.id) {
                s.transition(
                    &d.target,
                    &d.envelope,
                    if d.cancelled {
                        "cancelled"
                    } else if d.failed {
                        "failed"
                    } else {
                        "returned"
                    },
                    self.clock,
                );
                s.transition(&d.target, &d.envelope, "released", self.clock);
                s.capacity(s.outstanding.saturating_sub(1), false);
                if self.lifetimes.pressure(&d.target, s.full(), false) {
                    self.pressure_changes
                        .insert(d.target.id.clone(), d.target.clone());
                }
            }
            if self.deliveries.len() + 1 == HOST_CAPACITY {
                for r in self.router.records() {
                    if let Some(s) = self.sources.get_mut(&r.actor.id) {
                        s.capacity(s.outstanding, false);
                        if self.lifetimes.pressure(&r.actor, s.full(), false) {
                            self.pressure_changes
                                .insert(r.actor.id.clone(), r.actor.clone());
                        }
                    }
                }
            }
            let mut value = Self::summary(&d);
            value["status"] = json!(if d.cancelled {
                "cancelled"
            } else if d.failed {
                "failed"
            } else {
                "completed"
            });
            if self.history.len() >= 256 {
                self.history.pop_front();
            }
            self.history.push_back(value);
            true
        } else {
            false
        }
    }
    fn revoke_deliveries(&mut self, binding: &str, mode: RevokeMode) -> Value {
        let mut queued = vec![];
        let mut running = 0;
        if mode != RevokeMode::Future {
            for (key, d) in &mut self.deliveries {
                if d.token.depends_on(binding)
                    && (!d.started || mode == RevokeMode::Running)
                    && !d.cancelled
                {
                    d.cancelled = true;
                    if let Some(s) = self.sources.get_mut(&d.target.id) {
                        s.transition(&d.target, &d.envelope, "cancel.requested", self.clock)
                    }
                    self.cancellations
                        .push(json!({"key":key,"envelope":d.envelope,"queued":!d.started}));
                    if d.started {
                        running += 1;
                    } else {
                        queued.push(key.clone());
                    }
                }
            }
        }
        for key in &queued {
            self.finish(key);
        }
        json!({"mode":mode,"dropped":queued.len(),"cancellationRequested":running})
    }
    fn accept(
        &mut self,
        e: Envelope,
        peer: Option<&str>,
        signed: Option<&str>,
        router_watch: bool,
        now: u64,
    ) -> Result<Value> {
        self.source(&e.from, peer)?;
        self.remote_subject(&e.from.id, peer);
        if e.to_id.is_some() {
            self.router.select_target(&e.to, e.to_id.as_deref())?;
        }
        let record = self
            .router
            .record(&e.to)
            .ok_or("unknown recipient")?
            .clone();
        if let Some(trace) = &e.trace {
            trace.validate()?
        }
        if !matches!(e.message.kind.as_str(), "_observation" | "_ready")
            && record
                .description
                .validate(&e.message.kind, &e.message.payload)
                .is_err()
        {
            return Err("message does not match recipient schema".into());
        }
        self.tokens.sync_policy(self.policy.revision, now)?;
        let token = if let Some(signed) = signed {
            let issuer = self.tokens.issuer.id.clone();
            let token = self.tokens.import(
                signed,
                &issuer,
                &e.from.id,
                &record.actor.id,
                e.reply_to.as_deref(),
                now,
            )?;
            self.check_token(&token, &e, &record.actor)?;
            token
        } else {
            self.issue(&e, &record.actor, now)?
        };
        let actor = &record.actor;
        let s = self
            .sources
            .get_mut(&actor.id)
            .ok_or("missing registration")?;
        if observation::control(&e.message.kind) {
            let current = self.policy.resolve(&e.from.id, &actor.id);
            if e.message.kind != "_unobserve" {
                for k in std::iter::once(e.message.kind.as_str())
                    .chain((e.message.kind == "_observe.state").then_some("get-state"))
                {
                    if !current.administrator {
                        current
                            .check(k, &format!("{}::resource::actor", actor.id))
                            .require()?
                    }
                    if let Some((a, r)) = self.guards.get(&(actor.id.clone(), k.into())) {
                        current.check(a, r).require()?
                    }
                }
            }
            let (kind, payload) = s.control(actor, &e, &token, self.clock)?;
            let mut result = json!({"control":kind,"payload":payload});
            if router_watch {
                result["traceFilters"] = json!(s.trace_filters());
                result["watchCount"] = json!(s.watches.len());
            }
            return Ok(result);
        }
        if e.message.kind == "_ready" {
            if e.to_id.as_ref() != Some(&actor.id) || e.reply_to.is_some() {
                return Err("invalid readiness notice".into());
            }
            if let Some(w) = s.watches.iter_mut().find(|w| {
                w.observer == e.from && e.message.payload["watch"] == w.id && w.signal == "state"
            }) {
                w.dirty = true
            }
            return Ok(json!({"ready":true}));
        }
        if e.message.kind == "_observation" {
            self.callbacks.verify(&e, false)?;
            if let Some(source) = self.sources.get(&e.from.id)
                && !source.watches.iter().any(|w| {
                    w.observer == *actor
                        && e.message.payload["watch"] == w.id
                        && w.permitted(&self.policy, &e.from, &self.guards)
                })
            {
                return Err("observation ended".into());
            }
        }
        let s = self
            .sources
            .get_mut(&actor.id)
            .ok_or("missing registration")?;
        let key = format!("{}:{}", record.actor.id, e.id);
        if self.deliveries.contains_key(&key) {
            return Err("duplicate active delivery".into());
        }
        if s.full() || self.deliveries.len() >= HOST_CAPACITY {
            if e.message.kind == "_observation"
                && e.message.payload["signal"] == "state"
                && let Some(id) = e.message.payload["watch"].as_str()
            {
                self.blocked
                    .entry(actor.id.clone())
                    .or_default()
                    .insert(id.into(), e.from);
            }
            return Err("Actor inbox full".into());
        }
        if e.message.kind == "_observation" {
            self.callbacks.verify(&e, true)?;
        }
        s.transition(actor, &e, "accepted", self.clock);
        s.capacity(s.outstanding + 1, false);
        if self.lifetimes.pressure(actor, s.full(), false) {
            self.pressure_changes
                .insert(actor.id.clone(), actor.clone());
        }
        if self.deliveries.len() + 1 == HOST_CAPACITY {
            for r in self.router.records() {
                if let Some(s) = self.sources.get_mut(&r.actor.id) {
                    s.capacity(s.outstanding, true);
                    if self.lifetimes.pressure(&r.actor, s.full(), true) {
                        self.pressure_changes
                            .insert(r.actor.id.clone(), r.actor.clone());
                    }
                }
            }
        }

        self.deliveries.insert(
            key,
            Delivery {
                envelope: e,
                target: record.actor.clone(),
                token,
                failed: false,
                started: false,
                cancelled: false,
                handler_done: false,
                retained: 0,
            },
        );
        Ok(json!(record.actor))
    }

    fn lost(source: &mut Source, signal: &str, watch: &str, gone: bool) {
        source.lost(signal, Some(watch));
        if gone {
            source.watches.retain(|w| w.id != watch);
            source.refresh();
        }
    }

    /// Keep a single record per event in the adapter response. Local recipients
    /// get an accepted envelope header. Mounted recipients still need translation
    /// and admission by their own host.
    fn drain(&mut self, actor: &ActorRef, router_count: Option<u64>, now: u64) -> Result<Value> {
        self.source(actor, None)?;
        let s = self.sources.get_mut(&actor.id).ok_or("source removed")?;
        s.watches
            .retain(|w| w.permitted(&self.policy, actor, &self.guards));
        let ready = if s.full() || s.host_full {
            None
        } else {
            self.blocked.remove(&actor.id)
        };
        let notices: Vec<_> = s
            .drain(self.clock)
            .into_iter()
            .map(|p| p.into_parts(actor))
            .collect();
        let mut batch = Vec::with_capacity(notices.len());
        let mut records = Vec::new();
        let mut retry = false;
        for group in notices.chunk_by(|a, b| Arc::ptr_eq(&a.1, &b.1)) {
            let record = &group[0].1;
            let mut record_bytes = None;
            let index = records.len();
            let start = batch.len();
            for (notice, _) in group {
                if !self.router.is_local_address(&notice.observer.address) {
                    batch.push(
                        json!({"observer":notice.observer,"payload":notice.payload,"record":index}),
                    );
                    continue;
                }

                // Rejection belongs to this watch. Keep previous admissions
                // and continue with the other recipients of the same event.
                let bytes =
                    *record_bytes.get_or_insert_with(|| serde_json::to_vec(record).unwrap().len());
                match self.accept_notice(actor, notice, record, bytes, now) {
                    Ok(header) => {
                        let mut item = json!({"record":index});
                        item["local"] = header;
                        batch.push(item);
                    }
                    Err(error) => {
                        let signal = notice.payload["signal"].as_str().unwrap();
                        let watch = notice.payload["watch"].as_str().unwrap();
                        let gone = error == aos_core::routing::ACTOR_GONE
                            || error.contains("observation ended");
                        let s = self.sources.get_mut(&actor.id).unwrap();
                        Self::lost(s, signal, watch, gone);
                        // Full recipients wait for the capacity edge. Other
                        // state losses need one resync, never a busy loop.
                        retry |= !gone
                            && signal == "state"
                            && record["type"] != "state.resync"
                            && error != "Actor inbox full";
                    }
                }
            }
            if batch.len() != start {
                records.push(Arc::clone(record));
            }
        }
        drop(notices);
        let s = &self.sources[&actor.id];
        let mut result = json!({
            "active": !s.watches.is_empty(),
            "screen": s.interested("screen"),
            "ready": ready,
            "retry": retry,
        });
        // Controls return fresh filters synchronously. All other changes
        // only remove watches, so only a changed count needs a new snapshot.
        if let Some(known) = router_count
            && known != s.watches.len() as u64
        {
            result["traceFilters"] = json!(s.trace_filters());
            result["watchCount"] = json!(s.watches.len());
        }
        result["batch"] = Value::Array(batch);
        result["records"] = Value::Array(records.into_iter().map(Arc::unwrap_or_clone).collect());
        Ok(result)
    }

    fn accept_notice(
        &mut self,
        source: &ActorRef,
        notice: &observation::Notice,
        record: &Value,
        record_bytes: usize,
        now: u64,
    ) -> Result<Value> {
        // A separate ID space keeps JS sends (:m) independent of drain order.
        self.next_notice += 1;
        let id = format!("{}:o{}", source.id, self.next_notice);
        let mut trace = observation::Trace::send(&id, &source.id, None);
        trace.flags = 0;
        let mut e = Envelope {
            correlation: record["correlation"].as_str().unwrap_or(&id).to_owned(),
            causation: record["causation"].as_str().map(str::to_owned),
            id,
            trace: Some(trace),
            from: source.clone(),
            to: notice.observer.address.clone(),
            to_id: Some(notice.observer.id.clone()),
            reply_to: None,
            message: Message {
                kind: "_observation".into(),
                payload: notice.payload.clone(),
            },
        };
        // The watch header is always a nonempty object. Measure its missing
        // field separately to avoid encoding the shared record per recipient.
        if record_bytes + r#","record":"#.len() + serde_json::to_vec(&e).unwrap().len()
            > aos_core::MAX_CONTROL_BYTES
        {
            return Err("control message exceeds 64 KiB".into());
        }
        let header = json!(&e);
        e.message.payload["record"] = record.clone();
        self.accept(e, None, None, false, now)?;
        Ok(header)
    }

    pub fn call(&mut self, input: Value) -> Result<Value> {
        let text = |key: &str| input[key].as_str().ok_or_else(|| format!("missing {key}"));
        let now = input["now"].as_u64().unwrap_or(0);
        self.clock = Time {
            mono: input["mono"].as_f64().unwrap_or_default(),
            unix: input["unix"].as_f64().unwrap_or_default(),
        };
        match text("op")? {
            "trace.send" => {
                let parent: Option<observation::Trace> =
                    serde_json::from_value(input["trace"].clone()).map_err(|e| e.to_string())?;
                let cause = match input["sender"].as_str() {
                    Some(sender) => Some((sender, text("message")?, parent.as_ref())),
                    None => None,
                };
                let mut trace = observation::Trace::send(text("id")?, text("source")?, cause);
                if !observation::automatic(text("kind")?) {
                    trace.flags = 0;
                }
                Ok(json!(trace))
            }
            "register" => {
                let d = &input["description"];
                let description = schema::description(
                    d["actorType"].as_str().ok_or("missing actorType")?,
                    d["description"].as_str().ok_or("missing description")?,
                    serde_json::from_value(d["messages"].clone()).map_err(|e| e.to_string())?,
                );
                let description =
                    schema::CompiledDescription::compile(schema::runtime_controls(description)?)?;
                let actor = self.router.register_compiled(
                    text("address")?,
                    input["system"] == true,
                    description.clone(),
                )?;
                let mut actions: BTreeSet<String> = description["messages"]
                    .as_object()
                    .unwrap()
                    .iter()
                    .filter(|(_, d)| {
                        d["directions"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|d| d == "incoming")
                    })
                    .map(|(n, _)| n.clone())
                    .collect();
                actions.extend(["discover".into(), "describe".into()]);
                let ty = self
                    .policy
                    .declare_type(&actor.id, "messages", "1", actions)?;
                self.policy
                    .register_resource(&actor.id, "actor", &ty.id, &ty.version, None)?;
                if input["trusted"] == true {
                    self.policy.bootstrap(&actor.id);
                }
                let mut source = Source::default();
                source.describe(&description);
                self.sources.insert(actor.id.clone(), source);
                Ok(json!(actor))
            }
            "remove" => {
                let actor: ActorRef =
                    serde_json::from_value(input["actor"].clone()).map_err(|e| e.to_string())?;
                self.router.remove(&actor)?;
                self.lifetimes.remove(&actor);
                if input["continuing"] != true {
                    self.policy.remove_subject(&actor.id);
                }
                let keys: Vec<_> = self
                    .deliveries
                    .iter()
                    .filter(|(_, d)| d.target.id == actor.id)
                    .map(|(k, _)| k.clone())
                    .collect();
                for key in keys {
                    if let Some(d) = self.deliveries.get(&key)
                        && !d.handler_done
                        && let Some(s) = self.sources.get_mut(&actor.id)
                    {
                        s.transition(&actor, &d.envelope, "unknown", self.clock)
                    }
                    let uncertain = self
                        .deliveries
                        .get(&key)
                        .is_some_and(|d| !d.handler_done && d.started);
                    if self.finish(&key)
                        && uncertain
                        && let Some(last) = self.history.back_mut()
                    {
                        last["status"] = json!("unknown");
                    }
                }
                self.guards.retain(|(id, _), _| id != &actor.id);
                self.sources.remove(&actor.id);
                self.blocked.remove(&actor.id);
                self.callbacks.forget(|a| *a == actor);
                for s in self.sources.values_mut() {
                    s.watches.retain(|w| w.observer != actor);
                    s.refresh()
                }
                Ok(Value::Null)
            }
            "continue-subject" => {
                self.policy
                    .continue_subject(text("previous")?, text("next")?);
                Ok(Value::Null)
            }
            "delegation-target" => {
                let request: aos_core::authorization::DelegateRequest =
                    serde_json::from_value(input["args"].clone()).map_err(|e| e.to_string())?;
                self.policy.delegation_limits(text("subject")?, &request)?;
                let target = self.router.delegation_recipient(&request.to)?;
                Ok(json!({"actor":target,"local":self.router.is_local(&target)}))
            }
            "records" => Ok(json!(self.router.records())),
            "description" => {
                let record = self
                    .router
                    .record(text("address")?)
                    .ok_or("unknown actor")?;
                Ok(
                    json!({"actor":record.actor,"description":record.description,"authorization":{"resource":self.policy.resources.get(&format!("{}::resource::actor",record.actor.id))}}),
                )
            }
            "alias" => Ok(json!(self.router.choose_alias(text("preferred")?)?)),
            "mount" => {
                self.router.mount(Peer {
                    alias: text("alias")?.into(),
                    namespace: text("namespace")?.into(),
                    instance: text("instance")?.into(),
                    remote_alias: text("remote_alias")?.into(),
                })?;
                Ok(Value::Null)
            }
            "lifetime.report" => {
                let actor =
                    serde_json::from_value(input["actor"].clone()).map_err(|e| e.to_string())?;
                Ok(json!(
                    self.router.is_local(&actor) && self.lifetimes.report(&actor, text("status")?)
                ))
            }
            "lifetime.release" => {
                let observer =
                    serde_json::from_value(input["observer"].clone()).map_err(|e| e.to_string())?;
                self.lifetimes.release(&observer, text("subscription")?);
                Ok(Value::Null)
            }
            "lifetime.definitions" => Ok(json!(aos_core::lifetime::definitions())),
            "lifetime.request" | "lifetime.changes" => {
                let registry = &self
                    .router
                    .record(&format!("{}/_registry", self.namespace))
                    .ok_or("missing registry")?
                    .actor;
                if input["op"] == "lifetime.changes" {
                    return Ok(json!(self.lifetimes.reconcile(
                        &self.router,
                        &self.policy,
                        registry
                    )));
                }
                let message =
                    serde_json::from_value(input["message"].clone()).map_err(|e| e.to_string())?;
                self.lifetimes
                    .request(&self.router, &self.policy, registry, &message)
            }
            "unmount" => {
                let prefix = format!("{}/", text("alias")?);
                self.callbacks.forget(|a| a.address.starts_with(&prefix));
                for s in self.sources.values_mut() {
                    s.watches
                        .retain(|w| !w.observer.address.starts_with(&prefix))
                }
                self.lifetimes.disconnect(text("alias")?);
                self.router.unmount(text("alias")?);
                if let Some(issuer) = input["issuer"].as_str() {
                    self.tokens.disconnect(issuer);
                }
                Ok(Value::Null)
            }
            "select" => match self
                .router
                .select_target(text("address")?, input["to_id"].as_str())?
            {
                Selection::Local(actors) => Ok(json!({"local":actors})),
                Selection::Remote(alias) => Ok(json!({"remote":alias})),
            },
            "encode" => {
                let e: Envelope =
                    serde_json::from_value(input["envelope"].clone()).map_err(|e| e.to_string())?;
                Ok(json!(aos_core::wire::encode(
                    e,
                    self.router
                        .peer(text("alias")?)
                        .ok_or("peer disconnected")?,
                    &self.namespace
                )?))
            }
            "source" => {
                let actor: ActorRef =
                    serde_json::from_value(input["from"].clone()).map_err(|e| e.to_string())?;
                self.source(&actor, input["peer"].as_str())?;
                Ok(Value::Null)
            }
            "wait" => {
                let source: ActorRef =
                    serde_json::from_value(input["source"].clone()).map_err(|e| e.to_string())?;
                self.source(&source, None)?;
                let to = text("to")?.to_owned();
                let target = input["to_id"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| self.router.record(&to).map(|r| r.actor.id.clone()));
                self.waits
                    .insert(text("id")?.into(), Wait { source, to, target });
                Ok(Value::Null)
            }
            "unwait" => {
                self.waits.remove(text("id")?);
                if self.completed.len() >= 256 {
                    self.completed.pop_front();
                }
                self.completed.push_back(text("id")?.into());
                Ok(Value::Null)
            }
            "reply-validate" => {
                let e: Envelope =
                    serde_json::from_value(input["envelope"].clone()).map_err(|e| e.to_string())?;
                self.source(&e.from, input["peer"].as_str())?;
                self.router.select_target(&e.to, e.to_id.as_deref())?;
                let target = self.reply_target(&e)?.ok_or("no matching reply waiter")?;
                if e.message.kind == "_observed" {
                    self.callbacks.verify(&e, true)?
                }
                // A local reply needs no credential. The waiter already
                // names both participants.
                if let Some(signed) = input["token"].as_str() {
                    let issuer = self.tokens.issuer.id.clone();
                    self.tokens.import(
                        signed,
                        &issuer,
                        &e.from.id,
                        &target.id,
                        e.reply_to.as_deref(),
                        now,
                    )?;
                } else if e.reply_to.is_none() {
                    return Err("missing reply correlation".into());
                }
                Ok(Value::Null)
            }
            "accept" => {
                let e: Envelope =
                    serde_json::from_value(input["envelope"].clone()).map_err(|e| e.to_string())?;
                if input["envelope"].to_string().len() > aos_core::MAX_CONTROL_BYTES {
                    return Err("control message exceeds 64 KiB".into());
                }
                self.accept(
                    e,
                    input["peer"].as_str(),
                    input["token"].as_str(),
                    input["router"] == true,
                    now,
                )
            }
            "failure" | "reply.sent" | "begin" | "ensure" | "retain" | "release" | "complete"
            | "cancelled" => {
                let op = text("op")?;
                let key = text("key")?;
                if matches!(op, "complete" | "failure" | "reply.sent")
                    && !self.deliveries.contains_key(key)
                {
                    return Ok(json!(true));
                }
                let d = self
                    .deliveries
                    .get_mut(key)
                    .ok_or("DeliveryCancelled: queued work removed")?;
                if op == "cancelled" {
                    return Ok(json!(d.cancelled));
                }
                if d.cancelled && !matches!(op, "failure" | "release" | "complete") {
                    return Err("DeliveryCancelled: work cancelled".into());
                }
                let s = self.sources.get_mut(&d.target.id).ok_or("source removed")?;
                let phase = match op {
                    "begin" => Some("begin"),
                    "retain" => Some("retained"),
                    "reply.sent" => Some("reply"),
                    "failure" => {
                        d.failed = true;
                        None
                    }
                    "complete" => Some(if d.cancelled {
                        "cancelled"
                    } else if d.failed {
                        "failed"
                    } else {
                        "returned"
                    }),
                    _ => None,
                };
                if let Some(phase) = phase {
                    s.transition(&d.target, &d.envelope, phase, self.clock)
                }
                match op {
                    "begin" => d.started = true,
                    "retain" => {
                        d.retained = d.retained.checked_add(1).ok_or("retention overflow")?;
                    }
                    "release" => {
                        if d.retained == 0 {
                            return Err("No retained delivery".into());
                        }
                        d.retained -= 1;
                    }
                    "complete" => d.handler_done = true,
                    _ => {}
                }
                let finished = d.handler_done && d.retained == 0;
                if finished {
                    self.finish(key);
                }
                Ok(json!(finished))
            }
            "pending" => Ok(json!(self.deliveries.len())),
            "take-cancellations" => Ok(json!(std::mem::take(&mut self.cancellations))),
            "watch.releases" => {
                let actor: ActorRef =
                    serde_json::from_value(input["actor"].clone()).map_err(|e| e.to_string())?;
                Ok(json!(self.callbacks.releases(&actor)))
            }
            "watch.sent" => {
                let e: Envelope =
                    serde_json::from_value(input["envelope"].clone()).map_err(|e| e.to_string())?;
                self.callbacks.sent(&e)?;
                Ok(Value::Null)
            }
            "emit" | "drain" | "loss" | "instrument" => {
                let actor: ActorRef =
                    serde_json::from_value(input["actor"].clone()).map_err(|e| e.to_string())?;
                let s = self.sources.get_mut(&actor.id).ok_or("source removed")?;
                match text("op")? {
                    "emit" => s.emit(
                        text("signal")?,
                        input["record"].clone(),
                        if input["host"] == true {
                            "host"
                        } else {
                            "actor"
                        },
                    ),
                    "instrument" => {
                        let e: Envelope = serde_json::from_value(input["cause"].clone())
                            .map_err(|e| e.to_string())?;
                        s.instrument(&actor, &e, &input["record"], self.clock)?
                    }
                    "loss" => {
                        Self::lost(s, text("signal")?, text("watch")?, input["gone"] == true);
                    }
                    _ => return self.drain(&actor, input["routerWatchCount"].as_u64(), now),
                }
                Ok(Value::Null)
            }
            "check" => {
                self.policy
                    .check(
                        text("subject")?,
                        text("action")?,
                        &format!("{}::resource::actor", text("target")?),
                    )
                    .require()?;
                Ok(Value::Null)
            }
            "host-action" => {
                if text("action")? == "actor.spawn" && !self.policy.is_admin(text("subject")?) {
                    return Err(
                        "PermissionDenied: privileged child launch requires administration".into(),
                    );
                }
                self.policy
                    .check(text("subject")?, text("action")?, &self.host_resource)
                    .require()?;
                Ok(Value::Null)
            }
            "auth" => self.auth(&input, now),
            "tokens.proof" => Ok(json!(
                self.tokens.link_proof(&input["local"], &input["remote"])?
            )),
            "tokens.verify-peer" => {
                self.tokens
                    .verify_link(text("proof")?, &input["local"], &input["remote"])?;
                Ok(Value::Null)
            }
            "tokens.issuer" => Ok(json!(self.tokens.issuer)),
            "tokens.snapshot" => {
                self.tokens.sync_policy(self.policy.revision, now)?;
                Ok(json!(self.tokens.snapshot(now)?))
            }
            "tokens.trust" => {
                self.tokens.trust(
                    serde_json::from_value(input["issuer"].clone()).map_err(|e| e.to_string())?,
                )?;
                Ok(Value::Null)
            }
            "tokens.sync" => {
                self.tokens
                    .apply_snapshot(text("snapshot")?, text("issuer")?, now)?;
                Ok(Value::Null)
            }
            "tokens.import" => {
                let token = self.tokens.import(
                    text("token")?,
                    text("issuer")?,
                    text("subject")?,
                    text("target")?,
                    input["reply"].as_str(),
                    now,
                )?;
                Ok(json!({"id":token.claims.jti}))
            }
            "tokens.acquire" => {
                let e: Envelope =
                    serde_json::from_value(input["envelope"].clone()).map_err(|e| e.to_string())?;
                self.source(&e.from, input["peer"].as_str())?;
                self.remote_subject(&e.from.id, input["peer"].as_str());
                let Selection::Local(actors) =
                    self.router.select_target(&e.to, e.to_id.as_deref())?
                else {
                    return Err("token audience must be local".into());
                };
                if let Some(actor) = self.reply_target(&e)?
                    && let Some(reply) = &e.reply_to
                {
                    let token = self.tokens.issue_reply(&e.from.id, &actor.id, reply, now)?;
                    return Ok(json!([Grant {
                        actor,
                        token: token.signed().into()
                    }]));
                }
                if e.reply_to
                    .as_ref()
                    .is_some_and(|id| self.completed.contains(id))
                {
                    return Ok(json!([]));
                }
                let mut grants = vec![];
                let mut errors = vec![];
                for actor in actors {
                    match self.issue(&e, &actor, now) {
                        Ok(t) => grants.push(Grant {
                            actor,
                            token: t.signed().into(),
                        }),
                        Err(e) => errors.push(e),
                    }
                }
                if grants.is_empty() && !errors.is_empty() {
                    return Err(errors.join(", "));
                }
                Ok(json!(grants))
            }
            _ => Err("unsupported browser core operation".into()),
        }
    }
    fn auth(&mut self, input: &Value, now: u64) -> Result<Value> {
        let caller: ActorRef =
            serde_json::from_value(input["caller"].clone()).map_err(|e| e.to_string())?;
        let args = &input["args"];
        let op = input["operation"].as_str().ok_or("operation required")?;
        let delivery = input["key"]
            .as_str()
            .map(|key| {
                self.deliveries
                    .get(key)
                    .ok_or("DeliveryCancelled: context unavailable")
            })
            .transpose()?;
        if delivery.is_some_and(|d| d.cancelled) {
            return Err("DeliveryCancelled: work cancelled".into());
        }
        let administrative = input["accepted"] == true;
        let accepted_admin = if administrative {
            let d = delivery.ok_or("accepted context required")?;
            if d.envelope.from != caller {
                return Err("caller mismatch".into());
            }
            Some(d.token.administrator)
        } else {
            self.source(&caller, None)?;
            None
        };
        if args["as"] == "caller" {
            let d = delivery.ok_or("AuthorizationUnavailable: no incoming caller")?;
            if d.target != caller {
                return Err("caller context belongs to another actor".into());
            }
            let resource = args["resource"].as_str().ok_or("resource required")?;
            return match op {
                "check" => Ok(json!(
                    d.token
                        .check(args["action"].as_str().ok_or("action required")?, resource)
                )),
                "roles" => Ok(json!(d.token.roles_at_acceptance(resource))),
                _ => Err("invalid caller operation".into()),
            };
        }
        if op == "guard" {
            let resource = args["resource"].as_str().ok_or("resource required")?;
            let action = args["action"].as_str().ok_or("action required")?;
            let message = args["message"].as_str().ok_or("message required")?;
            let r = self
                .policy
                .resources
                .get(resource)
                .ok_or("unknown resource")?;
            if r.owner != caller.id {
                return Err("PermissionDenied: guard must reference own resource".into());
            }
            if !self.policy.types[&(r.resource_type.clone(), r.type_version.clone())]
                .actions
                .contains(action)
            {
                return Err("undeclared guard action".into());
            }
            let target = self.router.record(&caller.address).ok_or("unknown actor")?;
            if !target.description.accepts(message) {
                return Err("guard needs an incoming message".into());
            }
            self.guards.insert(
                (caller.id, message.into()),
                (action.into(), resource.into()),
            );
            return Ok(Value::Null);
        }
        let admin = accepted_admin.unwrap_or_else(|| self.policy.is_admin(&caller.id));
        if op == "deliveries" || op == "tokens" {
            if (args["all"] == true || op == "tokens") && !admin {
                return Err("PermissionDenied: administration required".into());
            }
            if op == "tokens" {
                return Ok(self.tokens.inspect(args));
            }
            return Ok(
                json!({"outstanding":self.deliveries.values().filter(|d|args["all"]==true || d.target.id==caller.id).map(Self::summary).collect::<Vec<_>>(),"recent":self.history.iter().filter(|v|args["all"]==true || v["recipient"]["id"]==caller.id).collect::<Vec<_>>()}),
            );
        }
        if matches!(op, "delegable-grants" | "delegate" | "revoke-delegation") && !administrative {
            return Err("Use the authorization actor for delegation".into());
        }
        if op == "delegable-grants" {
            let actor = args["address"]
                .as_str()
                .map(|addr| {
                    self.router
                        .record(addr)
                        .map(|r| &r.actor)
                        .ok_or("unknown actor")
                })
                .transpose()?;
            return aos_core::auth_api::discover(&self.policy, &caller, args, actor);
        }
        if op == "delegate" {
            let mut request: aos_core::authorization::DelegateRequest =
                serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
            request.to = self.router.delegation_recipient(&request.to)?;
            if !self.router.is_local(&request.to) && input["verified"] != json!(request.to) {
                return Err(aos_core::ACTOR_GONE.into());
            }
            return Ok(json!(self.policy.delegate(&caller.id, request)?));
        }
        if matches!(op, "roles.revoke" | "revoke-delegation") {
            let mode: RevokeMode =
                serde_json::from_value(args.get("mode").cloned().unwrap_or(json!("future")))
                    .map_err(|e| e.to_string())?;
            let binding = args["binding"].as_str().ok_or("binding required")?;
            let mut candidate = self.policy.clone();
            // Only the trusted embedding can withdraw after the store update.
            // Actor options are nested in args and can never select this path.
            if op == "roles.revoke"
                && !administrative
                && admin
                && input["externallyManaged"] == true
            {
                candidate.withdraw_binding(&caller.id, binding)?;
            } else {
                aos_core::auth_api::dispatch(
                    &mut candidate,
                    &caller,
                    &caller.id,
                    op,
                    args,
                    accepted_admin,
                    &self.host_resource,
                )?;
            }
            self.tokens.revoke(
                Selector::Binding(binding.into()),
                mode,
                args["reason"].as_str().unwrap_or("Role assignment revoked"),
                now,
            )?;
            self.policy = candidate;
            return Ok(self.revoke_deliveries(binding, mode));
        }
        let subject = args["subject"].as_str().unwrap_or(&caller.id);
        let result = aos_core::auth_api::dispatch(
            &mut self.policy,
            &caller,
            subject,
            op,
            args,
            accepted_admin,
            &self.host_resource,
        )?;
        // Only the trusted embedding can mark a grant as store-backed.
        // Actor-supplied arguments live under input["args"].
        if op == "roles.assign" && input["externallyManaged"] == true {
            let id = result["id"].as_str().ok_or("missing assignment id")?;
            return Ok(json!(self.policy.mark_externally_managed(id)?));
        }
        Ok(result)
    }
}

#[cfg(target_arch = "wasm32")]
mod abi {
    use super::*;
    use std::cell::RefCell;
    thread_local! {static CORE:RefCell<Option<BrowserCore>>=const {RefCell::new(None)};}
    #[unsafe(no_mangle)]
    pub extern "C" fn aos_alloc(len: usize) -> *mut u8 {
        Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
    }
    /// # Safety
    /// Pointer and length must name a live allocation returned by this module.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn aos_free(ptr: *mut u8, len: usize) {
        drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
    }
    /// # Safety
    /// Input is a live `aos_alloc` allocation; this call consumes it. The returned
    /// high 32 bits are length and low 32 bits pointer, freed through `aos_free`.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn aos_call(ptr: *mut u8, len: usize) -> u64 {
        let bytes = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) };
        let result = (|| -> Result<Value> {
            let input: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            CORE.with(|core| {
                let mut core = core.borrow_mut();
                if input["op"] == "init" {
                    let mut host = BrowserCore::new(
                        input["namespace"].as_str().ok_or("missing namespace")?,
                        input["instance"].as_str().ok_or("missing instance")?,
                        input["trustedPeers"] == true,
                        serde_json::from_value(input["seed"].clone())
                            .map_err(|_| "secure host seed required")?,
                    )?;
                    if let Some(roots) = input["localRoots"].as_array() {
                        for root in roots {
                            host.router
                                .reserve_local_root(root.as_str().ok_or("invalid local root")?)?;
                        }
                    }
                    *core = Some(host);
                    Ok(Value::Null)
                } else {
                    core.as_mut().ok_or("core not initialized")?.call(input)
                }
            })
        })();
        // Move the result into the response without rebuilding the record
        // table and every accepted header through serde_json::to_value.
        let mut response = json!({});
        match result {
            Ok(value) => response["value"] = value,
            Err(error) => response["error"] = Value::String(error),
        }
        // Surface actual pressure edges, including revocation and host-wide
        // changes, without mirroring mailbox limits or counts in JavaScript.
        CORE.with(|core| {
            if let Some(host) = core.borrow_mut().as_mut()
                && !host.pressure_changes.is_empty()
            {
                response["pressure"] = json!(host.pressure_changes.values().collect::<Vec<_>>());
                host.pressure_changes.clear();
            }
        });
        let output = serde_json::to_vec(&response).unwrap().into_boxed_slice();
        let len = output.len() as u64;
        let ptr = Box::into_raw(output) as *mut u8 as u64;
        (len << 32) | ptr
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_send_and_native_processing_share_trace_identity() {
        let mut core = BrowserCore::new("/web", "web", true, [1; 32]).unwrap();
        let target = ActorRef {
            id: "web:1".into(),
            address: "/web/t".into(),
        };
        let mut e: Envelope = serde_json::from_value(json!({"from":{"id":"remote:2","address":"/remote/s"},"to":target.address,"id":"m","correlation":"m","message":{"type":"work","payload":{}}})).unwrap();
        for traced in [false, true] {
            if traced {
                e.trace = Some(observation::Trace::send("m", &e.from.id, None));
            }
            let processing = observation::process(&e, &target);
            let outgoing = core.call(json!({"op":"trace.send","source":target.id,"sender":e.from.id,"message":e.id,"trace":e.trace,"id":"reply","kind":"done"})).unwrap();
            assert_eq!(outgoing["traceId"], processing.trace_id);
            assert_eq!(outgoing["parentSpanId"], processing.span_id);
        }
        let notice = core
            .call(json!({"op":"trace.send","source":target.id,"id":"n","kind":"_observation"}))
            .unwrap();
        assert_eq!(notice["flags"], 0);
    }

    #[test]
    fn rejects_callback_even_with_ambient_authority() {
        let mut core = BrowserCore::new("/web", "web", true, [1; 32]).unwrap();
        let d = json!({"actorType":"test","description":"fixture","messages":{}});
        for name in ["s", "o"] {
            core.call(json!({"op":"register","address":format!("/web/{name}"),"description":d,"trusted":true})).unwrap();
        }
        let from = core.router.record("/web/s").unwrap().actor.clone();
        let e = json!({"id":"e","correlation":"e","to":"/web/o","from":from,"message":{"type":"_observation","payload":{}}});
        assert!(
            core.call(json!({"op":"accept","envelope":e}))
                .unwrap_err()
                .contains("observation ended")
        );
    }
    #[test]
    fn unfinished_work_leaves_room_for_other_messages() {
        let mut core = BrowserCore::new("/web", "web", true, [1; 32]).unwrap();
        let description = json!({"actorType":"test","description":"fixture","messages":{"work":{"directions":["incoming"],"schema":{"type":"object"}}}});
        let mut register = |name: String, trusted: bool| {
            core.call(
                json!({"op":"register","address":name,"description":description,"trusted":trusted}),
            )
            .unwrap()
        };
        let sender = register("/web/sender".into(), true);
        let targets: Vec<_> = (0..10)
            .map(|i| register(format!("/web/target{i}"), false))
            .collect();
        // An ordinary reply gets a token of its own.
        let work = |target: &Value, n: usize| {
            let id = format!("{}-{n}", target["id"].as_str().unwrap());
            json!({"op":"accept","now":100,"envelope":{"id":id,"from":sender,"to":target["address"],"to_id":target["id"],"correlation":id,"reply_to":format!("request-{id}"),"message":{"type":"work","payload":{}}}})
        };
        for target in &targets[..9] {
            for n in 0..aos_core::MAILBOX_CAPACITY {
                core.call(work(target, n)).unwrap();
            }
        }
        core.call(work(&targets[9], 0)).unwrap();
        assert_eq!(
            core.call(json!({"op":"pending"})).unwrap(),
            json!(9 * aos_core::MAILBOX_CAPACITY + 1)
        );
    }
    #[test]
    fn cancelled_work_can_report_its_failure_and_complete() {
        let mut core = BrowserCore::new("/web", "web", true, [1; 32]).unwrap();
        let description = json!({"actorType":"test","description":"fixture","messages":{"work":{"directions":["incoming"],"schema":{"type":"object"}}}});
        let actor = core
            .call(json!({"op":"register","address":"/web/worker","description":description,"trusted":true}))
            .unwrap();
        core.call(json!({"op":"accept","now":100,"envelope":{"id":"work","from":actor,"to":actor["address"],"to_id":actor["id"],"correlation":"work","message":{"type":"work","payload":{}}}}))
            .unwrap();
        let key = format!("{}:work", actor["id"].as_str().unwrap());
        core.call(json!({"op":"begin","key":key})).unwrap();
        core.deliveries.get_mut(&key).unwrap().cancelled = true;
        assert!(core.call(json!({"op":"ensure","key":key})).is_err());
        core.call(json!({"op":"failure","key":key})).unwrap();
        assert_eq!(
            core.call(json!({"op":"complete","key":key})).unwrap(),
            json!(true)
        );
    }
    #[test]
    fn authorization_and_identity_are_host_owned_and_retained_until_completion() {
        let mut core = BrowserCore::new("/web", "browser", false, [7; 32]).unwrap();
        let description = json!({"actorType":"test","description":"test actor","messages":{"work":{"directions":["incoming"],"schema":{"type":"object","required":["text"],"properties":{"text":{"type":"string"}}}}}});
        let recipient=core.call(json!({"op":"register","address":"/web/target","description":description,"trusted":true})).unwrap();
        let sender=core.call(json!({"op":"register","address":"/web/sender","description":description,"trusted":false})).unwrap();
        let mut envelope = json!({"id":"one","from":sender,"to":"/web/target","correlation":"one","causation":null,"reply_to":null,"message":{"type":"work","payload":{"text":"ok"}}});
        assert!(
            core.call(json!({"op":"accept","envelope":envelope}))
                .unwrap_err()
                .contains("PermissionDenied")
        );
        envelope["from"] = recipient.clone();
        core.call(json!({"op":"accept","envelope":envelope}))
            .unwrap();
        assert_eq!(core.call(json!({"op":"pending"})).unwrap(), json!(1));
        assert!(
            core.call(json!({"op":"accept","envelope":envelope}))
                .unwrap_err()
                .contains("duplicate")
        );
        core.call(
            json!({"op":"complete","key":format!("{}:one",recipient["id"].as_str().unwrap())}),
        )
        .unwrap();
        assert_eq!(core.call(json!({"op":"pending"})).unwrap(), json!(0));
        envelope["message"]["payload"]["text"] = json!(1);
        assert!(
            core.call(json!({"op":"accept","envelope":envelope}))
                .unwrap_err()
                .contains("schema")
        );
        core.call(json!({"op":"mount","alias":"/native","namespace":"/native","instance":"native","remote_alias":"/web"})).unwrap();
        assert!(core.call(json!({"op":"source","peer":"/native","from":{"id":"browser:1","address":"/native/forged"}})).is_err());
        assert!(
            core.call(json!({"op":"select","address":"/**/target"}))
                .is_err()
        );
    }
}
