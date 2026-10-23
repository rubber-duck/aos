use crate::runtime::{Context, Host, Result};
use aos_core::{Observers, schema};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;

/// An ordinary actor. Publications are accepted only from its registered source.
pub fn start(host: &Arc<Host>, source: &Arc<Context>) -> Result<Arc<Context>> {
    let mut extra = BTreeMap::new();
    for (name, message) in source.description()?["messages"].as_object().unwrap() {
        if message["directions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d == "outgoing")
        {
            extra.insert(
                name.clone(),
                schema::definition(
                    &["incoming", "outgoing"],
                    message["schema"].clone(),
                    "Source-only publication forwarded unchanged to observers",
                ),
            );
        }
    }
    let mut description = schema::description(
        "outbox",
        "Ordinary observation actor; incoming publications are source-only. Subscribe acknowledges upstream readiness; no initial snapshot.",
        extra,
    );
    for kind in ["subscribe", "unsubscribe"] {
        description["messages"][kind]["directions"] = json!(["incoming", "outgoing"]);
    }
    let (context, inbox) = host.register(
        &format!("{}/_outbox", source.actor.address),
        true,
        description,
        json!({"observers":0,"upstreamActive":false,"dropped":0}),
    )?;
    let source_actor = source.actor.clone();
    let retained = context.clone();
    smol::spawn(async move {
        let mut observers = Observers::default();
        let mut dropped = 0u64;
        while let Ok(message) = inbox.recv().await {
            if let Err(error) = context.validate(&message) {
                context.error(&message, "invalid-message", error);
                continue;
            }
            if message.from == source_actor && message.reply_to.is_none() && !matches!(message.message.kind.as_str(), "get-state" | "health" | "subscribe" | "unsubscribe") {
                for observer in observers.members() {
                    let mut forwarded = message.clone();
                    forwarded.to = observer.address;
                    if context.host.route(forwarded, None).is_err() { dropped += 1; context.dropped.fetch_add(1, std::sync::atomic::Ordering::Relaxed); }
                }
                *context.state.lock().unwrap() = json!({"observers":observers.len(),"upstreamActive":!observers.is_empty(),"dropped":dropped});
                continue;
            }
            let result: Result<()> = async {
                match message.message.kind.as_str() {
                    "subscribe" => {
                        if observers.is_empty() {
                            context.call(&source_actor.address, "subscribe", json!({}), Some(&message)).await?;
                        }
                        observers.add(message.from.clone());
                        *context.state.lock().unwrap() = json!({"observers":observers.len(),"upstreamActive":true,"dropped":dropped});
                        context.reply(&message, "subscribed", json!({"active":true}))?;
                    }
                    "unsubscribe" => {
                        let was_active = !observers.is_empty();
                        observers.remove(&message.from);
                        if was_active && observers.is_empty() {
                            context.call(&source_actor.address, "unsubscribe", json!({}), Some(&message)).await?;
                        }
                        *context.state.lock().unwrap() = json!({"observers":observers.len(),"upstreamActive":!observers.is_empty(),"dropped":dropped});
                        context.reply(&message, "unsubscribed", json!({"active":false}))?;
                    }
                    "get-state" | "health" => { context.common(&message)?; }
                    _ => return Err("publication must come from this outbox's source".into()),
                }
                Ok(())
            }.await;
            if let Err(error) = result { context.error(&message, "outbox-failed", error); }
        }
    }).detach();
    Ok(retained)
}
