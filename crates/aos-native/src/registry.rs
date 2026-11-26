//! An ordinary system actor reading records owned by the host, never target inboxes.
use crate::{
    outbox,
    runtime::{Context, Host, Result},
};
use aos_core::{Pattern, schema};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};

pub fn description() -> Value {
    schema::description(
        "registry",
        "Lists this host's actors and retrieves their current host-owned descriptions without contacting their inboxes.",
        BTreeMap::from([
            (
                "registry.list".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({}), &[]),
                    "List this host's current registered actors",
                ),
            ),
            (
                "registry.actors".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"actors":{"type":"array","items":schema::actor_ref()}}),
                        &["actors"],
                    ),
                    "Addresses usable in the requester's local host namespace",
                ),
            ),
            (
                "registry.describe".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({"address":{"type":"string"}}), &["address"]),
                    "Read one local actor's host-owned description",
                ),
            ),
            (
                "registry.description".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"actor":schema::actor_ref(),"description":schema::description_schema(),"authorization":{"type":"object"}}),
                        &["actor", "description"],
                    ),
                    "Latest accepted description and unchanged actor identity",
                ),
            ),
        ]),
    )
}
pub fn start(host: &Arc<Host>) -> Result<Arc<Context>> {
    crate::authorization::start(host)?;
    let (context, inbox) = host.register(
        &host.address("_registry"),
        true,
        description(),
        json!({"ownership":"host"}),
    )?;
    outbox::start(host, &context)?;
    let actor = context.clone();
    smol::spawn(async move {
        while let Ok(message) = inbox.recv().await {
            let result = (|| -> Result<()> {
                actor.validate(&message)?;
                if actor.common(&message)? {
                    return Ok(());
                }
                match message.message.kind.as_str() {
                    "registry.list" => {
                        let actors: Vec<_> = actor.host.records().into_iter().filter(|r| {
                            let resource = actor.host.authorization.resource(&r.actor);
                            actor.host.authorization.check(&message.from.id, "discover", &resource.id).allowed()
                        }).map(|r| r.actor).collect();
                        actor.reply(&message, "registry.actors", json!({"actors": actors}))
                    }
                    "registry.describe" => {
                        let address = message.message.payload["address"].as_str().unwrap();
                        let pattern = Pattern::parse(address)?;
                        if pattern.host != actor.host.namespace || !pattern.is_exact() {
                            return Err(
                                "registry lookup needs an exact actor on its own host".into()
                            );
                        }
                        let record = actor.host.record(address)?;
                        let resource = actor.host.authorization.resource(&record.actor);
                        actor.host.authorization.check(&message.from.id, "describe", &resource.id).require()?;
                        actor.reply(
                            &message,
                            "registry.description",
                            json!({"actor":record.actor,"description":record.description,"authorization":{"resource":resource}}),
                        )
                    }
                    _ => Err("unsupported registry message".into()),
                }
            })();
            if let Err(error) = result {
                actor.error(&message, "registry-failed", error);
            }
        }
    })
    .detach();
    Ok(context)
}

pub async fn lookup(caller: &Context, address: &str) -> Result<Value> {
    let host = Pattern::parse(address)?.host;
    Ok(caller
        .call(
            &format!("{host}/_registry"),
            "registry.describe",
            json!({"address":address}),
            None,
        )
        .await?
        .message
        .payload["description"]
        .clone())
}
