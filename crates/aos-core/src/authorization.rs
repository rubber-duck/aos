//! Portable scoped RBAC. The host supplies authenticated subjects; JSON claims
//! are never identities. Contract versions and live policy revisions are separate.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

mod delegation;
mod revisions;
pub use delegation::{DelegateRequest, Delegation};

type Result<T> = std::result::Result<T, String>;
const MAX_RECORDS: usize = 4096;
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Permission {
    pub resource_type: String,
    pub action: String,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceType {
    pub id: String,
    pub owner: String,
    pub name: String,
    pub version: String,
    pub actions: BTreeSet<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Resource {
    pub id: String,
    pub owner: String,
    pub key: String,
    pub resource_type: String,
    pub type_version: String,
    pub parent: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Scope {
    All,
    Resource {
        id: String,
        #[serde(default)]
        descendants: bool,
    },
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Role {
    pub id: String,
    pub owner: String,
    pub name: String,
    /// Default for new assignments only.
    pub active_revision: Option<u64>,
    pub revisions: BTreeMap<u64, Vec<Permission>>,
    #[serde(default)]
    pub invalidated_revisions: BTreeSet<u64>,
}
impl Role {
    fn permissions(&self, revision: u64) -> Option<&[Permission]> {
        if self.invalidated_revisions.contains(&revision) {
            return None;
        }
        self.revisions.get(&revision).map(Vec::as_slice)
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub id: String,
    pub subject: String,
    pub role: String,
    /// Required, even in a serialized authority snapshot. Never infer a missing pin.
    pub role_revision: u64,
    /// The host would reissue this assignment from a separate policy store.
    /// Runtime-only revision changes cannot update that store.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub externally_managed: bool,
    pub scope: Scope,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub delegable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<Delegation>,
    /// Retained for outstanding descendants only, never for a new direct use.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retired: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub status: &'static str,
    pub reason: &'static str,
    pub policy_version: u64,
}
/// Authority for one recipient, minted from host policy. Deserialization is
/// trusted only inside a verified router JWT, never from actor-supplied JSON.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAuthority {
    pub administrator: bool,
    pub subject: String,
    pub policy_version: u64,
    pub grants: BTreeMap<String, BTreeMap<String, BTreeSet<String>>>,
    pub bindings: Vec<Binding>,
}
impl ResolvedAuthority {
    /// An accepted delivery keeps the actions it had at acceptance.
    pub fn roles_at_acceptance(&self, resource: &str) -> Vec<serde_json::Value> {
        let Some(actions) = self.grants.get(resource) else {
            return Vec::new();
        };
        self.bindings
            .iter()
            .filter_map(|b| {
                let effective: Vec<_> = actions
                    .iter()
                    .filter(|(_, ids)| ids.contains(&b.id))
                    .map(|(action, _)| action)
                    .collect();
                if effective.is_empty() {
                    return None;
                }
                let mut view = serde_json::json!(b);
                view["effectiveActions"] = serde_json::json!(effective);
                Some(view)
            })
            .collect()
    }

    pub fn check(&self, action: &str, resource: &str) -> Decision {
        let allowed = self
            .grants
            .get(resource)
            .is_some_and(|actions| actions.contains_key(action));
        Decision {
            status: if allowed { "allowed" } else { "denied" },
            reason: if allowed {
                "accepted delivery permits the action"
            } else {
                "action is outside the accepted delivery context"
            },
            policy_version: self.policy_version,
        }
    }
    pub fn depends_on(&self, binding: &str) -> bool {
        self.grants
            .values()
            .any(|actions| actions.values().any(|ids| ids.contains(binding)))
    }
}
impl Decision {
    pub fn allowed(&self) -> bool {
        self.status == "allowed"
    }
    pub fn require(self) -> Result<()> {
        if self.allowed() {
            Ok(())
        } else {
            Err(format!("PermissionDenied: {}", self.reason))
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyEvent {
    pub revision: u64,
    pub actor: String,
    pub operation: String,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_role_revision: Option<u64>,
    /// Preserve the exact delegated limits in the bounded audit after revocation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issued: Option<Box<Binding>>,
}
#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Authorization {
    pub types: BTreeMap<(String, String), ResourceType>,
    pub resources: BTreeMap<String, Resource>,
    pub roles: BTreeMap<String, Role>,
    pub bindings: BTreeMap<String, Binding>,
    pub revision: u64,
    sequence: u64,
    pub events: VecDeque<PolicyEvent>,
}
fn token(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        Err("invalid authorization name".into())
    } else {
        Ok(())
    }
}
impl Authorization {
    pub fn resolve(&self, subject: &str, owner: &str) -> ResolvedAuthority {
        let mut result = ResolvedAuthority {
            administrator: self.is_admin(subject),
            subject: subject.into(),
            policy_version: self.revision,
            grants: BTreeMap::new(),
            bindings: Vec::new(),
        };
        for resource in self.resources.values().filter(|r| r.owner == owner) {
            let ty = &self.types[&(
                resource.resource_type.clone(),
                resource.type_version.clone(),
            )];
            for binding in self.bindings.values().filter(|b| {
                !b.retired && b.subject == subject && self.in_scope(&b.scope, &resource.id)
            }) {
                for action in &ty.actions {
                    if self.permits(binding, &ty.id, action) {
                        let dependencies = result
                            .grants
                            .entry(resource.id.clone())
                            .or_default()
                            .entry(action.clone())
                            .or_default();
                        let mut current = Some(binding);
                        while let Some(grant) = current {
                            if !dependencies.insert(grant.id.clone()) {
                                break;
                            }
                            current = grant
                                .delegation
                                .as_ref()
                                .and_then(|d| self.bindings.get(&d.parent));
                        }
                    }
                }
            }
        }
        result.bindings = self
            .bindings
            .values()
            .filter(|b| !b.retired && b.subject == subject && result.depends_on(&b.id))
            .cloned()
            .collect();
        result
    }
    fn changed(&mut self, actor: &str, operation: &str, target: &str) {
        self.record_change(actor, operation, target, None, None);
    }
    fn record_change(
        &mut self,
        actor: &str,
        operation: &str,
        target: &str,
        role_revision: Option<u64>,
        previous_role_revision: Option<u64>,
    ) {
        self.revision += 1;
        if self.events.len() == 256 {
            self.events.pop_front();
        }
        self.events.push_back(PolicyEvent {
            revision: self.revision,
            actor: actor.into(),
            operation: operation.into(),
            target: target.into(),
            role_revision,
            previous_role_revision,
            issued: self
                .bindings
                .get(target)
                .filter(|b| operation == "role.delegate" && b.delegation.is_some())
                .cloned()
                .map(Box::new),
        });
    }
    /// Native launcher authority, represented as a revocable ordinary binding.
    pub fn bootstrap(&mut self, subject: &str) {
        let id = "$host::administrator".to_owned();
        self.roles.entry(id.clone()).or_insert(Role {
            id: id.clone(),
            owner: "$host".into(),
            name: "administrator".into(),
            active_revision: Some(1),
            invalidated_revisions: BTreeSet::new(),
            revisions: BTreeMap::from([(
                1,
                vec![Permission {
                    resource_type: "*".into(),
                    action: "*".into(),
                }],
            )]),
        });
        self.sequence += 1;
        let binding = Binding {
            id: format!("binding:{}", self.sequence),
            subject: subject.into(),
            role: id,
            role_revision: 1,
            externally_managed: false,
            scope: Scope::All,
            delegable: false,
            delegation: None,
            retired: false,
        };
        self.changed("$host", "bootstrap", &binding.id);
        self.bindings.insert(binding.id.clone(), binding);
    }
    pub fn is_admin(&self, subject: &str) -> bool {
        self.bindings
            .values()
            .filter(|b| {
                !b.retired
                    && b.delegation.is_none()
                    && b.subject == subject
                    && b.scope == Scope::All
            })
            .any(|binding| {
                self.permissions(binding)
                    .unwrap_or_default()
                    .iter()
                    .any(|p| p.resource_type == "*" && p.action == "*")
            })
    }
    fn admin(&self, subject: &str) -> Result<()> {
        if self.is_admin(subject) {
            Ok(())
        } else {
            Err("PermissionDenied: authorization administration required".into())
        }
    }
    pub fn declare_type(
        &mut self,
        owner: &str,
        name: &str,
        version: &str,
        actions: BTreeSet<String>,
    ) -> Result<ResourceType> {
        token(name)?;
        token(version)?;
        if actions.is_empty() || actions.len() > 256 {
            return Err("resource type needs 1..256 actions".into());
        }
        for action in &actions {
            token(action)?;
        }
        let value = ResourceType {
            id: format!("{owner}::type::{name}"),
            owner: owner.into(),
            name: name.into(),
            version: version.into(),
            actions,
        };
        let key = (value.id.clone(), version.into());
        if let Some(existing) = self.types.get(&key) {
            return if existing == &value {
                Ok(existing.clone())
            } else {
                Err("published resource type version is immutable".into())
            };
        }
        if self.types.len() >= MAX_RECORDS {
            return Err("resource type capacity reached".into());
        }
        self.changed(owner, "type.publish", &value.id);
        self.types.insert(key, value.clone());
        Ok(value)
    }
    pub fn register_resource(
        &mut self,
        owner: &str,
        key: &str,
        resource_type: &str,
        version: &str,
        parent: Option<String>,
    ) -> Result<Resource> {
        self.register_resource_authorized(
            owner,
            key,
            resource_type,
            version,
            parent,
            self.is_admin(owner),
        )
    }
    /// Trusted host entry after live or acceptance-time authority verification.
    #[allow(clippy::too_many_arguments)]
    pub fn register_resource_authorized(
        &mut self,
        owner: &str,
        key: &str,
        resource_type: &str,
        version: &str,
        parent: Option<String>,
        administrator: bool,
    ) -> Result<Resource> {
        if key.is_empty() || key.len() > 512 || key.chars().any(char::is_control) {
            return Err("invalid resource key".into());
        }
        let declaration = self
            .types
            .get(&(resource_type.into(), version.into()))
            .ok_or("unknown resource type version")?;
        if declaration.owner != owner && !administrator {
            return Err("PermissionDenied: resource type belongs to another authority".into());
        }
        if let Some(parent) = &parent {
            let parent = self
                .resources
                .get(parent)
                .ok_or("unknown parent resource")?;
            if parent.owner != owner && !administrator {
                return Err("PermissionDenied: parent scope belongs to another authority".into());
            }
        }
        let value = Resource {
            id: format!("{owner}::resource::{key}"),
            owner: owner.into(),
            key: key.into(),
            resource_type: resource_type.into(),
            type_version: version.into(),
            parent,
        };
        if let Some(existing) = self.resources.get(&value.id) {
            return if existing == &value {
                Ok(existing.clone())
            } else {
                Err("resource key already registered with a different contract".into())
            };
        }
        if self.resources.len() >= MAX_RECORDS {
            return Err("resource capacity reached".into());
        }
        self.changed(owner, "resource.register", &value.id);
        self.resources.insert(value.id.clone(), value.clone());
        Ok(value)
    }
    pub fn publish_role(
        &mut self,
        actor: &str,
        name: &str,
        permissions: Vec<Permission>,
        expected_revision: u64,
    ) -> Result<Role> {
        self.admin(actor)?;
        self.publish_role_authorized(actor, name, permissions, expected_revision, true)
    }
    /// Trusted host entry after live or acceptance-time authority verification.
    pub fn publish_role_authorized(
        &mut self,
        actor: &str,
        name: &str,
        permissions: Vec<Permission>,
        expected_revision: u64,
        administrator: bool,
    ) -> Result<Role> {
        if !administrator {
            return Err("PermissionDenied: authorization administration required".into());
        }
        token(name)?;
        if permissions.len() > 256 {
            return Err("role permission limit exceeded".into());
        }
        for p in &permissions {
            if p.resource_type == "*" || p.action == "*" {
                return Err("published roles require explicit permissions".into());
            }
            if !self
                .types
                .values()
                .any(|t| t.id == p.resource_type && t.actions.contains(&p.action))
            {
                return Err("role refers to an undeclared action".into());
            }
        }
        let id = format!("{actor}::role::{name}");
        let latest = self
            .roles
            .get(&id)
            .and_then(|r| r.revisions.last_key_value().map(|(v, _)| *v))
            .unwrap_or(0);
        if latest != expected_revision {
            return Err("role revision conflict".into());
        }
        if latest >= 128 || (latest == 0 && self.roles.len() >= MAX_RECORDS) {
            return Err("role capacity reached".into());
        }
        let role = self.roles.entry(id.clone()).or_insert(Role {
            id: id.clone(),
            owner: actor.into(),
            name: name.into(),
            active_revision: None,
            revisions: BTreeMap::new(),
            invalidated_revisions: BTreeSet::new(),
        });
        role.revisions.insert(latest + 1, permissions);
        let result = role.clone();
        self.record_change(actor, "role.publish", &id, Some(latest + 1), None);
        Ok(result)
    }
    pub fn update_resource(
        &mut self,
        owner: &str,
        id: &str,
        version: &str,
        expected: &str,
    ) -> Result<Resource> {
        self.update_resource_authorized(owner, id, version, expected, self.is_admin(owner))
    }
    /// Trusted host entry after live or acceptance-time authority verification.
    pub fn update_resource_authorized(
        &mut self,
        owner: &str,
        id: &str,
        version: &str,
        expected: &str,
        administrator: bool,
    ) -> Result<Resource> {
        let resource = self.resources.get(id).ok_or("unknown resource")?;
        if resource.owner != owner && !administrator {
            return Err("PermissionDenied: resource belongs to another authority".into());
        }
        if resource.type_version != expected {
            return Err("resource version conflict".into());
        }
        if !self
            .types
            .contains_key(&(resource.resource_type.clone(), version.into()))
        {
            return Err("unknown resource type version".into());
        }
        let resource = self.resources.get_mut(id).unwrap();
        resource.type_version = version.into();
        let result = resource.clone();
        self.changed(owner, "resource.update", id);
        Ok(result)
    }
    pub fn activate(
        &mut self,
        actor: &str,
        id: &str,
        revision: u64,
        expected_active: Option<u64>,
    ) -> Result<Role> {
        self.admin(actor)?;
        self.activate_authorized(actor, id, revision, expected_active, true)
    }
    /// Trusted host entry after live or acceptance-time authority verification.
    pub fn activate_authorized(
        &mut self,
        actor: &str,
        id: &str,
        revision: u64,
        expected_active: Option<u64>,
        administrator: bool,
    ) -> Result<Role> {
        if !administrator {
            return Err("PermissionDenied: authorization administration required".into());
        }
        let role = self.roles.get_mut(id).ok_or("unknown role")?;
        if role.active_revision != expected_active {
            return Err("active role revision conflict".into());
        }
        if role.permissions(revision).is_none() {
            return Err("unknown or invalidated role revision".into());
        }
        role.active_revision = Some(revision);
        let result = role.clone();
        self.record_change(actor, "role.activate", id, Some(revision), expected_active);
        Ok(result)
    }
    /// Change one binding in place only when the new revision is contained
    /// in this binding's authority. Never consult other grants to the subject.
    pub(crate) fn migrate_authorized(
        &mut self,
        actor: &str,
        id: &str,
        revision: u64,
        expected: u64,
        administrator: bool,
    ) -> Result<Binding> {
        if !administrator {
            return Err("PermissionDenied: authorization administration required".into());
        }
        let binding = self.bindings.get(id).ok_or("unknown assignment")?;
        if binding.role_revision != expected {
            return Err("assignment revision conflict".into());
        }
        // Retired ancestors can narrow their descendants without regaining access.
        if !self.check_chain(binding, |_, _| true) {
            return Err("inactive assignment or ancestor".into());
        }
        if !self.check_chain(binding, |b, _| !b.externally_managed) {
            return Err("withdraw or replace the managed grant through its policy store".into());
        }
        if expected == revision {
            return Err("assignment already pins this revision".into());
        }
        let target = self
            .roles
            .get(&binding.role)
            .and_then(|r| r.permissions(revision))
            .ok_or("unknown or invalidated role revision")?;
        // Scope, parent and the delegated action ceiling stay fixed. Compare
        // every permission even if its provider has no live resources yet.
        for p in target {
            if binding.delegation.as_ref().is_some_and(|d| {
                d.resource_type != p.resource_type || !d.actions.contains(&p.action)
            }) {
                continue;
            }
            if !self.permits(binding, &p.resource_type, &p.action) {
                return Err("role expansion requires a new assignment".into());
            }
        }
        let binding = self.bindings.get_mut(id).unwrap();
        binding.role_revision = revision;
        let result = binding.clone();
        self.record_change(actor, "role.migrate", id, Some(revision), Some(expected));
        Ok(result)
    }

    pub(crate) fn invalidate_authorized(
        &mut self,
        actor: &str,
        id: &str,
        revision: u64,
        administrator: bool,
    ) -> Result<()> {
        if !administrator {
            return Err("PermissionDenied: authorization administration required".into());
        }
        self.validate_invalidation(id, revision)?;
        let role = self.roles.get_mut(id).ok_or("unknown role")?;
        role.invalidated_revisions.insert(revision);
        if role.active_revision == Some(revision) {
            role.active_revision = None;
        }
        self.record_change(actor, "role.invalidate", id, Some(revision), None);
        Ok(())
    }

    /// Check the selected default in the same exclusive policy access as issuance.
    pub fn require_active_revision(&self, role: &str, expected: u64) -> Result<()> {
        let current = self
            .roles
            .get(role)
            .and_then(|r| r.active_revision)
            .ok_or("role has no active revision")?;
        if current != expected {
            return Err("active role revision conflict".into());
        }
        Ok(())
    }

    pub fn assign(
        &mut self,
        actor: &str,
        subject: &str,
        role: &str,
        scope: Scope,
    ) -> Result<Binding> {
        self.admin(actor)?;
        self.assign_authorized(actor, subject, role, scope, true)
    }
    /// Trusted host entry after live or acceptance-time authority verification.
    pub fn assign_authorized(
        &mut self,
        actor: &str,
        subject: &str,
        role: &str,
        scope: Scope,
        administrator: bool,
    ) -> Result<Binding> {
        self.issue_assignment(actor, subject, role, scope, administrator, false)
    }

    fn issue_assignment(
        &mut self,
        actor: &str,
        subject: &str,
        role: &str,
        scope: Scope,
        administrator: bool,
        delegable: bool,
    ) -> Result<Binding> {
        if !administrator {
            return Err("PermissionDenied: authorization administration required".into());
        }
        if subject.is_empty() || subject.len() > 512 {
            return Err("invalid subject identity".into());
        }
        let definition = self.roles.get(role).ok_or("role has no active revision")?;
        let role_revision = definition
            .active_revision
            .ok_or("role has no active revision")?;
        let permissions = definition
            .permissions(role_revision)
            .ok_or("invalid role revision")?;
        if delegable && Self::wildcard_role(permissions) {
            return Err("PermissionDenied: administrator authority cannot be delegated".into());
        }
        if let Scope::Resource { id, .. } = &scope
            && !self.resources.contains_key(id)
        {
            return Err("unknown assignment scope".into());
        }
        if self.bindings.len() >= MAX_RECORDS {
            return Err("assignment capacity reached".into());
        }
        self.sequence += 1;
        let result = Binding {
            id: format!("binding:{}", self.sequence),
            subject: subject.into(),
            role: role.into(),
            role_revision,
            scope,
            externally_managed: false,
            delegable,
            delegation: None,
            retired: false,
        };
        self.record_change(actor, "role.assign", &result.id, Some(role_revision), None);
        self.bindings.insert(result.id.clone(), result.clone());
        Ok(result)
    }
    /// Host-only, during issuance while the policy is still held exclusively.
    pub fn mark_externally_managed(&mut self, id: &str) -> Result<&Binding> {
        let binding = self.bindings.get_mut(id).ok_or("unknown assignment")?;
        binding.externally_managed = true;
        Ok(binding)
    }

    pub fn revoke(&mut self, actor: &str, id: &str) -> Result<()> {
        self.admin(actor)?;
        self.revoke_authorized(actor, id, true)
    }
    /// Trusted host entry after live or acceptance-time authority verification.
    pub fn revoke_authorized(&mut self, actor: &str, id: &str, administrator: bool) -> Result<()> {
        if !administrator {
            return Err("PermissionDenied: authorization administration required".into());
        }
        if self.bindings.get(id).is_some_and(|b| b.externally_managed) {
            return Err("withdraw the managed grant through Access Control".into());
        }
        self.withdraw_binding(actor, id)
    }

    /// Trusted host cleanup or a withdrawal coordinated with the policy store.
    /// Never expose this path as an actor-supplied revoke option.
    pub fn withdraw_binding(&mut self, actor: &str, id: &str) -> Result<()> {
        self.remove_branch(id)?;
        self.changed(actor, "role.revoke", id);
        Ok(())
    }
    fn permissions(&self, binding: &Binding) -> Option<&[Permission]> {
        self.roles
            .get(&binding.role)?
            .permissions(binding.role_revision)
    }
    pub fn in_scope(&self, scope: &Scope, resource: &str) -> bool {
        match scope {
            Scope::All => self.resources.contains_key(resource),
            Scope::Resource { id, descendants } => {
                let mut current = Some(resource);
                for _ in 0..=self.resources.len() {
                    let Some(key) = current else {
                        break;
                    };
                    if key == id {
                        return true;
                    }
                    if !descendants {
                        break;
                    }
                    current = self.resources.get(key).and_then(|r| r.parent.as_deref());
                }
                false
            }
        }
    }
    /// Evaluate only this branch, without borrowing actions from overlapping grants.
    pub fn effective_actions<'a>(&'a self, binding: &Binding, resource: &str) -> Vec<&'a str> {
        if binding.retired || !self.in_scope(&binding.scope, resource) {
            return Vec::new();
        }
        let Some(r) = self.resources.get(resource) else {
            return Vec::new();
        };
        let Some(ty) = self
            .types
            .get(&(r.resource_type.clone(), r.type_version.clone()))
        else {
            return Vec::new();
        };
        ty.actions
            .iter()
            .filter(|action| self.permits(binding, &ty.id, action))
            .map(String::as_str)
            .collect()
    }

    pub fn roles_for(&self, subject: &str, resource: &str) -> Vec<Binding> {
        self.bindings
            .values()
            .filter(|b| !b.retired && b.subject == subject && self.in_scope(&b.scope, resource))
            .filter(|b| self.check_chain(b, |_, _| true))
            .cloned()
            .collect()
    }
    pub fn check(&self, subject: &str, action: &str, resource: &str) -> Decision {
        let result = || {
            let resource = self.resources.get(resource)?;
            let ty = self.types.get(&(
                resource.resource_type.clone(),
                resource.type_version.clone(),
            ))?;
            if !ty.actions.contains(action) {
                return None;
            }
            for binding in self.bindings.values().filter(|b| {
                !b.retired && b.subject == subject && self.in_scope(&b.scope, &resource.id)
            }) {
                if self.permits(binding, &ty.id, action) {
                    return Some(());
                }
            }
            None
        };
        if result().is_some() {
            Decision {
                status: "allowed",
                reason: "pinned scoped role permits the action",
                policy_version: self.revision,
            }
        } else {
            Decision {
                status: "denied",
                reason: "no applicable permission for this action and resource",
                policy_version: self.revision,
            }
        }
    }
    pub fn remove_subject(&mut self, subject: &str) {
        self.retire_bindings(subject, None);
        self.changed("$host", "subject.remove", subject);
    }
    /// A host-controlled continuation moves only still-live assignments. It
    /// never restores a snapshot of grants or recreates a bootstrap binding.
    pub fn continue_subject(&mut self, previous: &str, next: &str) {
        self.retire_bindings(previous, Some(next));
        self.changed("$host", "subject.continue", next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn activation_changes_the_default_without_retargeting_existing_bindings() {
        let mut auth = Authorization::default();
        auth.bootstrap("admin");
        let ty = auth
            .declare_type(
                "service",
                "board",
                "1.0.0",
                BTreeSet::from(["read".into(), "write".into()]),
            )
            .unwrap();
        let board = auth
            .register_resource("service", "one", &ty.id, &ty.version, None)
            .unwrap();
        let other = auth
            .register_resource("service", "two", &ty.id, &ty.version, None)
            .unwrap();
        assert!(!auth.check("alice", "read", &board.id).allowed());
        let role = auth
            .publish_role(
                "admin",
                "reader",
                vec![Permission {
                    resource_type: ty.id.clone(),
                    action: "read".into(),
                }],
                0,
            )
            .unwrap();
        assert!(auth.assign("admin", "alice", &role.id, Scope::All).is_err());
        auth.activate("admin", &role.id, 1, None).unwrap();
        let binding = auth
            .assign(
                "admin",
                "alice",
                &role.id,
                Scope::Resource {
                    id: board.id.clone(),
                    descendants: false,
                },
            )
            .unwrap();
        assert!(auth.check("alice", "read", &board.id).allowed());
        assert!(!auth.check("alice", "read", &other.id).allowed());
        auth.publish_role(
            "admin",
            "reader",
            vec![Permission {
                resource_type: ty.id.clone(),
                action: "write".into(),
            }],
            1,
        )
        .unwrap();
        assert!(auth.check("alice", "read", &board.id).allowed());
        auth.activate("admin", &role.id, 2, Some(1)).unwrap();
        assert_eq!(binding.role_revision, 1);
        assert!(auth.check("alice", "read", &board.id).allowed());
        assert!(!auth.check("alice", "write", &board.id).allowed());
        let next = auth.assign("admin", "bob", &role.id, Scope::All).unwrap();
        assert_eq!(next.role_revision, 2);
        assert!(auth.check("bob", "write", &board.id).allowed());
        assert!(!auth.check("bob", "read", &board.id).allowed());
        auth.continue_subject("bob", "resumed");
        assert_eq!(auth.roles_for("resumed", &board.id)[0].role_revision, 2);
        let mut encoded = serde_json::to_value(&binding).unwrap();
        assert_eq!(
            encoded.as_object_mut().unwrap().remove("roleRevision"),
            Some(1.into())
        );
        assert!(serde_json::from_value::<Binding>(encoded).is_err());
        assert!(
            auth.publish_role(
                "admin",
                "wildcard",
                vec![Permission {
                    resource_type: "*".into(),
                    action: "*".into(),
                }],
                0
            )
            .is_err()
        );
        assert!(auth.activate("admin", &role.id, 1, Some(1)).is_err());
        auth.revoke("admin", &binding.id).unwrap();
        assert!(!auth.check("alice", "read", &board.id).allowed());
        assert!(!auth.check("alice", "write", &board.id).allowed());
        assert!(auth.publish_role("alice", "admin", vec![], 0).is_err());
        assert!(
            auth.declare_type(
                "service",
                "board",
                "1.0.0",
                BTreeSet::from(["write".into()])
            )
            .is_err()
        );
        assert!(
            auth.register_resource("alice", "forged", &ty.id, &ty.version, None)
                .is_err()
        );
    }
    #[test]
    fn resource_ancestry_versions_and_continuations_preserve_scope() {
        let mut auth = Authorization::default();
        auth.bootstrap("admin");
        let ty = auth
            .declare_type("provider", "folder", "1", BTreeSet::from(["read".into()]))
            .unwrap();
        let root = auth
            .register_resource("provider", "root", &ty.id, "1", None)
            .unwrap();
        let child = auth
            .register_resource("provider", "child", &ty.id, "1", Some(root.id.clone()))
            .unwrap();
        let role = auth
            .publish_role(
                "admin",
                "read",
                vec![Permission {
                    resource_type: ty.id.clone(),
                    action: "read".into(),
                }],
                0,
            )
            .unwrap();
        auth.activate("admin", &role.id, 1, None).unwrap();
        let binding = auth
            .assign(
                "admin",
                "reader",
                &role.id,
                Scope::Resource {
                    id: root.id.clone(),
                    descendants: false,
                },
            )
            .unwrap();
        assert!(!auth.check("reader", "read", &child.id).allowed());
        auth.revoke("admin", &binding.id).unwrap();
        let binding = auth
            .assign(
                "admin",
                "reader",
                &role.id,
                Scope::Resource {
                    id: root.id.clone(),
                    descendants: true,
                },
            )
            .unwrap();
        assert!(auth.check("reader", "read", &child.id).allowed());
        let other = auth
            .declare_type("imposter", "folder", "1", BTreeSet::from(["read".into()]))
            .unwrap();
        assert_ne!(ty.id, other.id);
        assert!(
            auth.register_resource("imposter", "child", &other.id, "1", Some(root.id.clone()))
                .is_err()
        );
        auth.declare_type("provider", "folder", "2", BTreeSet::from(["write".into()]))
            .unwrap();
        assert!(auth.check("reader", "read", &child.id).allowed());
        assert!(auth.update_resource("reader", &child.id, "2", "1").is_err());
        auth.update_resource("provider", &child.id, "2", "1")
            .unwrap();
        assert!(!auth.check("reader", "read", &child.id).allowed());
        assert!(
            auth.update_resource("provider", &child.id, "1", "1")
                .is_err()
        );
        auth.continue_subject("reader", "resumed");
        assert!(!auth.check("reader", "read", &root.id).allowed());
        assert!(auth.check("resumed", "read", &root.id).allowed());
        auth.revoke("admin", &binding.id).unwrap();
        auth.continue_subject("resumed", "again");
        assert!(!auth.check("again", "read", &root.id).allowed());
        assert!(!auth.is_admin("again"));
    }
}
