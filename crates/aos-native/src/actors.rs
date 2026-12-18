use crate::{
    outbox,
    runtime::{Context, Host, Result},
    transport::{self, ReadOptions},
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

pub type Outputs = Arc<Mutex<BTreeMap<String, Vec<u8>>>>;
pub type Timeline = Arc<Mutex<Vec<Envelope>>>;

pub fn with_client_protocol(mut description: Value) -> Value {
    for kind in [
        "get-state",
        "health",
        "subscribe",
        "unsubscribe",
        "state",
        "healthy",
        "subscribed",
        "unsubscribed",
        "error",
    ] {
        description["messages"][kind]["directions"] = json!(["incoming", "outgoing"]);
    }
    description
}

pub fn reader_description() -> Value {
    let mut extra = BTreeMap::from([
        (
            "read".into(),
            schema::definition(
                &["incoming"],
                schema::object(json!({"entry":{"type":"string","minLength":1}}), &[]),
                "Enumerate files, choose the requested entry or first sorted entry, resolve and consume its named stream",
            ),
        ),
        (
            "read-complete".into(),
            schema::definition(
                &["outgoing"],
                schema::object(
                    json!({"entry":{"type":"string"},"bytes":{"type":"integer","minimum":0}}),
                    &["entry", "bytes"],
                ),
                "Reader verified explicit end and byte counts",
            ),
        ),
        (
            "resolve".into(),
            schema::definition(
                &["outgoing"],
                schema::stream_ref(),
                "Resolve a named stream through the stream service",
            ),
        ),
        (
            "resolved".into(),
            schema::definition(
                &["incoming"],
                schema::object(
                    json!({"name":{"type":"string"},"endpoint":{"type":"string"}}),
                    &["name", "endpoint"],
                ),
                "Native adapter connection information",
            ),
        ),
    ]);
    for kind in ["list", "entries", "open", "stream"] {
        let mut definition = crate::filesystem::description()["messages"][kind].clone();
        definition["directions"] = if matches!(kind, "list" | "open") {
            json!(["outgoing"])
        } else {
            json!(["incoming"])
        };
        extra.insert(kind.into(), definition);
    }
    with_client_protocol(schema::description(
        "reader",
        "Reads filesystem bytes through a named stream, with inspectable progress and explicit terminal verification.",
        extra,
    ))
}

pub fn start_reader(
    host: &Arc<Host>,
    options: ReadOptions,
    filesystem: String,
) -> Result<(Arc<Context>, Outputs)> {
    let (context, inbox) = host.register(
        &host.address("reader"),
        false,
        reader_description(),
        json!({"phase":"idle","bytes":0,"completed":0,"lastError":null}),
    )?;
    outbox::start(host, &context)?;
    let outputs: Outputs = Arc::new(Mutex::new(BTreeMap::new()));
    let streams = format!("{}/_streams", aos_core::Pattern::parse(&filesystem)?.host);
    let stored = outputs.clone();
    let actor = context.clone();
    smol::spawn(async move {
        while let Ok(message) = inbox.recv().await {
            if let Err(error) = actor.validate(&message) { actor.error(&message, "invalid-message", error); continue; }
            match actor.common(&message) {
                Ok(true) => continue,
                Err(error) => { actor.error(&message, "invalid-subscription", error); continue; }
                Ok(false) => {}
            }
            if message.message.kind != "read" { actor.error(&message, "unexpected-response", "response has no pending request"); continue; }
            let completed = {
                let state = actor.state.lock().unwrap();
                if state["phase"] == "reading" { actor.error(&message, "busy", "reader already has a read in progress"); continue; }
                state["completed"].as_u64().unwrap()
            };
            actor.change_state(json!({"phase":"reading","bytes":0,"completed":completed,"entry":message.message.payload["entry"],"lastError":null}), &message);
            let actor = actor.clone(); let outputs = stored.clone(); let options = options.clone(); let filesystem=filesystem.clone(); let streams=streams.clone();
            smol::spawn(async move {
                let result: Result<(String, Vec<u8>)> = async {
                    let listed = actor.call(&filesystem, "list", json!({}), Some(&message)).await?;
                    let entries = listed.message.payload["entries"].as_array().ok_or("invalid entries reply")?;
                    let entry = match message.message.payload["entry"].as_str() {
                        Some(entry) => entry.to_owned(),
                        None => entries.first().and_then(Value::as_str).ok_or("folder contains no files")?.to_owned(),
                    };
                    if !entries.iter().any(|name| name == &entry) { return Err("selected entry not in the scoped listing".into()); }
                    let stream = actor.call(&filesystem, "open", json!({"entry":entry}), Some(&listed)).await?;
                    let resolved = actor.call(&streams, "resolve", stream.message.payload.clone(), Some(&stream)).await?;
                    let name = resolved.message.payload["name"].as_str().ok_or("missing stream name")?;
                    let endpoint = resolved.message.payload["endpoint"].as_str().ok_or("missing stream endpoint")?;
                    let bytes = transport::read_stream(endpoint, &actor.host.native_resource_name(name)?, options, |bytes| {
                        actor.change_state(json!({"phase":"reading","bytes":bytes,"completed":completed,"entry":entry,"lastError":null}), &message);
                    }).await?;
                    Ok((entry, bytes))
                }.await;
                match result {
                    Ok((entry, bytes)) => {
                        let count = bytes.len();
                        outputs.lock().unwrap().insert(entry.clone(), bytes);
                        actor.change_state(json!({"phase":"complete","bytes":count,"completed":completed + 1,"entry":entry,"lastError":null}), &message);
                        if let Err(error) = actor.reply(&message, "read-complete", json!({"entry":entry,"bytes":count})) { eprintln!("reader reply failed: {error}"); }
                    }
                    Err(error) => {
                        let mut state = actor.state.lock().unwrap().clone();
                        state["phase"] = json!("failed"); state["lastError"] = json!(error);
                        actor.change_state(state, &message);
                        actor.error(&message, "read-failed", error);
                    }
                }
            }).detach();
        }
    }).detach();
    Ok((context, outputs))
}

pub fn observer_description() -> Value {
    with_client_protocol(schema::description(
        "observer",
        "Independent actor that subscribes through a source outbox and records causal activity. It does not read file bytes.",
        BTreeMap::from([
            (
                "watch".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(
                        json!({"source":{"type":"string"},"feeds":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["state","events"]}}}),
                        &["source"],
                    ),
                    "Subscribe through the source outbox and await readiness",
                ),
            ),
            (
                "unwatch".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(json!({"source":{"type":"string"}}), &[]),
                    "Remove all feeds for one source, or every source when omitted",
                ),
            ),
            (
                "watching".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(json!({"active":{"type":"boolean"}}), &["active"]),
                    "Subscription transition completed",
                ),
            ),
            (
                "await-activity".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(
                        json!({"phase":{"type":"string"},"count":{"type":"integer","minimum":1}}),
                        &["phase", "count"],
                    ),
                    "Wait until a phase has been observed a specified number of times",
                ),
            ),
            (
                "await-state".into(),
                schema::definition(
                    &["incoming"],
                    schema::object(
                        json!({"source":{"type":"string"},"revision":{"type":"integer","minimum":1}}),
                        &["source", "revision"],
                    ),
                    "Wait until an explicit source state revision has been observed",
                ),
            ),
            (
                "state-observed".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"source":{"type":"string"},"revision":{"type":"integer","minimum":1}}),
                        &["source", "revision"],
                    ),
                    "State publication reached this observer",
                ),
            ),
            (
                "observed".into(),
                schema::definition(
                    &["outgoing"],
                    schema::object(
                        json!({"phase":{"type":"string"},"count":{"type":"integer"}}),
                        &["phase", "count"],
                    ),
                    "Observable readiness barrier",
                ),
            ),
            (
                "activity".into(),
                schema::definition(
                    &["incoming"],
                    schema::activity_schema(),
                    "Actor-reported filesystem activity forwarded by its outbox",
                ),
            ),
            (
                "state-changed".into(),
                schema::definition(
                    &["incoming", "outgoing"],
                    schema::state_delta_schema(),
                    "Inspectable source state delta",
                ),
            ),
        ]),
    ))
}

fn satisfy_waiters(
    context: &Context,
    counts: &BTreeMap<String, u64>,
    revisions: &BTreeMap<String, u64>,
    waiters: &mut Vec<crate::delivery::Delivery>,
) {
    waiters.retain(|request| {
        if request.message.kind == "await-state" {
            let source = request.message.payload["source"].as_str().unwrap();
            let revision = revisions.get(source).copied().unwrap_or(0);
            if revision >= request.message.payload["revision"].as_u64().unwrap() {
                let _ = context.reply(
                    request,
                    "state-observed",
                    json!({"source":source,"revision":revision}),
                );
                return false;
            }
            return true;
        }
        let phase = request.message.payload["phase"].as_str().unwrap();
        let count = counts.get(phase).copied().unwrap_or(0);
        if count >= request.message.payload["count"].as_u64().unwrap() {
            let _ = context.reply(request, "observed", json!({"phase":phase,"count":count}));
            false
        } else {
            true
        }
    });
}

pub fn start_observer(host: &Arc<Host>) -> Result<(Arc<Context>, Timeline)> {
    let (context, inbox) = host.register(
        &host.address("observer"),
        false,
        observer_description(),
        json!({"watching":false,"messages":0,"activityCounts":{}}),
    )?;
    outbox::start(host, &context)?;
    let timeline: Timeline = Arc::new(Mutex::new(Vec::new()));
    let recorded = timeline.clone();
    let actor = context.clone();
    smol::spawn(async move {
        let mut sources = BTreeMap::<String, Vec<aos_core::ActorRef>>::new();
        let mut counts = BTreeMap::<String, u64>::new();
        let mut revisions=BTreeMap::<String,u64>::new();
        let mut waiters = Vec::new();
        while let Ok(message) = inbox.recv().await {
            if let Err(error) = actor.validate(&message) { actor.error(&message, "invalid-message", error); continue; }
            let result: Result<()> = async {
                if actor.common(&message)? { return Ok(()); }
                match message.message.kind.as_str() {
                    "watch" => {
                        let target = message.message.payload["source"].as_str().unwrap().to_owned();
                        if sources.contains_key(&target) { return Err("already watching this source".into()); }
                        let feeds: Vec<String> = message.message.payload["feeds"].as_array().map(|a| a.iter().map(|v| v.as_str().unwrap().to_owned()).collect()).unwrap_or_else(|| vec!["state".into(),"events".into()]);
                        let mut subscriptions = Vec::new();
                        for feed in &feeds {
                            let suffix=if feed=="state" { "_state-changes" } else { "_events" };
                            let subscribed = actor.call(&format!("{target}/{suffix}"), "subscribe", json!({}), Some(&message)).await?;
                            subscriptions.push(subscribed.from);
                        }
                        sources.insert(target, subscriptions);
                        actor.mutate_state(&message, |s| s["watching"] = json!(true));
                        actor.reply(&message, "watching", json!({"active":true}))?;
                    }
                    "unwatch" => {
                        let targets: Vec<String> = message.message.payload["source"].as_str().map(|s| vec![s.into()]).unwrap_or_else(|| sources.keys().cloned().collect());
                        for target in targets {
                            if let Some(feeds)=sources.get(&target) {
                                for feed in feeds {
                                    if let Err(error) = actor.call(feed, "unsubscribe", json!({}), Some(&message)).await
                                        && error != aos_core::ACTOR_GONE {return Err(error);}
                                }
                            }
                            sources.remove(&target);
                        }
                        actor.mutate_state(&message, |s| s["watching"] = json!(!sources.is_empty()));
                        actor.reply(&message, "watching", json!({"active":false}))?;
                    }
                    "await-activity" | "await-state" => {
                        if waiters.len() >= 32 { return Err("observer waiter limit reached".into()); }
                        waiters.push(message.clone());
                        satisfy_waiters(&actor, &counts, &revisions, &mut waiters);
                    }
                    "activity" | "state-changed" => {
                        if !sources.contains_key(&message.from.address) { return Err("publication is not from the observed source".into()); }
                        if message.message.kind == "activity" {
                            let phase = message.message.payload["phase"].as_str().unwrap().to_owned();
                            *counts.entry(phase.clone()).or_default() += 1;
                            println!("OBSERVE {phase}: {} | requester={} correlation={} cause={}", message.message.payload["detail"].as_str().unwrap(), message.message.payload["requester"]["address"].as_str().unwrap(), message.correlation, message.causation.as_deref().unwrap_or("none"));
                        } else {
                            revisions.insert(message.from.address.clone(),message.message.payload["revision"].as_u64().unwrap());
                            println!("OBSERVE state-changed: {} | source={} correlation={} cause={}", message.message.payload, message.from.address, message.correlation, message.causation.as_deref().unwrap_or("none"));
                        }
                        {
                            let mut timeline = recorded.lock().unwrap();
                            if timeline.len() == 4096 { timeline.remove(0); }
                            timeline.push(message.envelope());
                            actor.change_state(json!({"watching":!sources.is_empty(),"messages":timeline.len(),"activityCounts":counts}), &message);
                        }
                        satisfy_waiters(&actor, &counts, &revisions, &mut waiters);
                    }
                    _ => return Err("unexpected observer message".into()),
                }
                Ok(())
            }.await;
            if let Err(error) = result { actor.error(&message, "observer-failed", error); }
        }
    }).detach();
    Ok((context, timeline))
}
