//! Scoped graph access through the normal actor mailbox. Watch invalidations
//! carry only a recipient-local handle and never go through a shared event feed.
use crate::{
    filesystem::Streams,
    js_scenario::SetupPackage,
    runtime::{Context, Host, Receipts, Result},
};
use aos_core::{ActorRef, Pattern, schema};
use aos_graph::{Batch, Direction, FORMAT, Graph, Scopes};
use futures_util::FutureExt;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufReader, BufWriter, Seek},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    name: String,
    scopes: Scopes,
    #[serde(default)]
    models: BTreeMap<String, String>,
    setup_package: Option<SetupPackage>,
}

fn parse<T: DeserializeOwned>(value: &Value) -> Result<T> {
    serde_json::from_value(value.clone()).map_err(|e| e.to_string())
}
fn io(e: std::io::Error) -> String {
    e.to_string()
}
fn description() -> Value {
    let string = json!({"type":"string","minLength":1});
    let scopes = json!({"type":"array","items":string,"uniqueItems":true});
    let lease = json!({"type":"integer","minimum":1});
    let text = json!({"type":"string"});
    let embedding = schema::object(
        json!({
            "model": string,
            "vector": {"type":"array","items":{"type":"number"},"minItems":1}
        }),
        &["model", "vector"],
    );
    let data = json!({"oneOf":[
        schema::object(json!({"kind":{"const":"entity"},"label":string}), &["kind","label"]),
        schema::object(json!({
            "kind":{"const":"assertion"}, "subject":string, "predicate":string,
            "object":string, "text":text, "embedding":embedding
        }), &["kind","subject","predicate","object","text"])
    ]});
    let put = schema::object(
        json!({"id":string,"scope":string,"expectedVersion":string,"data":data}),
        &["id", "scope", "data"],
    );
    let delete = schema::object(
        json!({"id":string,"expectedVersion":string}),
        &["id", "expectedVersion"],
    );
    let query = schema::object(json!({"stream":schema::stream_ref()}), &["stream"]);
    #[cfg(feature = "embeddings")]
    let query = json!({"oneOf":[
        schema::object(json!({"text":string}), &["text"]),
        query
    ]});
    let target = json!({"oneOf":[
        schema::object(json!({"entity":string}), &["entity"]),
        schema::object(json!({"graph":{"const":true}}), &["graph"])
    ]});
    let mut messages = BTreeMap::new();
    for (kind, props, required, help) in [
        (
            "graph.apply",
            json!({"puts":{"type":"array","items":put},"deletes":{"type":"array","items":delete}}),
            vec![],
            "Atomically put or delete versioned records",
        ),
        (
            "graph.search",
            json!({"query":query, "model":string, "k":{"type":"integer","minimum":1}, "scopes":scopes}),
            vec!["model", "query", "k"],
            "Search the readable graph by embedding",
        ),
        (
            "graph.traverse",
            json!({
                "start":string,"direction":{"enum":["in","out","both"]},
                "predicates":{"type":"array","items":string}, "scopes":scopes,
                "maxDepth":{"type":"integer","minimum":1},
                "limit":{"type":"integer","minimum":1}
            }),
            vec!["start", "direction", "maxDepth", "limit"],
            "Traverse readable assertions and endpoints",
        ),
        (
            "graph.snapshot",
            json!({"scopes":scopes}),
            vec![],
            "Prepare a requester-bound export",
        ),
        (
            "graph.watch",
            json!({"target":target,"view":{"enum":["read","replica"]},"leaseSeconds":lease,"scopes":scopes}),
            vec!["target", "view"],
            "Watch an authorized graph projection or one entity and its incident facts",
        ),
        (
            "graph.watch.renew",
            json!({"watchId":string,"leaseSeconds":lease}),
            vec!["watchId"],
            "Extend an owned watch lease",
        ),
        (
            "graph.unwatch",
            json!({"watchId":string}),
            vec!["watchId"],
            "Remove an owned watch",
        ),
    ] {
        messages.insert(
            kind.into(),
            schema::definition(&["incoming"], schema::object(props, &required), help),
        );
    }
    for kind in [
        "graph.applied",
        "graph.hits",
        "graph.paths",
        "graph.snapshot.ready",
        "graph.watched",
        "graph.watch.status",
        "graph.unwatched",
        "graph.changed",
    ] {
        messages.insert(
            kind.into(),
            schema::definition(
                &["outgoing"],
                json!({"type":"object"}),
                "Graph operation result or private watch invalidation",
            ),
        );
    }
    schema::description(
        "knowledge-graph",
        "Persistent scoped graph with embedding search and finite replica snapshots",
        messages,
    )
}

struct Store {
    // Drop the database (including its checkpoint) before releasing writer ownership.
    graph: Arc<Mutex<Graph>>,
    _lock: fs::File,
}
impl Store {
    fn open(dir: &Path, name: &str) -> Result<Self> {
        fs::create_dir_all(dir).map_err(io)?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join(format!("{name}.lock")))
            .map_err(io)?;
        lock.try_lock()
            .map_err(|e| format!("graph writer lock: {e}"))?;
        let path = dir.join(format!("{name}.grafeo"));
        let legacy = dir.join(format!("{name}.json"));
        if !path.try_exists().map_err(io)? && legacy.try_exists().map_err(io)? {
            // Publish only a closed, complete database. A failed import can be retried.
            let stage = tempfile::tempdir_in(dir).map_err(io)?;
            let staged = stage.path().join("import.grafeo");
            let mut graph = Graph::open(&staged)?;
            graph.import(BufReader::new(fs::File::open(legacy).map_err(io)?))?;
            graph.close()?;
            fs::rename(staged, &path).map_err(io)?;
        }
        Ok(Self {
            graph: Arc::new(Mutex::new(Graph::open(&path)?)),
            _lock: lock,
        })
    }

    async fn apply(
        &self,
        batch: Batch,
        read: Scopes,
        write: Scopes,
        request: &crate::delivery::Delivery,
    ) -> Result<BTreeMap<String, String>> {
        let graph = self.graph.clone();
        let request = request.clone();
        smol::unblock(move || {
            graph
                .lock()
                .unwrap()
                .apply(batch, &read, &write, || request.is_cancelled())
        })
        .await
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Traversal {
    start: String,
    direction: Direction,
    #[serde(default)]
    predicates: Scopes,
    max_depth: usize,
    limit: usize,
}
struct Watch {
    _owner_watch: Option<Arc<crate::registry::owners::Interest>>,
    owner: ActorRef,
    target: Option<String>,
    selection: Option<Scopes>,
    replica: bool,
    pending: bool,
    retry: Option<Instant>,
    expires: Instant,
    allowed: Scopes,
    view: BTreeMap<String, String>,
    dirty: bool,
}
struct Actor {
    ctx: Arc<Context>,
    store: Store,
    streams: Arc<Streams>,
    resources: BTreeMap<String, String>,
    models: BTreeMap<String, String>,
    watches: BTreeMap<String, Watch>,
    receipts: Receipts<String>,
    policy_revision: u64,
}
impl Watch {
    fn delivered(&mut self, result: Result<()>) -> bool {
        self.pending = false;
        match result {
            Ok(()) => (),
            Err(e) if e == aos_core::ACTOR_GONE || e.starts_with("PermissionDenied") => {
                return false;
            }
            Err(_) => {
                self.dirty = true;
                self.retry = Some(Instant::now() + Duration::from_millis(100));
            }
        }
        true
    }
}
impl Actor {
    fn refresh_watches(&mut self, touched: &[String]) {
        let service = &self.ctx.host.authorization;
        let revision = service.policy.lock().unwrap().revision;
        let recompute = !touched.is_empty() || revision != self.policy_revision;
        // Remember the revision observed before the scan. A concurrent change
        // forces another scan even if it arrives halfway through this one.
        self.policy_revision = revision;
        self.watches.retain(|id, watch| {
            if Instant::now() >= watch.expires || !self.ctx.host.owner_present(&watch.owner) {
                return false;
            }
            if recompute {
                let policy = service.policy.lock().unwrap();
                if !policy
                    .check(
                        &watch.owner.id,
                        "graph.watch",
                        &format!("{}::resource::actor", self.ctx.actor.id),
                    )
                    .allowed()
                {
                    return false;
                }
                let scopes = self
                    .resources
                    .iter()
                    .filter(|(key, r)| {
                        watch.selection.as_ref().is_none_or(|s| s.contains(*key))
                            && policy.check(&watch.owner.id, "read", r).allowed()
                            && (!watch.replica
                                || policy.check(&watch.owner.id, "replicate", r).allowed())
                    })
                    .map(|(k, _)| k.clone())
                    .collect();
                drop(policy);
                let graph = self.store.graph.lock().unwrap();
                if scopes != watch.allowed || (watch.target.is_some() && !touched.is_empty()) {
                    let view = graph.watch_view(watch.target.as_deref(), &scopes);
                    watch.dirty |= view != watch.view;
                    watch.view = view;
                    watch.allowed = scopes;
                } else if watch.target.is_none() {
                    watch.dirty |= graph.update_graph_watch(&mut watch.view, &scopes, touched);
                }
            }
            if watch.dirty && !watch.pending && watch.retry.is_none_or(|at| Instant::now() >= at) {
                let env = self.ctx.host.envelope(
                    &self.ctx.actor,
                    &watch.owner,
                    "graph.changed",
                    json!({"watchId":id}),
                    None,
                    false,
                );
                // Keep at most one acceptance in flight per watch. Changes
                // during the round trip set dirty again for the next notice.
                watch.dirty = false;
                watch.retry = None;
                match self.ctx.host.begin_delivery(env) {
                    Ok(None) => (),
                    Err(error) => return watch.delivered(Err(error)),
                    Ok(Some(receipt)) => {
                        watch.pending = true;
                        self.receipts.track(id.clone(), receipt);
                    }
                }
            }
            true
        });
    }
    async fn handle(&mut self, m: &crate::delivery::Delivery) -> Result<()> {
        self.ctx.validate(m)?;
        if self.ctx.common(m)? {
            return Ok(());
        }
        let payload = &m.message.payload;
        let token = self
            .ctx
            .host
            .authorization
            .deliveries
            .authority(&self.ctx.actor, m)?;
        let selection: Option<Scopes> = payload.get("scopes").map(parse).transpose()?;
        let eligible = |action: &str| -> Scopes {
            self.resources
                .iter()
                .filter(|(key, r)| {
                    selection.as_ref().is_none_or(|set| set.contains(*key))
                        && token.check(action, r).allowed()
                })
                .map(|(k, _)| k.clone())
                .collect()
        };
        let read = eligible("read");
        let export = || {
            read.intersection(&eligible("replicate"))
                .cloned()
                .collect::<Scopes>()
        };
        let graph = &self.store.graph;
        let (kind, result) = match m.message.kind.as_str() {
            "graph.apply" => {
                let batch: Batch = parse(payload)?;
                let touched: Vec<_> = batch
                    .puts
                    .iter()
                    .map(|p| p.id.clone())
                    .chain(batch.deletes.iter().map(|d| d.id.clone()))
                    .collect();
                let versions = self.store.apply(batch, read, eligible("write"), m).await?;
                self.refresh_watches(&touched);
                ("graph.applied", json!({"versions":versions}))
            }
            "graph.search" => {
                let model = payload["model"].as_str().unwrap();
                let query = &payload["query"];
                let vector: Vec<f32> = if cfg!(feature = "embeddings")
                    && let Some(text) = query["text"].as_str()
                {
                    let provider = self
                        .models
                        .get(model)
                        .ok_or("no embedding provider configured for model")?;
                    let reply = self
                        .ctx
                        .call(
                            provider,
                            "graph.embed",
                            json!({"model":model,"text":text}),
                            Some(m),
                        )
                        .await?;
                    parse(&reply.message.payload["vector"])?
                } else {
                    let name = query["stream"]["name"]
                        .as_str()
                        .ok_or("missing query stream")?;
                    self.streams.require_upload_owner(name, &m.from)?;
                    let bytes = self.streams.consume_upload(name)?;
                    let (values, remainder) = bytes.as_chunks::<4>();
                    if !remainder.is_empty() {
                        return Err("invalid embedding length".into());
                    }
                    values.iter().copied().map(f32::from_le_bytes).collect()
                };
                let graph = graph.lock().unwrap();
                let hits = graph.search(&vector, model, parse(&payload["k"])?, &read)?;
                ("graph.hits", json!({"hits":hits}))
            }
            "graph.traverse" => {
                let q: Traversal = parse(payload)?;
                let (paths, truncated) = graph.lock().unwrap().traverse(
                    &q.start,
                    q.direction,
                    &q.predicates,
                    q.max_depth,
                    q.limit,
                    &read,
                )?;
                ("graph.paths", json!({"paths":paths,"truncated":truncated}))
            }
            "graph.snapshot" => {
                let scopes = export();
                let graph = graph.clone();
                let (file, used) = smol::unblock(move || -> Result<_> {
                    let mut file = tempfile::tempfile().map_err(io)?;
                    let used = graph
                        .lock()
                        .unwrap()
                        .write_snapshot(BufWriter::new(&mut file), &scopes)?;
                    file.rewind().map_err(io)?;
                    Ok((file, used))
                })
                .await?;
                let resources = used.iter().map(|s| self.resources[s].clone()).collect();
                let stream =
                    self.streams
                        .register_snapshot(file, m, self.ctx.clone(), resources)?;
                (
                    "graph.snapshot.ready",
                    json!({"format":FORMAT,"stream":stream}),
                )
            }
            "graph.watch" => {
                let target = payload["target"]["entity"].as_str();
                let replica = payload["view"] == "replica";
                let allowed = if replica { export() } else { read };
                let mut nonce = [0u8; 16];
                getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
                let id = u128::from_le_bytes(nonce).to_string();
                if Pattern::parse(&m.from.address)?.host == self.ctx.host.namespace {
                    self.ctx.host.authorization.require_message(
                        &self.ctx.actor.id,
                        &m.from,
                        "graph.changed",
                    )?;
                } else {
                    self.ctx
                        .host
                        .authorization
                        .require_host(&self.ctx.actor.id, "peer.send")?;
                }
                self.policy_revision = 0;
                self.watches.insert(
                    id.clone(),
                    Watch {
                        _owner_watch: self.ctx.host.watch_owner(&m.from),
                        owner: m.from.clone(),
                        target: target.map(String::from),
                        selection,
                        replica,
                        pending: false,
                        retry: None,
                        expires: expiry(payload)?,
                        view: graph.lock().unwrap().watch_view(target, &allowed),
                        allowed,
                        dirty: false,
                    },
                );
                (
                    "graph.watched",
                    json!({"watchId":id,"delivery":"push","leaseSeconds":lease(payload)?}),
                )
            }
            kind @ ("graph.unwatch" | "graph.watch.renew") => {
                let id = payload["watchId"].as_str().unwrap();
                let w = self
                    .watches
                    .get_mut(id)
                    .filter(|w| w.owner == m.from && w.expires > Instant::now())
                    .ok_or("unknown watch")?;
                match kind {
                    "graph.unwatch" => {
                        self.watches.remove(id);
                        ("graph.unwatched", json!({"watchId":id}))
                    }
                    _ => {
                        w.expires = expiry(payload)?;
                        (
                            "graph.watch.status",
                            json!({"watchId":id,"leaseSeconds":lease(payload)?}),
                        )
                    }
                }
            }
            _ => return Err("unsupported graph operation".into()),
        };
        self.ctx.reply(m, kind, result)
    }
}
fn lease(p: &Value) -> Result<u64> {
    Ok(p.get("leaseSeconds").map(parse).transpose()?.unwrap_or(60))
}
fn expiry(p: &Value) -> Result<Instant> {
    Instant::now()
        .checked_add(Duration::from_secs(lease(p)?))
        .ok_or_else(|| "watch expiry cannot be represented".into())
}

pub fn start_configured(
    host: &Arc<Host>,
    streams: Arc<Streams>,
    state: &Path,
    root: &Path,
    config: &Path,
) -> Result<(Arc<Context>, Option<SetupPackage>)> {
    let config: Config =
        serde_json::from_slice(&fs::read(config).map_err(io)?).map_err(|e| e.to_string())?;
    configured(host, streams, state, root, config)
}
pub fn start_default(
    host: &Arc<Host>,
    streams: Arc<Streams>,
    state: &Path,
    root: &Path,
) -> Result<(Arc<Context>, Option<SetupPackage>)> {
    configured(
        host,
        streams,
        state,
        root,
        Config {
            name: "knowledge".into(),
            scopes: Scopes::from(["shared".into()]),
            models: BTreeMap::new(),
            setup_package: None,
        },
    )
}
fn configured(
    host: &Arc<Host>,
    streams: Arc<Streams>,
    state: &Path,
    root: &Path,
    mut config: Config,
) -> Result<(Arc<Context>, Option<SetupPackage>)> {
    let dir = state.join("graphs");
    fs::create_dir_all(&dir).map_err(io)?;
    if dir
        .canonicalize()
        .map_err(io)?
        .starts_with(root.canonicalize().map_err(io)?)
    {
        return Err("graph state must be outside the exported filesystem root".into());
    }
    let setup = config.setup_package.take();
    Ok((start(host, streams, &dir, config)?, setup))
}
fn start(
    host: &Arc<Host>,
    streams: Arc<Streams>,
    dir: &Path,
    config: Config,
) -> Result<Arc<Context>> {
    if !aos_graph::valid_name(&config.name)
        || !config
            .name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        || config.scopes.is_empty()
        || !config.scopes.iter().all(|s| aos_graph::valid_name(s))
    {
        return Err("invalid graph name or scopes".into());
    }
    if !cfg!(feature = "embeddings") && !config.models.is_empty() {
        return Err("graph models require a native build with --features embeddings".into());
    }
    for (model, addr) in &config.models {
        if !aos_graph::valid_name(model) || !Pattern::parse(addr)?.is_exact() {
            return Err("invalid embedding provider".into());
        }
    }
    let store = Store::open(dir, &config.name)?;
    if !store
        .graph
        .lock()
        .unwrap()
        .scopes()
        .is_subset(&config.scopes)
    {
        return Err("stored graph contains an unconfigured scope".into());
    }
    let (ctx, inbox) = host.register_with_authority(
        &host.address(&format!("graphs/{}", config.name)),
        false,
        description(),
        json!({"format":FORMAT}),
        false,
    )?;
    let parent = host.authorization.resource(&ctx.actor);
    let setup = (|| -> Result<_> {
        let mut policy = host.authorization.policy.lock().unwrap();
        let ty = policy.declare_type(
            &ctx.actor.id,
            "graph-scope",
            "1",
            ["read", "write", "replicate"].map(String::from).into(),
        )?;
        let mut resources = BTreeMap::new();
        for key in config.scopes {
            let r = policy.register_resource(
                &ctx.actor.id,
                &format!("scope/{key}"),
                &ty.id,
                "1",
                Some(parent.id.clone()),
            )?;
            resources.insert(key, r.id);
        }
        drop(policy);
        Ok(resources)
    })();
    let resources = match setup {
        Ok(r) => r,
        Err(e) => {
            let _ = host.remove(&ctx.actor);
            return Err(e);
        }
    };
    let mut actor = Actor {
        receipts: Receipts::new(),
        ctx: ctx.clone(),
        store,
        streams,
        resources,
        models: config.models,
        watches: BTreeMap::new(),
        policy_revision: 0,
    };
    smol::spawn(async move {
        loop {
            let delivery = if actor.watches.is_empty() && actor.receipts.is_empty() {
                inbox.recv().await
            } else {
                let changed = actor.ctx.host.authorization.policy.listen();
                actor.refresh_watches(&[]);
                let wake = actor
                    .watches
                    .values()
                    .map(|w| w.retry.unwrap_or(w.expires).min(w.expires))
                    .min();
                let delivery = futures_util::select! {
                    message = inbox.recv().fuse() => message,
                    _ = changed.fuse() => continue,
                    _ = crate::runtime::wait_until(wake).fuse() => continue,
                    (id, result) = actor.receipts.next().fuse() => {
                        if let Some(watch) = actor.watches.get_mut(&id) && !watch.delivered(result) {
                            actor.watches.remove(&id);
                        }
                        continue;
                    }
                };
                // Policy could have changed in the same turn as a request.
                actor.refresh_watches(&[]);
                delivery
            };
            let Ok(m) = delivery else { break };
            if let Err(error) = actor.handle(&m).await {
                actor.ctx.error(&m, "graph-failed", error)
            }
        }
    })
    .detach();
    Ok(ctx)
}

#[cfg(test)]
mod tests;
