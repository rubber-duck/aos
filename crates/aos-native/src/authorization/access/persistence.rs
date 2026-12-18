//! Restart policy for the operator service. Serialized definitions carry no
//! runtime actor, role, binding or resource IDs. Only the launcher supplies
//! persistent subject identities. Login/turn capabilities are never saved.

use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub(super) struct Rule {
    name: String,
    note: String,
    address: String,
    actions: Vec<String>,
    effects: Value,
}
#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Policy {
    roles: Vec<Rule>,
    grants: BTreeMap<String, Vec<Rule>>,
}
impl Manager {
    fn rule(&self, role: &Definition) -> Result<Rule> {
        let target = self.target(&role.target)?;
        let effects: Vec<_> = role
            .actions
            .iter()
            .map(|name| {
                target
                    .actions
                    .iter()
                    .find(|a| a.action == name)
                    .ok_or("Unknown permission")
            })
            .collect::<std::result::Result<_, _>>()?;
        Ok(Rule {
            name: role.name.clone(),
            note: role.note.clone(),
            address: target.actor.address.clone(),
            actions: role.actions.clone(),
            effects: json!(effects),
        })
    }
}
impl Workspace {
    pub(super) fn restore_roles(&mut self, manager: &Manager, host: &Host) -> Result<()> {
        let saved = manager.store.load(&self.profile)?;
        self.revision = saved["version"].as_u64().unwrap();
        if self.revision == 0 {
            return Ok(());
        }
        self.saved = serde_json::from_value(saved["data"].clone()).map_err(|e| e.to_string())?;
        let mut policy = host.authorization.policy.lock().unwrap();
        for role in self.saved.roles.clone() {
            let Some(target) = manager
                .targets
                .iter()
                .find(|t| t.actor.address == role.address)
            else {
                continue;
            };
            if self
                .roles
                .iter()
                .any(|r| r.name.eq_ignore_ascii_case(&role.name))
                || role.actions.iter().any(|a| target.permission(a).is_err())
            {
                continue;
            }
            self.change(manager,host,&mut policy,&json!({"op":"create","policyVersion":self.policy_version,"name":role.name,"note":role.note,"actions":role.actions,"target":target.actor.id}))?;
        }
        Ok(())
    }

    pub(super) fn restore_subject(
        &mut self,
        manager: &Manager,
        host: &Host,
        subject: &str,
        key: String,
    ) -> Result<()> {
        // A different login may have revoked access since this tab connected.
        let current = manager.store.load(&self.profile)?;
        if current["version"] != self.revision {
            return Err("Policy changed. Sign in again.".into());
        }
        let mut policy = host.authorization.policy.lock().unwrap();
        let mut bindings = Vec::new();
        for rule in self.saved.grants.get(&key).cloned().unwrap_or_default() {
            let Some(role) = self
                .roles
                .iter()
                .find(|role| manager.rule(role).ok().as_ref() == Some(&rule))
            else {
                continue;
            };
            match self.assign(manager, &mut policy, subject, &role.id.clone()) {
                Ok(id) => bindings.push(id),
                Err(e) => {
                    for id in bindings {
                        let _ = policy.revoke_authorized("$host", &id, true);
                        self.managed.remove(&id);
                    }
                    return Err(e);
                }
            }
        }
        self.identities.insert(subject.to_owned(), key);
        Ok(())
    }

    pub(super) fn edit(
        &mut self,
        manager: &Manager,
        host: &Host,
        policy: &mut Authorization,
        data: &Value,
    ) -> Result<Value> {
        let old_bindings = self.managed.clone();
        let count = self.roles.len();
        let result = self.change(manager, host, policy, data)?;
        let mut next = self.saved.clone();
        if self.roles.len() > count {
            next.roles.push(manager.rule(&self.roles[count])?);
        } else if self.managed == old_bindings || self.identities.is_empty() {
            return Ok(result);
        }
        for (actor, key) in &self.identities {
            let mut grants = Vec::new();
            for id in &self.managed {
                let b = &policy.bindings[id];
                if &b.subject == actor
                    && let Some(role) = self.roles.iter().find(|r| r.id == b.role)
                {
                    grants.push(manager.rule(role)?);
                }
            }
            if grants.is_empty() {
                next.grants.remove(key);
            } else {
                next.grants.insert(key.clone(), grants);
            }
        }
        if let Err(e) = manager
            .store
            .save(&self.profile, self.revision, &json!(next))
        {
            for id in self.managed.difference(&old_bindings) {
                let _ = policy.revoke_authorized("$host", id, true);
            }
            self.managed.retain(|id| old_bindings.contains(id));
            self.roles.truncate(count);
            return Err(format!(
                "Server policy was not persisted. Sign in again. {e}"
            ));
        }
        self.saved = next;
        self.revision += 1;
        Ok(result)
    }
}

#[test]
fn restored_server_grants_require_the_same_verified_subject_and_effect() -> Result<()> {
    let dir = tempfile::tempdir().unwrap();
    let run = |profile: &str,
               identity: &str,
               effect: &'static str,
               expected: bool,
               op: &str|
     -> Result<()> {
        let host = Host::new("/local");
        let desc = || schema::description("test", "Policy restart", BTreeMap::new());
        let _auth = host.register("/local/_auth", true, desc(), json!({}))?;
        let _target = host.register("/local/service", false, desc(), json!({}))?;
        let (actor, _inbox) =
            host.register_with_authority("/local/agent", false, desc(), json!({}), false)?;
        let target = Target::new(
            &host,
            "service",
            vec![Action {
                action: "health",
                title: "Health",
                effect,
            }],
        )?;
        let resource = target.resource.id.clone();
        Manager::install(
            &host,
            smol::block_on(crate::app_state::Documents::open(dir.path(), "auth"))?,
            vec![target],
            &[("health", "Check health", "service", "health")],
        )?;
        let manager = host.authorization.access.get().unwrap();
        let _connection = manager.connect(
            &host,
            "login",
            "operator",
            Instant::now() + std::time::Duration::from_secs(60),
            profile,
        )?;
        let _member = manager.enroll(&host, "login", &actor.actor, Some(identity.into()))?;
        let mut spaces = manager.workspaces.lock().unwrap();
        let space = spaces.get_mut("login").unwrap();
        let mut policy = host.authorization.policy.lock().unwrap();
        assert_eq!(
            policy.check(&actor.actor.id, "health", &resource).allowed(),
            expected
        );
        if !op.is_empty() {
            let command = json!({"op":op,"subject":actor.actor.id,"role":space.roles[0].id,
                "binding":space.managed.first(),"policyVersion":space.policy_version});
            space.edit(manager, &host, &mut policy, &command)?;
        }
        Ok(())
    };
    run("owner", "original", "Health", false, "assign")?;
    run("other", "original", "Health", false, "")?;
    run("owner", "different", "Health", false, "")?;
    run("owner", "original", "Changed", false, "")?;
    run("owner", "original", "Health", true, "revoke")?;
    run("owner", "original", "Health", false, "")
}
