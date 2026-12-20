//! Each child pins its parent's revision at issuance. Its own ceiling and
//! every ancestor's current pin continue to limit its authority.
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
    /// Retired issuers may still have live children. Missing or invalidated
    /// pins and broken ancestry always deny, including during discovery.
    pub(super) fn check_chain<'a>(
        &'a self,
        mut binding: &'a Binding,
        mut check: impl FnMut(&Binding, &[Permission]) -> bool,
    ) -> bool {
        for _ in 0..self.bindings.len() {
            let Some(permissions) = self.permissions(binding) else {
                return false;
            };
            if !check(binding, permissions) {
                return false;
            }
            let Some(d) = &binding.delegation else {
                return true;
            };
            let Some(parent) = self.bindings.get(&d.parent) else {
                return false;
            };
            binding = parent;
        }
        false
    }

    pub(super) fn permits(&self, binding: &Binding, ty: &str, action: &str) -> bool {
        self.check_chain(binding, |binding, permissions| {
            binding
                .delegation
                .as_ref()
                .is_none_or(|d| d.resource_type == ty && d.actions.contains(action))
                && permissions.iter().any(|p| {
                    (p.resource_type == ty || p.resource_type == "*")
                        && (p.action == action || p.action == "*")
                })
        })
    }

    pub(super) fn wildcard_role(permissions: &[Permission]) -> bool {
        permissions
            .iter()
            .any(|p| p.resource_type == "*" || p.action == "*")
    }

    fn eligible_actions(&self, b: &Binding, r: &Resource) -> BTreeSet<String> {
        if !b.delegable
            || b.retired
            || Self::wildcard_role(self.permissions(b).unwrap_or_default())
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
        self.issue_assignment(actor, subject, role, scope, administrator, true)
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
            let item = json!({"id":b.id,"role":b.role,"roleRevision":b.role_revision,"scope":b.scope,"resource":r,"actions":actions,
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
            role_revision: parent.role_revision,
            externally_managed: false,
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
    fn delegation_inherits_the_selected_pin_even_after_activation() {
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
        assert!(!p.check("a", "delete", &r.id).allowed());
        let found = p.delegable_grants("a", &r.id, &BTreeSet::new()).unwrap();
        assert_eq!(found["grants"][0]["roleRevision"], 1);
        assert_eq!(found["grants"][0]["actions"], json!(["read", "write"]));
        let later = p.delegate("a", request(&parent, &r, "new-worker")).unwrap();
        assert_eq!(later.role_revision, 1);
        for action in ["read", "write", "delete"] {
            assert_eq!(
                p.resolve("b", "files").check(action, &r.id).allowed(),
                action != "delete"
            );
            assert_eq!(p.check("b", action, &r.id).allowed(), action != "delete");
        }
    }

    #[test]
    fn managed_grants_require_the_store_to_change_the_reviewed_effects() {
        let (mut p, r, _, role) = setup();
        let grant = p
            .assign_delegable("admin", "a", &role, scope(&r), true)
            .unwrap();
        p.mark_externally_managed(&grant.id).unwrap();
        let child = p.delegate("a", request(&grant, &r, "b")).unwrap();
        p.publish_role("admin", "editor", vec![], 1).unwrap();
        p.activate("admin", &role, 2, Some(1)).unwrap();
        for id in [&grant.id, &child.id] {
            assert!(p.migrate_authorized("admin", id, 2, 1, true).is_err());
        }
        assert!(p.invalidate_authorized("admin", &role, 1, true).is_err());
        assert!(p.check("b", "read", &r.id).allowed());
        assert!(
            p.revoke("admin", &grant.id)
                .unwrap_err()
                .contains("Access Control")
        );
        p.revoke("admin", &child.id).unwrap();
        assert!(p.check("a", "read", &r.id).allowed());
        let next = p.delegate("a", request(&grant, &r, "b")).unwrap();
        p.withdraw_binding("admin", &grant.id).unwrap();
        assert!(!p.bindings.contains_key(&next.id));
        p.invalidate_authorized("admin", &role, 1, true).unwrap();
    }

    #[test]
    fn child_migration_and_retired_ancestor_limit_only_their_own_branch() {
        let (mut p, r, _, role) = setup();
        let root = p
            .assign_delegable("admin", "a", &role, scope(&r), true)
            .unwrap();
        let full = |parent, subject| DelegateRequest {
            actions: None,
            delegable: true,
            ..request(parent, &r, subject)
        };
        let child = p.delegate("a", full(&root, "b")).unwrap();
        let sibling = p.delegate("a", full(&root, "sibling")).unwrap();
        let leaf = p.delegate("b", full(&child, "c")).unwrap();
        let other = p.assign("admin", "c", &role, scope(&r)).unwrap();
        let accepted = p.resolve("c", "files");
        p.publish_role(
            "admin",
            "editor",
            vec![Permission {
                resource_type: r.resource_type.clone(),
                action: "read".into(),
            }],
            1,
        )
        .unwrap();
        let version = p.revision;
        assert!(
            p.migrate_authorized("admin", &child.id, 1, 1, true)
                .is_err()
        );
        assert_eq!(version, p.revision);
        p.migrate_authorized("admin", &child.id, 2, 1, true)
            .unwrap();
        for holder in ["a", "sibling"] {
            assert!(p.check(holder, "write", &r.id).allowed());
        }
        assert!(!p.check("b", "write", &r.id).allowed());
        assert!(p.check("c", "write", &r.id).allowed());
        assert_eq!(p.effective_actions(&leaf, &r.id), ["read"]);
        assert_eq!(p.effective_actions(&other, &r.id), ["read", "write"]);
        let actions = |snapshot: ResolvedAuthority| {
            snapshot
                .roles_at_acceptance(&r.id)
                .into_iter()
                .find(|row| row["id"] == leaf.id)
                .unwrap()["effectiveActions"]
                .clone()
        };
        assert_eq!(actions(accepted), json!(["read", "write"]));
        assert_eq!(actions(p.resolve("c", "files")), json!(["read"]));
        let impact = p.preview_invalidation(&role, 2, 0).unwrap();
        assert_eq!(impact["total"], 2);
        let rows = impact["affected"].as_array().unwrap();
        assert!(
            rows.iter()
                .any(|b| b["id"] == leaf.id && b["roleRevision"] == 1 && b["parent"] == child.id)
        );
        p.retire_binding(&root.id);
        assert!(p.check("sibling", "write", &r.id).allowed());
        let retired = p.migrate_authorized("admin", &root.id, 2, 1, true).unwrap();
        assert!(retired.retired);
        assert!(!p.check("a", "read", &r.id).allowed());
        assert_eq!(p.effective_actions(&sibling, &r.id), ["read"]);
        assert_eq!(p.preview_invalidation(&role, 2, 0).unwrap()["total"], 4);
    }

    #[test]
    fn narrowing_is_branch_local_and_invalidation_never_revives_a_grant() {
        let (mut p, r, _, role) = setup();
        let parent = p
            .assign_delegable("admin", "a", &role, scope(&r), true)
            .unwrap();
        let mut req = request(&parent, &r, "b");
        req.actions = None;
        req.delegable = true;
        let child = p.delegate("a", req).unwrap();
        let mut req = request(&child, &r, "c");
        req.actions = None;
        let leaf = p.delegate("b", req).unwrap();
        let accepted = p.resolve("c", "files");
        p.publish_role(
            "admin",
            "editor",
            vec![Permission {
                resource_type: r.resource_type.clone(),
                action: "read".into(),
            }],
            1,
        )
        .unwrap();
        p.activate("admin", &role, 2, Some(1)).unwrap();
        assert!(p.migrate_authorized("a", &parent.id, 2, 1, false).is_err());
        assert!(p.invalidate_authorized("a", &role, 1, false).is_err());
        assert!(
            p.migrate_authorized("admin", &parent.id, 2, 2, true)
                .is_err()
        );
        let updated = p
            .migrate_authorized("admin", &parent.id, 2, 1, true)
            .unwrap();
        assert_eq!((updated.id, updated.role_revision), (parent.id.clone(), 2));
        let event = p.events.back().unwrap();
        assert_eq!(
            (event.previous_role_revision, event.role_revision),
            (Some(1), Some(2))
        );
        assert!(accepted.check("write", &r.id).allowed());
        assert!(!p.resolve("c", "files").check("write", &r.id).allowed());
        assert!(p.check("c", "read", &r.id).allowed());
        assert_eq!(p.bindings[&leaf.id].role_revision, 1);
        let found = p.delegable_grants("b", &r.id, &BTreeSet::new()).unwrap();
        assert_eq!(found["grants"][0]["actions"], json!(["read"]));
        // An independent grant cannot justify widening this parent.
        p.activate("admin", &role, 1, Some(2)).unwrap();
        let independent = p.assign("admin", "a", &role, scope(&r)).unwrap();
        assert!(
            p.migrate_authorized("admin", &parent.id, 1, 2, true)
                .is_err()
        );
        assert!(p.check("a", "write", &r.id).allowed());
        assert!(!p.check("c", "write", &r.id).allowed());
        p.invalidate_authorized("admin", &role, 2, true).unwrap();
        assert_eq!(p.roles_for("a", &r.id)[0].id, independent.id);
        assert!(p.check("a", "read", &r.id).allowed());
        assert!(!p.check("c", "read", &r.id).allowed());
        assert!(p.resolve("c", "files").grants.is_empty());
        assert!(p.delegate("b", request(&child, &r, "other")).is_err());
        assert!(
            p.migrate_authorized("admin", &parent.id, 1, 2, true)
                .is_err()
        );
        assert!(p.activate("admin", &role, 2, Some(1)).is_err());
        p.invalidate_authorized("admin", &role, 1, true).unwrap();
        assert!(!p.check("a", "read", &r.id).allowed());
        assert!(p.roles[&role].active_revision.is_none());
        assert!(p.assign("admin", "other", &role, Scope::All).is_err());
    }
}
