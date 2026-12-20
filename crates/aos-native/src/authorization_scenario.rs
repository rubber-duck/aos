//! Maintained authorization scenario: real SDK, embedded V8, messages and streams.
mod delegation;
use crate::{
    js_host::JavaScript,
    runtime::{Context, Result},
    transport,
};
use aos_core::{
    authorization::{Resource, Scope},
    schema,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

pub(super) async fn auth(admin: &Context, op: &str, args: Value) -> Result<Value> {
    Ok(admin
        .call(
            &admin.host.address("_auth"),
            &format!("auth.{op}"),
            args,
            None,
        )
        .await?
        .message
        .payload)
}
pub(super) async fn role(admin: &Context, name: &str, permissions: Value) -> Result<String> {
    let role = auth(
        admin,
        "roles.publish",
        json!({"name":name,"permissions":permissions,"expectedRevision":0}),
    )
    .await?;
    let id = role["id"].as_str().ok_or("missing role id")?.to_owned();
    auth(
        admin,
        "roles.activate",
        json!({"role":id,"revision":1,"expectedActiveRevision":null}),
    )
    .await?;
    Ok(id)
}
pub(super) async fn assign(
    admin: &Context,
    subject: &str,
    role: &str,
    scope: Scope,
) -> Result<String> {
    let value = auth(
        admin,
        "roles.assign",
        json!({"subject":subject,"role":role,"expectedRevision":1,"scope":scope}),
    )
    .await?;
    Ok(value["id"].as_str().ok_or("missing binding id")?.into())
}
fn denied(result: Result<aos_core::Envelope>) -> Result<()> {
    match result {
        Err(e) if e.contains("PermissionDenied") => Ok(()),
        other => Err(format!("expected permission denial, received {other:?}")),
    }
}
pub(super) fn scope(resource: &Resource) -> Scope {
    Scope::Resource {
        id: resource.id.clone(),
        descendants: false,
    }
}
pub async fn run(service: &Arc<JavaScript>, endpoint: &str) -> Result<Value> {
    let host = &service.host;
    // Existing demonstrations opt into legacy trusted-peer behavior. This
    // scenario explicitly requires permissions and transport access tickets.
    host.trusted_peers.store(false, Ordering::Relaxed);
    let description = || {
        schema::description(
            "authorization-test",
            "Authorization scenario participant",
            BTreeMap::new(),
        )
    };
    let (admin, admin_inbox) =
        host.register_trusted(&host.address("admin"), false, description(), json!({}))?;
    crate::runtime::start_standard(admin.clone(), admin_inbox);
    let (reader, _) = host.register_with_authority(
        &host.address("reader"),
        false,
        description(),
        json!({}),
        false,
    )?;
    let (observer, observed) = host.register_with_authority(
        &host.address("observer"),
        false,
        description(),
        json!({}),
        false,
    )?;
    let (auditor, audited) =
        host.register_trusted(&host.address("auditor"), false, description(), json!({}))?;
    auditor
        .call(&host.address("_auth/_events"), "subscribe", json!({}), None)
        .await?;
    let package = json!({"manifest":{"manifestVersion":1,"name":"@test/authorization","version":"1.0.0","description":"Authorization fixture","exports":{".":"./index.ts"},"dependencies":{"@aos":"^1.1.0"}},"modules":{"./index.ts":include_str!("../tests/fixtures/authorization.ts")}});
    admin
        .call(
            &host.address("_packages"),
            "packages.publish",
            json!({"package":package}),
            None,
        )
        .await?;
    admin.call(&host.address("_packages"), "packages.spawn", json!({"name":"@test/authorization","version":"1.0.0","address":host.address("board"),"authority":"scoped"}), None).await?;
    let board = service.context(&host.address("board"))?;
    let actor_resource = host.authorization.resource(&board.actor);
    let catalog = auth(&admin, "catalog", json!({})).await?;
    let resource: Resource = serde_json::from_value(
        catalog["resources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["owner"] == board.actor.id && r["key"] == "one")
            .ok_or("missing actor resource")?
            .clone(),
    )
    .map_err(|e| e.to_string())?;
    denied(
        reader
            .call(&board.actor.address, "probe", json!({}), None)
            .await,
    )?;
    let permissions = json!([
        {"resourceType":actor_resource.resource_type,"action":"probe"},
        {"resourceType":actor_resource.resource_type,"action":"read"},
        {"resourceType":actor_resource.resource_type,"action":"guarded"},
        {"resourceType":resource.resource_type,"action":"read"}
    ]);
    let reader_role = role(&admin, "reader", permissions.clone()).await?;
    let policy_event = crate::runtime::deadline(Duration::from_secs(3), async {
        audited.recv().await.map_err(|e| e.to_string())
    })
    .await?;
    if policy_event.message.kind != "activity"
        || policy_event.message.payload["phase"] != "authorization.roles.publish"
    {
        return Err(format!("missing policy audit event: {policy_event:?}"));
    }
    auditor
        .call(
            &host.address("_auth/_events"),
            "unsubscribe",
            json!({}),
            None,
        )
        .await?;
    assign(
        &admin,
        &reader.actor.id,
        &reader_role,
        scope(&actor_resource),
    )
    .await?;
    let resource_binding = assign(&admin, &reader.actor.id, &reader_role, scope(&resource)).await?;
    let probe = reader
        .call(
            &board.actor.address,
            "probe",
            json!({"forgedSubject":admin.actor.id}),
            None,
        )
        .await?
        .message
        .payload;
    if probe
        != json!({"callerRead":true,"callerWrite":false,"selfRead":false,"denied":["admin","spawn","restart","stream"]})
    {
        return Err(format!("SDK caller or escalation check failed: {probe}"));
    }
    denied(
        reader
            .call(&board.actor.address, "read", json!({"other":true}), None)
            .await,
    )?;
    let event_feed = host
        .record(&format!("{}/_events", board.actor.address))?
        .actor;
    let events_resource = host.authorization.resource(&event_feed);
    let observation_role = role(
        &admin,
        "observation",
        json!([{"resourceType":events_resource.resource_type,"action":"subscribe"}]),
    )
    .await?;
    let observation_binding = assign(
        &admin,
        &observer.actor.id,
        &observation_role,
        scope(&events_resource),
    )
    .await?;
    observer
        .call(&event_feed.address, "subscribe", json!({}), None)
        .await?;
    denied(
        observer
            .call(
                &format!("{}/_state-changes", board.actor.address),
                "subscribe",
                json!({}),
                None,
            )
            .await,
    )?;
    reader
        .call(&board.actor.address, "guarded", json!({}), None)
        .await?;
    let event = crate::runtime::deadline(Duration::from_secs(3), async {
        observed.recv().await.map_err(|e| e.to_string())
    })
    .await?;
    if event.message.kind != "activity" || event.message.payload["phase"] != "board.read" {
        return Err(format!("wrong observation: {event:?}"));
    }
    auth(
        &admin,
        "roles.revoke",
        json!({"binding":observation_binding}),
    )
    .await?;
    reader
        .call(&board.actor.address, "guarded", json!({}), None)
        .await?;
    // A following outbox health query is a mailbox barrier after the publication.
    admin
        .call(&event_feed.address, "health", json!({}), None)
        .await?;
    if observed.try_recv().is_ok() {
        return Err("revoked observer received an event".into());
    }
    auth(
        &admin,
        "roles.publish",
        json!({"name":"reader","permissions":[],"expectedRevision":1}),
    )
    .await?;
    reader
        .call(&board.actor.address, "guarded", json!({}), None)
        .await?;
    auth(
        &admin,
        "roles.activate",
        json!({"role":reader_role,"revision":2,"expectedActiveRevision":1}),
    )
    .await?;
    // Both the actor permission and resource guard still use revision 1.
    reader
        .call(&board.actor.address, "guarded", json!({}), None)
        .await?;
    let narrowed = auth(
        &admin,
        "roles.migrate",
        json!({"binding":resource_binding,"revision":2,"expectedRevision":1}),
    )
    .await?;
    if narrowed["roleRevision"] != 2 || narrowed["id"] != resource_binding {
        return Err(format!("migration changed the wrong grant: {narrowed}"));
    }
    denied(
        reader
            .call(&board.actor.address, "guarded", json!({}), None)
            .await,
    )?;
    auth(
        &admin,
        "roles.activate",
        json!({"role":reader_role,"revision":1,"expectedActiveRevision":2}),
    )
    .await?;
    denied(
        reader
            .call(&board.actor.address, "guarded", json!({}), None)
            .await,
    )?;
    let replacement = assign(&admin, &reader.actor.id, &reader_role, scope(&resource)).await?;
    reader
        .call(&board.actor.address, "guarded", json!({}), None)
        .await?;
    let preview = auth(
        &admin,
        "roles.preview-invalidation",
        json!({"role":reader_role,"revision":2}),
    )
    .await?;
    if preview["total"] != 1 || preview["affected"][0]["id"] != resource_binding {
        return Err("wrong role invalidation impact".into());
    }
    auth(
        &admin,
        "roles.invalidate",
        json!({"role":reader_role,"revision":2,"expectedPolicyVersion":preview["policyVersion"]}),
    )
    .await?;
    reader
        .call(&board.actor.address, "guarded", json!({}), None)
        .await?;
    auth(&admin, "roles.revoke", json!({"binding":replacement})).await?;
    denied(
        reader
            .call(&board.actor.address, "guarded", json!({}), None)
            .await,
    )?;

    delivery_scenario(service, &admin, &reader, &board, &resource, &reader_role).await?;

    // Future-only revocation preserves accepted authority.
    let (queued, inbox) = host.register_with_authority(
        &host.address("queued"),
        false,
        description(),
        json!({}),
        false,
    )?;
    let qr = host.authorization.resource(&queued.actor);
    let qrole = role(
        &admin,
        "queued",
        json!([{"resourceType":qr.resource_type,"action":"health"}]),
    )
    .await?;
    let qb = assign(&admin, &reader.actor.id, &qrole, scope(&qr)).await?;
    reader.send(&queued.actor.address, "health", json!({}), None)?;
    auth(&admin, "roles.revoke", json!({"binding":qb})).await?;
    let accepted = inbox.recv().await?;
    queued.validate(&accepted)?;
    drop(accepted);

    let fs = host.record(&host.address("filesystem"))?.actor;
    let fr = host.authorization.resource(&fs);
    let stream_actor = service.streams.context.actor.clone();
    let sr = host.authorization.resource(&stream_actor);
    let file_role = role(
        &admin,
        "files",
        json!([
            {"resourceType":fr.resource_type,"action":"list"},
            {"resourceType":fr.resource_type,"action":"open"},
            {"resourceType":sr.resource_type,"action":"resolve"}
        ]),
    )
    .await?;
    let registry = host.record(&host.address("_registry"))?.actor;
    let registry_resource = host.authorization.resource(&registry);
    let discovery_role = role(
        &admin,
        "discovery",
        json!([
            {"resourceType":registry_resource.resource_type,"action":"registry.list"},
            {"resourceType":registry_resource.resource_type,"action":"registry.describe"},
            {"resourceType":fr.resource_type,"action":"discover"},
            {"resourceType":fr.resource_type,"action":"describe"}
        ]),
    )
    .await?;
    assign(
        &admin,
        &reader.actor.id,
        &discovery_role,
        scope(&registry_resource),
    )
    .await?;
    assign(&admin, &reader.actor.id, &discovery_role, scope(&fr)).await?;
    let visible = reader
        .call(&registry.address, "registry.list", json!({}), None)
        .await?
        .message
        .payload;
    if visible["actors"]
        .as_array()
        .is_none_or(|a| a.len() != 1 || a[0]["id"] != fs.id)
    {
        return Err(format!("registry leaked an actor: {visible}"));
    }
    reader
        .call(
            &registry.address,
            "registry.describe",
            json!({"address":fs.address}),
            None,
        )
        .await?;
    denied(
        reader
            .call(
                &registry.address,
                "registry.describe",
                json!({"address":board.actor.address}),
                None,
            )
            .await,
    )?;
    denied(
        reader
            .call(
                &host.address("os/process"),
                "process.open",
                json!({"profile":"node","arguments":[]}),
                None,
            )
            .await,
    )?;
    denied(
        reader
            .call(&host.address("filesystem/_state"), "list", json!({}), None)
            .await,
    )?;
    let fb = assign(&admin, &reader.actor.id, &file_role, scope(&fr)).await?;
    assign(&admin, &reader.actor.id, &file_role, scope(&sr)).await?;
    let file = reader
        .call(&fs.address, "open", json!({"entry":"fixture.txt"}), None)
        .await?
        .message
        .payload;
    let reference = file["stream"]
        .as_object()
        .map(|_| file["stream"].clone())
        .unwrap_or(file);
    let resolved = reader
        .call(&stream_actor.address, "resolve", reference.clone(), None)
        .await?
        .message
        .payload;
    let name = reference["name"].as_str().ok_or("missing stream name")?;
    if transport::read_stream(endpoint, name, Default::default(), |_| {})
        .await
        .is_ok()
    {
        return Err("stream allowed without transport ticket".into());
    }
    let ticket = resolved["ticket"]
        .as_str()
        .ok_or("missing access ticket")?
        .to_owned();
    let bytes = transport::read_stream(
        endpoint,
        name,
        transport::ReadOptions {
            ticket: Some(ticket.clone()),
            ..Default::default()
        },
        |_| {},
    )
    .await?;
    if bytes != b"authorization fixture\n" {
        return Err("stream bytes differ".into());
    }
    if service.streams.claim_access(name, Some(&ticket)).is_ok() {
        return Err("stream ticket replay succeeded".into());
    }
    let next = reader
        .call(&fs.address, "open", json!({"entry":"fixture.txt"}), None)
        .await?
        .message
        .payload;
    // Even when publication is allowed, _packages must not use its own
    // administrator authority to read an unrelated actor's stream.
    let packages = host.record(&host.address("_packages"))?.actor;
    let pr = host.authorization.resource(&packages);
    let auth_actor = host.record(&host.address("_auth"))?.actor;
    let ar = host.authorization.resource(&auth_actor);
    let operations = role(
        &admin,
        "restricted-administration",
        json!([
            {"resourceType":pr.resource_type,"action":"packages.publish"},
            {"resourceType":ar.resource_type,"action":"auth.roles.assign"},
            {"resourceType":ar.resource_type,"action":"auth.roles.migrate"},
            {"resourceType":ar.resource_type,"action":"auth.roles.invalidate"}
        ]),
    )
    .await?;
    assign(&admin, &reader.actor.id, &operations, scope(&pr)).await?;
    assign(&admin, &reader.actor.id, &operations, scope(&ar)).await?;
    let victim = admin
        .call(&fs.address, "open", json!({"entry":"fixture.txt"}), None)
        .await?
        .message
        .payload;
    denied(
        reader
            .call(
                &packages.address,
                "packages.publish",
                json!({"stream":victim}),
                None,
            )
            .await,
    )?;
    let resolved = reader
        .call(&stream_actor.address, "resolve", next.clone(), None)
        .await?
        .message
        .payload;
    auth(&admin, "roles.revoke", json!({"binding":fb})).await?;
    if service
        .streams
        .claim_access(next["name"].as_str().unwrap(), resolved["ticket"].as_str())
        .is_ok()
    {
        return Err("stream ticket survived policy revocation".into());
    }
    denied(reader.call(&host.address("_auth"), "auth.roles.assign", json!({"subject":reader.actor.id,"role":"$host::administrator","scope":{"kind":"all"}}), None).await)?;
    denied(
        reader
            .call(
                &host.address("_auth"),
                "auth.roles.migrate",
                json!({"binding":resource_binding,"expectedRevision":2,"revision":1}),
                None,
            )
            .await,
    )?;
    denied(
        reader
            .call(
                &host.address("_auth"),
                "auth.roles.invalidate",
                json!({"role":reader_role,"revision":1}),
                None,
            )
            .await,
    )?;
    let remote = cross_host(service, endpoint, &admin, &file_role, &fr, &sr).await?;
    delegation::run(&admin, &board).await?;
    Ok(
        json!({"sdk":probe,"threeHostDelegation":true,"scopes":true,"liveRevisions":true,"revocation":true,"queuedRevocation":true,"acceptedContext":true,"runningCancellation":true,"completionTracking":true,"independentObservation":true,"streamBytes":bytes.len(),"streamTickets":true,"remote":remote}),
    )
}

// A separate native host process exercises configured remote identity grants.
// The test transports trust each other's sender assertions; this is not a peer
// authentication protocol or a claim of hostile-network isolation.
struct PeerProcess {
    child: std::process::Child,
    input: std::process::ChildStdin,
    output: Arc<std::sync::Mutex<std::io::BufReader<std::process::ChildStdout>>>,
}
impl Drop for PeerProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl PeerProcess {
    fn signal(&mut self) -> Result<()> {
        use std::io::Write;
        writeln!(self.input, "continue").map_err(|e| e.to_string())
    }
    async fn read(&self) -> Result<Value> {
        use std::io::BufRead;
        let output = self.output.clone();
        crate::runtime::deadline(
            Duration::from_secs(15),
            smol::unblock(move || {
                let mut line = String::new();
                output
                    .lock()
                    .unwrap()
                    .read_line(&mut line)
                    .map_err(|e| e.to_string())?;
                serde_json::from_str(&line)
                    .map_err(|e| format!("invalid peer output {line:?}: {e}"))
            }),
        )
        .await
    }
}
async fn cross_host(
    service: &Arc<JavaScript>,
    endpoint: &str,
    admin: &Context,
    role: &str,
    fs: &Resource,
    streams: &Resource,
) -> Result<Value> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(std::env::current_exe().map_err(|e| e.to_string())?)
        .args(["authorization-peer", "--connect", endpoint])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| e.to_string())?;
    let input = child.stdin.take().unwrap();
    let output = Arc::new(std::sync::Mutex::new(std::io::BufReader::new(
        child.stdout.take().unwrap(),
    )));
    let mut peer = PeerProcess {
        child,
        input,
        output,
    };
    let ready = peer.read().await?;
    let subject = ready["actor"]["id"]
        .as_str()
        .ok_or("peer did not report identity")?;
    if !service
        .host
        .owner_present(&serde_json::from_value(ready["actor"].clone()).map_err(|e| e.to_string())?)
    {
        return Err("peer sender is not on the connected host".into());
    }
    let binding = assign(admin, subject, role, scope(fs)).await?;
    assign(admin, subject, role, scope(streams)).await?;
    peer.signal()?;
    let read = peer.read().await?;
    if read["bytes"] != 22 || read["adminDenied"] != true {
        return Err(format!("remote read or escalation check failed: {read}"));
    }
    auth(admin, "roles.revoke", json!({"binding":binding})).await?;
    peer.signal()?;
    let result = peer.read().await?;
    if result["revoked"] != true {
        return Err(format!("remote revocation failed: {result}"));
    }
    let (target, _inbox) = service.host.register(
        &service.host.address("remote-queued"),
        false,
        schema::description(
            "remote-queue",
            "Remote cancellation fixture",
            BTreeMap::new(),
        ),
        json!({}),
    )?;
    let resource = service.host.authorization.resource(&target.actor);
    let queue_role = self::role(
        admin,
        "remote-queue",
        json!([{"resourceType":resource.resource_type,"action":"health"}]),
    )
    .await?;
    let binding = assign(admin, subject, &queue_role, scope(&resource)).await?;
    peer.signal()?;
    crate::runtime::deadline(Duration::from_secs(5), async {
        while service
            .host
            .authorization
            .deliveries
            .inspect(Some(&target.actor.id))["outstanding"]
            .as_array()
            .unwrap()
            .is_empty()
        {
            smol::Timer::after(Duration::from_millis(5)).await;
        }
        Ok(())
    })
    .await?;
    auth(
        admin,
        "roles.revoke",
        json!({"binding":binding,"mode":"queued"}),
    )
    .await?;
    if peer.read().await?["queuedCancelled"] != true {
        return Err("remote queued cancellation was not reported".into());
    }
    Ok(
        json!({"twoProcesses":true,"bytes":read["bytes"],"revocation":true,"adminDenied":true,"queuedCancelled":true}),
    )
}
fn print(value: Value) -> Result<()> {
    use std::io::Write;
    println!("{value}");
    std::io::stdout().flush().map_err(|e| e.to_string())
}
async fn wait_signal() -> Result<()> {
    smol::unblock(|| {
        let mut s = String::new();
        std::io::stdin()
            .read_line(&mut s)
            .map_err(|e| e.to_string())?;
        if s.trim() == "continue" {
            Ok(())
        } else {
            Err("missing peer release".into())
        }
    })
    .await
}
pub async fn peer(endpoint: &str) -> Result<()> {
    let host = crate::runtime::Host::new("/peer");
    crate::registry::start(&host)?;
    let (reader, inbox) = host.register_trusted(
        &host.address("reader"),
        false,
        schema::description("peer-reader", "Cross-host scoped reader", BTreeMap::new()),
        json!({}),
    )?;
    crate::runtime::start_standard(reader.clone(), inbox);
    let connection = transport::connect(host.clone(), endpoint, "/source").await?;
    print(json!({"actor":reader.actor}))?;
    wait_signal().await?;
    reader
        .call("/source/filesystem", "list", json!({}), None)
        .await?;
    let file = reader
        .call(
            "/source/filesystem",
            "open",
            json!({"entry":"fixture.txt"}),
            None,
        )
        .await?
        .message
        .payload;
    let resolved = reader
        .call("/source/_streams", "resolve", file.clone(), None)
        .await?
        .message
        .payload;
    let bytes = transport::read_stream(
        endpoint,
        &host.native_resource_name(file["name"].as_str().unwrap())?,
        transport::ReadOptions {
            ticket: resolved["ticket"].as_str().map(String::from),
            ..Default::default()
        },
        |_| {},
    )
    .await?;
    if bytes != b"authorization fixture\n" {
        return Err("remote byte mismatch".into());
    }
    denied(reader.call("/source/_auth", "auth.roles.assign", json!({"role":"$host::administrator","subject":reader.actor.id,"scope":{"kind":"all"}}), None).await)?;
    print(json!({"bytes":bytes.len(),"adminDenied":true}))?;
    wait_signal().await?;
    denied(
        reader
            .call("/source/filesystem", "list", json!({}), None)
            .await,
    )?;
    print(json!({"revoked":true}))?;
    wait_signal().await?;
    let result = reader
        .call("/source/remote-queued", "health", json!({}), None)
        .await;
    if !result.is_err_and(|error| error.contains("DeliveryCancelled")) {
        return Err("remote queued request did not report cancellation".into());
    }
    print(json!({"queuedCancelled":true}))?;
    transport::shutdown(&host, connection).await
}

async fn delivery_scenario(
    service: &Arc<JavaScript>,
    admin: &Arc<Context>,
    reader: &Arc<Context>,
    board: &Arc<Context>,
    resource: &Resource,
    reader_role: &str,
) -> Result<()> {
    let host = &service.host;
    let count = board.state.lock().unwrap()["count"].as_u64().unwrap();
    let description = || {
        schema::description(
            "delivery-test",
            "Delivery cancellation participant",
            BTreeMap::new(),
        )
    };
    let (holder, _held_inbox) = host.register_with_authority(
        &host.address("holder"),
        false,
        description(),
        json!({}),
        false,
    )?;
    let board_resource = host.authorization.resource(&board.actor);
    let hold_role = role(
        admin,
        "hold",
        json!([{"resourceType":board_resource.resource_type,"action":"hold"}]),
    )
    .await?;
    let hold_binding = assign(admin, &holder.actor.id, &hold_role, scope(&board_resource)).await?;
    holder.send(&board.actor.address, "hold", json!({}), None)?;
    crate::runtime::deadline(Duration::from_secs(5), async {
        while board.state.lock().unwrap()["holding"] != true {
            smol::Timer::after(Duration::from_millis(5)).await;
        }
        Ok(())
    })
    .await?;
    // This read must keep its accepted permission while waiting in the JS queue.
    let read_binding = assign(admin, &reader.actor.id, reader_role, scope(resource)).await?;
    reader.send(&board.actor.address, "read", json!({}), None)?;
    auth(
        admin,
        "roles.revoke",
        json!({"binding":read_binding,"mode":"future"}),
    )
    .await?;
    let (discarded, _discarded_inbox) = host.register_with_authority(
        &host.address("discarded"),
        false,
        description(),
        json!({}),
        false,
    )?;
    let discard_binding = assign(
        admin,
        &discarded.actor.id,
        reader_role,
        scope(&board_resource),
    )
    .await?;
    assign(admin, &discarded.actor.id, reader_role, scope(resource)).await?;
    discarded.send(&board.actor.address, "read", json!({}), None)?;
    let report = auth(
        admin,
        "roles.revoke",
        json!({"binding":discard_binding,"mode":"queued"}),
    )
    .await?;
    if report["dropped"] != 1 || report["cancellationRequested"] != 0 {
        return Err(format!("queued cancellation report: {report}"));
    }
    let report = auth(
        admin,
        "roles.revoke",
        json!({"binding":hold_binding,"mode":"running"}),
    )
    .await?;
    if report["cancellationRequested"] != 1 {
        return Err(format!("running cancellation report: {report}"));
    }
    let status = admin
        .call(&board.actor.address, "test-status", json!({}), None)
        .await?
        .message
        .payload;
    if status != json!({"cancellationObserved":true,"operationBlocked":true,"count":count+1}) {
        return Err(format!("JS delivery scenario failed: {status}"));
    }
    crate::runtime::deadline(Duration::from_secs(5), async {
        loop {
            let view = host.authorization.deliveries.inspect(Some(&board.actor.id));
            if view["outstanding"].as_array().unwrap().is_empty() {
                break;
            }
            smol::Timer::after(Duration::from_millis(5)).await;
        }
        Ok(())
    })
    .await?;
    // Pending request helpers receive cancellation without waiting for a timeout.
    let (target, _target_inbox) = host.register(
        &host.address("pending-cancellation"),
        false,
        description(),
        json!({}),
    )?;
    let target_resource = host.authorization.resource(&target.actor);
    let pending_role = role(
        admin,
        "pending-health",
        json!([{"resourceType":target_resource.resource_type,"action":"health"}]),
    )
    .await?;
    let pending_binding = assign(
        admin,
        &reader.actor.id,
        &pending_role,
        scope(&target_resource),
    )
    .await?;
    let caller = reader.clone();
    let address = target.actor.address.clone();
    let task = smol::spawn(async move { caller.call(&address, "health", json!({}), None).await });
    crate::runtime::deadline(Duration::from_secs(5), async {
        while host
            .authorization
            .deliveries
            .inspect(Some(&target.actor.id))["outstanding"]
            .as_array()
            .unwrap()
            .is_empty()
        {
            smol::Timer::after(Duration::from_millis(5)).await;
        }
        Ok(())
    })
    .await?;
    auth(
        admin,
        "roles.revoke",
        json!({"binding":pending_binding,"mode":"queued"}),
    )
    .await?;
    let error = crate::runtime::deadline(Duration::from_secs(2), async { Ok(task.await) })
        .await?
        .expect_err("queued request should be cancelled");
    if !error.contains("DeliveryCancelled") {
        return Err(error);
    }
    Ok(())
}
