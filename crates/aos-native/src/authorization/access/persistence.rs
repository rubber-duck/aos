//! Only launcher-supplied identities and verified rules authorize restoration.
//! Original IDs in the approval record are historical, never credentials.

use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub(super) struct Rule {
    name: String,
    note: String,
    address: String,
    actions: Vec<String>,
    effects: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scope_key: Option<String>,
}
// Flatten to keep pre-provenance assignments readable as ordinary grants.
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct SavedGrant {
    #[serde(flatten)]
    rule: Rule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) approval: Option<Approval>,
}
#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Policy {
    roles: Vec<Rule>,
    pub(super) grants: BTreeMap<String, Vec<SavedGrant>>,
    #[serde(default, rename = "approvalRoot")]
    pub(super) approval_root: Option<String>,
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
            scope_key: target.scope_key.clone(),
        })
    }
}
impl Workspace {
    pub(super) fn restore_roles(&mut self, manager: &Manager, host: &Host) -> Result<()> {
        let saved = manager.store.load(&self.profile)?;
        self.revision = saved["version"].as_u64().unwrap();
        if self.revision != 0 {
            self.saved =
                serde_json::from_value(saved["data"].clone()).map_err(|e| e.to_string())?;
        }
        // An explicitly null root stays revoked across restarts.
        if saved["data"].get("approvalRoot").is_none() {
            self.saved.approval_root = Some(nonce()?);
        }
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
            self.create(manager,&mut policy,&json!({"name":role.name,"note":role.note,"actions":role.actions,"target":target.actor.id}))?;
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
        for grant in self.saved.grants.get(&key).cloned().unwrap_or_default() {
            let Some(role) = self
                .roles
                .iter()
                .find(|role| manager.rule(role).ok().as_ref() == Some(&grant.rule))
            else {
                continue;
            };
            match self.assign(manager, &mut policy, subject, &role.id.clone(), false, None) {
                Ok(id) => {
                    if let Some(record) = grant.approval {
                        self.approvals.insert(id.clone(), record);
                    }
                    bindings.push(id);
                }
                Err(e) => {
                    for id in bindings {
                        let _ = policy.withdraw_binding("$host", &id);
                        self.managed.remove(&id);
                        self.approvals.remove(&id);
                    }
                    return Err(e);
                }
            }
        }
        self.identities.insert(subject.to_owned(), key);
        Ok(())
    }

    pub(super) fn save(&mut self, manager: &Manager, next: Policy) -> Result<()> {
        manager
            .store
            .save(&self.profile, self.revision, &json!(next))
            .map_err(|e| format!("Server policy was not persisted. Sign in again. {e}"))?;
        self.saved = next;
        self.revision += 1;
        Ok(())
    }

    pub(super) fn save_assignment(
        &mut self,
        manager: &Manager,
        policy: &Authorization,
        id: &str,
        approval: Option<&Approval>,
    ) -> Result<()> {
        let binding = &policy.bindings[id];
        let Some(key) = self.identities.get(&binding.subject) else {
            return Ok(());
        };
        let role = self
            .roles
            .iter()
            .find(|r| r.id == binding.role)
            .ok_or("Unknown role")?;
        let rule = manager.rule(role)?;
        let mut next = self.saved.clone();
        let grants = next.grants.entry(key.clone()).or_default();
        grants.retain(|g| g.rule != rule);
        grants.push(SavedGrant {
            rule,
            approval: approval.cloned(),
        });
        self.save(manager, next)
    }

    pub(super) fn edit(
        &mut self,
        manager: &Manager,
        host: &Host,
        policy: &mut Authorization,
        from: &ActorRef,
        data: &Value,
    ) -> Result<Value> {
        if data["policyVersion"].as_u64() != Some(self.policy_version) {
            return Err("Policy changed. Review the current details and try again.".into());
        }
        match text(data, "op")? {
            "approve" | "deny" => self.decide(manager, host, policy, from, data)?,
            "revoke-approval" | "enable-approval" => self.change_authority(manager, from, data)?,
            "revoke-issued" => self.withdraw(manager, host, policy, text(data, "issued")?)?,
            "revoke" => {
                let id = text(data, "binding")?;
                if !self.managed.contains(id) {
                    return Err("Unknown assignment".into());
                }
                if let Some(record) = self.approvals.get(id) {
                    self.withdraw(manager, host, policy, &record.id.clone())?;
                } else {
                    let b = &policy.bindings[id];
                    if b.delegation.is_none()
                        && let Some(key) = self.identities.get(&b.subject)
                    {
                        let rule = manager.rule(
                            self.roles
                                .iter()
                                .find(|r| r.id == b.role)
                                .ok_or("Unknown role")?,
                        )?;
                        let mut next = self.saved.clone();
                        if let Some(grants) = next.grants.get_mut(key) {
                            grants.retain(|g| g.rule != rule);
                            if grants.is_empty() {
                                next.grants.remove(key);
                            }
                            self.save(manager, next)?;
                        }
                    }
                    self.revoke(manager, host, policy, id)?;
                }
            }
            "assign" => {
                self.issue(
                    manager,
                    host,
                    policy,
                    text(data, "subject")?,
                    text(data, "role")?,
                    data["delegable"] == true,
                    None,
                )?;
            }
            "create" => {
                self.create(manager, policy, data)?;
                let mut next = self.saved.clone();
                next.roles.push(manager.rule(self.roles.last().unwrap())?);
                if let Err(e) = self.save(manager, next) {
                    self.roles.pop();
                    return Err(e);
                }
            }
            _ => return Err("Unknown access command".into()),
        }
        self.policy_changed();
        Ok(json!({"changed":true}))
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
        assert!(
            space
                .managed
                .iter()
                .all(|id| !policy.bindings[id].delegable)
        );
        if expected {
            let id = space.managed.first().unwrap();
            assert!(
                policy
                    .revoke_authorized(&manager.actor.id, id, true)
                    .unwrap_err()
                    .contains("Access Control")
            );
            assert!(policy.check(&actor.actor.id, "health", &resource).allowed());
        }
        if !op.is_empty() {
            let command = json!({"op":op,"subject":actor.actor.id,"role":space.roles[0].id,"delegable":true,
                "binding":space.managed.first(),"policyVersion":space.policy_version});
            space.edit(manager, &host, &mut policy, &manager.actor, &command)?;
            if op == "assign" {
                assert!(policy.bindings[space.managed.first().unwrap()].delegable);
            }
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
