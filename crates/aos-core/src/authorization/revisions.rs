//! Preview the actual affected branches before disabling a revision.
use super::*;
use serde_json::{Value, json};

impl Authorization {
    fn invalidation_target(&self, id: &str, revision: u64) -> Result<&Role> {
        if id == "$host::administrator" {
            return Err("cannot invalidate host bootstrap role".into());
        }
        self.roles
            .get(id)
            .filter(|role| role.permissions(revision).is_some())
            .ok_or_else(|| "unknown or invalidated role revision".into())
    }

    pub(super) fn validate_invalidation(&self, id: &str, revision: u64) -> Result<()> {
        self.invalidation_target(id, revision)?;
        if self
            .bindings
            .values()
            .any(|b| b.role == id && b.role_revision == revision && b.externally_managed)
        {
            return Err("withdraw or replace managed grants through Access Control".into());
        }
        Ok(())
    }

    /// The caller checks administrative authority and the policy version for
    /// subsequent pages. Include retired parents that still constrain children.
    pub(crate) fn preview_invalidation(
        &self,
        role: &str,
        revision: u64,
        offset: u64,
    ) -> Result<Value> {
        let target = self.invalidation_target(role, revision)?;
        let mut affected = Vec::new();
        let mut bytes = 0;
        let mut next = None;
        let mut total = 0u64;
        for binding in self.bindings.values().filter(|b| b.role == role) {
            let mut depends = false;
            if !self.check_chain(binding, |ancestor, _| {
                depends |= ancestor.role == role && ancestor.role_revision == revision;
                true
            }) || !depends
            {
                continue;
            }
            total += 1;
            if total <= offset || next.is_some() {
                continue;
            }
            let item = json!({
                "id":binding.id, "subject":binding.subject, "roleRevision":binding.role_revision,
                "parent":binding.delegation.as_ref().map(|d| &d.parent), "retired":binding.retired,
                "scope":binding.scope, "externallyManaged":binding.externally_managed,
            });
            bytes += serde_json::to_vec(&item).unwrap().len() + 1;
            if bytes > 44_000 {
                if affected.is_empty() {
                    return Err("assignment exceeds preview size limit".into());
                }
                next = Some(total - 1);
            } else {
                affected.push(item);
            }
        }
        if offset > total {
            return Err("invalid offset".into());
        }
        Ok(
            json!({"role":role, "revision":revision, "policyVersion":self.revision,
            "clearsDefault":target.active_revision==Some(revision),
            "affected":affected,"total":total,"nextOffset":next}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ActorRef, auth_api::dispatch};

    #[test]
    fn only_bootstrap_is_reserved_and_preview_pages_require_one_policy_version() {
        let mut policy = Authorization::default();
        policy.bootstrap("admin");
        let role = policy
            .publish_role_authorized("$host", "agent-streams", vec![], 0, true)
            .unwrap()
            .id;
        policy.activate("admin", &role, 1, None).unwrap();
        assert!(
            policy
                .invalidate_authorized("admin", "$host::administrator", 1, true)
                .is_err()
        );
        let call = |p: &mut Authorization, op: &str, args: Value, admin: bool| {
            dispatch(
                p,
                &ActorRef {
                    id: "admin".into(),
                    address: "/host/launcher".into(),
                },
                "admin",
                op,
                &args,
                Some(admin),
                "host",
            )
        };
        let grant = json!({"role":role,"subject":"a","scope":{"kind":"all"}});
        assert!(call(&mut policy, "roles.assign", grant.clone(), true).is_err());
        let mut direct = grant;
        direct["useActiveRevision"] = json!(true);
        let first = call(&mut policy, "roles.assign", direct.clone(), true).unwrap();
        assert_eq!(first["roleRevision"], 1);
        direct["expectedRevision"] = json!(1);
        assert!(call(&mut policy, "roles.assign", direct, true).is_err());
        for i in 1..512 {
            policy
                .assign("admin", &format!("worker-{i}"), &role, Scope::All)
                .unwrap();
        }
        let op = "roles.preview-invalidation";
        let input = json!({"role":role,"revision":1});
        assert!(call(&mut policy, op, input.clone(), false).is_err());
        let page = call(&mut policy, op, input.clone(), true).unwrap();
        assert!(page["clearsDefault"] == true);
        assert_eq!(page["total"], 512);
        assert!(serde_json::to_vec(&page).unwrap().len() < 48_000);
        let mut next = input.clone();
        next["offset"] = page["nextOffset"].clone();
        assert!(next["offset"].is_number());
        assert!(call(&mut policy, op, next.clone(), true).is_err());
        next["expectedPolicyVersion"] = page["policyVersion"].clone();
        let remaining = call(&mut policy, op, next.clone(), true).unwrap();
        assert_eq!(remaining["nextOffset"], Value::Null);
        let ids: BTreeSet<_> = [&page, &remaining]
            .into_iter()
            .flat_map(|x| x["affected"].as_array().unwrap())
            .map(|b| b["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), 512);
        policy
            .revoke("admin", first["id"].as_str().unwrap())
            .unwrap();
        policy
            .assign("admin", "replacement", &role, Scope::All)
            .unwrap();
        assert!(call(&mut policy, op, next.clone(), true).is_err());
        let mut commit = input.clone();
        assert!(call(&mut policy, "roles.invalidate", commit.clone(), true).is_err());
        commit["expectedPolicyVersion"] = page["policyVersion"].clone();
        assert!(call(&mut policy, "roles.invalidate", commit.clone(), true).is_err());
        let fresh = call(&mut policy, op, input, true).unwrap();
        assert_eq!(fresh["total"], page["total"]);
        commit["expectedPolicyVersion"] = fresh["policyVersion"].clone();
        call(&mut policy, "roles.invalidate", commit, true).unwrap();
        assert_eq!(policy.roles[&role].active_revision, None);
    }
}
