//! Optional operator service on _auth. The launcher binds authenticated peer
//! instances and local subjects to a principal. Wire data cannot enroll either.
mod approvals;
mod persistence;
use super::*;
use aos_core::Envelope;
use aos_core::authorization::{Binding, Permission};
use approvals::Approval;
use serde::Serialize;
use std::{collections::VecDeque, time::Instant};

pub const REQUESTS: [&str; 6] = [
    "auth.delegable-grants",
    "auth.delegate",
    "auth.revoke-delegation",
    "auth.access.roles",
    "auth.access.request",
    "auth.access.status",
];
const OPERATOR: [&str; 4] = [
    "auth.access.subscribe",
    "auth.access.count",
    "auth.access.read",
    "auth.access.change",
];

#[derive(Clone, Serialize)]
pub struct Action {
    pub action: &'static str,
    pub title: &'static str,
    pub effect: &'static str,
}

#[derive(Serialize)]
pub struct Target {
    #[serde(flatten)]
    actor: ActorRef,
    #[serde(skip)]
    resource: Resource,
    actions: Vec<Action>,
    /// Operator configuration that changes the meaning of these permissions.
    /// Saved grants require an exact match, even for custom role definitions.
    #[serde(skip)]
    pub(crate) scope_key: Option<String>,
}
impl Target {
    pub fn new(host: &Host, path: &str, actions: Vec<Action>) -> Result<Self> {
        let actor = host.record(&host.address(path))?.actor;
        let resource = host.authorization.resource(&actor);
        Ok(Self {
            actor,
            resource,
            actions,
            scope_key: None,
        })
    }
    fn scope(&self) -> Scope {
        Scope::Resource {
            id: self.resource.id.clone(),
            descendants: false,
        }
    }
    fn permission(&self, action: &str) -> Result<Permission> {
        if !self.actions.iter().any(|a| a.action == action) {
            return Err("Action is outside the operator catalog".into());
        }
        Ok(Permission {
            resource_type: self.resource.resource_type.clone(),
            action: action.into(),
        })
    }
}

#[derive(Clone, Serialize)]
struct Definition {
    id: String,
    name: String,
    note: String,
    revision: u64,
    target: String,
    actions: Vec<String>,
}

#[derive(Serialize)]
struct Request {
    // The host's original request preserves the triggering review, even if a
    // different browser approves later. Never expose it to the operator.
    #[serde(skip)]
    cause: Option<Box<Envelope>>,
    id: String,
    subject: ActorRef,
    role: Definition,
    target: String,
    permissions: Vec<Action>,
    purpose: String,
    reason: String,
    // With whom and why the actor wants to share this access. Approval can
    // never make a grant delegable without it.
    #[serde(skip_serializing_if = "Option::is_none")]
    sharing: Option<String>,
    requested: u64,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    decided: Option<u64>,
    #[serde(skip)]
    binding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    approval: Option<Approval>,
}

struct Workspace {
    profile: String,
    saved: persistence::Policy,
    revision: u64,
    identities: BTreeMap<String, String>,
    expires: Instant,
    // An authenticated operator keeps its management rights even when its
    // session's approval grant has been withdrawn.
    operators: BTreeMap<String, Option<String>>,
    approvals: BTreeMap<String, Approval>,
    listeners: BTreeMap<String, smol::Task<()>>,
    decisions: BTreeMap<String, DecisionListener>,
    changes: Arc<event_listener::Event>,
    actors: BTreeMap<String, ActorRef>,
    roles: Vec<Definition>,
    managed: BTreeSet<String>,
    pending: Vec<Request>,
    history: VecDeque<Request>,
    // A login must not see policy activity in other logins. Incoming requests
    // change the feed version without invalidating unrelated review forms.
    policy_version: u64,
    version: u64,
}

type DecisionListener = Box<dyn Fn(Option<&Envelope>, Value) + Send + Sync>;
type Listener = Box<dyn Fn(&ActorRef) + Send + Sync>;

pub struct Manager {
    store: crate::app_state::Documents,
    actor: ActorRef,
    resource: Resource,
    delegate: String,
    targets: Vec<Target>,
    defaults: Vec<Definition>,
    workspaces: Mutex<BTreeMap<String, Workspace>>,
    /// Hears which actor has just asked its operator for a role.
    pub asks: std::sync::OnceLock<Listener>,
}

pub struct Membership {
    host: Arc<Host>,
    principal: String,
    id: String,
    grant: Option<String>,
}
impl Membership {
    /// A private mailbox for this exact enrollment. Enqueue only. The policy
    /// lock still orders decisions, so the listener must never call back.
    pub fn decisions(&self, enqueue: impl Fn(Envelope) + Send + Sync + 'static) -> Result<()> {
        let manager = self
            .host
            .authorization
            .access
            .get()
            .ok_or("Missing access service")?;
        let mut spaces = manager.workspaces.lock().unwrap();
        let space = spaces.get_mut(&self.principal).ok_or("Expired login")?;
        let agent = space
            .actors
            .get(&self.id)
            .ok_or("Unenrolled actor")?
            .clone();
        let actor = manager.actor.clone();
        let host = Arc::downgrade(&self.host);
        space.decisions.insert(
            self.id.clone(),
            Box::new(move |cause, payload| {
                if let Some(host) = host.upgrade() {
                    enqueue(host.envelope(
                        &actor,
                        &agent,
                        "auth.access.decision",
                        payload,
                        cause,
                        false,
                    ));
                }
            }),
        );
        Ok(())
    }
}
#[cfg(test)]
impl Membership {
    /// Of nothing, for a room without an account.
    pub fn for_test(host: &Arc<Host>) -> Self {
        Self {
            host: host.clone(),
            principal: String::new(),
            id: String::new(),
            grant: None,
        }
    }
}
impl Drop for Membership {
    fn drop(&mut self) {
        let service = &self.host.authorization;
        let Some(manager) = service.access.get() else {
            return;
        };
        let mut spaces = manager.workspaces.lock().unwrap();
        if let Some(space) = spaces.get_mut(&self.principal) {
            space.listeners.remove(&self.id);
            space.decisions.remove(&self.id);
            space.operators.remove(&self.id);
            space.identities.remove(&self.id);
            if space.actors.remove(&self.id).is_some() {
                // The provider may still be shutting down. Withdraw managed
                // assignments immediately, before its next routed operation.
                let mut policy = service.policy.lock().unwrap();
                space.managed.retain(|binding| {
                    if policy
                        .bindings
                        .get(binding)
                        .is_some_and(|b| b.subject == self.id)
                    {
                        policy.retire_binding(binding);
                        return policy.bindings.contains_key(binding);
                    }
                    true
                });
                space.policy_changed();
            }
        }
        if let Some(binding) = self.grant.take() {
            let _ = service
                .policy
                .lock()
                .unwrap()
                .revoke(&manager.actor.id, &binding);
        }
    }
}

fn now() -> u64 {
    super::token_time() * 1000
}
fn nonce() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}
fn text<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    p[key].as_str().ok_or_else(|| format!("Missing {key}"))
}
fn statement(value: &str) -> Result<String> {
    let unsafe_char = |c: char| {
        c.is_control()
            || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
    };
    if value.trim().is_empty() || value.chars().count() > 500 || value.chars().any(unsafe_char) {
        return Err("Provide a single line of 1–500 characters".into());
    }
    Ok(value.trim().into())
}

fn publish(
    policy: &mut Authorization,
    owner: &str,
    name: &str,
    permissions: Vec<Permission>,
) -> Result<String> {
    let role = policy.publish_role(owner, name, permissions, 0)?;
    policy.activate(owner, &role.id, 1, None)?;
    Ok(role.id)
}

impl Manager {
    pub fn install(
        host: &Host,
        store: crate::app_state::Documents,
        targets: Vec<Target>,
        defaults: &[(&str, &str, &str, &str)],
    ) -> Result<()> {
        let record = host.record(&host.address("_auth"))?;
        let actor = record.actor;
        let mut description = record.description.json().clone();
        let string = json!({"type":"string"});
        let shapes = [
            (
                "roles",
                schema::object(json!({"offset":{"type":"integer","minimum":0}}), &[]),
                "List the roles you can request",
            ),
            (
                "request",
                schema::object(
                    json!({"role":string,"purpose":string,"reason":string,
                        "delegable":{"type":"boolean","description":"Ask to share this access with other actors. Leave it out unless you will. It also works for a role you already hold."},
                        "sharing":{"type":"string","description":"Required with delegable: who gets this access and why."}}),
                    &["role", "purpose", "reason"],
                ),
                "Request a role for yourself",
            ),
            (
                "status",
                schema::object(json!({"id":string}), &["id"]),
                "Check one of your requests",
            ),
            (
                "subscribe",
                schema::object(json!({}), &[]),
                "Receive the current operator count and subsequent changes on this connection",
            ),
            (
                "count",
                schema::object(json!({}), &[]),
                "Operator request count",
            ),
            (
                "read",
                schema::object(
                    json!({"offset":{"type":"integer","minimum":0},"browserPolicy":{"type":"boolean"}}),
                    &[],
                ),
                "Read managed roles, assignments and requests",
            ),
            (
                "change",
                json!({"type":"object"}),
                "Apply an operator decision",
            ),
        ];
        for (name, shape, note) in shapes {
            description["messages"][format!("auth.access.{name}")] =
                schema::definition(&["incoming"], shape, note);
        }
        description["messages"]["auth.access.changed"] = schema::definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Operator count changed",
        );
        description["messages"]["auth.access.decision"] = schema::definition(
            &["outgoing"],
            schema::object(
                json!({"id":{"type":"string"},"role":{"type":"string"},"status":{"enum":["approved","denied","expired","revoked"]}}),
                &["id", "role", "status"],
            ),
            "A decision for the requesting conversation. Check current access before acting.",
        );
        host.update_description(&actor, description)?;
        let resource = host.authorization.resource(&actor);
        let mut policy = host.authorization.policy.lock().unwrap();
        let delegate = publish(
            &mut policy,
            &actor.id,
            "operator-access",
            OPERATOR
                .iter()
                .map(|action| Permission {
                    action: action.to_string(),
                    resource_type: resource.resource_type.clone(),
                })
                .collect(),
        )?;
        let mut initial = vec![];
        for &(name, note, path, action) in defaults {
            let target = targets
                .iter()
                .find(|t| t.actor.address == host.address(path))
                .ok_or("Unknown target")?;
            let id = publish(
                &mut policy,
                &actor.id,
                name,
                vec![target.permission(action)?],
            )?;
            initial.push(Definition {
                id,
                name: name.into(),
                note: note.into(),
                target: target.actor.id.clone(),
                actions: vec![action.into()],
                revision: 1,
            });
        }
        host.authorization
            .access
            .set(Self {
                store,
                actor,
                resource,
                delegate,
                targets,
                defaults: initial,
                workspaces: Mutex::default(),
                asks: Default::default(),
            })
            .map_err(|_| "Access service already installed".into())
    }

    pub fn expire(&self, host: &Host, principal: &str) {
        if let Some(space) = self.workspaces.lock().unwrap().remove(principal) {
            let mut policy = host.authorization.policy.lock().unwrap();
            for id in space.managed {
                if policy.bindings.contains_key(&id) {
                    let _ = policy.withdraw_binding("$host", &id);
                }
            }
        }
    }

    // Only the authenticated handshake can nominate an operator. Its actor ID
    // must belong to that proof-bound peer. Drop the grant on every exit path.
    pub fn connect(
        &self,
        host: &Arc<Host>,
        principal: &str,
        id: &str,
        expires: Instant,
        profile: &str,
    ) -> Result<Membership> {
        let mut all = self.workspaces.lock().unwrap();
        if expires <= Instant::now() || all.values().any(|s| s.operators.contains_key(id)) {
            return Err("Expired or duplicate operator".into());
        }
        if let std::collections::btree_map::Entry::Vacant(slot) = all.entry(principal.into()) {
            let mut workspace = Workspace {
                profile: profile.into(),
                saved: persistence::Policy::default(),
                revision: 0,
                identities: BTreeMap::new(),
                expires,
                operators: BTreeMap::new(),
                approvals: BTreeMap::new(),
                listeners: BTreeMap::new(),
                decisions: BTreeMap::new(),
                changes: Arc::default(),
                actors: BTreeMap::new(),
                roles: self.defaults.clone(),
                managed: BTreeSet::new(),
                pending: vec![],
                history: VecDeque::new(),
                policy_version: 1,
                version: 1,
            };
            workspace.restore_roles(self, host)?;
            slot.insert(workspace);
        }
        let space = all.get_mut(principal).unwrap();
        if space.profile != profile {
            return Err("Invalid principal".into());
        }
        // The user may have signed in to the same login again since.
        space.expires = space.expires.max(expires);
        let approval = space
            .saved
            .approval_root
            .as_ref()
            .map(|_| nonce())
            .transpose()?;
        let grant = host.authorization.policy.lock().unwrap().assign(
            &self.actor.id,
            id,
            &self.delegate,
            Scope::Resource {
                id: self.resource.id.clone(),
                descendants: false,
            },
        )?;
        space.operators.insert(id.into(), approval);
        Ok(Membership {
            host: host.clone(),
            principal: principal.into(),
            id: id.into(),
            grant: Some(grant.id),
        })
    }

    pub fn enroll(
        &self,
        host: &Arc<Host>,
        principal: &str,
        actor: &ActorRef,
        identity: Option<String>,
    ) -> Result<Membership> {
        let mut all = self.workspaces.lock().unwrap();
        if all.values().any(|s| s.actors.contains_key(&actor.id)) {
            return Err("Actor already enrolled".into());
        }
        let space = all
            .get_mut(principal)
            .filter(|s| s.expires > Instant::now())
            .ok_or("No active operator login")?;
        space.actors.insert(actor.id.clone(), actor.clone());
        if let Some(key) = identity
            && let Err(e) = space.restore_subject(self, host, &actor.id, key)
        {
            space.actors.remove(&actor.id);
            return Err(e);
        }
        space.policy_changed();
        Ok(Membership {
            host: host.clone(),
            principal: principal.into(),
            id: actor.id.clone(),
            grant: None,
        })
    }

    /// What this actor asks of its operator, and has no answer to yet.
    pub fn asked(&self, actor: &ActorRef) -> Vec<Value> {
        let spaces = self.workspaces.lock().unwrap();
        let pending = spaces.values().flat_map(|s| &s.pending);
        pending
            .filter(|r| r.subject == *actor)
            .map(|r| json!({"for":"access","role":r.role.name,"purpose":r.purpose}))
            .collect()
    }

    /// Whether both actors work for the same signed-in user right now.
    pub fn together(&self, one: &ActorRef, other: &ActorRef) -> bool {
        let spaces = self.workspaces.lock().unwrap();
        spaces.values().any(|s| {
            let here = |a: &ActorRef| s.actors.get(&a.id) == Some(a);
            s.expires > Instant::now() && here(one) && here(other)
        })
    }

    // Keep approval, membership and grant creation ordered with operator
    // changes. Unmanaged roots use the host's normal recipient checks.
    pub(super) fn delegate(
        &self,
        host: &Host,
        from: &ActorRef,
        request: aos_core::authorization::DelegateRequest,
    ) -> Result<Value> {
        let mut spaces = self.workspaces.lock().unwrap();
        let mut policy = host.authorization.policy.lock().unwrap();
        let space = spaces
            .values_mut()
            .find(|s| s.managed.contains(&request.binding));
        if let Some(s) = space.as_ref()
            && (s.expires <= Instant::now()
                || s.actors.get(&from.id) != Some(from)
                || s.actors.get(&request.to.id) != Some(&request.to))
        {
            return Err("PermissionDenied: expected actors enrolled in the same login".into());
        }
        let grant = policy.delegate(&from.id, request)?;
        if let Some(s) = space {
            s.managed.insert(grant.id.clone());
            s.policy_changed();
        }
        Ok(json!(grant))
    }

    pub fn handle(
        &self,
        host: &Arc<Host>,
        from: &ActorRef,
        op: &str,
        data: &Value,
    ) -> Result<Value> {
        self.handle_input(host, from, op, data, None)
    }

    pub(super) fn handle_input(
        &self,
        host: &Arc<Host>,
        from: &ActorRef,
        op: &str,
        data: &Value,
        cause: Option<&Envelope>,
    ) -> Result<Value> {
        let admin = matches!(op, "subscribe" | "count" | "read" | "change");
        let mut all = self.workspaces.lock().unwrap();
        let space = all
            .values_mut()
            .find(|s| {
                s.expires > Instant::now()
                    && if admin {
                        s.operators.contains_key(&from.id) && from.address.ends_with("/_auth")
                    } else {
                        s.actors.get(&from.id) == Some(from)
                    }
            })
            .ok_or("PermissionDenied: no active access membership")?;
        if !host.owner_present(from) || self.targets.iter().any(|t| !host.owner_present(&t.actor)) {
            return Err("Access participant has retired".into());
        }
        if admin && data["browserPolicy"] == true {
            let key = format!("browser-{}", space.profile);
            return match op {
                "read" => self.store.load(&key),
                "change" if data["data"].is_object() => self.store.save(
                    &key,
                    data["version"].as_u64().ok_or("Missing policy revision")?,
                    &data["data"],
                ),
                _ => Err("Unknown browser policy operation".into()),
            };
        }
        let members = space.actors.len();
        space.actors.retain(|_, a| host.owner_present(a));
        if members != space.actors.len() {
            space
                .decisions
                .retain(|id, _| space.actors.contains_key(id));
            space
                .identities
                .retain(|id, _| space.actors.contains_key(id));
            space.policy_changed();
        }
        let mut policy = host.authorization.policy.lock().unwrap();
        space.refresh(self, &policy);
        match op {
            "subscribe" | "count" => {
                if op == "subscribe" {
                    let pump = self.subscribe(host, from.clone(), space)?;
                    space.listeners.insert(from.id.clone(), pump);
                }
                Ok(json!({"count":space.pending.len(),"version":space.version}))
            }
            "read" => space.page(
                self,
                &policy,
                &from.id,
                data["offset"].as_u64().unwrap_or(0) as usize,
            ),
            "change" => space.edit(self, host, &mut policy, from, data),
            "roles" => {
                let offset = data["offset"].as_u64().unwrap_or(0) as usize;
                let roles = space
                    .roles
                    .iter()
                    .skip(offset)
                    .take(8)
                    .map(|role| {
                        let target = self.target(&role.target)?;
                        Ok(json!({
                            "name": role.name, "revision": role.revision,
                            "target": target.actor.address, "actions": role.actions,
                        }))
                    })
                    .collect::<Result<Vec<_>>>()?;
                Ok(
                    json!({"roles":roles,"more":offset.saturating_add(roles.len())<space.roles.len()}),
                )
            }
            "status" => {
                let r = space
                    .pending
                    .iter()
                    .chain(&space.history)
                    .find(|r| r.id == data["id"] && r.subject == *from)
                    .ok_or("Unknown request")?;
                let mut status = json!({"id":r.id,"status":r.status,"role":r.role.name});
                if r.status == "approved"
                    && let Some(id) = &r.binding
                {
                    status["grant"] = json!({"issuer":self.actor,"id":id});
                    // The operator can approve the role and refuse the sharing.
                    status["delegable"] =
                        json!(policy.bindings.get(id).is_some_and(|b| b.delegable));
                }
                Ok(status)
            }
            "request" => space.request(self, &policy, from, data, cause),
            _ => Err("Unknown access operation".into()),
        }
    }
    // One observer per authenticated operator connection. Coalesce bursts
    // while a previous delivery is in flight. The snapshot and registration
    // share the workspace lock, so a change cannot fall between them.
    fn subscribe(
        &self,
        host: &Arc<Host>,
        operator: ActorRef,
        space: &Workspace,
    ) -> Result<smol::Task<()>> {
        let link = host
            .consumer_link(&operator)?
            .ok_or("Remote operator required")?;
        let changes = space.changes.clone();
        let host = Arc::downgrade(host);
        let mut sent = space.version;
        Ok(smol::spawn(async move {
            loop {
                // Register before reading, including the first time through.
                let changed = changes.listen();
                let policy = {
                    let Some(host) = host.upgrade() else { return };
                    let policy = host.authorization.policy.listen();
                    let Some(manager) = host.authorization.access.get() else {
                        return;
                    };
                    if link.is_closed()
                        || host
                            .authorization
                            .require_message(&operator.id, &manager.actor, "auth.access.subscribe")
                            .is_err()
                    {
                        return;
                    }
                    let Ok(state) = manager.handle(&host, &operator, "count", &Value::Null) else {
                        return;
                    };
                    let version = state["version"].as_u64().unwrap();
                    if version > sent {
                        // A remote alias can be reused. No count, version or
                        // policy details cross it in an unsolicited message.
                        // The live browser delegate asks under its own grant.
                        let event = host.envelope(
                            &manager.actor,
                            &operator,
                            "auth.access.changed",
                            json!({}),
                            None,
                            false,
                        );
                        let delivered = host.request_prepared(event).await;
                        if matches!(&delivered,Err(error) if error == aos_core::ACTOR_GONE) {
                            return;
                        }
                        if !delivered
                            .is_ok_and(|r| r.from == operator && r.message.kind == "auth.result")
                        {
                            // Fail closed on a missed update. A new connection
                            // always obtains the current authoritative snapshot.
                            link.close();
                            return;
                        }
                        sent = version;
                    }
                    policy
                };
                smol::future::race(changed, policy).await;
            }
        }))
    }
    fn target(&self, id: &str) -> Result<&Target> {
        self.targets
            .iter()
            .find(|t| t.actor.id == id)
            .ok_or_else(|| "Unknown target".into())
    }
}

impl Workspace {
    fn changed(&mut self) {
        self.version += 1;
        self.changes.notify(usize::MAX);
    }
    fn policy_changed(&mut self) {
        self.changed();
        self.policy_version += 1;
    }

    fn held<'a>(
        &self,
        policy: &'a Authorization,
        subject: &str,
        role: &str,
    ) -> Option<&'a Binding> {
        self.managed
            .iter()
            .filter_map(|id| policy.bindings.get(id))
            .find(|b| {
                !b.retired && b.delegation.is_none() && b.subject == subject && b.role == role
            })
    }
    /// An actor can ask to share a role it already holds.
    fn requestable(
        &self,
        policy: &Authorization,
        subject: &str,
        role: &str,
        sharing: bool,
    ) -> bool {
        self.held(policy, subject, role)
            .is_none_or(|b| sharing && !b.delegable)
    }
    fn finish(&mut self, index: usize, status: &'static str, binding: Option<String>) {
        let mut item = self.pending.remove(index);
        item.status = status;
        item.approval = binding
            .as_ref()
            .and_then(|id| self.approvals.get(id))
            .cloned();
        item.binding = binding;
        item.decided = Some(now());
        if let Some(enqueue) = self.decisions.get(&item.subject.id) {
            enqueue(
                item.cause.as_deref(),
                json!({"id":item.id,"role":item.role.name,"status":status}),
            );
        }
        item.cause = None;
        self.history.push_front(item);
        self.history.truncate(64);
        self.changed();
    }
    fn refresh(&mut self, manager: &Manager, policy: &Authorization) {
        // Use only live policy definitions matching the reviewed contract.
        let before = (self.roles.len(), self.managed.len());
        self.roles.retain(|role| {
            policy.roles.get(&role.id).is_some_and(|active| {
                active.active_revision == Some(role.revision)
                    && manager.target(&role.target).is_ok_and(|t| {
                        let Some(perms) = active.revisions.get(&role.revision) else {
                            return false;
                        };
                        perms.len() == role.actions.len()
                            && perms.iter().zip(&role.actions).all(|(p, a)| {
                                p.action == *a && p.resource_type == t.resource.resource_type
                            })
                    })
            })
        });
        self.managed.retain(|id| {
            policy.bindings.get(id).is_some_and(|b| {
                (b.retired || self.actors.contains_key(&b.subject))
                    && self.roles.iter().any(|r| {
                        r.id == b.role
                            && manager
                                .target(&r.target)
                                .is_ok_and(|t| t.scope() == b.scope)
                    })
            })
        });
        self.approvals.retain(|id, _| self.managed.contains(id));
        if before != (self.roles.len(), self.managed.len()) {
            self.policy_changed();
        }
        for i in (0..self.pending.len()).rev() {
            let r = &self.pending[i];
            if self.actors.get(&r.subject.id) != Some(&r.subject)
                || !self
                    .roles
                    .iter()
                    .any(|a| a.id == r.role.id && a.revision == r.role.revision)
                || !policy
                    .check(&r.subject.id, "auth.access.request", &manager.resource.id)
                    .allowed()
                || !self.requestable(policy, &r.subject.id, &r.role.id, r.sharing.is_some())
            {
                self.finish(i, "expired", None);
            }
        }
        let mut revoked = false;
        for item in &mut self.history {
            if item.status == "approved"
                && item
                    .binding
                    .as_ref()
                    .is_some_and(|id| !self.managed.contains(id))
            {
                item.status = "revoked";
                revoked = true;
            }
        }
        if revoked {
            self.changed();
        }
    }

    fn request(
        &mut self,
        manager: &Manager,
        policy: &Authorization,
        from: &ActorRef,
        data: &Value,
        cause: Option<&Envelope>,
    ) -> Result<Value> {
        let role = self
            .roles
            .iter()
            .find(|r| r.name == data["role"])
            .ok_or("Unknown role")?;
        let sharing = match (data["delegable"] == true, data.get("sharing")) {
            (true, Some(_)) => Some(statement(text(data, "sharing")?)?),
            (false, None) => None,
            _ => {
                return Err(
                    "To share this access, set delegable and say in sharing who gets it and why"
                        .into(),
                );
            }
        };
        if !self.requestable(policy, &from.id, &role.id, sharing.is_some()) {
            return Err("Role already assigned".into());
        }
        let own = self.pending.iter().filter(|r| r.subject == *from);
        if let Some(item) = own.clone().find(|r| r.role.id == role.id) {
            // A request never changes while an operator reviews it.
            if item.sharing.is_none() && sharing.is_some() {
                return Err("This role is already pending without sharing. Ask to share it after the decision".into());
            }
            return Ok(json!({"id":item.id,"status":"pending","existing":true}));
        }
        if self.pending.len() >= 32 || own.count() >= 4 {
            return Err("Too many pending requests".into());
        }
        let target = manager.target(&role.target)?;
        let id = nonce()?;
        self.pending.push(Request {
            cause: cause.cloned().map(Box::new),
            id: id.clone(),
            subject: from.clone(),
            role: role.clone(),
            target: target.actor.address.clone(),
            permissions: target
                .actions
                .iter()
                .filter(|a| role.actions.iter().any(|k| k == a.action))
                .cloned()
                .collect(),
            purpose: statement(text(data, "purpose")?)?,
            reason: statement(text(data, "reason")?)?,
            sharing,
            requested: now(),
            status: "pending",
            decided: None,
            binding: None,
            approval: None,
        });
        self.changed();
        Ok(json!({"id":id,"status":"pending"}))
    }

    // Keep every reply within one control frame, even for long explanations.
    // The local _auth bridge rejects pages from different snapshots.
    fn page(
        &self,
        manager: &Manager,
        policy: &Authorization,
        operator: &str,
        offset: usize,
    ) -> Result<Value> {
        let mut state = json!({"actors":[],"targets":[],"roles":[],"pending":[],"history":[],"assignments":[], "issued":[],
            "approvalRoot":self.saved.approval_root, "approvalGrant":self.operators.get(operator),
            "policyVersion":self.policy_version,"version":self.version});
        let mut index = 0;
        let mut size = 0;
        let mut append = |key: &str, value: Value| {
            index += 1;
            if index <= offset {
                return true;
            }
            size += serde_json::to_vec(&value).unwrap().len() + 1;
            if size > 44000 {
                return false;
            }
            state[key].as_array_mut().unwrap().push(value);
            true
        };
        let complete = self.actors.values().all(|actor| {
            let mut row = json!(actor);
            if self.identities.contains_key(&actor.id) {
                row["restorable"] = json!(true);
            }
            append("actors", row)
        }) && manager.targets.iter().all(|t| append("targets", json!(t)))
            && self.roles.iter().all(|r| append("roles", json!(r)))
            && self.managed.iter().all(|id| {
                let b = &policy.bindings[id];
                append("assignments", {
                    let mut row = json!(b);
                    row["managed"] = json!(true);
                    if let Scope::Resource { id, .. } = &b.scope {
                        row["effectiveActions"] = json!(policy.effective_actions(b, id));
                    }
                    if let Some(record) = self.approvals.get(id) {
                        row["issued"] = json!(record.id);
                    }
                    row
                })
            })
            && self
                .issued()
                .into_values()
                .all(|record| append("issued", record))
            && self.pending.iter().all(|r| append("pending", json!(r)))
            && self.history.iter().all(|r| append("history", json!(r)));
        if !complete {
            state["next"] = json!(index - 1);
        }
        Ok(state)
    }
    fn assign(
        &mut self,
        manager: &Manager,
        policy: &mut Authorization,
        subject: &str,
        role: &str,
        delegable: bool,
        replaces: Option<&str>,
    ) -> Result<String> {
        let held = self.held(policy, subject, role).map(|b| b.id.as_str());
        if !self.actors.contains_key(subject) || held != replaces {
            return Err("Actor unavailable or role already assigned".into());
        }
        let role = self
            .roles
            .iter()
            .find(|r| r.id == role)
            .ok_or("Unknown role")?;
        let target = manager.target(&role.target)?;
        policy.require_active_revision(&role.id, role.revision)?;
        let grant = if delegable {
            policy.assign_delegable(
                &manager.actor.id,
                subject,
                &role.id,
                target.scope(),
                policy.is_admin(&manager.actor.id),
            )?
        } else {
            policy.assign(&manager.actor.id, subject, &role.id, target.scope())?
        };
        policy.mark_externally_managed(&grant.id)?;
        self.managed.insert(grant.id.clone());
        Ok(grant.id)
    }
    #[allow(clippy::too_many_arguments)]
    fn issue(
        &mut self,
        manager: &Manager,
        host: &Host,
        policy: &mut Authorization,
        subject: &str,
        role: &str,
        delegable: bool,
        approval: Option<Approval>,
    ) -> Result<String> {
        // Grants are immutable. Approved sharing issues a new one and then
        // withdraws the one it replaces, so access never lapses in between.
        let old = self
            .held(policy, subject, role)
            .filter(|b| approval.is_some() && delegable && !b.delegable)
            .map(|b| b.id.clone());
        let binding = self.assign(manager, policy, subject, role, delegable, old.as_deref())?;
        // The policy lock spans persistence. On conflict leave the request
        // pending and expose neither a binding nor an approval record.
        let before = self.saved.clone();
        let revision = self.revision;
        let done = self
            .save_assignment(manager, policy, &binding, approval.as_ref())
            .and_then(|()| match &old {
                Some(id) => self.revoke(manager, host, policy, id),
                None => Ok(()),
            });
        if let Err(e) = done {
            policy.withdraw_binding("$host", &binding)?;
            self.managed.remove(&binding);
            if self.revision != revision {
                self.save(manager, before)?;
            }
            return Err(e);
        }
        for item in &mut self.history {
            if old.is_some() && item.binding == old && item.status == "approved" {
                item.status = "replaced";
            }
        }
        if let Some(record) = approval {
            self.approvals.insert(binding.clone(), record);
        }
        Ok(binding)
    }
    fn create(
        &mut self,
        manager: &Manager,
        policy: &mut Authorization,
        data: &Value,
    ) -> Result<()> {
        let name = text(data, "name")?;
        if self.roles.len() >= 32
            || name.len() > 48
            || !name.starts_with(|c: char| c.is_ascii_alphanumeric())
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || name.eq_ignore_ascii_case("administrator")
            || self.roles.iter().any(|r| r.name.eq_ignore_ascii_case(name))
        {
            return Err("Choose a unique role name. Up to 32 server roles per login.".into());
        }
        let note = match data.get("note").and_then(Value::as_str) {
            None | Some("") => String::new(),
            Some(value) => statement(value)?,
        };
        let target = manager.target(text(data, "target")?)?;
        let actions: Vec<String> =
            serde_json::from_value(data["actions"].clone()).map_err(|_| "Invalid actions")?;
        if actions.is_empty()
            || actions.len() > 16
            || actions.iter().collect::<BTreeSet<_>>().len() != actions.len()
        {
            return Err("Choose 1–16 distinct actions".into());
        }
        let permissions = actions
            .iter()
            .map(|a| target.permission(a))
            .collect::<Result<_>>()?;
        let id = publish(
            policy,
            &manager.actor.id,
            &format!("managed-{}-{name}", nonce()?),
            permissions,
        )?;
        self.roles.push(Definition {
            id,
            name: name.into(),
            note,
            target: target.actor.id.clone(),
            actions,
            revision: 1,
        });
        Ok(())
    }
    fn revoke(
        &mut self,
        manager: &Manager,
        host: &Host,
        policy: &mut Authorization,
        binding: &str,
    ) -> Result<()> {
        if !self.managed.contains(binding) {
            return Err("Unknown assignment".into());
        }
        if !policy.is_admin(&manager.actor.id) {
            return Err("PermissionDenied: authorization administration required".into());
        }
        host.authorization.revoke_binding(
            policy,
            binding,
            crate::delivery::RevokeMode::Future,
            "Operator revoked access",
            |candidate| candidate.withdraw_binding(&manager.actor.id, binding),
        )?;
        self.managed.retain(|id| policy.bindings.contains_key(id));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn managed_grants_end_with_the_agent_and_ignore_unrelated_policy_churn() {
        let host = Host::new("/test");
        let desc = || schema::description("test", "Membership test", BTreeMap::new());
        let (_auth, _inbox) = host
            .register("/test/_auth", true, desc(), json!({}))
            .unwrap();
        let (_target, _messages) = host
            .register("/test/service", false, desc(), json!({}))
            .unwrap();
        let (agent, _mail) = host
            .register_with_authority("/test/agent", false, desc(), json!({}), false)
            .unwrap();
        let target = Target::new(
            &host,
            "service",
            vec![Action {
                action: "health",
                title: "Check health",
                effect: "Check this actor’s health.",
            }],
        )
        .unwrap();
        let resource = target.resource.id.clone();
        let dir = tempfile::tempdir().unwrap();
        Manager::install(
            &host,
            smol::block_on(crate::app_state::Documents::open(dir.path(), "auth")).unwrap(),
            vec![target],
            &[("monitor", "Health check", "service", "health")],
        )
        .unwrap();
        let manager = host.authorization.access.get().unwrap();
        let expires = Instant::now() + Duration::from_secs(60);
        let _operator = manager
            .connect(&host, "login", "operator", expires, "user")
            .unwrap();
        let membership = manager.enroll(&host, "login", &agent.actor, None).unwrap();
        let snapshot = {
            let all = manager.workspaces.lock().unwrap();
            let policy = host.authorization.policy.lock().unwrap();
            all["login"].page(manager, &policy, "operator", 0).unwrap()
        };
        let _other = manager
            .connect(&host, "other", "another-operator", expires, "second")
            .unwrap();
        {
            let mut spaces = manager.workspaces.lock().unwrap();
            let mut policy = host.authorization.policy.lock().unwrap();
            let space = spaces.get_mut("login").unwrap();
            let assign = json!({"op":"assign","policyVersion":snapshot["policyVersion"],
                "subject":agent.actor.id,"delegable":true,"role":snapshot["roles"][0]["id"]});
            space
                .edit(manager, &host, &mut policy, &manager.actor, &assign)
                .unwrap();
            assert!(
                space
                    .edit(manager, &host, &mut policy, &manager.actor, &assign)
                    .unwrap_err()
                    .contains("Policy changed")
            );
        }
        let allowed = || {
            host.authorization
                .check(&agent.actor.id, "health", &resource)
                .allowed()
        };
        assert!(allowed());
        let (worker, _mail) = host
            .register_with_authority("/test/worker", false, desc(), json!({}), false)
            .unwrap();
        let parent = manager.workspaces.lock().unwrap()["login"]
            .managed
            .first()
            .unwrap()
            .clone();
        let delegate = || {
            manager.delegate(
                &host,
                &agent.actor,
                serde_json::from_value(json!({
                    "binding":parent,"resource":resource,"to":worker.actor
                }))
                .unwrap(),
            )
        };
        assert!(delegate().unwrap_err().contains("same login"));
        let _worker = manager.enroll(&host, "login", &worker.actor, None).unwrap();
        let child = delegate().unwrap();
        assert_eq!(child["delegation"]["parent"], parent);
        drop(membership);
        assert!(
            host.authorization
                .check(&worker.actor.id, "health", &resource)
                .allowed()
        );
        {
            let mut spaces = manager.workspaces.lock().unwrap();
            let space = spaces.get_mut("login").unwrap();
            let mut policy = host.authorization.policy.lock().unwrap();
            space.refresh(manager, &policy);
            assert_eq!(space.managed.len(), 2);
            space
                .edit(
                    manager,
                    &host,
                    &mut policy,
                    &manager.actor,
                    &json!({"op":"revoke","binding":parent,"policyVersion":space.policy_version}),
                )
                .unwrap();
            assert!(space.managed.is_empty());
        }
        assert!(
            !host
                .authorization
                .check(&worker.actor.id, "health", &resource)
                .allowed()
        );
        assert!(host.owner_present(&agent.actor));
        assert!(!allowed());
        assert!(
            manager
                .handle(&host, &agent.actor, "roles", &json!({}))
                .is_err()
        );
    }
}
