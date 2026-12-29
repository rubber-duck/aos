//! Approval grants are private to the Access Control operator service. A
//! profile root authorizes one leaf per authenticated operator connection.
//! Only use-grant delegation creates a dependency in Authorization or tokens.
use super::*;
use serde::Deserialize;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Approval {
    // Stable across rebinding. Runtime binding IDs can change on restart.
    pub(super) id: String,
    authority: String,
    ancestors: Vec<String>,
    approver: ActorRef,
    request: String,
    revision: u64,
    subject: ActorRef,
    resource: String,
    target: String,
    role: String,
    permissions: Value,
    delegable: bool,
    issued_at: u64,
}

impl Workspace {
    pub(super) fn issued(&self) -> BTreeMap<String, Value> {
        // A saved approval may have no live recipient or multiple bindings
        // (a retired delegator with surviving children and a resumed actor).
        let mut records = BTreeMap::new();
        for record in self.approvals.values() {
            records.insert(record.id.clone(), json!(record));
        }
        for grant in self.saved.grants.values().flatten() {
            if let Some(record) = &grant.approval {
                let mut row = json!(record);
                row["saved"] = json!(true);
                records.insert(record.id.clone(), row);
            }
        }
        records
    }

    pub(super) fn change_authority(
        &mut self,
        manager: &Manager,
        from: &ActorRef,
        data: &Value,
    ) -> Result<()> {
        let session = self.operators.get(&from.id).ok_or("Unknown operator")?;
        let revoke = data["op"] == "revoke-approval";
        if revoke && session.as_deref() == Some(text(data, "authority")?) {
            self.operators.insert(from.id.clone(), None);
        } else if !revoke && self.saved.approval_root.is_some() && session.is_none() {
            self.operators.insert(from.id.clone(), Some(nonce()?));
        } else {
            if revoke {
                if self.saved.approval_root.as_deref() != Some(text(data, "authority")?) {
                    return Err("Unknown approval grant".into());
                }
            } else if self.saved.approval_root.is_some() {
                return Err("Approval authority is already active".into());
            }
            let mut next = self.saved.clone();
            next.approval_root = (!revoke).then(nonce).transpose()?;
            let mut sessions = self.operators.clone();
            for grant in sessions.values_mut() {
                *grant = (!revoke).then(nonce).transpose()?;
            }
            self.save(manager, next)?;
            self.operators = sessions;
        }
        Ok(())
    }

    pub(super) fn decide(
        &mut self,
        manager: &Manager,
        host: &Host,
        policy: &mut Authorization,
        from: &ActorRef,
        data: &Value,
    ) -> Result<()> {
        let i = self
            .pending
            .iter()
            .position(|r| r.id == data["id"])
            .ok_or("Request already decided or expired")?;
        let item = &self.pending[i];
        let (Some(root), Some(Some(grant))) =
            (&self.saved.approval_root, self.operators.get(&from.id))
        else {
            return Err("PermissionDenied: approval authority revoked".into());
        };
        if data["authority"] != *grant || from.id == item.subject.id {
            return Err("PermissionDenied: stale or invalid approval grant".into());
        }
        if data["op"] == "deny" {
            self.finish(i, "denied", None);
        } else {
            let delegable = data["delegable"] == true;
            if delegable && item.sharing.is_none() {
                return Err("PermissionDenied: the actor did not ask to share this access".into());
            }
            let approval = Approval {
                id: nonce()?,
                authority: grant.clone(),
                ancestors: vec![root.clone()],
                approver: from.clone(),
                request: item.id.clone(),
                // Web requests are immutable and pin one role revision.
                revision: item.role.revision,
                subject: item.subject.clone(),
                resource: manager.target(&item.role.target)?.resource.id.clone(),
                target: item.target.clone(),
                role: item.role.name.clone(),
                permissions: json!(item.permissions),
                delegable,
                issued_at: now(),
            };
            let role = item.role.id.clone();
            let subject = approval.subject.id.clone();
            let binding = self.issue(
                manager,
                host,
                policy,
                &subject,
                &role,
                delegable,
                Some(approval),
            )?;
            self.finish(i, "approved", Some(binding));
        }
        Ok(())
    }

    pub(super) fn withdraw(
        &mut self,
        manager: &Manager,
        host: &Host,
        policy: &mut Authorization,
        id: &str,
    ) -> Result<()> {
        if !self.issued().contains_key(id) {
            return Err("Issued grant already inactive or unknown".into());
        }
        let roots: Vec<_> = self
            .approvals
            .iter()
            .filter(|(_, r)| r.id == id)
            .map(|(binding, _)| binding.clone())
            .collect();
        let mut next = self.saved.clone();
        let mut removed = false;
        next.grants.retain(|_, grants| {
            grants.retain(|g| {
                let matches = g.approval.as_ref().is_some_and(|r| r.id == id);
                removed |= matches;
                !matches
            });
            !grants.is_empty()
        });
        if removed {
            self.save(manager, next)?;
        }
        for binding in roots {
            self.revoke(manager, host, policy, &binding)?;
        }
        // An issued grant can outlive the 64-entry request history. Notify
        // once per issuance, and only its original live execution.
        if let Some(record) = self.approvals.values().find(|r| r.id == id)
            && let Some(enqueue) = self.decisions.get(&record.subject.id)
        {
            enqueue(
                None,
                json!({"id":record.request,"role":record.role,"status":"revoked"}),
            );
        }
        self.refresh(manager, policy);
        Ok(())
    }
}

#[test]
fn withdrawal_is_independent_of_approval_authority_and_request_history() -> Result<()> {
    use std::time::Duration;
    let host = Host::new("/test");
    let desc = || schema::description("test", "Approval test", BTreeMap::new());
    let (operator, _inbox) = host.register("/test/_auth", true, desc(), json!({}))?;
    let _target = host.register("/test/service", false, desc(), json!({}))?;
    let target = Target::new(
        &host,
        "service",
        vec![Action {
            action: "health",
            title: "Health",
            effect: "Check health",
        }],
    )?;
    let resource = target.resource.id.clone();
    let dir = tempfile::tempdir().unwrap();
    Manager::install(
        &host,
        smol::block_on(crate::app_state::Documents::open(dir.path(), "auth"))?,
        vec![target],
        &[("monitor", "Health", "service", "health")],
    )?;
    let manager = host.authorization.access.get().unwrap();
    let expires = Instant::now() + Duration::from_secs(60);
    let mut connection = manager.connect(&host, "login", &operator.actor.id, expires, "profile")?;
    let mut actors = vec![];
    let mut members = vec![];
    let request_role = publish(
        &mut host.authorization.policy.lock().unwrap(),
        &manager.actor.id,
        "ask",
        vec![Permission {
            action: "auth.access.request".into(),
            resource_type: manager.resource.resource_type.clone(),
        }],
    )?;
    for name in ["first", "second", "third", "child"] {
        let registration =
            host.register_with_authority(&host.address(name), false, desc(), json!({}), false)?;
        let actor = &registration.0.actor;
        host.authorization.policy.lock().unwrap().assign(
            &manager.actor.id,
            &actor.id,
            &request_role,
            Scope::Resource {
                id: manager.resource.id.clone(),
                descendants: false,
            },
        )?;
        members.push(manager.enroll(&host, "login", actor, Some(name.into()))?);
        actors.push(registration);
    }
    let actor = |i: usize| &actors[i].0.actor;
    let (send, decisions) = smol::channel::unbounded();
    for member in &members {
        let send = send.clone();
        member.decisions(move |event| send.try_send(event).unwrap())?;
    }
    let expect = |i, id: &Value, status: &str| {
        let event = decisions.try_recv().unwrap();
        assert_eq!(event.from, manager.actor);
        assert_eq!(event.to_id.as_ref(), Some(&actor(i).id));
        assert_eq!(event.message.kind, "auth.access.decision");
        assert_eq!(
            event.message.payload,
            json!({"id":id,"role":"monitor","status":status})
        );
        assert!(decisions.is_empty());
    };
    let read = || manager.handle(&host, &operator.actor, "read", &json!({}));
    let edit = |mut command: Value| {
        command["policyVersion"] = read()?["policyVersion"].clone();
        manager.handle(&host, &operator.actor, "change", &command)
    };
    let allowed = |i| {
        host.authorization
            .check(&actor(i).id, "health", &resource)
            .allowed()
    };
    let request = |i| {
        manager.handle(
            &host,
            actor(i),
            "request",
            &json!({"role":"monitor","purpose":"Observe","reason":"Check health",
                "delegable":true,"sharing":"A worker, to check it too"}),
        )
    };
    let state = read()?;
    let authority = &state["approvalGrant"];
    for i in [0, 1] {
        let id = request(i)?["id"].clone();
        edit(
            json!({"op":"approve","id":id,"authority":authority,"delegable":true,
            "approval":{"id":"spoof"},"approver":actor(3)}),
        )?;
        assert!(allowed(i));
        expect(i, &id, "approved");
    }
    let pending = request(2)?["id"].clone();
    let active = read()?;
    let first = active["issued"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["subject"]["id"] == actor(0).id)
        .unwrap();
    assert_eq!(first["approver"], json!(operator.actor));
    assert_ne!(first["id"], "spoof");
    assert_eq!(first["ancestors"][0], state["approvalRoot"]);
    let binding = active["assignments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["issued"] == first["id"])
        .unwrap();
    assert!(binding["delegation"].is_null());
    manager.delegate(
        &host,
        actor(0),
        serde_json::from_value(json!({
            "binding":binding["id"],"to":actor(3),"resource":resource
        }))
        .unwrap(),
    )?;
    let withdraw = json!({"op":"revoke-issued","issued":first["id"]});
    for op in ["read", "change"] {
        assert!(manager.handle(&host, actor(1), op, &withdraw).is_err());
    }
    edit(json!({"op":"revoke-approval","authority":state["approvalRoot"]}))?;
    for op in ["approve", "deny"] {
        assert!(
            edit(json!({"op":op,"id":pending,"authority":authority}))
                .unwrap_err()
                .contains("revoked")
        );
    }
    assert!(allowed(0) && allowed(1) && allowed(3) && !allowed(2));
    assert_eq!(read()?["issued"], active["issued"]);
    drop(connection);
    connection = manager.connect(&host, "login", &operator.actor.id, expires, "profile")?;
    assert_eq!(read()?["approvalGrant"], Value::Null);
    edit(json!({"op":"enable-approval"}))?;
    assert!(edit(json!({"op":"approve","id":pending,"authority":authority})).is_err());
    let fresh = read()?["approvalGrant"].clone();
    for _ in 0..65 {
        let id = read()?["pending"][0]["id"].clone();
        edit(json!({"op":"deny","id":id,"authority":fresh}))?;
        expect(2, &id, "denied");
        request(2)?;
    }
    assert_eq!(read()?["history"].as_array().unwrap().len(), 64);
    drop(members.remove(0));
    assert!(!allowed(0) && allowed(3));
    // The retired parent and the saved grant share the same issuance.
    assert_eq!(read()?["issued"], active["issued"]);
    edit(withdraw.clone())?;
    assert!(!allowed(3) && allowed(1));
    assert!(edit(withdraw).unwrap_err().contains("inactive"));
    assert_eq!(read()?["issued"].as_array().unwrap().len(), 1);
    // A disconnected recipient with no remaining descendants must still
    // be discoverable and revocable before the next restoration.
    drop(members.remove(0));
    let offline = read()?;
    assert_eq!(offline["assignments"], json!([]));
    let second = &offline["issued"][0];
    assert_eq!(second["subject"], json!(actor(1)));
    assert_eq!(second["saved"], true);
    edit(json!({"op":"revoke-issued", "issued":second["id"]}))?;
    let _resumed = manager.enroll(&host, "login", actor(1), Some("second".into()))?;
    assert!(!allowed(1));
    let saved = manager.store.load("profile")?;
    assert_eq!(saved["data"]["grants"], json!({}));
    assert_eq!(read()?["approvalGrant"], fresh);
    // A competing profile write cannot leave a phantom approval on failure.
    manager.store.save(
        "profile",
        saved["version"].as_u64().unwrap(),
        &saved["data"],
    )?;
    let id = read()?["pending"][0]["id"].clone();
    assert!(edit(json!({"op":"approve","id":id,"authority":fresh})).is_err());
    assert!(!allowed(2));
    assert_eq!(read()?["pending"][0]["id"], id);
    assert_eq!(read()?["issued"], json!([]));
    // No delivery for withdrawn grants of retired executions, replayed
    // decisions, or an approval that lost the persistence race.
    assert!(decisions.is_empty());
    drop(connection);
    Ok(())
}

#[test]
fn only_a_request_to_share_can_make_a_grant_delegable() -> Result<()> {
    let host = Host::new("/test");
    let desc = || schema::description("test", "Sharing test", BTreeMap::new());
    let (operator, _inbox) = host.register("/test/_auth", true, desc(), json!({}))?;
    let _target = host.register("/test/service", false, desc(), json!({}))?;
    let target = Target::new(
        &host,
        "service",
        vec![Action {
            action: "health",
            title: "Health",
            effect: "Check health",
        }],
    )?;
    let resource = target.resource.id.clone();
    let dir = tempfile::tempdir().unwrap();
    Manager::install(
        &host,
        smol::block_on(crate::app_state::Documents::open(dir.path(), "auth"))?,
        vec![target],
        &[("monitor", "Health", "service", "health")],
    )?;
    let manager = host.authorization.access.get().unwrap();
    let expires = Instant::now() + std::time::Duration::from_secs(60);
    let _connection = manager.connect(&host, "login", &operator.actor.id, expires, "profile")?;
    let (agent, _mail) =
        host.register_with_authority("/test/agent", false, desc(), json!({}), false)?;
    let ask_role = {
        let mut policy = host.authorization.policy.lock().unwrap();
        publish(
            &mut policy,
            &manager.actor.id,
            "ask",
            vec![Permission {
                action: "auth.access.request".into(),
                resource_type: manager.resource.resource_type.clone(),
            }],
        )?
    };
    host.authorization.policy.lock().unwrap().assign(
        &manager.actor.id,
        &agent.actor.id,
        &ask_role,
        Scope::Resource {
            id: manager.resource.id.clone(),
            descendants: false,
        },
    )?;
    let _member = manager.enroll(&host, "login", &agent.actor, Some("agent".into()))?;
    let read = || manager.handle(&host, &operator.actor, "read", &json!({}));
    let decide = |id: &Value, delegable: bool| {
        let state = read()?;
        manager.handle(
            &host,
            &operator.actor,
            "change",
            &json!({"op":"approve","id":id,"delegable":delegable,
                "authority":state["approvalGrant"],"policyVersion":state["policyVersion"]}),
        )
    };
    let request = |more: Value| {
        let mut data = json!({"role":"monitor","purpose":"Observe","reason":"Check health"});
        for (key, value) in more.as_object().unwrap() {
            data[key] = value.clone();
        }
        manager.handle(&host, &agent.actor, "request", &data)
    };
    let status = |id: &Value| manager.handle(&host, &agent.actor, "status", &json!({"id":id}));
    let allowed = || {
        host.authorization
            .check(&agent.actor.id, "health", &resource)
            .allowed()
    };
    let sharing = json!({"delegable":true,"sharing":"The reviewer, to check it too"});

    // Both halves are needed, and the explanation follows the usual rules.
    for half in [
        json!({"delegable":true}),
        json!({"sharing":"A reviewer"}),
        json!({"delegable":true,"sharing":"two\nlines"}),
    ] {
        assert!(request(half).is_err());
    }
    let plain = request(json!({}))?["id"].clone();
    assert!(read()?["pending"][0].get("sharing").is_none());
    assert!(
        request(sharing.clone())
            .unwrap_err()
            .contains("without sharing")
    );
    assert!(decide(&plain, true).unwrap_err().contains("did not ask"));
    assert!(!allowed());
    decide(&plain, false)?;
    assert!(allowed());
    assert_eq!(status(&plain)?["delegable"], false);
    assert!(request(json!({})).unwrap_err().contains("already assigned"));

    // The role is held, so only the sharing is left to decide.
    let more = request(sharing.clone())?["id"].clone();
    assert_eq!(read()?["pending"][0]["sharing"], sharing["sharing"]);
    assert!(decide(&more, false).is_err());
    assert_eq!(status(&more)?["status"], "pending");
    decide(&more, true)?;
    assert!(allowed());
    let state = read()?;
    let granted = status(&more)?;
    assert_eq!(granted["delegable"], true);
    // One grant takes the place of the other, here and in the saved policy.
    assert_eq!(state["assignments"].as_array().unwrap().len(), 1);
    assert_eq!(state["assignments"][0]["id"], granted["grant"]["id"]);
    assert_eq!(state["issued"].as_array().unwrap().len(), 1);
    assert_eq!(state["issued"][0]["request"], more);
    let replaced = status(&plain)?;
    assert_eq!(replaced["status"], "replaced");
    assert!(replaced.get("grant").is_none());
    let saved = manager.store.load("profile")?;
    assert_eq!(
        saved["data"]["grants"]["agent"].as_array().unwrap().len(),
        1
    );
    assert!(request(sharing).unwrap_err().contains("already assigned"));
    // Revoking it leaves nothing of the first grant behind.
    manager.handle(
        &host,
        &operator.actor,
        "change",
        &json!({"op":"revoke","binding":granted["grant"]["id"],"policyVersion":state["policyVersion"]}),
    )?;
    assert!(!allowed());
    Ok(())
}
