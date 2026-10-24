//! Maintained compiler acceptance driver: actual remote actor and named streams.
use crate::{
    actors, registry,
    runtime::{Context, Host, Result, deadline},
    transport,
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use smol::channel::Receiver;
use std::{collections::BTreeMap, io::Write, path::Path, time::Duration};

fn send(driver: &Context, target: &str, operation: &str, payload: Value) -> Result<String> {
    let envelope = driver
        .host
        .envelope(&driver.actor, target, operation, payload, None, false);
    let id = envelope.id.clone();
    driver.host.route(envelope, None)?;
    Ok(id)
}
async fn completion(inbox: &Receiver<Envelope>, request: &str) -> Result<Value> {
    deadline(Duration::from_secs(60), async {
        loop {
            let reply = inbox.recv().await.map_err(|e| e.to_string())?;
            if reply.reply_to.as_deref() == Some(request) {
                if reply.message.kind != "cargo-complete" {
                    return Err(format!("unexpected completion: {:?}", reply.message));
                }
                return Ok(reply.message.payload);
            }
        }
    })
    .await
}
async fn consume(driver: &Context, output: &Value) -> Result<Vec<u8>> {
    let resolved = driver
        .call(
            "/remote/_streams",
            "resolve",
            output["stream"].clone(),
            None,
        )
        .await?;
    let name = resolved.message.payload["name"]
        .as_str()
        .ok_or("missing name")?;
    if !name.starts_with("/remote/_streams/") {
        return Err("output stream did not use requester host alias".into());
    }
    let bytes = transport::read_stream(
        resolved.message.payload["endpoint"]
            .as_str()
            .ok_or("missing endpoint")?,
        &driver.host.native_resource_name(name)?,
        transport::ReadOptions::default(),
        |_| {},
    )
    .await?;
    if bytes.len() as u64 != output["bytes"].as_u64().ok_or("missing byte count")? {
        return Err("output stream count mismatch".into());
    }
    Ok(bytes)
}
async fn run_operation(
    driver: &Context,
    inbox: &Receiver<Envelope>,
    target: &str,
    operation: &str,
    payload: Value,
) -> Result<(Value, Vec<u8>, Vec<u8>)> {
    let request = send(driver, target, operation, payload)?;
    let result = completion(inbox, &request).await?;
    let out = consume(driver, &result["stdout"]).await?;
    let err = consume(driver, &result["stderr"]).await?;
    Ok((result, out, err))
}

pub async fn run(endpoint: &str, output: &Path, mode: &str) -> Result<()> {
    if !["success", "failure", "timeout", "shutdown"].contains(&mode) {
        return Err("invalid compiler scenario".into());
    }
    let host = Host::new("/driver");
    registry::start(&host)?;
    let (driver, inbox) = host.register(
        &host.address("_compiler-driver"),
        true,
        actors::with_client_protocol(schema::description(
            "compiler-driver",
            "Compiler acceptance driver",
            BTreeMap::new(),
        )),
        json!({}),
    )?;
    let (_observer, timeline) = actors::start_observer(&host)?;
    let connection = transport::connect(host.clone(), endpoint, "/remote").await?;
    let target = format!("{}/rust/compiler", connection.alias);
    let result = exercise(&driver, &inbox, &target, output, mode, &timeline).await;
    let cleanup = transport::shutdown(&host, connection).await;
    result.and(cleanup)?;
    println!("{}", json!({"event":"compiler-complete"}));
    Ok(())
}

async fn exercise(
    driver: &Context,
    inbox: &Receiver<Envelope>,
    target: &str,
    output: &Path,
    mode: &str,
    timeline: &actors::Timeline,
) -> Result<()> {
    let described = driver
        .call(
            "/remote/_registry",
            "registry.describe",
            json!({"address":target}),
            None,
        )
        .await?;
    if described.message.payload["description"]["actorType"] != "rust/compiler" {
        return Err("missing compiler description".into());
    }
    driver
        .call("/driver/observer", "watch", json!({"source":target}), None)
        .await?;
    let timeout = if mode == "timeout" { 2000 } else { 60000 };
    let request = send(
        driver,
        target,
        "check",
        json!({"offline":true,"timeoutMs":timeout}),
    )?;
    let running = deadline(Duration::from_secs(3), async {
        loop {
            let state = driver.call(target, "get-state", json!({}), None).await?;
            if state.message.payload["state"]["pid"].as_u64().is_some() {
                break Ok(state.message.payload);
            }
            smol::Timer::after(Duration::from_millis(5)).await;
        }
    })
    .await?;
    let health = driver.call(target, "health", json!({}), None).await?;
    if health.message.kind != "healthy" {
        return Err("health unavailable while Cargo runs".into());
    }
    if matches!(mode, "success" | "timeout" | "shutdown") {
        let busy = driver.request(target, "build", json!({}), None).await?;
        if busy.message.payload["code"] != "busy" {
            return Err("concurrent Cargo work was not rejected".into());
        }
    }
    println!(
        "{}",
        json!({"event":"compiler-running","pid":running["state"]["pid"]})
    );
    std::io::stdout().flush().map_err(|e| e.to_string())?;
    if mode == "shutdown" {
        driver
            .call("/driver/observer", "unwatch", json!({}), None)
            .await?;
        std::fs::create_dir_all(output).map_err(|e| e.to_string())?;
        std::fs::write(
            output.join("report.json"),
            serde_json::to_vec_pretty(
                &json!({"mode":mode,"running":running,"health":health.message.payload}),
            )
            .unwrap(),
        )
        .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let first = completion(inbox, &request).await?;
    let first_stdout = consume(driver, &first["stdout"]).await?;
    let first_stderr = consume(driver, &first["stderr"]).await?;
    match mode {
        "success" if first["success"] != true => {
            return Err(format!(
                "check failed: {}",
                String::from_utf8_lossy(&first_stderr)
            ));
        }
        "failure"
            if first["success"] != false
                || first["exitCode"] != 101
                || !String::from_utf8_lossy(&first_stderr).contains("error") =>
        {
            return Err("invalid project did not preserve compiler errors".into());
        }
        "timeout" if first["success"] != false || first["reason"] != "timeout" => {
            return Err("slow Cargo command did not report timeout".into());
        }
        _ => {}
    }
    let mut operations = vec![first];
    if mode == "success" {
        for operation in ["build", "test", "clippy", "fmt", "metadata", "clean"] {
            let payload = match operation {
                "fmt" => json!({"check":false}),
                "metadata" => json!({"offline":true,"outputLimitBytes":128}),
                _ => json!({"offline":true}),
            };
            let (result, stdout, stderr) =
                run_operation(driver, inbox, target, operation, payload).await?;
            if result["success"] != true {
                return Err(format!(
                    "{operation} failed: {}",
                    String::from_utf8_lossy(&stderr)
                ));
            }
            if operation == "metadata"
                && (result["stdout"]["truncated"] != true || stdout.len() != 128)
            {
                return Err("metadata output bound not reported".into());
            }
            operations.push(result);
        }
        for invalid in [
            json!({"timeoutMs":1.0}),
            json!({"args":["--manifest-path=/elsewhere"]}),
            json!({"outputLimitBytes":0}),
        ] {
            let reply = driver.request(target, "check", invalid, None).await?;
            if reply.message.kind != "error" {
                return Err("invalid operation options accepted".into());
            }
        }
    }
    // Explicit barrier proves both feeds arrived before removing subscriptions.
    let state = driver.call(target, "get-state", json!({}), None).await?;
    driver
        .call(
            "/driver/observer",
            "await-state",
            json!({"source":target,"revision":state.message.payload["revision"]}),
            None,
        )
        .await?;
    driver
        .call(
            "/driver/observer",
            "await-activity",
            json!({"phase":"cargo.completed","count":operations.len()}),
            None,
        )
        .await?;
    driver
        .call("/driver/observer", "unwatch", json!({}), None)
        .await?;
    let events = timeline.lock().unwrap().clone();
    if !events.iter().any(|e| e.message.kind == "state-changed")
        || !events
            .iter()
            .any(|e| e.message.kind == "activity" && e.message.payload["phase"] == "cargo.started")
    {
        return Err("missing independent compiler observation".into());
    }
    if events
        .iter()
        .filter(|e| e.message.kind == "activity")
        .any(|e| {
            e.message.payload["requester"]["address"]
                .as_str()
                .is_some_and(|a| a.starts_with("/compiler/"))
        })
    {
        return Err("activity requester was not translated".into());
    }
    let filesystem = driver
        .call("/remote/filesystem", "get-state", json!({}), None)
        .await?;
    if filesystem.message.payload["state"]["sourcesFinished"] != 0 {
        return Err("Cargo output attributed to filesystem".into());
    }
    std::fs::create_dir_all(output).map_err(|e| e.to_string())?;
    std::fs::write(output.join("report.json"),serde_json::to_vec_pretty(&json!({"mode":mode,"operations":operations,"running":running,"final":state.message.payload,"events":events,"health":health.message.payload,"cleanup":true})).unwrap()).map_err(|e|e.to_string())?;
    std::fs::write(output.join("stdout.bin"), first_stdout).map_err(|e| e.to_string())?;
    std::fs::write(output.join("stderr.bin"), first_stderr).map_err(|e| e.to_string())?;
    Ok(())
}
