//! An ordinary system actor reading records owned by the host, never target inboxes.
pub(crate) mod search;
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
                "registry.search".into(),
                schema::definition(
                    &["incoming"],
                    search::schema(true),
                    "Find visible local actors by prefix, actorType, accepts or text. Repeat the query with cursor for the next page.",
                ),
            ),
            (
                "registry.matches".into(),
                schema::definition(
                    &["outgoing"],
                    json!({"type":"object"}),
                    "Bounded matches and an optional cursor",
                ),
            ),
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
                    schema::object(
                        json!({"address":{"type":"string"},"action":{"type":"string","minLength":1}}),
                        &["address"],
                    ),
                    "Read a local actor description, optionally restricted to one incoming action",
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
        let mut pages=search::Pages::default();
        while let Ok(message) = inbox.recv().await {
            let result = (|| -> Result<()> {
                actor.validate(&message)?;
                if actor.common(&message)? {
                    return Ok(());
                }
                match message.message.kind.as_str() {
                    "registry.search" => {
                        let page=pages.actors(&actor.host,&message.from.id,&message.message.payload)?;
                        actor.reply(&message,"registry.matches",page)
                    }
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
                        let mut record = actor.host.record(address)?;
                        let resource = actor.host.authorization.resource(&record.actor);
                        actor.host.authorization.check(&message.from.id, "describe", &resource.id).require()?;
                        if let Some(action) = message.message.payload["action"].as_str() {
                            let messages = record.description["messages"].as_object_mut().ok_or("Missing description")?;
                            messages.retain(|name,definition| name == action && definition["directions"].as_array().is_some_and(|directions| directions.iter().any(|d| d == "incoming")));
                            if messages.is_empty() {
                                return Err("Unknown incoming action".into());
                            }
                        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::actor_role;

    #[test]
    fn search_pages_are_scoped_live_and_do_not_contact_actors() {
        smol::block_on(async {
            let host = Host::new("/local");
            let registry = start(&host).unwrap();
            let make = |address: &str| {
                host.register_with_authority(
                    address,
                    false,
                    schema::description(
                        "panel",
                        "A diagram",
                        BTreeMap::from([(
                            "draw".into(),
                            schema::definition(
                                &["incoming"],
                                json!({"type":"object"}),
                                "Show a diagram",
                            ),
                        )]),
                    ),
                    json!({}),
                    false,
                )
                .unwrap()
            };
            let (caller, _) = make("/local/caller");
            let (other, _) = make("/local/other");
            let grant = |target: &Context, name: &str, actions: &[&str], who: &Context| {
                actor_role(&host, &target.actor, name, actions)
                    .unwrap()
                    .install(
                        &mut host.authorization.policy.lock().unwrap(),
                        &who.actor.id,
                    )
                    .unwrap()
            };
            grant(
                &registry,
                "search",
                &["registry.search", "registry.describe"],
                &caller,
            );
            grant(&registry, "other", &["registry.search"], &other);
            let (a, ia) = make("/local/panel-a");
            let (b, ib) = make("/local/panel-b");
            let (hidden, _) = make("/local/panel-0");
            grant(&hidden, "name", &["discover"], &caller);
            grant(&a, "read", &["discover", "describe"], &caller);
            let binding = grant(&b, "read", &["discover", "describe"], &caller);
            let mut query = json!({"prefix":"/local/panel-","actorType":"panel","accepts":"draw","text":"diagram","limit":1});
            let search = |p: Value| caller.call(&registry.actor, "registry.search", p, None);
            let page = search(query.clone()).await.unwrap().message.payload;
            assert_eq!(page["matches"].as_array().unwrap().len(), 1);
            assert_eq!(page["matches"][0]["actor"], json!(a.actor));
            assert!(page["cursor"].is_string());
            query["cursor"] = page["cursor"].clone();
            assert!(
                other
                    .call(&registry.actor, "registry.search", query.clone(), None)
                    .await
                    .is_err()
            );
            let mut changed = query.clone();
            changed["text"] = json!("draw");
            assert!(search(changed).await.is_err());
            host.authorization
                .policy
                .lock()
                .unwrap()
                .revoke_authorized("$host", &binding.id, true)
                .unwrap();
            let page = search(query).await.unwrap().message.payload;
            assert_eq!(page, json!({"matches":[],"cursor":null}));
            let detail = caller
                .call(
                    &registry.actor,
                    "registry.describe",
                    json!({"address":a.actor.address,"action":"draw"}),
                    None,
                )
                .await
                .unwrap();
            let messages = detail.message.payload["description"]["messages"]
                .as_object()
                .unwrap();
            assert_eq!(messages.len(), 1);
            assert!(messages.contains_key("draw"));
            assert!(ia.try_recv().is_err() && ib.try_recv().is_err());
        });
    }

    #[test]
    fn exact_action_precedes_text_and_pages_stay_small() {
        let host = Host::new_trusted("/local");
        let (caller, _) = host
            .register("/local/caller", false, description(), json!({}))
            .unwrap();
        for n in 0..201 {
            let kind = if n == 200 { "draw" } else { "paint" };
            host.register(
                &format!("/local/worker-{n:03}"),
                false,
                schema::description(
                    "test",
                    "Workers",
                    BTreeMap::from([(
                        kind.into(),
                        schema::definition(&["incoming"], json!({}), "Draw a diagram"),
                    )]),
                ),
                json!({}),
            )
            .unwrap();
        }
        let page = search::Pages::default()
            .actors(&host, &caller.actor.id, &json!({"text":"draw","limit":5}))
            .unwrap();
        assert_eq!(page["matches"][0]["action"], "draw");
        assert_eq!(page["matches"].as_array().unwrap().len(), 5);
        assert!(page.to_string().len() < 2048);
    }
}
