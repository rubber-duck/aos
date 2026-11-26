//! The demo and integration tests drive the same actor scenario through messages.
use crate::{
    actors, outbox, registry,
    runtime::{self, Context, Host, Result},
    transport::{self, ReadOptions},
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use std::{collections::BTreeMap, io::Write, path::Path};

fn ensure(condition: bool, message: &str) -> Result<()> {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}
async fn state(driver: &Context, target: &str) -> Result<Value> {
    let response = driver
        .call(target, "get-state", json!({}), None)
        .await?
        .message
        .payload;
    let mut state = response["state"].clone();
    state["feedActive"] = response["observation"]["events"].clone();
    state["stateFeedActive"] = response["observation"]["state"].clone();
    Ok(state)
}
async fn await_phase(driver: &Context, phase: &str, count: u64) -> Result<()> {
    driver
        .call(
            &driver.host.address("observer"),
            "await-activity",
            json!({"phase":phase,"count":count}),
            None,
        )
        .await?;
    Ok(())
}
async fn expect_error(
    driver: &Context,
    target: &str,
    kind: &str,
    payload: Value,
    code: &str,
) -> Result<Value> {
    let reply = driver.request(target, kind, payload, None).await?;
    ensure(
        reply.message.kind == "error" && reply.message.payload["code"] == code,
        &format!("expected {code} from {kind}, received {:?}", reply.message),
    )?;
    Ok(reply.message.payload)
}

pub async fn run(
    endpoint: &str,
    output: &Path,
    mode: &str,
    namespace: &str,
    preferred_alias: &str,
) -> Result<()> {
    ensure(
        matches!(mode, "demo" | "checks" | "interrupt" | "routing"),
        "unknown scenario",
    )?;
    let host = Host::new_trusted(namespace);
    registry::start(&host)?;
    if mode == "routing" {
        crate::workers::start(&host)?;
    }
    let alias = host.choose_alias(preferred_alias)?;
    let fs_storage = format!("{alias}/filesystem");
    let filesystem = fs_storage.as_str();
    let stream_storage = format!("{alias}/_streams");
    let streams = stream_storage.as_str();
    let reader_storage = host.address("reader");
    let reader_address = reader_storage.as_str();
    let observer_storage = host.address("observer");
    let observer_address = observer_storage.as_str();
    let driver_storage = host.address("_driver");
    let driver_address = driver_storage.as_str();
    let (first_chunk_tx, first_chunk_rx) = smol::channel::bounded(1);
    let (reader, outputs) = actors::start_reader(
        &host,
        ReadOptions {
            ticket: None,
            first_chunk_barrier: if mode == "interrupt" {
                Some(first_chunk_tx)
            } else {
                None
            },
        },
        filesystem.to_owned(),
    )?;
    let (_observer, timeline) = actors::start_observer(&host)?;
    let mut messages = BTreeMap::new();
    for description in [
        crate::filesystem::description(),
        actors::reader_description(),
        actors::observer_description(),
        registry::description(),
        crate::workers::description(),
    ] {
        for (name, entry) in description["messages"].as_object().unwrap() {
            let mut entry = entry.clone();
            entry["directions"] = json!(["incoming", "outgoing"]);
            messages.insert(name.clone(), entry);
        }
    }
    let (driver, inbox) = host.register(driver_address, true, actors::with_client_protocol(schema::description("scenario-driver", "Native scenario instrumentation; all participants are driven through ordinary runtime messages.", messages)), json!({"phase":"running"}))?;
    outbox::start(&host, &driver)?;
    runtime::start_standard(driver.clone(), inbox);
    let connection = transport::connect(host.clone(), endpoint, preferred_alias).await?;
    let routing = if mode == "routing" {
        crate::routing_scenario::run(&driver, &connection.alias).await?
    } else {
        Value::Null
    };
    let mut descriptions = BTreeMap::new();
    let mut initial_states = BTreeMap::new();
    for address in [
        filesystem,
        &format!("{filesystem}/_events"),
        streams,
        &format!("{streams}/_events"),
        reader_address,
        &format!("{reader_address}/_events"),
        observer_address,
        &format!("{observer_address}/_events"),
        driver_address,
        &format!("{driver_address}/_events"),
        &host.address("_registry"),
        &host.address("_registry/_events"),
        &format!("{alias}/_registry"),
        &format!("{alias}/_registry/_events"),
    ] {
        let description = registry::lookup(&driver, address).await?;
        ensure(
            jsonschema::is_valid(&schema::description_schema(), &description),
            "invalid actor description",
        )?;
        for message in description["messages"].as_object().unwrap().values() {
            jsonschema::meta::validate(&message["schema"])
                .map_err(|e| format!("invalid payload schema: {e}"))?;
        }
        let health = driver.call(address, "health", json!({}), None).await?;
        ensure(
            health.message.payload["status"] == "ok",
            "unhealthy participant",
        )?;
        initial_states.insert(address.to_owned(), state(&driver, address).await?);
        descriptions.insert(address.to_owned(), description);
    }
    driver
        .call(
            observer_address,
            "watch",
            json!({"source":filesystem}),
            None,
        )
        .await?;
    let initial_observer = state(&driver, observer_address).await?;
    ensure(
        initial_observer["messages"] == 0,
        "subscribe unexpectedly delivered an initial snapshot",
    )?;
    ensure(
        state(&driver, filesystem).await?["feedActive"] == true,
        "upstream subscription is not ready",
    )?;
    ensure(
        state(&driver, &format!("{filesystem}/_events")).await?["observers"] == 1,
        "missing observer registration",
    )?;
    println!(
        "{}",
        json!({"event":"observation-ready","initialSnapshot":false})
    );

    if mode == "interrupt" {
        let read_driver = driver.clone();
        let read_address = reader_address.to_owned();
        let reading = smol::spawn(async move {
            read_driver
                .request(
                    &read_address,
                    "read",
                    json!({"entry":"interrupt.bin"}),
                    None,
                )
                .await
        });
        runtime::deadline(runtime::REQUEST_TIMEOUT, async {
            first_chunk_rx.recv().await.map_err(|e| e.to_string())
        })
        .await?;
        let progress = state(&driver, reader_address).await?;
        ensure(
            progress["phase"] == "reading" && progress["bytes"].as_u64().unwrap_or(0) > 0,
            "reader progress not inspectable during transfer",
        )?;
        println!(
            "{}",
            json!({"event":"first-chunk","bytes":progress["bytes"],"readerState":progress})
        );
        std::io::stdout().flush().map_err(|e| e.to_string())?;
        let reply = reading.await?;
        ensure(
            reply.message.kind == "error",
            "interrupted reader reported success",
        )?;
        let final_reader = state(&driver, reader_address).await?;
        ensure(
            final_reader["phase"] == "failed"
                && final_reader["completed"] == 0
                && final_reader["bytes"].as_u64().unwrap_or(0) > 0,
            "interrupted reader state is inconsistent",
        )?;
        ensure(
            outputs.lock().unwrap().is_empty(),
            "interrupted bytes published as a completed file",
        )?;
        write_report(
            output,
            json!({"scenario":mode,"reader":final_reader,"error":reply.message.payload,"events":timeline.lock().unwrap().clone()}),
            &outputs,
        )?;
        transport::shutdown(&host, connection).await?;
        println!(
            "{}",
            json!({"event":"complete","scenario":mode,"result":"interruption correctly failed"})
        );
        return Ok(());
    }

    // A second listener exercises first/last transitions without changing the source feed.
    driver
        .call(
            &format!("{filesystem}/_events"),
            "subscribe",
            json!({}),
            None,
        )
        .await?;
    ensure(
        state(&driver, &format!("{filesystem}/_events")).await?["observers"] == 2,
        "second observer was not added",
    )?;
    driver
        .call(
            &format!("{filesystem}/_events"),
            "unsubscribe",
            json!({}),
            None,
        )
        .await?;
    ensure(
        state(&driver, filesystem).await?["feedActive"] == true,
        "removing one observer removed the remaining feed",
    )?;

    let first = driver.call(reader_address, "read", json!({}), None).await?;
    ensure(
        first.message.kind == "read-complete",
        "reader did not finish first file",
    )?;
    await_phase(&driver, "stream.source-finished", 1).await?;
    let second = driver
        .call(reader_address, "read", json!({"entry":"empty.bin"}), None)
        .await?;
    ensure(
        second.message.payload["bytes"] == 0,
        "empty file was not an empty stream",
    )?;
    await_phase(&driver, "stream.source-finished", 2).await?;
    let mut failures = Vec::new();
    if mode == "checks" {
        for entry in [
            "missing.bin",
            "../outside.txt",
            "/etc/passwd",
            "sub/../binary.bin",
            "..",
            ".",
            "escape.bin",
            "inside-link.bin",
            "C:\\outside.txt",
        ] {
            failures.push(
                expect_error(
                    &driver,
                    filesystem,
                    "open",
                    json!({"entry":entry}),
                    "entry-unavailable",
                )
                .await?,
            );
        }
        failures.push(
            expect_error(
                &driver,
                filesystem,
                "open",
                json!({"entry":42}),
                "invalid-message",
            )
            .await?,
        );
        failures
            .push(expect_error(&driver, filesystem, "ping", json!({}), "invalid-message").await?);
        failures.push(
            expect_error(
                &driver,
                filesystem,
                "subscribe",
                json!({}),
                "invalid-subscription",
            )
            .await?,
        );
        failures.push(
            expect_error(
                &driver,
                streams,
                "resolve",
                json!({"name":format!("{alias}/_streams/missing")}),
                "unknown-stream",
            )
            .await?,
        );
        ensure(
            driver
                .call(&format!("{alias}/absent"), "get-state", json!({}), None)
                .await
                .is_err(),
            "unknown actor unexpectedly resolved",
        )?;
        ensure(
            transport::read_stream(
                endpoint,
                "/source/_streams/missing",
                ReadOptions::default(),
                |_| {},
            )
            .await
            .is_err(),
            "unknown binary stream unexpectedly opened",
        )?;
        let reference = driver
            .call(filesystem, "open", json!({"entry":"binary.bin"}), None)
            .await?;
        let resolved = driver
            .call(
                streams,
                "resolve",
                reference.message.payload.clone(),
                Some(&reference),
            )
            .await?;
        transport::abandon_stream(
            endpoint,
            &host.native_resource_name(resolved.message.payload["name"].as_str().unwrap())?,
        )
        .await?;
        await_phase(&driver, "stream.source-failed", 1).await?;
        failures.push(
            expect_error(
                &driver,
                streams,
                "resolve",
                reference.message.payload,
                "unknown-stream",
            )
            .await?,
        );
    }
    let observed = state(&driver, observer_address).await?;
    driver
        .call(observer_address, "unwatch", json!({}), None)
        .await?;
    let final_outbox = state(&driver, &format!("{filesystem}/_events")).await?;
    let final_source = state(&driver, filesystem).await?;
    ensure(
        final_outbox["observers"] == 0
            && final_outbox["upstreamActive"] == false
            && final_source["feedActive"] == false,
        "last unsubscribe did not clean up source and outbox",
    )?;
    driver.call(filesystem, "list", json!({}), None).await?;
    let final_observer = state(&driver, observer_address).await?;
    ensure(
        final_observer["messages"] == observed["messages"],
        "unsubscribed observer received new publications",
    )?;
    let final_reader = state(&driver, reader_address).await?;
    ensure(
        final_reader["completed"] == 2 && reader.state_view()["state"]["phase"] == "complete",
        "reader exposed state is inconsistent",
    )?;
    let events = timeline.lock().unwrap().clone();
    verify_timeline(&events, filesystem, reader_address)?;
    write_report(
        output,
        json!({
            "scenario":mode,"routing":routing,"subscriptionReady":true,"initialSnapshot":false,"cleanup":true,
            "reads":[first.message.payload,second.message.payload],"events":events,"descriptions":descriptions,
            "initialStates":initial_states,"reader":final_reader,"filesystem":final_source,"observer":final_observer,"outbox":final_outbox,"failures":failures,
            "hostObserved":{"delivered":host.delivered.load(std::sync::atomic::Ordering::Relaxed),"rejected":host.rejected.load(std::sync::atomic::Ordering::Relaxed)}
        }),
        &outputs,
    )?;
    transport::shutdown(&host, connection).await?;
    println!(
        "{}",
        json!({"event":"complete","scenario":mode,"result":"two file streams consumed; observation cleaned up"})
    );
    Ok(())
}

fn verify_timeline(events: &[Envelope], filesystem: &str, reader_address: &str) -> Result<()> {
    for phase in [
        "list.requested",
        "list.completed",
        "stream.requested",
        "stream.available",
        "stream.opened",
        "stream.source-finished",
    ] {
        let event = events
            .iter()
            .find(|e| {
                e.message.payload["phase"] == phase
                    && e.message.payload["requester"]["address"] == reader_address
            })
            .ok_or_else(|| format!("missing reader activity: {phase}"))?;
        ensure(
            event.from.address == filesystem
                && event.causation.as_ref()
                    == event.message.payload["request"]
                        .as_str()
                        .map(String::from)
                        .as_ref()
                && !event.correlation.is_empty(),
            "activity lost source or causal attribution",
        )?;
    }
    Ok(())
}
fn write_report(output: &Path, report: Value, outputs: &actors::Outputs) -> Result<()> {
    std::fs::create_dir_all(output).map_err(|e| e.to_string())?;
    for (entry, bytes) in outputs.lock().unwrap().iter() {
        // Entries came from the folder actor's one-component listing, but defend
        // the local artifact boundary independently of that remote actor.
        if Path::new(entry).components().count() != 1 || entry.contains(['/', '\\', ':']) {
            return Err("invalid output entry".into());
        }
        std::fs::write(output.join(entry), bytes).map_err(|e| e.to_string())?;
    }
    std::fs::write(
        output.join("report.json"),
        serde_json::to_vec_pretty(&report).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}
