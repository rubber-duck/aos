//! Named data/media resources and native connection ownership.
pub mod queue;
#[cfg(test)]
mod tests;
pub mod webrtc;
use crate::{
    filesystem::Streams,
    runtime::{Context, Result},
};
use aos_core::{ActorRef, Envelope, media::Contract};
use queue::{End, Queue};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

pub struct Resource {
    _owner_watch: Option<Arc<crate::registry::owners::Interest>>,
    pub queue: Arc<Queue>,
    pub owner: ActorRef,
    pub producer: ActorRef,
    pub action: String,
    pub access: &'static str,
    pub claimed: AtomicBool,
}
impl Resource {
    pub fn lease(self: &Arc<Self>) -> Result<Lease> {
        if self.claimed.swap(true, Ordering::AcqRel) {
            return Err("endpoint already connected; fan-out requires another endpoint".into());
        }
        Ok(Lease(self.clone()))
    }
}
pub struct Lease(Arc<Resource>);
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.claimed.store(false, Ordering::Release);
    }
}
type Link = (ActorRef, smol::Task<()>, Arc<Queue>, Arc<Queue>);
#[derive(Default)]
pub struct Media {
    cleanup: Arc<event_listener::Event>,
    pub resources: Mutex<BTreeMap<String, Arc<Resource>>>,
    rtc: Mutex<BTreeMap<String, (ActorRef, Arc<webrtc::Rtc>)>>,
    links: Mutex<BTreeMap<String, Link>>,
    next: AtomicU64,
    creating: smol::lock::Mutex<()>,
}
impl Drop for Media {
    fn drop(&mut self) {
        self.cleanup.notify(usize::MAX);
    }
}
impl Media {
    pub fn register_many(
        &self,
        ctx: &Context,
        owner: &ActorRef,
        producer: &ActorRef,
        action: &str,
        endpoints: &[(Arc<Queue>, &'static str)],
    ) -> Result<Vec<String>> {
        let mut resources = self.resources.lock().unwrap();
        if resources.len() + endpoints.len() > 256 {
            return Err("media resource capacity reached".into());
        }
        let mut names = Vec::new();
        for (queue, access) in endpoints {
            queue.on_end(self.cleanup.clone());
            let name = ctx.host.address(&format!(
                "_streams/media-{}",
                self.next.fetch_add(1, Ordering::Relaxed)
            ));
            resources.insert(
                name.clone(),
                Arc::new(Resource {
                    _owner_watch: ctx.host.watch_owner(owner),
                    queue: queue.clone(),
                    owner: owner.clone(),
                    producer: producer.clone(),
                    action: action.into(),
                    access,
                    claimed: AtomicBool::new(false),
                }),
            );
            names.push(name);
        }
        self.cleanup.notify(usize::MAX);
        Ok(names)
    }
    pub fn resource(&self, name: &str) -> Result<Arc<Resource>> {
        self.resources
            .lock()
            .unwrap()
            .get(name)
            .cloned()
            .ok_or("unknown media resource".into())
    }
    pub fn remove(&self, name: &str, end: End) {
        if let Some(resource) = self.resources.lock().unwrap().remove(name) {
            resource.queue.end(end);
        }
    }
    pub fn check(&self, ctx: &Context, name: &str, caller: &ActorRef) -> Result<Arc<Resource>> {
        if !ctx.host.owner_present(caller) {
            return Err("PermissionDenied: stream owner is no longer present".into());
        }
        let r = self.resource(name)?;
        let admin = ctx
            .host
            .authorization
            .policy
            .lock()
            .unwrap()
            .is_admin(&caller.id);
        if r.owner != *caller && !admin {
            return Err("PermissionDenied: side channel belongs to another caller".into());
        }
        ctx.host
            .authorization
            .require_host(&caller.id, "stream.transfer")?;
        ctx.host
            .authorization
            .require_message(&caller.id, &r.producer, &r.action)?;
        Ok(r)
    }
    pub async fn shutdown(&self) {
        let links = std::mem::take(&mut *self.links.lock().unwrap());
        for (_, (_, task, a, b)) in links {
            a.end(End::Closed);
            b.end(End::Closed);
            task.cancel().await;
        }
        let sessions = std::mem::take(&mut *self.rtc.lock().unwrap());
        for (_, (_, rtc)) in sessions {
            let _ = rtc.close().await;
        }
        let resources = std::mem::take(&mut *self.resources.lock().unwrap());
        for (_, r) in resources {
            r.queue.end(End::Closed);
        }
    }
    pub fn watch(streams: &Arc<Streams>) {
        let weak = Arc::downgrade(streams);
        smol::spawn(async move {
            loop {
                let Some(streams) = weak.upgrade() else {
                    break;
                };
                // Arm both listeners before the scan so a concurrent close,
                // registration or revocation always triggers another pass.
                let resources = streams.media.cleanup.listen();
                let policy = streams.context.host.authorization.policy.listen();
                let invalid: Vec<_> = streams
                    .media
                    .resources
                    .lock()
                    .unwrap()
                    .iter()
                    .filter_map(|(name, r)| {
                        let auth = &streams.context.host.authorization;
                        (r.queue.terminal().is_some_and(|e| e != End::Finished)
                            || !streams.context.host.owner_present(&r.owner)
                            || auth.require_host(&r.owner.id, "stream.transfer").is_err()
                            || auth
                                .require_message(&r.owner.id, &r.producer, &r.action)
                                .is_err())
                        .then(|| {
                            let end = r
                                .queue
                                .terminal()
                                .filter(|e| *e != End::Finished)
                                .unwrap_or(End::Revoked);
                            (name.clone(), end)
                        })
                    })
                    .collect();
                for (name, end) in invalid {
                    streams.media.remove(&name, end);
                }
                let dead: Vec<_> = streams
                    .media
                    .rtc
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|&(_id, (owner, rtc))| {
                        !streams.context.host.owner_present(owner)
                            || streams
                                .context
                                .host
                                .authorization
                                .require_host(&owner.id, "stream.transfer")
                                .is_err()
                            || streams
                                .context
                                .host
                                .authorization
                                .require_message(
                                    &owner.id,
                                    &streams.context.actor,
                                    "stream.webrtc.open",
                                )
                                .is_err()
                            || rtc.incoming.terminal().is_some_and(|e| e != End::Finished)
                            || rtc.outgoing.terminal().is_some_and(|e| e != End::Finished)
                    })
                    .map(|(id, (_owner, _rtc))| id.clone())
                    .collect();
                for id in dead {
                    let session = streams.media.rtc.lock().unwrap().remove(&id);
                    if let Some((_, rtc)) = session {
                        let _ = rtc.close().await;
                    }
                }
                drop(streams);
                smol::future::race(resources, policy).await;
            }
        })
        .detach();
    }
    /// A peer has one local owner. The first loss after connection is terminal
    /// for the watched voice transport. Queue failure also ends a pending setup.
    fn watch_peer(ctx: Arc<Context>, owner: ActorRef, session: String, peer: Arc<webrtc::Rtc>) {
        smol::spawn(async move {
            let publish = |connected: bool| {
                // Withdraw readiness on revocation. A terminal invalidation contains
                // only the owner's original session ID and clears the local device.
                if connected {
                    ctx.host
                        .authorization
                        .require_host(&owner.id, "stream.transfer")?;
                    ctx.host.authorization.require_message(
                        &owner.id,
                        &ctx.actor,
                        "stream.webrtc.open",
                    )?;
                }
                let mut change = json!({"session":session,"connected":connected});
                if let Some(reason) = peer.failure().filter(|_| !connected) {
                    change["reason"] = json!(reason);
                }
                let message = ctx.host.envelope(
                    &ctx.actor,
                    &owner,
                    "stream.webrtc.changed",
                    change,
                    None,
                    false,
                );
                ctx.host.route(message, None)
            };
            if peer.wait_connected().await.is_ok() {
                if publish(true).is_err() {
                    let _ = peer.close().await;
                    let _ = publish(false);
                    return;
                }
                peer.wait_disconnected().await;
            }
            let _ = publish(false);
        })
        .detach();
    }
    pub fn descriptions() -> BTreeMap<String, Value> {
        let mut result = BTreeMap::new();
        result.insert(
            "stream.webrtc.changed".into(),
            aos_core::schema::definition(
                &["outgoing"],
                aos_core::schema::object(
                    json!({"session":{"type":"string"},"connected":{"type":"boolean"},"reason":{"type":"string"}}),
                    &["session", "connected"],
                ),
                "Local peer readiness or terminal loss, only for the opening actor instance",
            ),
        );
        result.insert(
            "activity".into(),
            aos_core::schema::definition(
                &["outgoing"],
                aos_core::schema::activity_schema(),
                "Stream lifecycle and negotiation outcomes",
            ),
        );
        for (name, description) in [
            (
                "stream.create",
                "Create bounded in-memory source/sink endpoints with an explicit contract",
            ),
            (
                "stream.describe",
                "Inspect a named endpoint, negotiated contract and buffer statistics",
            ),
            (
                "stream.open",
                "Negotiate exact supported format and obtain a one-use binary transport ticket",
            ),
            (
                "stream.connect",
                "Connect compatible local source and sink; native pump, no JSON payloads",
            ),
            (
                "stream.finish",
                "Finish local production; buffered payloads drain before explicit EOF",
            ),
            ("stream.close", "Abort a named endpoint or connection"),
            (
                "stream.webrtc.open",
                "Create a WebRTC peer, named inbound/outbound resources and an SDP offer or answer",
            ),
            (
                "stream.webrtc.answer",
                "Apply remote SDP answer to an offered WebRTC session",
            ),
            ("stream.webrtc.status", "Inspect connection readiness"),
        ] {
            let string = json!({"type":"string","minLength":1});
            let contract = aos_core::media::contract_schema();
            let sdp = |kind| {
                aos_core::schema::object(
                    json!({"type":{"const":kind},"sdp":string}),
                    &["type", "sdp"],
                )
            };
            let (properties, required): (Value, &[&str]) = match name {
                "stream.create" => (json!({"contract":contract}), &["contract"]),
                "stream.describe" | "stream.finish" => (json!({"name":string}), &["name"]),
                "stream.open" => (
                    json!({"name":string,"access":{"enum":["read","write"]},"accept":{"type":"array","minItems":1,"maxItems":16,"items":contract}}),
                    &["name", "access", "accept"],
                ),
                "stream.connect" => (json!({"source":string,"sink":string}), &["source", "sink"]),
                "stream.close" => (json!({"name":string,"connection":string}), &[]),
                "stream.webrtc.open" => (
                    json!({"contract":contract,"offer":sdp("offer"),"watch":{"type":"boolean"}}),
                    &["contract"],
                ),
                "stream.webrtc.answer" => (
                    json!({"session":string,"sdp":sdp("answer")}),
                    &["session", "sdp"],
                ),
                "stream.webrtc.status" => (json!({"session":string}), &["session"]),
                _ => unreachable!(),
            };
            let mut payload = aos_core::schema::object(properties, required);
            if name == "stream.close" {
                payload["oneOf"] = json!([{"required":["name"],"not":{"required":["connection"]}},{"required":["connection"],"not":{"required":["name"]}}]);
            }
            result.insert(
                name.into(),
                aos_core::schema::definition(&["incoming"], payload, description),
            );
        }
        result.insert(
            "stream.result".into(),
            aos_core::schema::definition(
                &["outgoing"],
                json!({"type":"object"}),
                "Negotiated contract, resource names, state or adapter signaling",
            ),
        );
        result
    }
    pub async fn handle(
        streams: &Arc<Streams>,
        ctx: &Arc<Context>,
        request: &Envelope,
    ) -> Result<Value> {
        let media = &streams.media;
        let args = &request.message.payload;
        let text = |key: &str| args[key].as_str().ok_or_else(|| format!("missing {key}"));
        let caller = &request.from;
        ctx.host
            .authorization
            .require_host(&caller.id, "stream.transfer")?;
        match request.message.kind.as_str() {
            "stream.create" => {
                let contract: Contract =
                    serde_json::from_value(args["contract"].clone()).map_err(|e| e.to_string())?;
                let queue = Queue::new(contract.clone())?;
                let mut endpoints = vec![(queue.clone(), "read"), (queue, "write")];
                if matches!(contract, Contract::Data { .. }) {
                    let reverse = Queue::new(contract.clone())?;
                    endpoints.extend([(reverse.clone(), "read"), (reverse, "write")]);
                }
                let names =
                    media.register_many(ctx, caller, &ctx.actor, "stream.create", &endpoints)?;
                let (source, sink) = (&names[0], &names[1]);
                if matches!(contract, Contract::Data { .. }) {
                    let (reverse_source, reverse_sink) = (&names[2], &names[3]);
                    return Ok(
                        json!({"a":{"source":{"name":source},"sink":{"name":reverse_sink}},"b":{"source":{"name":reverse_source},"sink":{"name":sink}},"contract":contract}),
                    );
                }
                Ok(json!({"source":{"name":source},"sink":{"name":sink},"contract":contract}))
            }
            "stream.describe" | "stream.open" | "stream.finish" => {
                let name = text("name")?;
                let r = media.check(ctx, name, caller)?;
                if request.message.kind == "stream.finish" {
                    if r.access != "write" {
                        return Err("finish requires a sink".into());
                    }
                    r.queue.end(End::Finished);
                    return Ok(json!({"finished":true}));
                }
                if request.message.kind == "stream.open" {
                    if text("access")? != r.access {
                        return Err("endpoint access mismatch".into());
                    }
                    let accept: Vec<Contract> = serde_json::from_value(args["accept"].clone())
                        .map_err(|e| e.to_string())?;
                    if !accept.iter().any(|c| c == &r.queue.contract) {
                        return Err("no common configuration; no implicit conversion".into());
                    }
                    return Ok(
                        json!({"name":name,"contract":r.queue.contract,"access":r.access,"endpoint":streams.endpoint,"ticket":streams.access_ticket(name,caller)?}),
                    );
                }
                Ok(
                    json!({"name":name,"contract":r.queue.contract,"access":r.access,"stats":r.queue.stats()}),
                )
            }
            "stream.connect" => {
                if media.links.lock().unwrap().len() >= 128 {
                    return Err("stream connection capacity reached".into());
                }
                let source = text("source")?.to_string();
                let sink = text("sink")?.to_string();
                let a = media.check(ctx, &source, caller)?;
                let b = media.check(ctx, &sink, caller)?;
                if a.access != "read" || b.access != "write" || Arc::ptr_eq(&a.queue, &b.queue) {
                    return Err("connect needs distinct source and sink".into());
                }
                let compatible = match (&a.queue.contract, &b.queue.contract) {
                    (Contract::Media { format: a, .. }, Contract::Media { format: b, .. }) => {
                        a == b
                    }
                    (a, b) => a == b,
                };
                if !compatible {
                    return Err("no common configuration; conversion must be explicit".into());
                }
                let first = a.lease()?;
                let second = b.lease()?;
                let id = format!("connection-{}", media.next.fetch_add(1, Ordering::Relaxed));
                let weak = Arc::downgrade(streams);
                let caller = caller.clone();
                let queue_a = a.queue.clone();
                let queue_b = b.queue.clone();
                let who = caller.clone();
                let completed_id = id.clone();
                let mut links = media.links.lock().unwrap();
                let task = smol::spawn(async move {
                    let (_first, _second) = (first, second);
                    let result: Result<()> = async {
                        loop {
                            let streams = weak.upgrade().ok_or("stream service closed")?;
                            if streams
                                .media
                                .check(&streams.context, &source, &caller)
                                .is_err()
                                || streams
                                    .media
                                    .check(&streams.context, &sink, &caller)
                                    .is_err()
                            {
                                a.queue.end(End::Revoked);
                                b.queue.end(End::Revoked);
                                return Ok(());
                            }
                            drop(streams);
                            let readable = a.queue.listen();
                            if let Some(frame) = a.queue.read()? {
                                loop {
                                    let writable = b.queue.listen();
                                    if b.queue.try_send(frame.clone())? {
                                        break;
                                    }
                                    if let Some(streams) = weak.upgrade() {
                                        streams.media.check(&streams.context, &sink, &caller)?;
                                    } else {
                                        return Err("stream service closed".into());
                                    }
                                    if let Some(end) = smol::future::race(
                                        async {
                                            writable.await;
                                            None
                                        },
                                        async { Some(a.queue.aborted().await) },
                                    )
                                    .await
                                    {
                                        b.queue.end(end);
                                        return Ok(());
                                    }
                                }
                            } else if let Some(end) = a.queue.terminal() {
                                b.queue.end(end);
                                return Ok(());
                            } else {
                                if let Some(end) = smol::future::race(
                                    async {
                                        readable.await;
                                        None
                                    },
                                    async { Some(b.queue.ended().await) },
                                )
                                .await
                                {
                                    a.queue.end(end);
                                    return Ok(());
                                }
                            }
                        }
                    }
                    .await;
                    if let Err(error) = result {
                        // Either side can end first. Both get its reason.
                        let end = [&a, &b]
                            .into_iter()
                            .find_map(|r| r.queue.terminal().filter(|e| *e != End::Finished))
                            .unwrap_or(End::Failed(error));
                        a.queue.end(end.clone());
                        b.queue.end(end);
                    }
                    if let Some(streams) = weak.upgrade()
                        && let Some((_, task, _, _)) =
                            streams.media.links.lock().unwrap().remove(&completed_id)
                    {
                        task.detach();
                    }
                });
                links.insert(id.clone(), (who, task, queue_a, queue_b));
                Ok(json!({"connection":id}))
            }
            "stream.webrtc.open" => {
                let watch = args["watch"] == true;
                if watch {
                    let owner = ctx.host.record(&caller.address)?;
                    if owner.actor != *caller
                        || !owner.description["messages"]["stream.webrtc.changed"]["directions"]
                            .as_array()
                            .is_some_and(|directions| directions.iter().any(|d| d == "incoming"))
                    {
                        return Err("WebRTC watch requires a local receiver".into());
                    }
                    ctx.host.authorization.require_message(
                        &ctx.actor.id,
                        caller,
                        "stream.webrtc.changed",
                    )?;
                }
                // Reserve creation before awaiting ICE gathering. Concurrent callers
                // cannot each pass the capacity check and allocate unbounded peers.
                let _creation = media.creating.lock().await;
                if media.rtc.lock().unwrap().len() >= 16 {
                    return Err("WebRTC session capacity reached".into());
                }
                let contract: Contract =
                    serde_json::from_value(args["contract"].clone()).map_err(|e| e.to_string())?;
                let offer = args.get("offer").cloned();
                let rtc = webrtc::Rtc::new(contract.clone(), offer.is_none(), "0.0.0.0:0").await?;
                let sdp = match if let Some(offer) = offer {
                    rtc.answer(offer).await
                } else {
                    rtc.offer().await
                } {
                    Ok(sdp) => sdp,
                    Err(e) => {
                        let _ = rtc.close().await;
                        return Err(e);
                    }
                };
                let names = match media.register_many(
                    ctx,
                    caller,
                    &ctx.actor,
                    "stream.webrtc.open",
                    &[
                        (rtc.incoming.clone(), "read"),
                        (rtc.outgoing.clone(), "write"),
                    ],
                ) {
                    Ok(names) => names,
                    Err(error) => {
                        let _ = rtc.close().await;
                        return Err(error);
                    }
                };
                let (source, sink) = (&names[0], &names[1]);
                let id = format!("webrtc-{}", media.next.fetch_add(1, Ordering::Relaxed));
                media
                    .rtc
                    .lock()
                    .unwrap()
                    .insert(id.clone(), (caller.clone(), rtc.clone()));
                media.cleanup.notify(usize::MAX);
                let mut reply = json!({"session":id,"source":{"name":source},"sink":{"name":sink},"contract":contract,"sdp":sdp});
                if watch {
                    reply["watcher"] = json!(ctx.actor.id);
                    Self::watch_peer(ctx.clone(), caller.clone(), id, rtc);
                }
                Ok(reply)
            }
            "stream.webrtc.status" => {
                let (owner, rtc) = media
                    .rtc
                    .lock()
                    .unwrap()
                    .get(text("session")?)
                    .cloned()
                    .ok_or("unknown WebRTC session")?;
                if owner != *caller {
                    return Err("PermissionDenied: session owner required".into());
                }
                Ok(
                    json!({"connected":rtc.connected(),"incoming":rtc.incoming.stats(),"outgoing":rtc.outgoing.stats()}),
                )
            }
            "stream.webrtc.answer" => {
                let (owner, rtc) = media
                    .rtc
                    .lock()
                    .unwrap()
                    .get(text("session")?)
                    .cloned()
                    .ok_or("unknown WebRTC session")?;
                if owner != *caller {
                    return Err("PermissionDenied: session owner required".into());
                }
                rtc.remote(args["sdp"].clone()).await?;
                Ok(json!({"accepted":true}))
            }
            "stream.close" => {
                if let Some(name) = args["name"].as_str() {
                    media.check(ctx, name, caller)?;
                    media.remove(name, End::Closed);
                } else {
                    let id = text("connection")?;
                    // Closing a connected device can retire the pump and peer
                    // before this request arrives. IDs are never reused. An
                    // absent handle needs no work or retained session history.
                    let (kind, serial) = id.split_once('-').ok_or("unknown connection")?;
                    if !serial
                        .parse::<u64>()
                        .is_ok_and(|n| n < media.next.load(Ordering::Relaxed))
                    {
                        return Err("unknown connection".into());
                    }
                    match kind {
                        "connection" => {
                            let link = {
                                let mut links = media.links.lock().unwrap();
                                if links.get(id).is_some_and(|(owner, ..)| owner != caller) {
                                    return Err(
                                        "PermissionDenied: connection owner required".into()
                                    );
                                }
                                links.remove(id)
                            };
                            if let Some((_, task, a, b)) = link {
                                task.cancel().await;
                                a.end(End::Closed);
                                b.end(End::Closed);
                            }
                        }
                        "webrtc" => {
                            let session = {
                                let mut sessions = media.rtc.lock().unwrap();
                                if sessions.get(id).is_some_and(|(owner, _)| owner != caller) {
                                    return Err("PermissionDenied: session owner required".into());
                                }
                                sessions.remove(id)
                            };
                            if let Some((_, rtc)) = session {
                                rtc.close().await?;
                            }
                        }
                        _ => return Err("unknown connection".into()),
                    }
                }
                Ok(json!({"closed":true}))
            }
            _ => Err("unknown stream operation".into()),
        }
    }
}
