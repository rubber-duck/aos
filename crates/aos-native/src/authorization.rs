//! Host-owned action catalog, policy administration and trusted SDK boundary.
pub(crate) mod access;
use crate::runtime::{Context, Host, Result};
use aos_core::{
    ActorRef,
    authorization::{Authorization, Decision, Resource, Scope},
    schema,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::{Deref, DerefMut},
    sync::{Arc, Mutex, MutexGuard},
};

/// Notify once per committed policy change, including writes from trusted
/// factories and restores. Editing a candidate policy alone must not wake users.
pub struct Policy {
    current: Mutex<Authorization>,
    changed: event_listener::Event,
}
pub struct PolicyGuard<'a> {
    guard: MutexGuard<'a, Authorization>,
    revision: u64,
    policy: &'a Policy,
}
impl Policy {
    pub fn lock(&self) -> Result<PolicyGuard<'_>> {
        let guard = self.current.lock().map_err(|_| "policy lock poisoned")?;
        Ok(PolicyGuard {
            revision: guard.revision,
            guard,
            policy: self,
        })
    }
    /// Register before checking authority or ownership. This is a coalescing
    /// invalidation signal. Only the authoritative check can allow an action.
    pub fn listen(&self) -> event_listener::EventListener {
        self.changed.listen()
    }
    pub fn invalidate(&self) {
        self.changed.notify(usize::MAX);
    }
}
impl Deref for PolicyGuard<'_> {
    type Target = Authorization;
    fn deref(&self) -> &Authorization {
        &self.guard
    }
}
impl DerefMut for PolicyGuard<'_> {
    fn deref_mut(&mut self) -> &mut Authorization {
        &mut self.guard
    }
}
impl Drop for PolicyGuard<'_> {
    fn drop(&mut self) {
        if self.revision != self.guard.revision {
            self.policy.invalidate();
        }
    }
}

pub struct Service {
    pub(crate) access: std::sync::OnceLock<access::Manager>,
    pub policy: Policy,
    pub tokens: Mutex<aos_core::tokens::TokenStore>,
    pub deliveries: Arc<crate::delivery::Deliveries>,
    guards: Mutex<BTreeMap<(String, String), (String, String)>>,
    pub host_resource: String,
    pub callbacks: Mutex<aos_core::observation::Callbacks>,
}
impl Service {
    fn revoke_binding(
        &self,
        policy: &mut Authorization,
        binding: &str,
        mode: crate::delivery::RevokeMode,
        reason: &str,
        revoke: impl FnOnce(&mut Authorization) -> Result<()>,
    ) -> Result<Value> {
        let mut candidate = policy.clone();
        revoke(&mut candidate)?;
        self.tokens.lock().unwrap().revoke(
            aos_core::tokens::Selector::Binding(binding.into()),
            mode,
            reason,
            token_time(),
        )?;
        *policy = candidate;
        Ok(self.deliveries.revoke(binding, mode))
    }
    pub fn token_snapshot(&self) -> Result<String> {
        let policy = self.policy.lock().unwrap();
        let mut tokens = self.tokens.lock().unwrap();
        tokens.sync_policy(policy.revision, token_time())?;
        tokens.snapshot(token_time())
    }
    pub fn new() -> Self {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).expect("token signing entropy unavailable");
        let mut policy = Authorization::default();
        let ty = policy
            .declare_type(
                "$host",
                "operations",
                "1",
                BTreeSet::from([
                    "actor.spawn".into(),
                    "actor.restart".into(),
                    "stream.transfer".into(),
                    "peer.send".into(),
                ]),
            )
            .unwrap();
        let resource = policy
            .register_resource("$host", "host", &ty.id, &ty.version, None)
            .unwrap();
        Self {
            policy: Policy {
                current: Mutex::new(policy),
                changed: Default::default(),
            },
            access: Default::default(),
            tokens: Mutex::new(aos_core::tokens::TokenStore::new(
                seed,
                format!("{:x}", u128::from_le_bytes(seed[..16].try_into().unwrap())),
            )),
            deliveries: Arc::default(),
            guards: Mutex::new(BTreeMap::new()),
            host_resource: resource.id,
            callbacks: Mutex::default(),
        }
    }
    pub fn register_actor(
        &self,
        actor: &ActorRef,
        description: &Value,
        trusted: bool,
    ) -> Result<()> {
        let mut policy = self.policy.lock().unwrap();
        let mut actions: BTreeSet<String> = description["messages"]
            .as_object()
            .ok_or("invalid description")?
            .iter()
            .filter(|(_, v)| {
                v["directions"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == "incoming"))
            })
            .map(|(k, _)| k.clone())
            .collect();
        actions.extend(["discover".into(), "describe".into()]);
        let ty = policy.declare_type(&actor.id, "messages", "1", actions)?;
        policy.register_resource(&actor.id, "actor", &ty.id, &ty.version, None)?;
        if trusted {
            policy.bootstrap(&actor.id);
        }
        Ok(())
    }
    pub fn resource(&self, actor: &ActorRef) -> Resource {
        self.policy.lock().unwrap().resources[&format!("{}::resource::actor", actor.id)].clone()
    }
    /// A trusted factory grants its authenticated opener use of one new instance.
    /// This is an explicit provider policy, not namespace-based inheritance.
    pub fn grant_instance(&self, actor: &ActorRef, subject: &str) -> Result<()> {
        let mut policy = self.policy.lock().unwrap();
        let resource = policy.resources[&format!("{}::resource::actor", actor.id)].clone();
        let permissions = policy.types[&(
            resource.resource_type.clone(),
            resource.type_version.clone(),
        )]
            .actions
            .iter()
            .map(|action| aos_core::authorization::Permission {
                resource_type: resource.resource_type.clone(),
                action: action.clone(),
            })
            .collect();
        let role = policy.publish_role_authorized(&actor.id, "opener", permissions, 0, true)?;
        policy.activate_authorized(&actor.id, &role.id, 1, None, true)?;
        policy.assign_authorized(
            &actor.id,
            subject,
            &role.id,
            Scope::Resource {
                id: resource.id,
                descendants: false,
            },
            true,
        )?;
        Ok(())
    }
    pub fn update_actor(&self, actor: &ActorRef, description: &Value) -> Result<()> {
        let mut policy = self.policy.lock().unwrap();
        let mut actions: BTreeSet<String> = description["messages"]
            .as_object()
            .ok_or("invalid description")?
            .iter()
            .filter(|(_, v)| {
                v["directions"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == "incoming"))
            })
            .map(|(k, _)| k.clone())
            .collect();
        actions.extend(["discover".into(), "describe".into()]);
        let version = (policy.revision + 1).to_string();
        let ty = policy.declare_type(&actor.id, "messages", &version, actions)?;
        let resource = format!("{}::resource::actor", actor.id);
        let previous = policy
            .resources
            .get(&resource)
            .ok_or("actor authorization resource missing")?
            .type_version
            .clone();
        policy.update_resource(&actor.id, &resource, &ty.version, &previous)?;
        Ok(())
    }
    pub fn check(&self, subject: &str, action: &str, resource: &str) -> Decision {
        self.policy.lock().unwrap().check(subject, action, resource)
    }
    pub fn require_host(&self, subject: &str, action: &str) -> Result<()> {
        self.check(subject, action, &self.host_resource).require()
    }
    pub fn accept_token(
        &self,
        message: aos_core::Envelope,
        target: &ActorRef,
        signed: Option<&str>,
    ) -> Result<()> {
        let guards = self.guards.lock().unwrap();
        let policy = self.policy.lock().unwrap();
        let token = self.prepare(&policy, &guards, &message, target, signed)?;
        if message.message.kind == "_observation" {
            let mut callbacks = self.callbacks.lock().unwrap();
            callbacks.verify(&message, false)?;
            self.deliveries.accept(target, message.clone(), token)?;
            return callbacks.verify(&message, true);
        }
        self.deliveries.accept(target, message, token)
    }
    pub fn issue(&self, message: &aos_core::Envelope, target: &ActorRef) -> Result<String> {
        let guards = self.guards.lock().unwrap();
        let policy = self.policy.lock().unwrap();
        Ok(self
            .prepare(&policy, &guards, message, target, None)?
            .signed()
            .into())
    }
    fn prepare(
        &self,
        policy: &Authorization,

        guards: &BTreeMap<(String, String), (String, String)>,
        message: &aos_core::Envelope,
        target: &ActorRef,
        signed: Option<&str>,
    ) -> Result<Arc<aos_core::tokens::Token>> {
        let now = token_time();
        let mut tokens = self.tokens.lock().unwrap();
        tokens.sync_policy(policy.revision, now)?;
        let resource = format!("{}::resource::actor", target.id);
        let special = matches!(
            message.message.kind.as_str(),
            "_observation" | "_unobserve" | "_ready"
        );
        if message.message.kind == "_observation" {
            self.callbacks.lock().unwrap().verify(message, false)?;
        }
        if let Some(signed) = signed {
            let issuer = tokens.issuer.id.clone();
            let token = tokens.import(
                signed,
                &issuer,
                &message.from.id,
                &target.id,
                message.reply_to.as_deref(),
                now,
            )?;
            if !token.administrator {
                token
                    .check(
                        &message.message.kind,
                        &format!("{}::resource::actor", target.id),
                    )
                    .require()?;
            }
            if let Some((action, resource)) =
                guards.get(&(target.id.clone(), message.message.kind.clone()))
            {
                token.check(action, resource).require()?;
            }
            return Ok(token);
        }
        let cached = if message.reply_to.is_none() && !special {
            tokens.cached(&message.from.id, &target.id, policy.revision, now)
        } else {
            None
        };
        if let Some(token) = cached {
            if !token.administrator {
                token.check(&message.message.kind, &resource).require()?;
            }
            if let Some((action, resource)) =
                guards.get(&(target.id.clone(), message.message.kind.clone()))
            {
                token.check(action, resource).require()?;
            }
            return Ok(token);
        }
        let mut resolved = policy.resolve(&message.from.id, &target.id);
        if special {
            let mut bindings = BTreeSet::new();
            if message.message.kind == "_observation"
                && let Ok(probe) = self.deliveries.probe(&message.from)
            {
                let w = probe
                    .watch(
                        target,
                        message.message.payload["watch"]
                            .as_str()
                            .ok_or("missing watch")?,
                    )
                    .ok_or("observation ended")?;
                if !w.permitted(policy, &message.from, guards) {
                    return Err("PermissionDenied: observation ended".into());
                }
                bindings = w.grants;
            }
            aos_core::observation::narrow(&mut resolved, target, message, bindings);
        } else if !resolved.administrator {
            resolved.check(&message.message.kind, &resource).require()?;
        }
        if let Some((action, resource)) =
            guards.get(&(target.id.clone(), message.message.kind.clone()))
        {
            resolved.check(action, resource).require()?;
        }
        tokens.issue(&target.id, resolved, message.reply_to.clone(), now)
    }
    pub fn require_message(&self, subject: &str, target: &ActorRef, kind: &str) -> Result<()> {
        let resource = format!("{}::resource::actor", target.id);
        // Trusted launcher bindings also permit transport-level error reporting
        // for messages which will subsequently fail schema validation.
        if !self.policy.lock().unwrap().is_admin(subject) {
            self.check(subject, kind, &resource).require()?;
        }
        let guard = self
            .guards
            .lock()
            .unwrap()
            .get(&(target.id.clone(), kind.into()))
            .cloned();
        if let Some((action, resource)) = guard {
            self.check(subject, &action, &resource).require()?;
        }
        Ok(())
    }
    pub fn ready(
        &self,
        message: &aos_core::Envelope,
        target: &ActorRef,
        signed: Option<&str>,
    ) -> Result<()> {
        if message.to_id.as_ref() != Some(&target.id) || message.reply_to.is_some() {
            return Err("invalid readiness notice".into());
        }
        let guards = self.guards.lock().unwrap();
        let policy = self.policy.lock().unwrap();
        self.prepare(&policy, &guards, message, target, signed)?;
        Ok(())
    }
    pub fn control(
        &self,
        message: &aos_core::Envelope,
        target: &ActorRef,
        signed: Option<&str>,
    ) -> Result<(&'static str, Value)> {
        let guards = self.guards.lock().unwrap();
        let policy = self.policy.lock().unwrap();
        let token = self.prepare(&policy, &guards, message, target, signed)?;
        let current = policy.resolve(&message.from.id, &target.id);
        if message.message.kind != "_unobserve" {
            for k in std::iter::once(message.message.kind.as_str())
                .chain((message.message.kind == "_observe.state").then_some("get-state"))
            {
                if let Some((a, r)) = guards.get(&(target.id.clone(), k.into())) {
                    current.check(a, r).require()?;
                }
                if !current.administrator {
                    current
                        .check(k, &format!("{}::resource::actor", target.id))
                        .require()?;
                }
            }
        }
        let probe = self.deliveries.probe(target)?;
        let mut state = probe.source.lock().unwrap();
        let result = state.control(target, message, &token, crate::observation::now());
        probe.update_interest(&state);
        probe.wake();
        result
    }
    pub fn permitted(&self, source: &ActorRef, w: &aos_core::observation::Watch) -> bool {
        let guards = self.guards.lock().unwrap();
        let policy = self.policy.lock().unwrap();
        w.permitted(&policy, source, &guards)
    }
    /// Returns the queued messages that the actor will not handle any more.
    #[must_use]
    pub fn remove(&self, actor: &ActorRef, continuing: bool) -> Vec<aos_core::Envelope> {
        let dropped = self.deliveries.remove(actor);
        self.guards
            .lock()
            .unwrap()
            .retain(|(owner, _), _| owner != &actor.id);
        self.callbacks.lock().unwrap().forget(|a| a == actor);
        if !continuing {
            self.policy.lock().unwrap().remove_subject(&actor.id);
        } else {
            self.policy.invalidate();
        }
        dropped
    }
    pub async fn dispatch(
        &self,
        caller: &ActorRef,
        subject: &str,
        operation: &str,
        args: &Value,
    ) -> Result<Value> {
        self.dispatch_context(caller, subject, operation, args, None)
            .await
    }
    pub async fn dispatch_accepted(
        &self,
        caller: &ActorRef,
        subject: &str,
        operation: &str,
        args: &Value,
        authority: &aos_core::authorization::ResolvedAuthority,
    ) -> Result<Value> {
        if authority.subject != caller.id {
            return Err("PermissionDenied: accepted authority belongs to another caller".into());
        }
        self.dispatch_context(
            caller,
            subject,
            operation,
            args,
            Some(authority.administrator),
        )
        .await
    }
    async fn dispatch_context(
        &self,
        caller: &ActorRef,
        subject: &str,
        operation: &str,
        args: &Value,
        accepted_admin: Option<bool>,
    ) -> Result<Value> {
        let text = |key: &str| args[key].as_str().ok_or_else(|| format!("missing {key}"));
        let resource_id = || {
            args["resource"]
                .as_str()
                .or_else(|| args["resource"]["id"].as_str())
                .ok_or("resource reference required")
        };
        if operation == "guard" {
            let resource = resource_id()?;
            let policy = self.policy.lock().unwrap();
            let entry = policy.resources.get(resource).ok_or("unknown resource")?;
            if entry.owner != caller.id {
                return Err(
                    "PermissionDenied: guards must reference this actor's own resources".into(),
                );
            }
            let action = text("action")?;
            let ty = &policy.types[&(entry.resource_type.clone(), entry.type_version.clone())];
            if !ty.actions.contains(action) {
                return Err("undeclared guard action".into());
            }
            let message = text("message")?;
            let actor_resource = policy
                .resources
                .get(&format!("{}::resource::actor", caller.id))
                .ok_or("actor is no longer registered")?;
            if !policy.types[&(
                actor_resource.resource_type.clone(),
                actor_resource.type_version.clone(),
            )]
                .actions
                .contains(message)
            {
                return Err("guard needs an incoming message".into());
            }
            drop(policy);
            self.guards.lock().unwrap().insert(
                (caller.id.clone(), message.into()),
                (action.into(), resource.into()),
            );
            self.policy.invalidate();
            return Ok(Value::Null);
        }
        let mut policy = self.policy.lock().unwrap();
        let administrator = accepted_admin.unwrap_or_else(|| policy.is_admin(&caller.id));
        match operation {
            "roles.revoke" | "revoke-delegation" => {
                if operation == "revoke-delegation" && accepted_admin.is_none() {
                    return Err("Use the authorization actor to revoke a delegation".into());
                }
                let permitted = if operation == "revoke-delegation" {
                    policy.issued_by(text("binding")?, &caller.id)
                } else {
                    administrator
                };
                let mode = serde_json::from_value::<crate::delivery::RevokeMode>(
                    args.get("mode").cloned().unwrap_or(json!("future")),
                )
                .map_err(|e| e.to_string())?;
                let binding = text("binding")?;
                self.revoke_binding(
                    &mut policy,
                    binding,
                    mode,
                    args["reason"].as_str().unwrap_or("Role assignment revoked"),
                    |candidate| candidate.revoke_authorized(&caller.id, binding, permitted),
                )
            }
            "deliveries" => {
                let all = args["all"].as_bool().unwrap_or(false);
                if all && !administrator {
                    return Err("PermissionDenied: delivery catalog requires administration".into());
                }
                Ok(self
                    .deliveries
                    .inspect(if all { None } else { Some(&caller.id) }))
            }
            "tokens" => {
                if !administrator {
                    return Err("PermissionDenied: token catalog requires administration".into());
                }
                Ok(self.tokens.lock().unwrap().inspect(args))
            }
            _ => aos_core::auth_api::dispatch(
                &mut policy,
                caller,
                subject,
                operation,
                args,
                accepted_admin,
                &self.host_resource,
            ),
        }
    }
}

pub fn token_time() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock before epoch")
        .as_secs()
}

async fn delegate(ctx: &Context, caller: &ActorRef, args: &Value) -> Result<Value> {
    let mut request: aos_core::authorization::DelegateRequest =
        serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
    let host = &ctx.host;
    host.authorization
        .policy
        .lock()
        .unwrap()
        .delegation_limits(&caller.id, &request)?;
    request.to = host.delegation_recipient(&request.to)?;
    if let Some(_link) = host.consumer_link(&request.to)? {
        // One authorized lookup at creation. Never consult the peer for use,
        // credential renewal, retirement or revocation.
        let alias = aos_core::Pattern::parse(&request.to.address)?.host;
        let reply = ctx
            .call(
                &format!("{alias}/_registry"),
                "registry.describe",
                json!({"address":request.to.address}),
                None,
            )
            .await?;
        if reply.message.kind != "registry.description"
            || reply.message.payload["actor"] != json!(request.to)
        {
            return Err(aos_core::ACTOR_GONE.into());
        }
    }
    if host.delegation_recipient(&request.to)? != request.to {
        return Err(aos_core::ACTOR_GONE.into());
    }
    if let Some(manager) = host.authorization.access.get() {
        return manager.delegate(host, caller, request);
    }
    let mut policy = host.authorization.policy.lock().unwrap();
    let grant = policy.delegate(&caller.id, request)?;
    Ok(json!(grant))
}

async fn handle(ctx: &Context, request: crate::delivery::Delivery) {
    if let Err(error) = request.run(respond(ctx, &request)).await {
        ctx.error(&request, "authorization-failed", error);
    }
}

async fn respond(ctx: &Context, request: &aos_core::Envelope) -> Result<()> {
    ctx.validate(request)?;
    if ctx.common(request)? {
        return Ok(());
    }
    let op = request
        .message
        .kind
        .strip_prefix("auth.")
        .ok_or("invalid authorization request")?;
    if let Some(operation) = op.strip_prefix("access.") {
        let access = ctx
            .host
            .authorization
            .access
            .get()
            .ok_or("Operator service unavailable")?;
        let reply = access.handle_input(
            &ctx.host,
            &request.from,
            operation,
            &request.message.payload,
            Some(request),
        )?;
        if operation == "request"
            && reply["existing"] != true
            && let Some(tell) = access.asks.get()
        {
            tell(&request.from);
        }
        return ctx.reply(request, "auth.result", reply);
    }
    let subject = request.message.payload["subject"]
        .as_str()
        .unwrap_or(&request.from.id);
    let authority = ctx
        .host
        .authorization
        .deliveries
        .authority(&ctx.actor, request)?;
    let args = &request.message.payload;
    let result = match op {
        "delegable-grants" => {
            let target = args["address"]
                .as_str()
                .map(|addr| ctx.host.record(addr))
                .transpose()?;
            aos_core::auth_api::discover(
                &ctx.host.authorization.policy.lock().unwrap(),
                &request.from,
                args,
                target.as_ref().map(|r| &r.actor),
            )?
        }
        "delegate" => delegate(ctx, &request.from, args).await?,
        _ => {
            ctx.host
                .authorization
                .dispatch_accepted(&request.from, subject, op, args, &authority)
                .await?
        }
    };
    ctx.host.report_cancellations();
    ctx.reply(request, "auth.result", result)?;
    if matches!(
        op,
        "roles.publish"
            | "roles.activate"
            | "roles.migrate"
            | "roles.invalidate"
            | "roles.assign"
            | "roles.revoke"
            | "delegate"
            | "revoke-delegation"
    ) {
        let policy_version = ctx.host.authorization.policy.lock().unwrap().revision;
        ctx.publish("activity", json!({"phase":format!("authorization.{op}"),"detail":"Authorization policy changed","requester":request.from,"request":request.id,"entry":null,"data":{"policyVersion":policy_version}}),request);
    }
    Ok(())
}

pub fn start(host: &Arc<Host>) -> Result<Arc<Context>> {
    let mut messages = BTreeMap::new();
    for op in [
        "identity",
        "check",
        "roles",
        "types.define",
        "resources.register",
        "resources.update",
        "guard",
        "roles.publish",
        "roles.activate",
        "roles.migrate",
        "roles.preview-invalidation",
        "roles.invalidate",
        "roles.assign",
        "roles.revoke",
        "delegable-grants",
        "delegate",
        "revoke-delegation",
        "deliveries",
        "catalog",
        "tokens",
    ] {
        messages.insert(
            format!("auth.{op}"),
            schema::definition(
                &["incoming"],
                json!({"type":"object"}),
                "Host-owned authorization operation",
            ),
        );
    }
    messages.insert(
        "auth.result".into(),
        schema::definition(&["outgoing"], json!({}), "Authorization result"),
    );
    messages.insert(
        "activity".into(),
        schema::definition(
            &["outgoing"],
            schema::activity_schema(),
            "Authorization policy mutation",
        ),
    );
    let (context, inbox) = host.register_trusted(
        &host.address("_auth"),
        true,
        schema::description(
            "authorization",
            "Action catalog, scoped roles, revision activation and assignments",
            messages,
        ),
        json!({}),
    )?;
    let ctx = context.clone();
    smol::spawn(async move {
        let lookups = Arc::new(smol::lock::Semaphore::new(32));
        while let Ok(request) = inbox.recv().await {
            // A peer may take a full request timeout to verify a recipient.
            // Keep the control mailbox available for local revocation.
            if request.message.kind == "auth.delegate" {
                let Some(slot) = lookups.try_acquire_arc() else {
                    ctx.error(&request, "busy", "Too many outstanding delegations");
                    continue;
                };
                let ctx = ctx.clone();
                smol::spawn(async move {
                    let _slot = slot;
                    handle(&ctx, request).await;
                })
                .detach();
            } else {
                handle(&ctx, request).await;
            }
        }
    })
    .detach();
    Ok(context)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aos_core::authorization::Permission;

    #[test]
    fn subject_catalog_excludes_unrelated_history_and_still_requires_admin() {
        smol::block_on(async {
            let service = Service::new();
            let admin = ActorRef {
                id: "admin".into(),
                address: "/test/admin".into(),
            };
            let stranger = ActorRef {
                id: "stranger".into(),
                address: "/test/stranger".into(),
            };
            {
                let mut policy = service.policy.lock().unwrap();
                policy.bootstrap("admin");
                policy.bootstrap("other");
            }
            let view = service
                .dispatch(&admin, "admin", "catalog", &json!({"subject":"admin"}))
                .await
                .unwrap();
            assert_eq!(view["bindings"].as_array().unwrap().len(), 1);
            assert_eq!(view["bindings"][0]["subject"], "admin");
            assert_eq!(view["roles"].as_array().unwrap().len(), 1);
            assert!(view.get("events").is_none());
            assert!(view.get("types").is_none());
            assert!(
                service
                    .dispatch(
                        &stranger,
                        "stranger",
                        "catalog",
                        &json!({"subject":"stranger"})
                    )
                    .await
                    .is_err()
            );
        });
    }

    #[test]
    fn instance_access_is_scoped_to_the_created_actor() {
        let host = Host::new("/test");
        let description = || schema::description("test", "Instance scope", BTreeMap::new());
        let (first, _first_inbox) = host
            .register_with_authority("/test/first", false, description(), json!({}), false)
            .unwrap();
        let (other, _other_inbox) = host
            .register_with_authority("/test/other", false, description(), json!({}), false)
            .unwrap();
        host.authorization
            .grant_instance(&first.actor, "opener")
            .unwrap();
        assert!(
            host.authorization
                .check(
                    "opener",
                    "health",
                    &host.authorization.resource(&first.actor).id
                )
                .allowed()
        );
        assert!(
            !host
                .authorization
                .check(
                    "opener",
                    "health",
                    &host.authorization.resource(&other.actor).id
                )
                .allowed()
        );
        assert!(
            !host
                .authorization
                .check(
                    "stranger",
                    "health",
                    &host.authorization.resource(&first.actor).id
                )
                .allowed()
        );
        assert!(!host.authorization.policy.lock().unwrap().is_admin("opener"));
    }

    #[test]
    fn glob_checks_each_target_and_address_reuse_never_inherits_grants() {
        let host = Host::new("/test");
        let description = || schema::description("test", "Scoped routing test", BTreeMap::new());
        let (sender, _) = host
            .register_with_authority("/test/sender", false, description(), json!({}), false)
            .unwrap();
        let (first, first_inbox) = host
            .register_with_authority("/test/group/a", false, description(), json!({}), false)
            .unwrap();
        let (_, second_inbox) = host
            .register_with_authority("/test/group/b", false, description(), json!({}), false)
            .unwrap();
        let resource = host.authorization.resource(&first.actor);
        {
            let mut policy = host.authorization.policy.lock().unwrap();
            policy.bootstrap("launcher");
            let role = policy
                .publish_role(
                    "launcher",
                    "health",
                    vec![Permission {
                        resource_type: resource.resource_type,
                        action: "health".into(),
                    }],
                    0,
                )
                .unwrap();
            policy.activate("launcher", &role.id, 1, None).unwrap();
            policy
                .assign(
                    "launcher",
                    &sender.actor.id,
                    &role.id,
                    Scope::Resource {
                        id: resource.id,
                        descendants: false,
                    },
                )
                .unwrap();
        }
        let error = sender
            .send("/test/group/*", "health", json!({}), None)
            .unwrap_err();
        assert!(error.contains("PermissionDenied"));
        assert_eq!(first_inbox.try_recv().unwrap().to, first.actor.address);
        assert!(second_inbox.try_recv().is_err());
        host.remove(&first.actor).unwrap();
        let (replacement, inbox) = host
            .register_with_authority("/test/group/a", false, description(), json!({}), false)
            .unwrap();
        assert_ne!(first.actor.id, replacement.actor.id);
        assert!(
            sender
                .send(&replacement.actor.address, "health", json!({}), None)
                .unwrap_err()
                .contains("PermissionDenied")
        );
        assert!(inbox.try_recv().is_err());
    }
}

#[cfg(test)]
mod accepted_administration_tests {
    use super::*;
    #[test]
    fn administration_uses_the_accepted_context_and_never_json_claims() {
        smol::block_on(async {
            let host = Host::new("/test");
            let description = || {
                schema::description(
                    "admin-test",
                    "Accepted administration fixture",
                    Default::default(),
                )
            };
            let (administrator, _) = host
                .register("/test/admin", false, description(), json!({}))
                .unwrap();
            let (caller, _) = host
                .register("/test/caller", false, description(), json!({}))
                .unwrap();
            let (receiver, inbox) = host
                .register("/test/authority", false, description(), json!({}))
                .unwrap();
            caller
                .send(&receiver.actor.address, "health", json!({}), None)
                .unwrap();
            let binding = host
                .authorization
                .policy
                .lock()
                .unwrap()
                .bindings
                .values()
                .find(|b| b.subject == caller.actor.id)
                .unwrap()
                .id
                .clone();
            host.authorization
                .dispatch(
                    &administrator.actor,
                    &administrator.actor.id,
                    "roles.revoke",
                    &json!({"binding":binding}),
                )
                .await
                .unwrap();
            let request = inbox.recv().await.unwrap();
            receiver.validate(&request).unwrap();
            let accepted = host
                .authorization
                .deliveries
                .authority(&receiver.actor, &request)
                .unwrap();
            let args = json!({"name":"accepted", "permissions":[], "expectedRevision":0, "administrator":true});
            assert!(
                host.authorization
                    .dispatch(&caller.actor, &caller.actor.id, "roles.publish", &args)
                    .await
                    .is_err()
            );
            assert!(
                host.authorization
                    .dispatch_accepted(
                        &caller.actor,
                        &caller.actor.id,
                        "roles.publish",
                        &args,
                        &accepted
                    )
                    .await
                    .is_ok()
            );
            assert!(
                host.authorization
                    .dispatch_accepted(
                        &administrator.actor,
                        &administrator.actor.id,
                        "roles.publish",
                        &args,
                        &accepted
                    )
                    .await
                    .is_err()
            );
        });
    }
}
