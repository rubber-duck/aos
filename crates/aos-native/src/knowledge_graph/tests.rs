//! Atlas exercises real scoped actors, policy administration and the credited
//! binary transport. The only fixture service is the deterministic embedder.
use super::*;
use crate::{
    authorization_scenario::{assign, auth, role, scope},
    filesystem, registry,
    runtime::deadline,
    transport,
};
use aos_core::authorization::Resource;
use aos_graph::Replica;
use smol::channel::{Receiver, Sender, bounded};

mod profile;

const ATLAS: &str = "/lab/graphs/atlas";
const STREAMS: &str = "/lab/_streams";
const MODEL: &str = "demo-v1";

async fn call(ctx: &Context, to: &str, kind: &str, payload: Value) -> Result<Value> {
    Ok(ctx.call(to, kind, payload, None).await?.message.payload)
}
fn participant_description(kind: &str, messages: &[&str]) -> Value {
    schema::description(
        kind,
        "Atlas scenario participant",
        messages
            .iter()
            .map(|&m| {
                (
                    m.into(),
                    schema::definition(&["incoming"], json!({"type":"object"}), "Scenario message"),
                )
            })
            .collect(),
    )
}
fn search() -> Value {
    json!({"model":MODEL,"query":{"text":"What does Atlas need to launch?"},"k":2})
}
fn traversal() -> Value {
    json!({"start":"atlas","direction":"out","predicates":["REQUIRES"],"maxDepth":1,"limit":10})
}
fn ids(v: &Value) -> Vec<&str> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|hit| hit["id"].as_str().unwrap())
        .collect()
}
fn query_replica(replica: &Replica) -> Result<Value> {
    let Some(graph) = replica.view() else {
        return Ok(Value::Null);
    };
    let scopes = graph.scopes();
    let (bundle, _) = graph.snapshot(&scopes)?;
    let data: Value = serde_json::from_slice(&bundle).map_err(|e| e.to_string())?;
    Ok(
        json!({"records":data["records"].as_array().unwrap().iter().map(|r|&r["id"]).collect::<Vec<_>>(),
        "hits":graph.search(&[1.,0.],MODEL,2,&scopes)?}),
    )
}
#[derive(Clone)]
struct Pause {
    first: Sender<u64>,
    resume: Receiver<()>,
}
async fn pull(resolved: Value, pause: Option<Pause>) -> Result<Vec<u8>> {
    let mut file = pull_file(resolved, pause, None).await?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut file, &mut bytes).map_err(io)?;
    Ok(bytes)
}

async fn pull_file(
    resolved: Value,
    pause: Option<Pause>,
    max_bytes: Option<u64>,
) -> Result<fs::File> {
    // Hold the next credit on a separate thread while both actors and the auth service run.
    smol::unblock(move || {
        smol::block_on(async move {
            let mut file = tempfile::tempfile().map_err(io)?;
            let sink = smol::fs::File::from(file.try_clone().map_err(io)?);
            let mut first = pause;
            transport::read_stream_into(
                resolved["endpoint"].as_str().unwrap(),
                resolved["name"].as_str().unwrap(),
                transport::ReadOptions {
                    ticket: Some(resolved["ticket"].as_str().unwrap().into()),
                    ..Default::default()
                },
                sink,
                max_bytes,
                move |n| {
                    if let Some(p) = first.take()
                        && p.first.send_blocking(n).is_ok()
                    {
                        let _ = p.resume.recv_blocking();
                    }
                },
            )
            .await?;
            file.rewind().map_err(io)?;
            Ok(file)
        })
    })
    .await
}

fn reader(host: &Arc<Host>, name: &str, source: &ActorRef, pause: Pause) -> Result<Arc<Context>> {
    let (ctx, inbox) = host.register_with_authority(
        &host.address(name),
        false,
        participant_description(name, &["exercise", "graph.changed"]),
        json!({}),
        false,
    )?;
    let actor = ctx.clone();
    let source = source.clone();
    smol::spawn(async move {
        let mut replica = Replica::default();
        let mut changes = vec![];
        let mut replica_watch = None;
        while let Ok(m) = inbox.recv().await {
            let result: Result<Option<Value>> = async {
                actor.validate(&m)?;
                let p = &m.message.payload;
                if m.message.kind == "graph.changed" {
                    if m.from != source
                        || p.as_object().unwrap().len() != 1
                        || m.causation.is_some()
                    {
                        return Err("invalid private notification".into());
                    }
                    if Some(&p["watchId"]) == replica_watch.as_ref() {
                        replica.invalidate()
                    }
                    changes.push(p["watchId"].clone());
                    return Ok(None);
                }
                let kind = p["op"].as_str().unwrap();
                let args = p.get("args").cloned().unwrap_or(json!({}));
                let reply = match kind {
                    "inspect" => json!({"changes":changes,"replica":replica.view().map(|g|json!({"count":g.record_count()}))}),
                    "resolve" => call(&actor, STREAMS, "resolve", args).await?,
                    "open" => {
                        pull(args, None).await?;
                        json!({})
                    }
                    "refresh" | "refresh-held" | "refresh-count" => {
                        let reference = call(&actor, ATLAS, "graph.snapshot", json!({})).await?;
                        let resolved =
                            call(&actor, STREAMS, "resolve", reference["stream"].clone()).await?;
                        let mut size = 0;
                        let hold = (kind == "refresh-held").then(|| pause.clone());
                        replica
                            .refresh_reader(async {
                                let file = pull_file(resolved, hold, args["maxBytes"].as_u64()).await?;
                                size = file.metadata().map_err(io)?.len();
                                Ok(BufReader::new(file))
                            })
                            .await?;
                        if kind == "refresh-count" {
                            json!({"records":replica.view().unwrap().record_count(),"bytes":size})
                        } else {
                            query_replica(&replica)?
                        }

                    }
                    _ => {
                        let reply = call(&actor, ATLAS, kind, args.clone()).await?;
                        if kind == "graph.watch" && args["view"] == "replica" {
                            replica_watch = Some(reply["watchId"].clone())
                        }
                        reply
                    }
                };
                Ok(Some(reply))
            }
            .await;
            match result {
                Ok(Some(v)) => {
                    actor.reply(&m, "report", v).unwrap();
                }
                Ok(None) => {}
                Err(e) => actor.error(&m, "exercise-failed", e),
            }
        }
    })
    .detach();
    Ok(ctx)
}
async fn exercise(admin: &Context, actor: &Context, op: &str, args: Value) -> Result<Value> {
    call(
        admin,
        &actor.actor.address,
        "exercise",
        json!({"op":op,"args":args}),
    )
    .await
}
async fn grant(
    admin: &Context,
    subject: &str,
    res: &Resource,
    name: &str,
    actions: &[&str],
) -> Result<String> {
    let r = role(
        admin,
        name,
        json!(
            actions
                .iter()
                .map(|a| json!({"resourceType":res.resource_type,"action":a}))
                .collect::<Vec<_>>()
        ),
    )
    .await?;
    assign(admin, subject, &r, scope(res)).await
}
fn entity(id: &str, scope: &str) -> Value {
    json!({"id":id,"scope":scope,"data":{"kind":"entity","label":id}})
}
fn assertion(id: &str, scope: &str, object: &str, vector: [f32; 2]) -> Value {
    json!({"id":id,"scope":scope,"data":{"kind":"assertion","subject":"atlas","predicate":"REQUIRES","object":object,
        "text":object,"embedding":{"model":MODEL,"vector":vector}}})
}
fn check_changes(state: &Value, expected: &[&Value]) {
    let mut actual = state["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    let mut wanted = expected
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    actual.sort_unstable();
    wanted.sort_unstable();
    assert_eq!(actual, wanted);
}

#[test]
#[cfg_attr(
    not(feature = "embeddings"),
    ignore = "Atlas uses a text embedding provider"
)]
fn atlas_two_actors_revoke_watches_and_snapshot_transfers() -> Result<()> {
    smol::block_on(atlas(AtlasCase::Revocation))
}
#[test]
#[ignore = "larger Atlas workload with mailbox and transfer timings"]
fn benchmark_large_atlas() -> Result<()> {
    smol::block_on(atlas(AtlasCase::Timing(4096)))?;
    smol::block_on(atlas(AtlasCase::Timing(8192)))
}

enum AtlasCase {
    Revocation,
    Timing(usize),
    Profile(profile::Profile),
}

async fn atlas(case: AtlasCase) -> Result<()> {
    let dimensions = match &case {
        AtlasCase::Profile(p) => p.dimensions,
        _ => 2,
    };
    let host = Host::new("/lab");
    registry::start(&host)?;
    let (admin, admin_inbox) = host.register(
        &host.address("admin"),
        false,
        participant_description("admin", &[]),
        json!({}),
    )?;
    crate::runtime::start_standard(admin.clone(), admin_inbox);
    let root = tempfile::tempdir().map_err(io)?;
    let state = tempfile::tempdir().map_err(io)?;
    let socket = smol::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(io)?;
    let endpoint = format!("ws://{}", socket.local_addr().map_err(io)?);
    let streams = filesystem::start(&host, root.path(), endpoint, false)?;
    let server = smol::spawn(transport::serve(host.clone(), socket, streams.clone()));
    let config = state.path().join("config.json");
    fs::write(&config,json!({"name":"atlas","scopes":["shared","engineering","commercial"],"models":{MODEL:"/lab/embedder"}}).to_string()).map_err(io)?;
    let (source, _) = start_configured(&host, streams.clone(), state.path(), root.path(), &config)?;
    let (embedder, requests) = host.register_with_authority(
        "/lab/embedder",
        false,
        participant_description("embedder", &["graph.embed"]),
        json!({}),
        false,
    )?;
    grant(
        &admin,
        &source.actor.id,
        &host.authorization.resource(&embedder.actor),
        "embed",
        &["graph.embed"],
    )
    .await?;
    let mut query = vec![0.0_f32; dimensions];
    query[0] = 1.;
    smol::spawn(async move {
        while let Ok(m) = requests.recv().await {
            assert_eq!(
                m.message.payload,
                json!({"model":MODEL,"text":"What does Atlas need to launch?"})
            );
            embedder
                .reply(&m, "graph.embedding", json!({"vector":query}))
                .unwrap();
        }
    })
    .detach();
    let (first, arrived) = bounded(1);
    let (release_credit, resume) = bounded(1);
    let pause = Pause { first, resume };
    let support = reader(&host, "support", &source.actor, pause.clone())?;
    let release = reader(&host, "release", &source.actor, pause)?;

    let actor_resource = host.authorization.resource(&source.actor);
    let policy_resource =
        |id: &str| host.authorization.policy.lock().unwrap().resources[id].clone();
    let graph_scope =
        |key: &str| policy_resource(&format!("{}::resource::scope/{key}", source.actor.id));
    let actions = [
        "graph.search",
        "graph.traverse",
        "graph.snapshot",
        "graph.watch",
        "graph.watch.renew",
        "graph.unwatch",
        "graph.apply",
    ];
    let host_resource = policy_resource(&host.authorization.host_resource);
    let stream_resource = host.authorization.resource(&host.record(STREAMS)?.actor);
    let mut shared_export_binding = None;
    for (name, actor) in [("support", &support), ("release", &release)] {
        grant(
            &admin,
            &actor.actor.id,
            &actor_resource,
            &format!("{name}-invoke"),
            &actions,
        )
        .await?;
        grant(
            &admin,
            &actor.actor.id,
            &graph_scope("shared"),
            &format!("{name}-shared"),
            &["read"],
        )
        .await?;
        let export_binding = grant(
            &admin,
            &actor.actor.id,
            &graph_scope("shared"),
            &format!("{name}-export"),
            &["replicate"],
        )
        .await?;
        if name == "release" {
            shared_export_binding = Some(export_binding);
        }
        grant(
            &admin,
            &actor.actor.id,
            &host_resource,
            &format!("{name}-transfer"),
            &["stream.transfer"],
        )
        .await?;
        grant(
            &admin,
            &actor.actor.id,
            &stream_resource,
            &format!("{name}-resolve"),
            &["resolve", "create-upload"],
        )
        .await?;
        grant(
            &admin,
            &source.actor.id,
            &host.authorization.resource(&actor.actor),
            &format!("{name}-notify"),
            &["graph.changed"],
        )
        .await?;
    }
    let binding = grant(
        &admin,
        &release.actor.id,
        &graph_scope("engineering"),
        "release-engineering",
        &["read", "replicate"],
    )
    .await?;
    grant(
        &admin,
        &release.actor.id,
        &graph_scope("commercial"),
        "release-commercial",
        &["read"],
    )
    .await?;
    let a2 = assertion("a2", "engineering", "soak", [0.8, 0.6]);
    let mut a3 = assertion("a3", "commercial", "waiver", [1., 0.]);
    let mut puts = json!([
        entity("atlas", "shared"),
        entity("guide", "shared"),
        entity("soak", "engineering"),
        entity("waiver", "commercial"),
        assertion("a1", "shared", "guide", [0.6, 0.8]),
        a2,
        a3
    ]);
    if dimensions > 2 {
        for put in puts.as_array_mut().unwrap() {
            if let Some(vector) = put
                .pointer_mut("/data/embedding/vector")
                .and_then(Value::as_array_mut)
            {
                vector.resize(dimensions, json!(0.0));
            }
        }
    }
    let seed = call(&admin, ATLAS, "graph.apply", json!({"puts":puts})).await?;
    let (notes, measure) = match case {
        AtlasCase::Revocation => (4096, false),
        AtlasCase::Timing(notes) => (notes, true),
        AtlasCase::Profile(profile) => {
            let result = profile.run(&admin, &support, &release).await;
            server.cancel().await;
            return result;
        }
    };
    for (actor, hits, paths, records, replica_hits) in [
        (
            &support,
            vec!["a1"],
            vec![json!(["atlas", "a1", "guide"])],
            json!(["a1", "atlas", "guide"]),
            vec!["a1"],
        ),
        (
            &release,
            vec!["a3", "a2"],
            vec![
                json!(["atlas", "a1", "guide"]),
                json!(["atlas", "a2", "soak"]),
                json!(["atlas", "a3", "waiver"]),
            ],
            json!(["a1", "a2", "atlas", "guide", "soak"]),
            vec!["a2", "a1"],
        ),
    ] {
        let online = exercise(&admin, actor, "graph.search", search()).await?;
        assert_eq!(ids(&online["hits"]), hits);
        let traversed = exercise(&admin, actor, "graph.traverse", traversal()).await?;
        assert_eq!(traversed, json!({"paths":paths,"truncated":false}));
        let installed = exercise(&admin, actor, "refresh", json!({})).await?;
        assert_eq!(installed["records"], records);
        assert_eq!(ids(&installed["hits"]), replica_hits);
        assert!(
            exercise(
                &admin,
                actor,
                "graph.apply",
                json!({"puts":[entity("bypass","shared")]})
            )
            .await
            .unwrap_err()
            .contains("write denied")
        );
    }
    call(
        &admin,
        ATLAS,
        "graph.apply",
        json!({"puts":[entity("notes","engineering")]}),
    )
    .await?;
    let note = |i: usize| {
        let mut note = json!({"id":format!("note-{i}"),"scope":"engineering","data":{"kind":"assertion","subject":"notes","predicate":"NOTE","object":"soak","text":"Atlas thermal qualification log. ".repeat(16)}});
        if i.is_multiple_of(8) {
            note["data"]["embedding"] = json!({"model":MODEL,"vector":[0.,1.]});
        }
        note
    };
    let seeded = Instant::now();
    let mut version = Value::Null;
    for start in (0..notes).step_by(48) {
        let puts: Vec<_> = (start..notes.min(start + 48)).map(note).collect();
        let result = call(&admin, ATLAS, "graph.apply", json!({"puts":puts})).await?;
        if start == 0 {
            version = result["versions"]["note-0"].clone();
        }
    }
    let seed_time = seeded.elapsed();
    let mut update_times = Vec::new();
    let mut search_times = Vec::new();
    if measure {
        for i in 0..31 {
            let mut put = note(0);
            put["expectedVersion"] = version;
            put["data"]["embedding"]["vector"] = json!([i as f32 / 100., 1.]);
            let start = Instant::now();
            let result = call(&admin, ATLAS, "graph.apply", json!({"puts":[put]})).await?;
            update_times.push(start.elapsed().as_micros());
            version = result["versions"]["note-0"].clone();
            let start = Instant::now();
            let hits = exercise(&admin, &release, "graph.search", search()).await?;
            assert_eq!(ids(&hits["hits"]), vec!["a3", "a2"]);
            search_times.push(start.elapsed().as_micros());
        }
    }
    if !measure {
        let failed = exercise(
            &admin,
            &release,
            "refresh-count",
            json!({"maxBytes":2 * 1024 * 1024}),
        )
        .await
        .unwrap_err();
        assert!(failed.contains("reader byte budget"), "{failed}");
        assert!(exercise(&admin, &release, "inspect", json!({})).await?["replica"].is_null());
    }
    let snapshot_start = Instant::now();
    let large = exercise(&admin, &release, "refresh-count", json!({})).await?;
    assert_eq!(large["records"], notes + 6);
    assert!(large["bytes"].as_u64().unwrap() > 2 * 1024 * 1024);
    if measure {
        update_times.sort_unstable();
        search_times.sort_unstable();
        eprintln!(
            "Atlas records={} indexed={} seed_ms={} update_p50_us={} update_p95_us={} search_p50_us={} search_p95_us={} replica_bytes={} snapshot_transfer_install_ms={}",
            notes + 8,
            notes.div_ceil(8) + 3,
            seed_time.as_millis(),
            update_times[15],
            update_times[29],
            search_times[15],
            search_times[29],
            large["bytes"],
            snapshot_start.elapsed().as_millis()
        );
    }
    let watch = |view: &str| {
        if view == "replica" {
            json!({"target":{"graph":true},"view":view})
        } else {
            json!({"target":{"entity":"atlas"},"view":view})
        }
    };
    let sw = exercise(&admin, &support, "graph.watch", watch("replica")).await?["watchId"].clone();
    let rw = exercise(&admin, &release, "graph.watch", watch("read")).await?["watchId"].clone();
    let ew = exercise(&admin, &release, "graph.watch", watch("replica")).await?["watchId"].clone();
    assert!(
        exercise(&admin, &support, "graph.unwatch", json!({"watchId":ew}))
            .await
            .unwrap_err()
            .contains("unknown watch")
    );

    a3["expectedVersion"] = seed["versions"]["a3"].clone();
    a3["data"]["text"] = json!("waiver refreshed");
    call(&admin, ATLAS, "graph.apply", json!({"puts":[a3]})).await?;
    check_changes(
        &exercise(&admin, &support, "inspect", json!({})).await?,
        &[],
    );
    let observed = exercise(&admin, &release, "inspect", json!({})).await?;
    check_changes(&observed, &[&rw]);
    assert!(observed["replica"].is_object());

    // Issue two references before revocation. One has already been resolved.
    let pending = exercise(&admin, &release, "graph.snapshot", json!({})).await?["stream"].clone();
    let unopened = exercise(&admin, &release, "graph.snapshot", json!({})).await?["stream"].clone();
    assert!(
        exercise(&admin, &support, "resolve", pending.clone())
            .await
            .unwrap_err()
            .contains("another caller")
    );
    let ticket = exercise(&admin, &release, "resolve", unopened).await?;

    let a = admin.clone();
    let r = release.clone();
    let copying = smol::spawn(async move { exercise(&a, &r, "refresh-held", json!({})).await });
    let first_bytes = deadline(Duration::from_secs(5), async {
        arrived.recv().await.map_err(|e| e.to_string())
    })
    .await?;
    assert!((1..=transport::CHUNK_BYTES as u64).contains(&first_bytes));
    auth(&admin, "roles.revoke", json!({"binding":binding})).await?;
    release_credit.send(()).await.unwrap();
    let failed = copying.await.unwrap_err();
    assert!(failed.contains("PermissionDenied"), "{failed}");
    // The policy change alone must wake the watch after revocation.
    let state_after = deadline(Duration::from_secs(4), async {
        loop {
            let status = exercise(&admin, &release, "inspect", json!({})).await?;
            if status["changes"].as_array().unwrap().len() >= 3 {
                return Ok(status);
            }
            smol::Timer::after(Duration::from_millis(20)).await;
        }
    })
    .await?;
    check_changes(&state_after, &[&rw, &rw, &ew]);
    assert!(state_after["replica"].is_null());
    assert!(
        exercise(&admin, &release, "resolve", pending)
            .await
            .unwrap_err()
            .contains("PermissionDenied")
    );
    assert!(
        exercise(&admin, &release, "open", ticket)
            .await
            .unwrap_err()
            .contains("PermissionDenied")
    );

    let new = exercise(&admin, &release, "refresh", json!({})).await?;
    assert_eq!(new["records"], json!(["a1", "atlas", "guide"]));
    assert_eq!(ids(&new["hits"]), vec!["a1"]);
    let online = exercise(&admin, &release, "graph.search", search()).await?;
    assert_eq!(ids(&online["hits"]), vec!["a3", "a1"]);
    let mut edit = a2;
    edit["expectedVersion"] = seed["versions"]["a2"].clone();
    edit["data"]["text"] = json!("restricted update");
    call(&admin, ATLAS, "graph.apply", json!({"puts":[edit]})).await?;
    check_changes(
        &exercise(&admin, &release, "inspect", json!({})).await?,
        &[&rw, &rw, &ew],
    );
    check_changes(
        &exercise(&admin, &support, "inspect", json!({})).await?,
        &[],
    );
    assert_eq!(
        exercise(&admin, &support, "refresh", json!({})).await?["records"],
        new["records"]
    );
    exercise(&admin, &support, "graph.unwatch", json!({"watchId":sw})).await?;
    let mut shared = entity("guide", "shared");
    shared["expectedVersion"] = seed["versions"]["guide"].clone();
    shared["data"]["label"] = json!("updated guide");
    call(&admin, ATLAS, "graph.apply", json!({"puts":[shared]})).await?;
    check_changes(
        &exercise(&admin, &support, "inspect", json!({})).await?,
        &[],
    );
    let narrowed = exercise(&admin, &release, "inspect", json!({})).await?;
    check_changes(&narrowed, &[&rw, &rw, &ew, &rw, &ew]);
    assert!(narrowed["replica"].is_null());
    // The shared snapshot fits in one frame. Revoking only export after the
    // final data frame must still reject the final credit that would send EOF.
    let a = admin.clone();
    let r = release.clone();
    let copying = smol::spawn(async move { exercise(&a, &r, "refresh-held", json!({})).await });
    let received = deadline(Duration::from_secs(5), async {
        arrived.recv().await.map_err(|e| e.to_string())
    })
    .await?;
    let reference = exercise(&admin, &support, "graph.snapshot", json!({})).await?;
    let resolved = exercise(&admin, &support, "resolve", reference["stream"].clone()).await?;
    assert_eq!(received, pull(resolved, None).await?.len() as u64);
    auth(
        &admin,
        "roles.revoke",
        json!({"binding":shared_export_binding.unwrap()}),
    )
    .await?;
    release_credit.send(()).await.unwrap();
    assert!(copying.await.unwrap_err().contains("PermissionDenied"));
    let before = exercise(&admin, &release, "graph.search", search()).await?;
    assert_eq!(ids(&before["hits"]), vec!["a3", "a1"]);
    let empty = exercise(&admin, &release, "refresh", json!({})).await?;
    assert_eq!(empty["records"], json!([]));
    let observed = exercise(&admin, &release, "inspect", json!({})).await?;
    check_changes(&observed, &[&rw, &rw, &ew, &rw, &ew, &ew]);
    // Restart the actual actor against the same private state directory.
    // No old grant or watch follows an address into a new incarnation.
    for suffix in [
        aos_core::FeedKind::State.suffix(),
        aos_core::FeedKind::Events.suffix(),
    ] {
        host.remove(&host.record(&format!("{ATLAS}/{suffix}"))?.actor)?;
    }
    host.remove(&source.actor)?;
    let (replacement, _) = deadline(Duration::from_secs(3), async {
        loop {
            match start_configured(&host, streams.clone(), state.path(), root.path(), &config) {
                Err(e) if e.starts_with("graph writer lock:") => {
                    smol::Timer::after(Duration::from_millis(10)).await
                }
                other => return other,
            };
        }
    })
    .await?;
    assert_ne!(replacement.actor.id, source.actor.id);
    assert!(state.path().join("graphs/atlas.grafeo").is_file());
    grant(
        &admin,
        &replacement.actor.id,
        &host
            .authorization
            .resource(&host.record("/lab/embedder")?.actor),
        "reopened-embed",
        &["graph.embed"],
    )
    .await?;
    assert_eq!(
        ids(&call(&admin, ATLAS, "graph.search", search()).await?["hits"]),
        vec!["a3", "a2"]
    );
    assert_eq!(
        call(&admin, ATLAS, "graph.traverse", traversal()).await?["paths"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert!(
        exercise(&admin, &support, "graph.traverse", traversal())
            .await
            .unwrap_err()
            .contains("PermissionDenied")
    );
    server.cancel().await;
    Ok(())
}

#[test]
fn search_schema_advertises_only_enabled_query_types() {
    let desc = description();
    let schema = &desc["messages"]["graph.search"]["schema"];
    let validator = jsonschema::validator_for(schema).unwrap();
    assert_eq!(validator.is_valid(&search()), cfg!(feature = "embeddings"));
    assert!(validator.is_valid(&json!({
        "model": MODEL, "query": {"stream": {"name": "/lab/_streams/query"}}, "k": 1
    })));
}

#[test]
fn remote_replica_push_and_embedding_upload_through_a_mount() -> Result<()> {
    smol::block_on(async {
        let host = Host::new("/lab");
        registry::start(&host)?;
        let (admin, inbox) = host.register(
            "/lab/admin",
            false,
            participant_description("admin", &[]),
            json!({}),
        )?;
        crate::runtime::start_standard(admin.clone(), inbox);
        let files = tempfile::tempdir().map_err(io)?;
        let state = tempfile::tempdir().map_err(io)?;
        let listener = smol::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(io)?;
        let endpoint = format!("ws://{}", listener.local_addr().map_err(io)?);
        let streams = filesystem::start(&host, files.path(), endpoint.clone(), false)?;
        let source = start(
            &host,
            streams.clone(),
            state.path(),
            Config {
                name: "atlas".into(),
                scopes: ["shared".to_string()].into(),
                models: BTreeMap::new(),
                setup_package: None,
            },
        )?;
        let server = smol::spawn(transport::serve(host.clone(), listener, streams));
        let remote = Host::new("/desk");
        registry::start(&remote)?;
        let (user, inbox) = remote.register(
            "/desk/reader",
            false,
            participant_description("reader", &["graph.changed"]),
            json!({}),
        )?;
        grant(
            &user,
            &source.actor.id,
            &remote.authorization.resource(&user.actor),
            "remote-notices",
            &["graph.changed"],
        )
        .await?;
        let link = transport::connect(remote.clone(), &endpoint, "/mounted").await?;
        let graph = format!("{}/graphs/atlas", link.alias);
        let registry = format!("{}/_streams", link.alias);
        let resource = host.authorization.resource(&source.actor);
        grant(
            &admin,
            &user.actor.id,
            &resource,
            "remote-query",
            &[
                "graph.watch",
                "graph.watch.renew",
                "graph.unwatch",
                "graph.snapshot",
                "graph.search",
            ],
        )
        .await?;
        let scoped = host.authorization.policy.lock().unwrap().resources
            [&format!("{}::resource::scope/shared", source.actor.id)]
            .clone();
        let binding = grant(
            &admin,
            &user.actor.id,
            &scoped,
            "remote-view",
            &["read", "replicate"],
        )
        .await?;
        grant(
            &admin,
            &user.actor.id,
            &host.authorization.resource(&host.record(STREAMS)?.actor),
            "remote-streams",
            &["resolve", "create-upload"],
        )
        .await?;
        let transport_resource = host.authorization.policy.lock().unwrap().resources
            [&host.authorization.host_resource]
            .clone();
        grant(
            &admin,
            &user.actor.id,
            &transport_resource,
            "remote-transfer",
            &["stream.transfer"],
        )
        .await?;
        grant(
            &admin,
            &source.actor.id,
            &transport_resource,
            "notify-peer",
            &["peer.send"],
        )
        .await?;
        let watch = call(
            &user,
            &graph,
            "graph.watch",
            json!({"target":{"graph":true},"view":"replica","scopes":["shared"]}),
        )
        .await?;
        assert_eq!(watch["delivery"], "push");
        let handle = json!({"watchId":watch["watchId"]});
        let notice = || async {
            let event = deadline(Duration::from_secs(3), async { inbox.recv().await }).await?;
            user.validate(&event)?;
            assert_eq!(event.from.address, graph);
            assert_eq!(event.from.id, source.actor.id);
            assert_eq!(event.to_id.as_deref(), Some(user.actor.id.as_str()));
            assert_eq!(event.message.kind, "graph.changed");
            assert_eq!(event.message.payload, handle);
            assert!(event.causation.is_none());
            Ok::<_, String>(())
        };
        call(&admin,ATLAS,"graph.apply",json!({"puts":[entity("atlas","shared"),entity("guide","shared"),assertion("a1","shared","guide",[0.6,0.8])]})).await?;
        notice().await?;
        let upload = call(&user, &registry, "create-upload", json!({"size":8})).await?;
        let resolved = call(&user, &registry, "resolve", upload.clone()).await?;
        transport::upload_stream_authorized(
            &endpoint,
            &remote.native_resource_name(upload["name"].as_str().unwrap())?,
            &[1f32.to_le_bytes(), 0f32.to_le_bytes()].concat(),
            Some(resolved["ticket"].as_str().unwrap().into()),
        )
        .await?;
        let result = call(
            &user,
            &graph,
            "graph.search",
            json!({"query":{"stream":upload},"model":MODEL,"k":1}),
        )
        .await?;
        assert_eq!(ids(&result["hits"]), vec!["a1"]);
        assert!((result["hits"][0]["score"].as_f64().unwrap() - 0.6).abs() < 1e-5);
        let snapshot = call(&user, &graph, "graph.snapshot", json!({})).await?;
        assert!(
            snapshot["stream"]["name"]
                .as_str()
                .unwrap()
                .starts_with("/mounted/_streams/")
        );
        let mut resolved = call(&user, &registry, "resolve", snapshot["stream"].clone()).await?;
        resolved["name"] = json!(remote.native_resource_name(resolved["name"].as_str().unwrap())?);
        let mut replica = Replica::default();
        replica.refresh(pull(resolved, None)).await?;
        assert_eq!(
            query_replica(&replica)?["records"],
            json!(["a1", "atlas", "guide"])
        );
        auth(&admin, "roles.revoke", json!({"binding":binding})).await?;
        notice().await?;
        call(&user, &graph, "graph.unwatch", handle.clone()).await?;
        assert!(
            call(&user, &graph, "graph.watch.renew", handle.clone())
                .await
                .is_err()
        );
        let pinned = ActorRef {
            id: user.actor.id.clone(),
            address: "/desk/reader".into(),
        };
        let send = || source.send_tracked(&pinned, "graph.changed", handle.clone(), None);
        // Exercise cached token delivery followed by a fresh acquisition.
        send().await?;
        notice().await?;
        remote.remove(&user.actor)?;
        let (replacement, other) = remote.register(
            &user.actor.address,
            false,
            participant_description("reader", &["graph.changed"]),
            json!({}),
        )?;
        grant(
            &replacement,
            &source.actor.id,
            &remote.authorization.resource(&replacement.actor),
            "replacement-notices",
            &["graph.changed"],
        )
        .await?;
        assert_eq!(send().await.unwrap_err(), aos_core::ACTOR_GONE);
        assert_eq!(
            source
                .call(&pinned, "health", json!({}), None)
                .await
                .unwrap_err(),
            aos_core::ACTOR_GONE
        );
        assert!(other.try_recv().is_err());
        remote.close_peer(&link.alias);
        server.cancel().await;
        Ok(())
    })
}

#[test]
fn legacy_bundle_import_preserves_versions_and_retries_invalid_input() -> Result<()> {
    let dir = tempfile::tempdir().map_err(io)?;
    let legacy = dir.path().join("atlas.json");
    fs::write(&legacy, b"{").map_err(io)?;
    assert!(Store::open(dir.path(), "atlas").is_err());
    assert!(!dir.path().join("atlas.grafeo").exists());
    let r = json!({"id":"guide","scope":"shared","version":"original","data":{"kind":"entity","label":"Guide"}});
    fs::write(&legacy, json!({"format":FORMAT,"records":[r]}).to_string()).map_err(io)?;
    let scopes = Scopes::from(["shared".to_owned()]);
    {
        let store = Store::open(dir.path(), "atlas")?;
        let mut graph = store.graph.lock().unwrap();
        assert_eq!(graph.watch_view(None, &scopes)["guide"], "original");
        let mut put = entity("guide", "shared");
        put["expectedVersion"] = json!("original");
        graph.apply(parse(&json!({"puts":[put]}))?, &scopes, &scopes, || false)?;
    }
    let store = Store::open(dir.path(), "atlas")?;
    assert_ne!(
        store.graph.lock().unwrap().watch_view(None, &scopes)["guide"],
        "original"
    );
    Ok(())
}

/// Exit the writer process between commit and Grafeo's close-time checkpoint.
#[test]
fn reopen_committed_atlas_from_wal() -> Result<()> {
    const CHILD_DIR: &str = "AOS_TEST_GRAFEO_WAL_DIR";
    let scopes = Scopes::from(["shared".to_owned()]);
    if let Some(dir) = std::env::var_os(CHILD_DIR) {
        let store = Store::open(Path::new(&dir), "atlas")?;
        let mut graph = store.graph.lock().unwrap();
        let mut a1 = assertion("a1", "shared", "guide", [1., 0.]);
        let seed = json!({"puts":[entity("atlas","shared"),entity("guide","shared"),a1]});
        let versions = graph.apply(parse(&seed)?, &scopes, &scopes, || false)?;
        a1["expectedVersion"] = json!(versions["a1"]);
        a1["data"]["embedding"]["vector"] = json!([0., 1.]);
        graph.apply(parse(&json!({"puts":[a1]}))?, &scopes, &scopes, || false)?;
        std::process::exit(0);
    }
    let dir = tempfile::tempdir().map_err(io)?;
    let status = std::process::Command::new(std::env::current_exe().map_err(io)?)
        .args([
            "--exact",
            "knowledge_graph::tests::reopen_committed_atlas_from_wal",
        ])
        .env(CHILD_DIR, dir.path())
        .status()
        .map_err(io)?;
    assert!(status.success());
    let store = Store::open(dir.path(), "atlas")?;
    let graph = store.graph.lock().unwrap();
    assert_eq!(graph.record_count(), 3);
    let hits = graph.search(&[0., 1.], MODEL, 1, &scopes)?;
    assert_eq!(hits[0].id, "a1");
    assert!((hits[0].score - 1.).abs() < 0.0001);
    assert_eq!(
        graph
            .traverse("atlas", Direction::Out, &Scopes::new(), 1, 1, &scopes)?
            .0,
        [["atlas", "a1", "guide"]]
    );
    Ok(())
}
