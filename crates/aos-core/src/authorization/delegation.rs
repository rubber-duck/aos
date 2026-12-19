//! One explicit parent per child. A child shares its parent's live role but
//! carries its own immutable ceiling. An ancestor ID is a revocation dependency.
use super::*;
use crate::ActorRef;
use serde_json::{Value, json};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delegation {
    pub parent: String,
    pub issued_by: String,
    pub recipient: ActorRef,
    pub resource_type: String,
    pub actions: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DelegateRequest {
    pub binding: String,
    pub resource: String,
    pub to: ActorRef,
    pub actions: Option<BTreeSet<String>>,
    pub scope: Option<Scope>,
    #[serde(default)]
    pub delegable: bool,
}

impl Authorization {
    pub(super) fn permits(&self, binding: &Binding, ty: &str, action: &str) -> bool {
        binding
            .delegation
            .as_ref()
            .is_none_or(|d| d.resource_type == ty && d.actions.contains(action))
            && self.active_permissions(&binding.role).iter().any(|p| {
                (p.resource_type == ty || p.resource_type == "*")
                    && (p.action == action || p.action == "*")
            })
    }

    fn wildcard_role(&self, role: &str) -> bool {
        self.active_permissions(role)
            .iter()
            .any(|p| p.resource_type == "*" || p.action == "*")
    }

    fn eligible_actions(&self, b: &Binding, r: &Resource) -> BTreeSet<String> {
        if !b.delegable
            || b.retired
            || self.wildcard_role(&b.role)
            || r.owner == "$host"
            || !self.in_scope(&b.scope, &r.id)
        {
            return BTreeSet::new();
        }
        let ty = &self.types[&(r.resource_type.clone(), r.type_version.clone())];
        ty.actions
            .iter()
            .filter(|action| {
                !action.starts_with("auth.")
                    && !action.starts_with("process.")
                    && !matches!(action.as_str(), "packages.spawn" | "packages.install")
                    && self.permits(b, &ty.id, action)
            })
            .cloned()
            .collect()
    }

    /// Administrators opt individual assignments in. Never infer delegation
    /// from a role name, existing access or bootstrap authority.
    pub fn assign_delegable(
        &mut self,
        actor: &str,
        subject: &str,
        role: &str,
        scope: Scope,
        administrator: bool,
    ) -> Result<Binding> {
        if self.wildcard_role(role) {
            return Err("PermissionDenied: administrator authority cannot be delegated".into());
        }
        let mut b = self.assign_authorized(actor, subject, role, scope, administrator)?;
        b.delegable = true;
        self.bindings.insert(b.id.clone(), b.clone());
        Ok(b)
    }

    pub fn delegable_grants(
        &self,
        subject: &str,
        resource: &str,
        filter: &BTreeSet<String>,
    ) -> Result<Value> {
        let r = self.resources.get(resource).ok_or("unknown resource")?;
        let mut grants = Vec::new();
        let mut size = 0;
        for b in self
            .bindings
            .values()
            .filter(|b| b.subject == subject && b.delegable)
        {
            let actions = self.eligible_actions(b, r);
            if actions.is_empty() || !filter.is_subset(&actions) {
                continue;
            }
            let item = json!({"id":b.id,"role":b.role,"scope":b.scope,"resource":r,"actions":actions,
                "constraints":{"parent":b.delegation.as_ref().map(|d|&d.parent)}});
            size += serde_json::to_vec(&item).unwrap().len() + 1;
            if size > 44000 {
                return Err("Grant lookup exceeds control frame. Narrow the action filter.".into());
            }
            grants.push(item);
        }
        Ok(json!({"grants":grants}))
    }

    /// The host verifies the recipient registration. Only identifiers and
    /// requested limits come from the sender. Re-read all authority here.
    pub fn delegation_limits(
        &self,
        actor: &str,
        request: &DelegateRequest,
    ) -> Result<(Scope, BTreeSet<String>)> {
        let parent = self
            .bindings
            .get(&request.binding)
            .filter(|b| b.subject == actor && b.delegable && !b.retired)
            .ok_or("PermissionDenied: no such delegable grant")?;
        let resource = self
            .resources
            .get(&request.resource)
            .ok_or("unknown resource")?;
        let available = self.eligible_actions(parent, resource);
        let actions = request.actions.clone().unwrap_or_else(|| available.clone());
        if actions.is_empty() || !actions.is_subset(&available) {
            return Err("PermissionDenied: actions exceed selected grant".into());
        }
        let scope = request
            .scope
            .clone()
            .unwrap_or_else(|| parent.scope.clone());
        if scope != parent.scope {
            let Scope::Resource { id, descendants } = &scope else {
                return Err("PermissionDenied: wider scope".into());
            };
            if !self.in_scope(&parent.scope, id)
                || !self.in_scope(&scope, &resource.id)
                || (*descendants
                    && matches!(
                        parent.scope,
                        Scope::Resource {
                            descendants: false,
                            ..
                        }
                    ))
            {
                return Err("PermissionDenied: invalid delegation scope".into());
            }
        }
        Ok((scope, actions))
    }

    pub fn delegate(&mut self, actor: &str, request: DelegateRequest) -> Result<Binding> {
        let (scope, actions) = self.delegation_limits(actor, &request)?;
        let parent = &self.bindings[&request.binding];
        let resource = &self.resources[&request.resource];
        if self.bindings.len() >= MAX_RECORDS {
            return Err("assignment capacity reached".into());
        }
        self.sequence += 1;
        let binding = Binding {
            id: format!("binding:{}", self.sequence),
            subject: request.to.id.clone(),
            role: parent.role.clone(),
            scope,
            delegable: request.delegable,
            retired: false,
            delegation: Some(Delegation {
                parent: parent.id.clone(),
                issued_by: actor.into(),
                recipient: request.to,
                resource_type: resource.resource_type.clone(),
                actions,
            }),
        };
        self.bindings.insert(binding.id.clone(), binding.clone());
        self.changed(actor, "role.delegate", &binding.id);
        Ok(binding)
    }

    pub fn issued_by(&self, binding: &str, actor: &str) -> bool {
        self.bindings
            .get(binding)
            .and_then(|b| b.delegation.as_ref())
            .is_some_and(|d| d.issued_by == actor)
    }

    fn prune_retired(&mut self) {
        if !self.bindings.values().any(|b| b.retired) {
            return;
        }
        let mut required = BTreeSet::new();
        for b in self.bindings.values().filter(|b| !b.retired) {
            let mut cursor = b;
            while let Some(d) = &cursor.delegation {
                if !required.insert(d.parent.clone()) {
                    break;
                }
                let Some(next) = self.bindings.get(&d.parent) else {
                    break;
                };
                cursor = next;
            }
        }
        self.bindings
            .retain(|id, b| !b.retired || required.contains(id));
    }

    /// End a direct assignment without revoking grants it already issued.
    pub fn retire_binding(&mut self, id: &str) {
        if let Some(b) = self.bindings.get_mut(id)
            && !b.retired
        {
            b.retired = true;
            self.prune_retired();
            self.changed("$host", "binding.retire", id);
        }
    }

    pub(super) fn retire_bindings(&mut self, subject: &str, next: Option<&str>) {
        for b in self
            .bindings
            .values_mut()
            .filter(|b| !b.retired && b.subject == subject)
        {
            if let Some(next) = next
                && b.delegation.is_none()
            {
                b.subject = next.into();
            } else {
                b.retired = true;
            }
        }
        self.prune_retired();
    }

    pub(super) fn remove_branch(&mut self, id: &str) -> Result<()> {
        if !self.bindings.contains_key(id) {
            return Err("unknown assignment".into());
        }
        let mut children: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for b in self.bindings.values() {
            if let Some(d) = &b.delegation {
                children
                    .entry(d.parent.clone())
                    .or_default()
                    .push(b.id.clone());
            }
        }
        let mut pending = vec![id.to_string()];
        while let Some(id) = pending.pop() {
            self.bindings.remove(&id);
            if let Some(branch) = children.remove(&id) {
                pending.extend(branch);
            }
        }
        self.prune_retired();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (Authorization, Resource, Resource, String) {
        let mut p = Authorization::default();
        p.bootstrap("admin");
        let ty = p
            .declare_type(
                "files",
                "project",
                "1",
                BTreeSet::from(["read".into(), "write".into(), "delete".into()]),
            )
            .unwrap();
        let register = |p: &mut Authorization, key: &str| {
            p.register_resource("files", key, &ty.id, "1", None)
                .unwrap()
        };
        let project = register(&mut p, "a");
        let other = register(&mut p, "b");
        let role = p
            .publish_role(
                "admin",
                "editor",
                ["read", "write"]
                    .into_iter()
                    .map(|action| Permission {
                        resource_type: ty.id.clone(),
                        action: action.into(),
                    })
                    .collect(),
                0,
            )
            .unwrap();
        p.activate("admin", &role.id, 1, None).unwrap();
        (p, project, other, role.id)
    }
    fn scope(r: &Resource) -> Scope {
        Scope::Resource {
            id: r.id.clone(),
            descendants: false,
        }
    }
    fn request(parent: &Binding, resource: &Resource, id: &str) -> DelegateRequest {
        DelegateRequest {
            binding: parent.id.clone(),
            resource: resource.id.clone(),
            to: ActorRef {
                id: id.into(),
                address: "/host/worker".into(),
            },
            scope: None,
            actions: Some(BTreeSet::from(["read".into()])),
            delegable: false,
        }
    }
    #[test]
    fn discovery_single_parent_and_revalidation() {
        let (mut p, r, other, role) = setup();
        p.assign("admin", "a", &role, scope(&r)).unwrap();
        p.assign_delegable("admin", "b", &role, scope(&r), true)
            .unwrap();
        let named = p
            .assign_delegable("admin", "a", &role, scope(&r), true)
            .unwrap();
        let broad = p
            .assign_delegable("admin", "a", &role, Scope::All, true)
            .unwrap();
        let find = |policy: &Authorization, resource: &Resource, actions: &[&str]| {
            policy
                .delegable_grants(
                    "a",
                    &resource.id,
                    &actions.iter().map(|s| s.to_string()).collect(),
                )
                .unwrap()["grants"]
                .as_array()
                .unwrap()
                .len()
        };
        assert_eq!(find(&p, &r, &[]), 2);
        assert_eq!(find(&p, &r, &["read", "write"]), 2);
        assert_eq!(find(&p, &other, &["read"]), 1);
        assert_eq!(find(&p, &r, &["read", "delete"]), 0);
        let mut forged = request(&named, &r, "worker");
        forged.scope = Some(Scope::All);
        assert!(p.delegate("a", forged).is_err());
        assert!(p.delegate("a", request(&named, &other, "worker")).is_err());
        assert!(p.delegate("b", request(&named, &r, "worker")).is_err());
        let child = p.delegate("a", request(&named, &r, "worker")).unwrap();
        assert!(p.issued_by(&child.id, "a"));
        assert!(!p.issued_by(&child.id, "b"));
        assert!(p.delegate("worker", request(&child, &r, "next")).is_err());
        assert!(p.check("worker", "read", &r.id).allowed());
        assert!(!p.check("worker", "write", &r.id).allowed());
        let token = p.resolve("worker", "files");
        assert_eq!(token.bindings.len(), 1);
        assert!(token.depends_on(&child.id) && token.depends_on(&named.id));
        assert!(!token.depends_on(&broad.id));
        assert!(!token.check("write", &r.id).allowed());
        p.revoke("admin", &named.id).unwrap();
        let event = p.events.iter().find(|e| e.target == child.id).unwrap();
        let issued = event.issued.as_ref().unwrap();
        assert_eq!(issued.subject, "worker");
        assert_eq!(issued.delegation.as_ref().unwrap().parent, named.id);
        assert!(p.delegate("a", request(&named, &r, "worker")).is_err());
        assert!(!p.check("worker", "read", &r.id).allowed());
        assert!(p.check("a", "read", &r.id).allowed());
        let mut narrower = request(&broad, &r, "worker");
        narrower.scope = Some(scope(&r));
        p.delegate("a", narrower).unwrap();
        assert!(!p.check("worker", "read", &other.id).allowed());
    }
    #[test]
    fn retirement_preserves_descendants_but_never_transfers_them() {
        let (mut p, r, _, role) = setup();
        let parent = p
            .assign_delegable("admin", "a", &role, scope(&r), true)
            .unwrap();
        let mut req = request(&parent, &r, "b");
        req.delegable = true;
        let child = p.delegate("a", req).unwrap();
        let mut widened = request(&child, &r, "c");
        widened.actions = Some(BTreeSet::from(["write".into()]));
        assert!(p.delegate("b", widened).is_err());
        let leaf = p.delegate("b", request(&child, &r, "c")).unwrap();
        p.remove_subject("a");
        p.continue_subject("b", "b2");
        assert!(!p.check("a", "read", &r.id).allowed());
        assert!(!p.check("b2", "read", &r.id).allowed());
        assert!(p.check("c", "read", &r.id).allowed());
        let token = p.resolve("c", "files");
        for b in [&parent, &child, &leaf] {
            assert!(token.depends_on(&b.id));
        }
        assert_eq!(token.bindings.len(), 1);
        p.revoke("admin", &parent.id).unwrap();
        assert!(!p.check("c", "read", &r.id).allowed());
        assert_eq!(p.bindings.len(), 1);
    }
    #[test]
    fn disjoint_parents_never_combine_and_independent_grants_survive() {
        let (mut p, r, _, role) = setup();
        let other = p
            .publish_role(
                "admin",
                "deleter",
                vec![Permission {
                    resource_type: r.resource_type.clone(),
                    action: "delete".into(),
                }],
                0,
            )
            .unwrap();
        p.activate("admin", &other.id, 1, None).unwrap();
        let parent = p
            .assign_delegable("admin", "a", &role, scope(&r), true)
            .unwrap();
        let independent = p
            .assign_delegable("admin", "a", &other.id, scope(&r), true)
            .unwrap();
        let both = BTreeSet::from(["read".into(), "delete".into()]);
        let found = p.delegable_grants("a", &r.id, &both).unwrap();
        assert_eq!(found["grants"], json!([]));
        let mut combined = request(&parent, &r, "worker");
        combined.actions = Some(both);
        assert!(p.delegate("a", combined).is_err());
        let first = p.delegate("a", request(&parent, &r, "worker")).unwrap();
        p.delegate("a", request(&parent, &r, "sibling")).unwrap();
        let mut separate = request(&independent, &r, "worker");
        separate.actions = None;
        p.delegate("a", separate).unwrap();
        p.revoke("admin", &first.id).unwrap();
        assert!(p.check("sibling", "read", &r.id).allowed());
        assert!(!p.check("worker", "read", &r.id).allowed());
        p.revoke("admin", &parent.id).unwrap();
        assert!(!p.check("sibling", "read", &r.id).allowed());
        assert!(p.check("worker", "delete", &r.id).allowed());
        assert!(!p.resolve("worker", "files").depends_on(&parent.id));
    }

    #[test]
    fn role_revisions_never_expand_a_delegation() {
        let (mut p, r, _, role) = setup();
        let parent = p
            .assign_delegable("admin", "a", &role, scope(&r), true)
            .unwrap();
        let mut req = request(&parent, &r, "b");
        req.actions = None;
        p.delegate("a", req).unwrap();
        p.publish_role(
            "admin",
            "editor",
            vec![Permission {
                resource_type: r.resource_type.clone(),
                action: "delete".into(),
            }],
            1,
        )
        .unwrap();
        p.activate("admin", &role, 2, Some(1)).unwrap();
        assert!(p.check("a", "delete", &r.id).allowed());
        assert!(p.delegate("a", request(&parent, &r, "new-worker")).is_err());
        for action in ["read", "write", "delete"] {
            assert!(!p.resolve("b", "files").check(action, &r.id).allowed());
            assert!(!p.check("b", action, &r.id).allowed());
        }
    }
}
