//! Private stdin/stdout policy service for the trusted development launcher.
//! There is no listener. Only the launcher supplies authenticated subjects.
use aos_core::authorization::{Authorization, Permission, Scope};
use serde::Deserialize;
use std::io::{self, BufRead};

type Result<T> = std::result::Result<T, String>;
const HOST: &str = "$studio";
const OPERATOR: &str = "operator";
const STORE: &str = "installation";
const ROLES: &[(&str, &[&str])] = &[
    ("project", &["read", "edit"]),
    ("installation", &["observe", "build", "recover", "manage"]),
    ("release", &["deploy"]),
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    role: String,
    target: String,
    revision: u64,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Check {
        subject: String,
        action: String,
        target: String,
    },
    Issue {
        subject: String,
        recipient: String,
        grants: Vec<Grant>,
    },
    Revoke {
        subject: String,
        recipient: String,
    },
}

fn resource(policy: &mut Authorization, target: &str) -> Result<String> {
    let kind = match target {
        STORE => STORE,
        "aos" | "ipp" => "project",
        id if id.len() == 64
            && id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) =>
        {
            "release"
        }
        _ => return Err("Unknown development resource".into()),
    };
    let parent = (kind == "release").then(|| format!("{HOST}::resource::{STORE}"));
    Ok(policy
        .register_resource(HOST, target, &format!("{HOST}::type::{kind}"), "1", parent)?
        .id)
}

fn grant(
    policy: &mut Authorization,
    subject: &str,
    role: &str,
    target: &str,
    revision: u64,
) -> Result<()> {
    let id = resource(policy, target)?;
    let descendants = role == "deploy" && target == STORE && subject == OPERATOR;
    let role_id = format!("{HOST}::role::{role}");
    policy.require_active_revision(&role_id, revision)?;
    policy.assign_authorized(
        HOST,
        subject,
        &role_id,
        Scope::Resource {
            id: id.clone(),
            descendants,
        },
        true,
    )?;
    if !descendants {
        policy.check(subject, role, &id).require()?;
    }
    Ok(())
}

fn initialize() -> Result<Authorization> {
    let mut policy = Authorization::default();
    for &(kind, actions) in ROLES {
        let ty = policy.declare_type(
            HOST,
            kind,
            "1",
            actions.iter().map(|s| s.to_string()).collect(),
        )?;
        for &action in actions {
            let role = policy.publish_role_authorized(
                HOST,
                action,
                vec![Permission {
                    resource_type: ty.id.clone(),
                    action: action.to_string(),
                }],
                0,
                true,
            )?;
            policy.activate_authorized(HOST, &role.id, 1, None, true)?;
            let targets: &[&str] = if kind == "project" {
                &["aos", "ipp"]
            } else {
                &[STORE]
            };
            for &target in targets {
                grant(&mut policy, OPERATOR, action, target, 1)?;
            }
        }
    }
    Ok(policy)
}

fn require(policy: &mut Authorization, subject: &str, action: &str, target: &str) -> Result<()> {
    let resource = resource(policy, target)?;
    policy.check(subject, action, &resource).require()
}

fn handle(policy: &mut Authorization, request: Request) -> Result<()> {
    match request {
        Request::Check {
            subject,
            action,
            target,
        } => require(policy, &subject, &action, &target),
        Request::Issue {
            subject,
            recipient,
            grants,
        } => {
            require(policy, &subject, "manage", STORE)?;
            if recipient == OPERATOR
                || grants.is_empty()
                || grants.len() > 7
                || policy.bindings.values().any(|b| b.subject == recipient)
            {
                return Err("Invalid development grant".into());
            }
            // Accept the complete reviewed set or install nothing.
            let mut next = policy.clone();
            grant(&mut next, &recipient, "observe", STORE, 1)?;
            for item in grants {
                if !matches!(
                    item.role.as_str(),
                    "read" | "edit" | "build" | "recover" | "deploy"
                ) {
                    return Err("This role cannot be issued".into());
                }
                grant(
                    &mut next,
                    &recipient,
                    &item.role,
                    &item.target,
                    item.revision,
                )?;
            }
            for project in ["aos", "ipp"] {
                if require(&mut next, &recipient, "edit", project).is_ok() {
                    require(&mut next, &recipient, "read", project)?;
                }
            }
            *policy = next;
            Ok(())
        }
        Request::Revoke { subject, recipient } => {
            require(policy, &subject, "manage", STORE)?;
            if recipient == OPERATOR {
                return Err("Cannot revoke the local operator".into());
            }
            policy.remove_subject(&recipient);
            Ok(())
        }
    }
}

fn main() -> Result<()> {
    let mut policy = initialize()?;
    for line in io::stdin().lock().lines() {
        let request =
            serde_json::from_str(&line.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        println!("{}", handle(&mut policy, request).is_ok());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn issue(actor: &str, recipient: &str, grants: &[(&str, &str, u64)]) -> Request {
        Request::Issue {
            subject: actor.into(),
            recipient: recipient.into(),
            grants: grants
                .iter()
                .map(|&(role, target, revision)| Grant {
                    role: role.into(),
                    target: target.into(),
                    revision,
                })
                .collect(),
        }
    }

    #[test]
    fn grants_are_atomic_and_revision_pinned() {
        let mut policy = initialize().unwrap();
        let stale = issue(
            OPERATOR,
            "editor",
            &[("read", "ipp", 1), ("edit", "ipp", 2)],
        );
        assert!(handle(&mut policy, stale).is_err());
        assert!(require(&mut policy, "editor", "read", "ipp").is_err());
        handle(
            &mut policy,
            issue(
                OPERATOR,
                "editor",
                &[("read", "ipp", 1), ("edit", "ipp", 1)],
            ),
        )
        .unwrap();
        let replacement = policy
            .publish_role_authorized(HOST, "edit", vec![], 1, true)
            .unwrap();
        policy
            .activate_authorized(HOST, &replacement.id, 2, Some(1), true)
            .unwrap();
        require(&mut policy, "editor", "edit", "ipp").unwrap();
        assert!(require(&mut policy, "editor", "edit", "aos").is_err());
        assert!(
            handle(
                &mut policy,
                issue(
                    OPERATOR,
                    "another",
                    &[("read", "ipp", 1), ("edit", "ipp", 1)]
                )
            )
            .is_err()
        );
        assert!(require(&mut policy, "another", "observe", STORE).is_err());
        handle(
            &mut policy,
            Request::Revoke {
                subject: OPERATOR.into(),
                recipient: "editor".into(),
            },
        )
        .unwrap();
        assert!(require(&mut policy, "editor", "edit", "ipp").is_err());
        assert!(require(&mut policy, "editor", "observe", STORE).is_err());
    }

    #[test]
    fn installation_roles_do_not_confer_release_authority() {
        let mut policy = initialize().unwrap();
        let first = "a".repeat(64);
        let other = "b".repeat(64);
        require(&mut policy, OPERATOR, "deploy", &other).unwrap();
        handle(
            &mut policy,
            issue(OPERATOR, "builder", &[("build", STORE, 1)]),
        )
        .unwrap();
        require(&mut policy, "builder", "build", STORE).unwrap();
        assert!(require(&mut policy, "builder", "deploy", &other).is_err());
        assert!(
            handle(
                &mut policy,
                issue("builder", "helper", &[("recover", STORE, 1)])
            )
            .is_err()
        );
        assert!(
            handle(
                &mut policy,
                issue(OPERATOR, "helper", &[("deploy", STORE, 1)])
            )
            .is_err()
        );
        handle(
            &mut policy,
            issue(OPERATOR, "installer", &[("deploy", &first, 1)]),
        )
        .unwrap();
        require(&mut policy, "installer", "deploy", &first).unwrap();
        assert!(require(&mut policy, "installer", "deploy", &other).is_err());
        assert!(require(&mut policy, "installer", "recover", STORE).is_err());
    }
}
