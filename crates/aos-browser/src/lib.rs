//! Browser adapter for shared routing, RBAC and router-owned JWT credentials.
use aos_core::{
    ActorRef, Envelope, Peer, Router, Selection,
    authorization::{Authorization, ResolvedAuthority},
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
pub struct BrowserCore {
    router: Router,
    namespace: String,
    policy: Authorization,
    trusted_peers: bool,
    remote_subjects: BTreeSet<String>,
    tokens: TokenStore,
    host_resource: String,
    deliveries: BTreeMap<String, Delivery>,
    guards: BTreeMap<(String, String), (String, String)>,
    waits: BTreeMap<String, Wait>,
    completed: VecDeque<String>,
    cancellations: Vec<Value>,
    history: VecDeque<Value>,
    observations: BTreeMap<(String, String, String), Option<(String, String)>>,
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
            router: Router::new(namespace, instance)?,
            namespace: namespace.into(),
            policy,
            trusted_peers,
            remote_subjects: BTreeSet::new(),
            tokens: TokenStore::new(seed, instance.into()),
            host_resource: resource.id,
            deliveries: BTreeMap::new(),
            guards: BTreeMap::new(),
            waits: BTreeMap::new(),
            completed: VecDeque::new(),
            cancellations: vec![],
            history: VecDeque::new(),
            observations: BTreeMap::new(),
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
        if e.reply_to.is_none()
            && let Some(token) =
                self.tokens
                    .cached(&e.from.id, &target.id, self.policy.revision, now)
        {
            self.check_token(&token, e, target)?;
            return Ok(token);
        }
        let mut authority = self.policy.resolve(&e.from.id, &target.id);
        if let Some(reverse) =
            self.observations
                .get(&(e.from.id.clone(), target.id.clone(), e.message.kind.clone()))
        {
            let bindings = if let Some((observer, feed)) = reverse {
                self.policy
                    .resolve(observer, feed)
                    .grants
                    .get(&format!("{feed}::resource::actor"))
                    .and_then(|a| a.get("subscribe"))
                    .cloned()
            } else {
                Some(BTreeSet::new())
            };
            if let Some(mut bindings) = bindings {
                bindings.insert("@observation".into());
                authority
                    .grants
                    .entry(format!("{}::resource::actor", target.id))
                    .or_default()
                    .insert(e.message.kind.clone(), bindings);
            }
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
        if t.depends_on("@observation")
            && !self.observations.contains_key(&(
                e.from.id.clone(),
                target.id.clone(),
                e.message.kind.clone(),
            ))
        {
            return Err("PermissionDenied: observation ended".into());
        }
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
            let mut value = Self::summary(&d);
            value["status"] = json!(if d.cancelled {
                "cancelled"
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
    pub fn call(&mut self, input: Value) -> Result<Value> {
        let text = |key: &str| input[key].as_str().ok_or_else(|| format!("missing {key}"));
        let now = input["now"].as_u64().unwrap_or(0);
        match text("op")? {
            "register" => {
                let d = &input["description"];
                let description = schema::description(
                    d["actorType"].as_str().ok_or("missing actorType")?,
                    d["description"].as_str().ok_or("missing description")?,
                    serde_json::from_value(d["messages"].clone()).map_err(|e| e.to_string())?,
                );
                for definition in description["messages"].as_object().unwrap().values() {
                    jsonschema::validator_for(&definition["schema"]).map_err(|e| e.to_string())?;
                }
                let actor = self.router.register(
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
                Ok(json!(actor))
            }
            "remove" => {
                let actor: ActorRef =
                    serde_json::from_value(input["actor"].clone()).map_err(|e| e.to_string())?;
                self.router.remove(&actor)?;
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
                    self.finish(&key);
                }
                self.guards.retain(|(id, _), _| id != &actor.id);
                self.observations
                    .retain(|(s, t, _), _| s != &actor.id && t != &actor.id);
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
            "unmount" => {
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
                } else {
                    self.tokens.issue_reply(
                        &e.from.id,
                        &target.id,
                        e.reply_to.as_deref().ok_or("missing reply correlation")?,
                        now,
                    )?;
                }
                Ok(Value::Null)
            }
            "accept" => {
                let e: Envelope =
                    serde_json::from_value(input["envelope"].clone()).map_err(|e| e.to_string())?;
                if input["envelope"].to_string().len() > aos_core::MAX_CONTROL_BYTES {
                    return Err("control message exceeds 64 KiB".into());
                }
                self.source(&e.from, input["peer"].as_str())?;
                self.remote_subject(&e.from.id, input["peer"].as_str());
                if e.to_id.is_some() {
                    self.router.select_target(&e.to, e.to_id.as_deref())?;
                }
                let record = self
                    .router
                    .record(&e.to)
                    .ok_or("unknown recipient")?
                    .clone();
                let definition = &record.description["messages"][&e.message.kind];
                if !definition["directions"]
                    .as_array()
                    .is_some_and(|v| v.iter().any(|d| d == "incoming"))
                    || !jsonschema::is_valid(&definition["schema"], &e.message.payload)
                {
                    return Err("message does not match recipient schema".into());
                }
                self.tokens.sync_policy(self.policy.revision, now)?;
                let token = if let Some(signed) = input["token"].as_str() {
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
                let key = format!("{}:{}", record.actor.id, e.id);
                if self.deliveries.contains_key(&key) {
                    return Err("duplicate active delivery".into());
                }
                if self.deliveries.len() >= 4096 {
                    return Err("delivery limit reached".into());
                }
                self.deliveries.insert(
                    key,
                    Delivery {
                        envelope: e,
                        target: record.actor.clone(),
                        token,
                        started: false,
                        cancelled: false,
                        handler_done: false,
                        retained: 0,
                    },
                );
                Ok(json!(record.actor))
            }
            "begin" | "ensure" | "retain" | "release" | "complete" | "cancelled" => {
                let op = text("op")?;
                let key = text("key")?;
                if op == "complete" && !self.deliveries.contains_key(key) {
                    return Ok(json!(true));
                }
                let d = self
                    .deliveries
                    .get_mut(key)
                    .ok_or("DeliveryCancelled: queued work removed")?;
                if op == "cancelled" {
                    return Ok(json!(d.cancelled));
                }
                if d.cancelled && !matches!(op, "release" | "complete") {
                    return Err("DeliveryCancelled: work cancelled".into());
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
            "observe" => {
                self.observations.insert(
                    (
                        text("source")?.into(),
                        text("target")?.into(),
                        text("kind")?.into(),
                    ),
                    input["observer"]
                        .as_str()
                        .map(|o| (o.into(), text("feed").unwrap_or("").into())),
                );
                Ok(Value::Null)
            }
            "unobserve" => {
                let observer = text("observer")?;
                let feed = text("feed")?;
                self.observations.retain(|_, reverse| {
                    !reverse
                        .as_ref()
                        .is_some_and(|(o, f)| o == observer && f == feed)
                });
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
                if let Some(actor) = self.reply_target(&e)? {
                    let authority = ResolvedAuthority {
                        administrator: false,
                        subject: e.from.id.clone(),
                        policy_version: 0,
                        grants: BTreeMap::new(),
                        bindings: vec![],
                    };
                    let token = self
                        .tokens
                        .issue(&actor.id, authority, e.reply_to.clone(), now)?;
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
            if !target.description["messages"][message]["directions"]
                .as_array()
                .is_some_and(|d| d.iter().any(|v| v == "incoming"))
            {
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
        let output = serde_json::to_vec(&match result {
            Ok(value) => json!({"value":value}),
            Err(error) => json!({"error":error}),
        })
        .unwrap()
        .into_boxed_slice();
        let len = output.len() as u64;
        let ptr = Box::into_raw(output) as *mut u8 as u64;
        (len << 32) | ptr
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unsubscribe_invalidates_cached_observation_authority() {
        let mut core = BrowserCore::new("/web", "browser", false, [7; 32]).unwrap();
        let description =
            json!({"actorType":"test","description":"observation fixture","messages":{}});
        let mut actors = Vec::new();
        for (name, trusted) in [("source", false), ("observer", true), ("feed", true)] {
            actors.push(serde_json::from_value::<ActorRef>(core.call(json!({
                "op":"register","address":format!("/web/{name}"),"description":description,"trusted":trusted
            })).unwrap()).unwrap());
        }
        let [source, observer, feed] = actors.as_slice() else {
            unreachable!()
        };
        core.call(json!({"op":"observe","source":source.id,"target":observer.id,"kind":"health","observer":observer.id,"feed":feed.id})).unwrap();
        let envelope: Envelope = serde_json::from_value(json!({
            "id":"event","from":source,"to":observer.address,"correlation":"event",
            "causation":null,"reply_to":null,"message":{"type":"health","payload":{}}
        }))
        .unwrap();
        let token = core.issue(&envelope, observer, 1).unwrap();
        assert!(token.depends_on("@observation"));
        core.check_token(&token, &envelope, observer).unwrap();
        core.call(json!({"op":"unobserve","observer":observer.id,"feed":feed.id}))
            .unwrap();
        assert!(
            core.check_token(&token, &envelope, observer)
                .unwrap_err()
                .contains("observation ended")
        );
        assert!(core.issue(&envelope, observer, 1).is_err());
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
