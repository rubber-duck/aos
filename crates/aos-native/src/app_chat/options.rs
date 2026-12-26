//! The authenticated factory owns the cache. Discovery never runs on page
//! load, during connection health checks, or while listing conversations.
use super::{Chat, Entry, Slot, now};
use crate::runtime::{Result, deadline};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Cache {
    expires: Option<Instant>,
    options: Value,
}

impl Cache {
    pub async fn get(&mut self, chat: &Chat, provider: &Entry, refresh: bool) -> &Value {
        if !refresh && self.expires.is_some_and(|t| t > Instant::now()) {
            return &self.options;
        }
        let slot = &chat.slots[&provider.id];
        let mut options = if slot.discovery.is_some() {
            query(chat, slot, &provider.id)
                .await
                .unwrap_or_else(|_| json!({"status":"unavailable"}))
        } else {
            // Static providers expose their operator-configured settings through
            // the same interface, including fixed provider defaults.
            let default = provider
                .efforts
                .iter()
                .find(|effort| *effort == "high")
                .unwrap_or(&provider.efforts[0]);
            let models: Vec<_> = provider
                .models
                .iter()
                .map(|id| json!({"id": id, "efforts": provider.efforts, "defaultEffort": default}))
                .collect();
            json!({"status":"ready","models":models})
        };
        options["fetchedAt"] = json!(now());
        // A list that only has the provider's default is worth another try.
        let seconds = if options["status"] == "ready" && options["listed"] != false {
            300
        } else {
            10
        };
        self.expires = Some(Instant::now() + Duration::from_secs(seconds));
        self.options = options;
        &self.options
    }
}

pub(super) fn allows(options: &Value, payload: &Value) -> bool {
    options["models"].as_array().is_some_and(|models| {
        models.iter().any(|m| {
            m["id"] == payload["model"]
                && m["efforts"]
                    .as_array()
                    .is_some_and(|efforts| efforts.contains(&payload["effort"]))
        })
    })
}

async fn query(chat: &Chat, slot: &Slot, provider: &str) -> Result<Value> {
    let build = slot.discovery.as_ref().ok_or("Missing provider catalog")?;
    let host = &chat.runtime;
    let address = &host.driver.host.address(&format!("{provider}/catalog"));
    host.service
        .spawn_scoped(
            address.to_owned(),
            build.clone(),
            json!({"processService":host.driver.host.address("os/process"),"fixture":chat.fixture}),
            host.backend.clone(),
            slot.profiles.clone(),
            None,
        )
        .await?;
    let actor = host.service.context(address)?.actor.clone();
    let result = deadline(
        Duration::from_secs(12),
        host.driver
            .call(address, "provider.options", json!({}), None),
    )
    .await;
    host.service.stop(address).await?;
    let reply = result?;
    if reply.from != actor
        || reply.message.kind != "provider.options.result"
        || !reply.message.payload.is_object()
    {
        return Err("Invalid provider metadata".into());
    }
    Ok(reply.message.payload)
}
