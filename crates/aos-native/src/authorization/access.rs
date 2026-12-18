//! Optional operator service on _auth. The launcher binds authenticated peer
//! instances and local subjects to a principal. Wire data cannot enroll either.
mod persistence;
use super::*;
use aos_core::authorization::Permission;
use serde::Serialize;
use std::{collections::VecDeque, time::Instant};

pub const REQUESTS: [&str; 3] = [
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
}
impl Target {
    pub fn new(host: &Host, path: &str, actions: Vec<Action>) -> Result<Self> {
        let actor = host.record(&host.address(path))?.actor;
        let resource = host.authorization.resource(&actor);
        Ok(Self {
            actor,
            resource,
            actions,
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
    id: String,
    subject: ActorRef,
    role: Definition,
    target: String,
    permissions: Vec<Action>,
    purpose: String,
    reason: String,
    requested: u64,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    decided: Option<u64>,
    #[serde(skip)]
    binding: Option<String>,
}

struct Workspace {
    profile: String,
    saved: persistence::Policy,
    revision: u64,
    identities: BTreeMap<String, String>,
    expires: Instant,
    operators: BTreeSet<String>,
    listeners: BTreeMap<String, smol::Task<()>>,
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

pub struct Manager {
    store: crate::app_state::Documents,
    actor: ActorRef,
    resource: Resource,
    delegate: String,
    targets: Vec<Target>,
    defaults: Vec<Definition>,
    workspaces: Mutex<BTreeMap<String, Workspace>>,
}

pub struct Membership {
    host: Arc<Host>,
    principal: String,
    id: String,
    grant: Option<String>,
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
                        let _ = policy.revoke_authorized("$host", binding, true);
                        return false;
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
        let mut description = record.description;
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
                    json!({"role":string,"purpose":string,"reason":string}),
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
            })
            .map_err(|_| "Access service already installed".into())
    }

    pub fn expire(&self, principal: &str) {
        self.workspaces.lock().unwrap().remove(principal);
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
        if expires <= Instant::now() || all.values().any(|s| s.operators.contains(id)) {
            return Err("Expired or duplicate operator".into());
        }
        if let std::collections::btree_map::Entry::Vacant(slot) = all.entry(principal.into()) {
            let mut workspace = Workspace {
                profile: profile.into(),
                saved: persistence::Policy::default(),
                revision: 0,
                identities: BTreeMap::new(),
                expires,
                operators: BTreeSet::new(),
                listeners: BTreeMap::new(),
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
        let grant = host.authorization.policy.lock().unwrap().assign(
            &self.actor.id,
            id,
            &self.delegate,
            Scope::Resource {
                id: self.resource.id.clone(),
                descendants: false,
            },
        )?;
        space.operators.insert(id.into());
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

    pub fn handle(
        &self,
        host: &Arc<Host>,
        from: &ActorRef,
        op: &str,
        data: &Value,
    ) -> Result<Value> {
        let admin = matches!(op, "subscribe" | "count" | "read" | "change");
        let mut all = self.workspaces.lock().unwrap();
        let space = all
            .values_mut()
            .find(|s| {
                s.expires > Instant::now()
                    && if admin {
                        s.operators.contains(&from.id) && from.address.ends_with("/_auth")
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
            "read" => space.page(self, &policy, data["offset"].as_u64().unwrap_or(0) as usize),
            "change" => space.edit(self, host, &mut policy, data),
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
                Ok(json!({"id":r.id,"status":r.status,"role":r.role.name}))
            }
            "request" => space.request(self, &policy, from, data),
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

    fn assigned(&self, policy: &Authorization, subject: &str, role: &str) -> bool {
        self.managed
            .iter()
            .filter_map(|id| policy.bindings.get(id))
            .any(|b| b.subject == subject && b.role == role)
    }
    fn finish(&mut self, index: usize, status: &'static str, binding: Option<String>) {
        let mut item = self.pending.remove(index);
        item.status = status;
        item.binding = binding;
        item.decided = Some(now());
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
                self.actors.contains_key(&b.subject)
                    && self.roles.iter().any(|r| {
                        r.id == b.role
                            && manager
                                .target(&r.target)
                                .is_ok_and(|t| t.scope() == b.scope)
                    })
            })
        });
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
                || self.assigned(policy, &r.subject.id, &r.role.id)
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
    ) -> Result<Value> {
        let role = self
            .roles
            .iter()
            .find(|r| r.name == data["role"])
            .ok_or("Unknown role")?;
        if self.assigned(policy, &from.id, &role.id) {
            return Err("Role already assigned".into());
        }
        let own = self.pending.iter().filter(|r| r.subject == *from);
        if let Some(item) = own.clone().find(|r| r.role.id == role.id) {
            return Ok(json!({"id":item.id,"status":"pending","existing":true}));
        }
        if self.pending.len() >= 32 || own.count() >= 4 {
            return Err("Too many pending requests".into());
        }
        let target = manager.target(&role.target)?;
        let id = nonce()?;
        self.pending.push(Request {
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
            requested: now(),
            status: "pending",
            decided: None,
            binding: None,
        });
        self.changed();
        Ok(json!({"id":id,"status":"pending"}))
    }

    // Keep every reply within one control frame, even for long explanations.
    // The local _auth bridge rejects pages from different snapshots.
    fn page(&self, manager: &Manager, policy: &Authorization, offset: usize) -> Result<Value> {
        let mut state = json!({"actors":[],"targets":[],"roles":[],"pending":[],"history":[],"assignments":[],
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
                append(
                    "assignments",
                    json!({"subject":b.subject,"role":b.role,"id":id,"managed":true}),
                )
            })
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
    ) -> Result<String> {
        if !self.actors.contains_key(subject) || self.assigned(policy, subject, role) {
            return Err("Actor unavailable or role already assigned".into());
        }
        let role = self
            .roles
            .iter()
            .find(|r| r.id == role)
            .ok_or("Unknown role")?;
        let target = manager.target(&role.target)?;
        let grant = policy.assign(&manager.actor.id, subject, &role.id, target.scope())?;
        self.managed.insert(grant.id.clone());
        Ok(grant.id)
    }
    fn change(
        &mut self,
        manager: &Manager,
        host: &Host,
        policy: &mut Authorization,
        data: &Value,
    ) -> Result<Value> {
        if data["policyVersion"].as_u64() != Some(self.policy_version) {
            return Err("Policy changed. Review the current details and try again.".into());
        }
        match text(data, "op")? {
            "create" => {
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
                    return Err(
                        "Choose a unique role name. Up to 32 server roles per login.".into(),
                    );
                }
                let note = match data.get("note").and_then(Value::as_str) {
                    None | Some("") => String::new(),
                    Some(value) => statement(value)?,
                };
                let target = manager.target(text(data, "target")?)?;
                let actions: Vec<String> = serde_json::from_value(data["actions"].clone())
                    .map_err(|_| "Invalid actions")?;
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
            }
            "assign" => {
                self.assign(manager, policy, text(data, "subject")?, text(data, "role")?)?;
            }
            "revoke" => {
                let binding = text(data, "binding")?;
                if !self.managed.contains(binding) {
                    return Err("Unknown assignment".into());
                }
                let admin = policy.is_admin(&manager.actor.id);
                host.authorization.revoke_binding(
                    policy,
                    &manager.actor.id,
                    binding,
                    crate::delivery::RevokeMode::Future,
                    "Operator revoked access",
                    admin,
                )?;
                self.managed.remove(binding);
            }
            "approve" | "deny" => {
                let i = self
                    .pending
                    .iter()
                    .position(|r| r.id == data["id"])
                    .ok_or("Request already decided or expired")?;
                if data["op"] == "approve" {
                    let item = &self.pending[i];
                    let (subject, role) = (item.subject.id.clone(), item.role.id.clone());
                    let binding = self.assign(manager, policy, &subject, &role)?;
                    self.finish(i, "approved", Some(binding));
                } else {
                    self.finish(i, "denied", None);
                }
            }
            _ => return Err("Unknown access command".into()),
        }
        self.policy_changed();
        Ok(json!({"changed":true}))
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
            all["login"].page(manager, &policy, 0).unwrap()
        };
        let _other = manager
            .connect(&host, "other", "another-operator", expires, "second")
            .unwrap();
        {
            let mut spaces = manager.workspaces.lock().unwrap();
            let mut policy = host.authorization.policy.lock().unwrap();
            let space = spaces.get_mut("login").unwrap();
            let assign = json!({"op":"assign","policyVersion":snapshot["policyVersion"],
                "subject":agent.actor.id,"role":snapshot["roles"][0]["id"]});
            space.change(manager, &host, &mut policy, &assign).unwrap();
            assert!(
                space
                    .change(manager, &host, &mut policy, &assign)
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
        drop(membership);
        assert!(host.owner_present(&agent.actor));
        assert!(!allowed());
        assert!(
            manager
                .handle(&host, &agent.actor, "roles", &json!({}))
                .is_err()
        );
    }
}
