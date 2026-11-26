//! Small native mailbox workers for the maintained routing/discovery scenario.
//! They use the same registration, actor context, outboxes and transport as the demo.
use crate::{
    outbox,
    runtime::{Context, Host, Result},
};
use aos_core::schema;
use serde_json::{Value, json};
use smol::channel::{Sender, bounded};
use std::{collections::BTreeMap, sync::Arc};
struct Worker {
    actor: Arc<Context>,
    outbox: Vec<Arc<Context>>,
    release: Sender<()>,
}
pub fn description() -> Value {
    schema::description(
        "mailbox-worker",
        "Records messages and can cooperatively hold its inbox for discovery scenarios.",
        BTreeMap::from([
            (
                "record".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({"tag":{"type":"string"},"opaque":true}), &["tag"]),
                    "Record one asynchronous delivery; sends no reply",
                ),
            ),
            (
                "hold".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({}), &[]),
                    "Report readiness, then hold the mailbox until its owner releases it",
                ),
            ),
            (
                "held".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(json!({}), &[]),
                    "Mailbox is entering a cooperative hold",
                ),
            ),
            (
                "set-description".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({"description":true}), &["description"]),
                    "Submit a description through the explicit actor-to-host interface",
                ),
            ),
            (
                "updated".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(json!({}), &[]),
                    "Host accepted the updated description",
                ),
            ),
        ]),
    )
}
fn spawn(host: &Arc<Host>, name: &str) -> Result<Worker> {
    if !name.starts_with("jobs/") {
        return Err("worker name must be under jobs/".into());
    }
    let (actor, inbox) = host.register(
        &host.address(name),
        false,
        description(),
        json!({"counts":{},"held":false,"lastPayload":null}),
    )?;
    let outbox = match outbox::start(host, &actor) {
        Ok(outbox) => outbox,
        Err(error) => {
            let _ = host.remove(&actor.actor);
            return Err(error);
        }
    };
    let (release, gate) = bounded(1);
    let context = actor.clone();
    smol::spawn(async move {
        while let Ok(message) = inbox.recv().await {
            let result: Result<()> = async {
                context.validate(&message)?;
                if context.common(&message)? {
                    return Ok(());
                }
                match message.message.kind.as_str() {
                    "record" => {
                        let tag = message.message.payload["tag"].as_str().unwrap();
                        context.mutate_state(&message, |state| {
                            let previous = state["counts"][tag].as_u64().unwrap_or(0);
                            state["counts"][tag] = json!(previous + 1);
                            state["lastPayload"] = message.message.payload.clone();
                        });
                    }
                    "hold" => {
                        context.mutate_state(&message, |s| s["held"] = json!(true));
                        context.reply(&message, "held", json!({}))?;
                        message
                            .run(async { gate.recv().await.map_err(|e| e.to_string()) })
                            .await?;
                        context.mutate_state(&message, |s| s["held"] = json!(false));
                    }
                    "set-description" => {
                        context
                            .update_description(message.message.payload["description"].clone())?;
                        context.reply(&message, "updated", json!({}))?;
                    }
                    _ => return Err("unsupported worker message".into()),
                }
                Ok(())
            }
            .await;
            if let Err(error) = result {
                context.error(&message, "worker-failed", error);
            }
        }
    })
    .detach();
    Ok(Worker {
        actor,
        outbox,
        release,
    })
}
pub fn start(host: &Arc<Host>) -> Result<()> {
    let mut workers = BTreeMap::new();
    for name in ["jobs/a", "jobs/b", "jobs/nested/c"] {
        workers.insert(name.to_owned(), spawn(host, name)?);
    }
    let mut extra = BTreeMap::new();
    for kind in ["workers.spawn", "workers.remove", "workers.release"] {
        extra.insert(
            kind.into(),
            schema::definition(
                &["incoming"],
                schema::object(json!({"name":{"type":"string"}}), &["name"]),
                "Manage explicitly owned reference workers through host lifecycle APIs",
            ),
        );
    }
    extra.insert(
        "workers.changed".into(),
        schema::definition(
            &["outgoing"],
            schema::object(json!({"name":{"type":"string"}}), &["name"]),
            "Requested host operation completed",
        ),
    );
    let (context, inbox) = host.register(
        &host.address("_workers"),
        true,
        schema::description(
            "worker-owner",
            "Owns the reference workers; registration and removal remain host operations.",
            extra,
        ),
        json!({}),
    )?;
    outbox::start(host, &context)?;
    smol::spawn(async move {
        while let Ok(message) = inbox.recv().await {
            let result = (|| -> Result<()> {
                context.validate(&message)?;
                if context.common(&message)? {
                    return Ok(());
                }
                let name = message.message.payload["name"].as_str().unwrap();
                match message.message.kind.as_str() {
                    "workers.spawn" => {
                        if workers.contains_key(name) {
                            return Err("worker already exists".into());
                        }
                        workers.insert(name.into(), spawn(&context.host, name)?);
                    }
                    "workers.remove" => {
                        let worker = workers.remove(name).ok_or("unknown worker")?;
                        // Explicit ownership, not automatic namespace child lifetime.
                        context.host.remove(&worker.actor.actor)?;
                        for outbox in worker.outbox {
                            context.host.remove(&outbox.actor)?;
                        }
                    }
                    "workers.release" => {
                        workers
                            .get(name)
                            .ok_or("unknown worker")?
                            .release
                            .try_send(())
                            .map_err(|e| e.to_string())?;
                    }
                    _ => return Err("unsupported worker owner message".into()),
                }
                context.reply(&message, "workers.changed", json!({"name":name}))
            })();
            if let Err(error) = result {
                context.error(&message, "worker-owner-failed", error);
            }
        }
    })
    .detach();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_worker_start_removes_only_its_own_registrations() {
        let host = Host::new_trusted("/test");
        // Failure on the second feed must also roll back the first feed.
        let (collision, inbox) = host
            .register(
                "/test/jobs/conflict/_events",
                true,
                description(),
                json!({}),
            )
            .unwrap();
        let before = json!(host.records());
        assert!(spawn(&host, "jobs/conflict").is_err());
        assert_eq!(json!(host.records()), before);
        assert!(
            !inbox.is_closed(),
            "pre-existing actors must survive rollback"
        );
        // A valid parent address can still be too long for either outbox.
        let name = format!("jobs/{}", "x".repeat(501));
        assert_eq!(host.address(&name).len(), 512);
        assert!(spawn(&host, &name).is_err());
        assert_eq!(json!(host.records()), before);

        host.remove(&collision.actor).unwrap();
        let worker = spawn(&host, "jobs/conflict").unwrap();
        smol::block_on(async {
            let (caller, _) = host
                .register("/test/caller", false, description(), json!({}))
                .unwrap();
            let response = caller
                .call(&worker.actor.actor.address, "health", json!({}), None)
                .await
                .unwrap();
            assert_eq!(response.message.kind, "healthy");
            host.remove(&caller.actor).unwrap();
        });
        host.remove(&worker.actor.actor).unwrap();
        for outbox in worker.outbox {
            host.remove(&outbox.actor).unwrap();
        }
    }
}
