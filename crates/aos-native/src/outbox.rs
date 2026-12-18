use crate::runtime::{Context, Host, Receipts, Result};
use aos_core::{ActorRef, FeedKind, Observers, schema};
use futures_util::FutureExt;
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// An ordinary actor. Publications are accepted only from its registered source.
pub fn start(host: &Arc<Host>, source: &Arc<Context>) -> Result<Vec<Arc<Context>>> {
    let mut started: Vec<Arc<Context>> = Vec::new();
    for kind in [FeedKind::State, FeedKind::Events] {
        match start_feed(host, source, kind) {
            Ok(context) => started.push(context),
            Err(error) => {
                for context in started {
                    // Removal closes the inbox and ends its task. Actor identity
                    // protects a replacement if another owner already removed it.
                    let _ = host.remove(&context.actor);
                }
                return Err(error);
            }
        }
    }
    Ok(started)
}
fn start_feed(host: &Arc<Host>, source: &Arc<Context>, kind: FeedKind) -> Result<Arc<Context>> {
    let mut extra = BTreeMap::new();
    for (name, message) in source.description()?["messages"].as_object().unwrap() {
        if (if kind == FeedKind::State {
            name == "state-changed"
        } else {
            name != "state-changed"
        }) && message["directions"]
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
    let publication_kinds = extra
        .keys()
        .cloned()
        .collect::<std::collections::BTreeSet<_>>();
    let mut description = schema::description(
        "outbox",
        "Ordinary observation actor; incoming publications are source-only. Subscribe acknowledges upstream readiness; no initial snapshot.",
        extra,
    );
    for kind in ["subscribe", "unsubscribe"] {
        description["messages"][kind]["directions"] = json!(["incoming", "outgoing"]);
    }
    let (context, inbox) = host.register(
        &format!("{}/{}", source.actor.address, kind.suffix()),
        true,
        description,
        json!({"observers":0,"upstreamActive":false,"dropped":0}),
    )?;
    let source_actor = source.actor.clone();
    host.authorization.observe(
        &source_actor,
        &context.actor,
        &context.actor,
        publication_kinds.clone(),
    );
    smol::spawn(run(context.clone(), inbox, source_actor, publication_kinds)).detach();
    Ok(context)
}

async fn run(
    context: Arc<Context>,
    inbox: crate::delivery::Inbox,
    source_actor: ActorRef,
    publication_kinds: std::collections::BTreeSet<String>,
) {
    let mut observers = Observers::default();
    let mut receipts = Receipts::<ActorRef>::new();
    let remove = |observers: &mut Observers, observer: &ActorRef| {
        observers.remove(observer);
        context
            .host
            .authorization
            .unobserve(observer, &context.actor);
    };
    let failed = |observers: &mut Observers, observer: &ActorRef, error: String| {
        if error == aos_core::ACTOR_GONE {
            remove(observers, observer);
        } else {
            context.dropped.fetch_add(1, Ordering::Relaxed);
        }
    };
    let authorized = |observer: &ActorRef| {
        context.host.owner_present(observer)
            && context
                .host
                .authorization
                .require_message(&observer.id, &context.actor, "subscribe")
                .is_ok()
    };
    let mut upstream = false;
    loop {
        // Register before checking so a concurrent revocation also wakes
        // this loop. Inactive outboxes need no policy listener.
        let policy = context.host.authorization.policy.listen();
        for observer in observers.members() {
            if !authorized(&observer) {
                remove(&mut observers, &observer);
            }
        }
        if upstream && observers.is_empty() {
            let _ = context
                .call(&source_actor, "unsubscribe", json!({}), None)
                .await;
            upstream = false;
        }
        // Outboxes have no outbox of their own. Retirements also update
        // inspection state when no publication caused the change.
        {
            let mut state = context.state.lock().unwrap();
            let next = json!({"observers":observers.len(),"upstreamActive":upstream,"dropped":context.dropped.load(Ordering::Relaxed)});
            if *state != next {
                *state = next;
                context.revision.fetch_add(1, Ordering::Relaxed);
            }
        }
        let message = if observers.is_empty() && receipts.is_empty() {
            drop(policy);
            inbox.recv().await
        } else {
            futures_util::select! {
                message = inbox.recv().fuse() => message,
                _ = policy.fuse() => continue,
                (observer, result) = receipts.next().fuse() => {
                    if let Err(error) = result {
                        failed(&mut observers, &observer, error);
                    }
                    continue;
                }
            }
        };
        let Ok(message) = message else { break };
        if let Err(error) = context.validate(&message) {
            context.error(&message, "invalid-message", error);
            continue;
        }
        if message.from == source_actor
            && message.reply_to.is_none()
            && !matches!(
                message.message.kind.as_str(),
                "get-state" | "health" | "subscribe" | "unsubscribe"
            )
        {
            for observer in observers.members() {
                if !authorized(&observer) {
                    remove(&mut observers, &observer);
                    continue;
                }
                let forwarded = message.envelope().for_actor(&observer);
                match context.host.begin_delivery(forwarded) {
                    Ok(None) => (),
                    Ok(Some(receipt)) => receipts.track(observer, receipt),
                    Err(error) => failed(&mut observers, &observer, error),
                }
            }
            continue;
        }
        let result: Result<()> = async {
            match message.message.kind.as_str() {
                "subscribe" => {
                    if observers.is_empty() {
                        context
                            .call(&source_actor, "subscribe", json!({}), Some(&message))
                            .await?;
                        upstream = true;
                    }
                    observers.add(message.from.clone());
                    context.host.authorization.observe(
                        &source_actor,
                        &message.from,
                        &context.actor,
                        publication_kinds.clone(),
                    );
                    context.reply(&message, "subscribed", json!({"active":true}))?;
                }
                "unsubscribe" => {
                    remove(&mut observers, &message.from);
                    if upstream && observers.is_empty() {
                        context
                            .call(&source_actor, "unsubscribe", json!({}), Some(&message))
                            .await?;
                        upstream = false;
                    }
                    context.reply(&message, "unsubscribed", json!({"active":false}))?;
                }
                "get-state" | "health" => {
                    context.common(&message)?;
                }
                _ => return Err("publication must come from this outbox's source".into()),
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            context.error(&message, "outbox-failed", error);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::deadline;
    use std::time::Duration;

    #[test]
    fn idle_subscription_ends_when_the_local_observer_retires() -> Result<()> {
        smol::block_on(deadline(Duration::from_secs(3), async {
            let host = Host::new("/local");
            let description =
                schema::description("test", "Subscription lifecycle", Default::default());
            let (source, inbox) =
                host.register("/local/source", false, description.clone(), json!({}))?;
            let feeds = start(&host, &source)?;
            let (observer, _observer_inbox) =
                host.register("/local/observer", false, description.clone(), json!({}))?;
            let caller = observer.clone();
            let feed = feeds[0].actor.clone();
            let subscribe =
                smol::spawn(async move { caller.call(&feed, "subscribe", json!({}), None).await });
            let attach = inbox.recv().await?;
            assert_eq!(attach.message.kind, "subscribe");
            assert_eq!(attach.to_id.as_ref(), Some(&source.actor.id));
            source.common(&attach)?;
            subscribe.await?;
            host.remove(&observer.actor)?;
            let (_replacement, replacement_inbox) =
                host.register("/local/observer", false, description, json!({}))?;
            let detach = inbox.recv().await?;
            assert_eq!(detach.message.kind, "unsubscribe");
            assert_eq!(detach.from, attach.from);
            source.common(&detach)?;
            assert_eq!(source.state_view()["observation"]["state"], false);
            assert!(replacement_inbox.try_recv().is_err());
            Ok(())
        }))
    }
}
