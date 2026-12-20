//! Shared policy operations. Hosts provide the authenticated caller and accepted
//! administration decision; cancellation and persistence belong to the adapter.
use crate::{
    ActorRef,
    authorization::{Authorization, Scope},
};
use serde_json::{Value, json};
pub fn dispatch(
    policy: &mut Authorization,
    caller: &ActorRef,
    subject: &str,
    operation: &str,
    args: &Value,
    accepted_admin: Option<bool>,
    host_resource: &str,
) -> Result<Value, String> {
    let text = |key: &str| args[key].as_str().ok_or_else(|| format!("missing {key}"));
    let resource = || {
        args["resource"]
            .as_str()
            .or_else(|| args["resource"]["id"].as_str())
            .ok_or("resource reference required")
    };
    let admin = accepted_admin.unwrap_or_else(|| policy.is_admin(&caller.id));
    match operation {
        "identity" => Ok(
            json!({"self":caller,"subject":caller.id,"resource":policy.resources.get(&format!("{}::resource::actor",caller.id)),"hostResource":host_resource}),
        ),
        "check" | "roles" => {
            let id = resource()?;
            if subject != caller.id
                && !admin
                && !policy
                    .resources
                    .get(id)
                    .is_some_and(|r| r.owner == caller.id)
            {
                return Err(
                    "PermissionDenied: query another identity only on resources you own".into(),
                );
            }
            if operation == "check" {
                Ok(json!(policy.check(subject, text("action")?, id)))
            } else {
                Ok(Value::Array(
                    policy
                        .roles_for(subject, id)
                        .iter()
                        .map(|b| {
                            let mut view = json!(b);
                            view["effectiveActions"] = json!(policy.effective_actions(b, id));
                            view
                        })
                        .collect(),
                ))
            }
        }
        "types.define" => Ok(json!(policy.declare_type(
            &caller.id,
            text("name")?,
            text("version")?,
            serde_json::from_value(args["actions"].clone()).map_err(|e| e.to_string())?
        )?)),
        "resources.register" => Ok(json!(
            policy.register_resource_authorized(
                &caller.id,
                text("key")?,
                args["type"]["id"].as_str().ok_or("type id required")?,
                args["type"]["version"]
                    .as_str()
                    .ok_or("type version required")?,
                args["parent"].as_str().map(String::from),
                admin
            )?
        )),
        "resources.update" => Ok(json!(policy.update_resource_authorized(
            &caller.id,
            resource()?,
            text("version")?,
            text("expectedVersion")?,
            admin
        )?)),
        "roles.publish" => Ok(json!(
            policy.publish_role_authorized(
                &caller.id,
                text("name")?,
                serde_json::from_value(args["permissions"].clone()).map_err(|e| e.to_string())?,
                args["expectedRevision"]
                    .as_u64()
                    .ok_or("expectedRevision required")?,
                admin
            )?
        )),
        "roles.activate" => Ok(json!(policy.activate_authorized(
            &caller.id,
            text("role")?,
            args["revision"].as_u64().ok_or("revision required")?,
            args["expectedActiveRevision"].as_u64(),
            admin
        )?)),
        "roles.migrate" => Ok(json!(
            policy.migrate_authorized(
                &caller.id,
                text("binding")?,
                args["revision"].as_u64().ok_or("revision required")?,
                args["expectedRevision"]
                    .as_u64()
                    .ok_or("expectedRevision required")?,
                admin
            )?
        )),
        "roles.preview-invalidation" | "roles.invalidate" => {
            if !admin {
                return Err("PermissionDenied: authorization administration required".into());
            }
            let offset = args
                .get("offset")
                .map(|v| v.as_u64().ok_or("invalid offset"))
                .transpose()?
                .unwrap_or(0);
            if operation == "roles.invalidate"
                || offset != 0
                || args.get("expectedPolicyVersion").is_some()
            {
                let expected = args["expectedPolicyVersion"]
                    .as_u64()
                    .ok_or("expectedPolicyVersion required from invalidation preview")?;
                if policy.revision != expected {
                    return Err("policy changed, preview invalidation again".into());
                }
            }
            if operation == "roles.preview-invalidation" {
                return policy.preview_invalidation(
                    text("role")?,
                    args["revision"].as_u64().ok_or("revision required")?,
                    offset,
                );
            }
            policy.invalidate_authorized(
                &caller.id,
                text("role")?,
                args["revision"].as_u64().ok_or("revision required")?,
                admin,
            )?;
            Ok(Value::Null)
        }
        "roles.assign" => {
            if !admin {
                return Err("PermissionDenied: authorization administration required".into());
            }
            match (args.get("expectedRevision"), args.get("useActiveRevision")) {
                (Some(expected), None) => policy.require_active_revision(
                    text("role")?,
                    expected
                        .as_u64()
                        .ok_or("expectedRevision must be a number")?,
                )?,
                (None, Some(Value::Bool(true))) => (),
                _ => return Err("specify expectedRevision or useActiveRevision: true".into()),
            }
            let scope = serde_json::from_value::<Scope>(args["scope"].clone())
                .map_err(|e| e.to_string())?;
            let delegation = match args.get("delegable") {
                None | Some(Value::Bool(false)) => false,
                Some(Value::Bool(true)) => true,
                _ => return Err("delegable must be boolean".into()),
            };
            let assign = if delegation {
                Authorization::assign_delegable
            } else {
                Authorization::assign_authorized
            };
            Ok(json!(assign(
                policy,
                &caller.id,
                text("subject")?,
                text("role")?,
                scope,
                admin
            )?))
        }
        "roles.revoke" | "revoke-delegation" => {
            let id = text("binding")?;
            let permitted = if operation == "revoke-delegation" {
                policy.issued_by(id, &caller.id)
            } else {
                admin
            };
            policy.revoke_authorized(&caller.id, id, permitted)?;
            Ok(Value::Null)
        }
        "catalog" => {
            if !admin {
                return Err(
                    "PermissionDenied: catalog requires authorization administration".into(),
                );
            }
            if let Some(subject) = args.get("subject") {
                let subject = subject.as_str().ok_or("subject must be a string")?;
                let bindings: Vec<_> = policy
                    .bindings
                    .values()
                    .filter(|b| b.subject == subject)
                    .collect();
                let roles: Vec<_> = policy
                    .roles
                    .values()
                    .filter(|r| bindings.iter().any(|b| b.role == r.id))
                    .collect();
                Ok(json!({"roles":roles,"bindings":bindings,"policyVersion":policy.revision}))
            } else {
                Ok(
                    json!({"types":policy.types.values().collect::<Vec<_>>(),"resources":policy.resources.values().collect::<Vec<_>>(),"roles":policy.roles.values().collect::<Vec<_>>(),"bindings":policy.bindings.values().collect::<Vec<_>>(),"policyVersion":policy.revision,"events":policy.events}),
                )
            }
        }
        _ => Err(format!("unsupported authorization operation: {operation}")),
    }
}

/// Host-only resolution of the authenticated sender's own candidate bindings.
/// A subject field (including a privileged caller's) cannot select another user.
pub fn discover(
    policy: &Authorization,
    caller: &ActorRef,
    args: &Value,
    actor: Option<&ActorRef>,
) -> Result<Value, String> {
    if args.get("subject").is_some() {
        return Err("PermissionDenied: self discovery only".into());
    }
    let resource = match actor {
        Some(target) => format!("{}::resource::actor", target.id),
        None => args["resource"]
            .as_str()
            .ok_or("resource required")?
            .to_owned(),
    };
    let actions = serde_json::from_value(args.get("actions").cloned().unwrap_or(json!([])))
        .map_err(|e| e.to_string())?;
    policy.delegable_grants(&caller.id, &resource, &actions)
}
