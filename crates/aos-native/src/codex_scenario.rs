//! Maintained app-server scenario: real AOS peers and streams; optional fixture
//! replaces only the provider process, never the actor runtime or filesystem.
use crate::{
    actors, codex, outbox, registry,
    runtime::{Context, Host, Result, deadline},
    transport,
};
use aos_core::{Envelope, StateDelta, schema};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};
fn ensure(value: bool, message: &str) -> Result<()> {
    if value { Ok(()) } else { Err(message.into()) }
}
async fn snapshot(driver: &Context, address: &str) -> Result<Value> {
    Ok(driver
        .call(address, "get-state", json!({}), None)
        .await?
        .message
        .payload)
}
async fn phase(driver: &Context, name: &str, count: u64) -> Result<()> {
    driver
        .call(
            &driver.host.address("observer"),
            "await-activity",
            json!({"phase":name,"count":count}),
            None,
        )
        .await?;
    Ok(())
}
fn replay(initial: &Value, events: &[Envelope], address: &str, final_state: &Value) -> Result<()> {
    let mut revision = initial["revision"]
        .as_u64()
        .ok_or("missing snapshot revision")?;
    let mut state = initial["state"].clone();
    for event in events
        .iter()
        .filter(|e| e.from.address == address && e.message.kind == "state-changed")
    {
        let delta: StateDelta =
            serde_json::from_value(event.message.payload.clone()).map_err(|e| e.to_string())?;
        if delta.revision <= revision {
            continue;
        }
        delta.apply(&mut revision, &mut state)?;
    }
    ensure(
        state == final_state["state"] && revision == final_state["revision"],
        &format!(
            "observed deltas for {address} ended at {revision}, snapshot {}: reconstructed {state}, snapshot {}",
            final_state["revision"], final_state["state"]
        ),
    )
}
#[derive(Clone, Copy, PartialEq)]
pub enum ToolProfile {
    Discovery,
    Filesystem,
    Lsp,
}
pub async fn run(
    endpoint: &str,
    output: &Path,
    script: &Path,
    fixture: bool,
    failure: bool,
    tool_profile: ToolProfile,
    benchmark: bool,
) -> Result<()> {
    let started = std::time::Instant::now();
    let file_tools = tool_profile != ToolProfile::Discovery;
    let host = Host::new_trusted("/review");
    registry::start(&host)?;
    let (_observer, timeline) = actors::start_observer(&host)?;
    let mut extra = BTreeMap::new();
    for desc in [
        actors::observer_description(),
        codex::description(),
        crate::filesystem::description(),
        registry::description(),
    ] {
        for (name, entry) in desc["messages"].as_object().unwrap() {
            let mut entry = entry.clone();
            entry["directions"] = json!(["incoming", "outgoing"]);
            extra.insert(name.clone(), entry);
        }
    }
    let (driver, inbox) = host.register(
        &host.address("_review-driver"),
        true,
        actors::with_client_protocol(schema::description(
            "review-driver",
            "Scenario drives actors through ordinary messages",
            extra,
        )),
        json!({}),
    )?;
    outbox::start(&host, &driver)?;
    let (results, completed) = smol::channel::bounded(8);
    let instrument = driver.clone();
    smol::spawn(async move {
        while let Ok(message) = inbox.recv().await {
            if message.message.kind == "review-complete" {
                let _ = results.send(message).await;
            } else if let Err(error) = instrument.common(&message) {
                instrument.error(&message, "driver-failed", error);
            }
        }
    })
    .detach();
    let connection = transport::connect(host.clone(), endpoint, "/source").await?;
    let filesystem = format!("{}/filesystem", connection.alias);
    let lsp = if tool_profile == ToolProfile::Lsp {
        Some(Arc::new(smol::lock::Mutex::new(
            crate::lsp_tools::LspTools::connect(&host, &filesystem).await?,
        )))
    } else {
        None
    };
    let running = codex::start(
        &host,
        script,
        fixture,
        file_tools.then(|| filesystem.clone()),
        lsp.clone(),
    )?;
    let codex_address = running.context.actor.address.clone();
    let observer = host.address("observer");
    let mut targets = vec![filesystem.clone(), codex_address.clone()];
    if let Some(helper) = &lsp {
        targets.push(helper.lock().await.child.clone());
    }
    let result: Result<()> = async {
        // First prove independent subscriptions: filesystem events alone activate
        // no state feed. No operation has begun, so this introduces no replay gap.
        driver.call(&observer,"watch",json!({"source":filesystem,"feeds":["events"]}),None).await?;
        let events_only=snapshot(&driver,&filesystem).await?;
        ensure(events_only["observation"]["events"]==true && events_only["observation"]["state"]==false,"event subscription activated the wrong feed")?;
        driver.call(&observer,"unwatch",json!({"source":filesystem}),None).await?;
        let unsubscribed=snapshot(&driver,&filesystem).await?;
        ensure(unsubscribed["observation"]["events"]==false,"last event subscriber did not stop its feed")?;
        driver.call(&observer,"watch",json!({"source":filesystem,"feeds":["state"]}),None).await?;
        let state_only=snapshot(&driver,&filesystem).await?;
        ensure(state_only["observation"]["state"]==true && state_only["observation"]["events"]==false,"state subscription activated the wrong feed")?;
        let list=driver.call(&filesystem,"list",json!({}),None).await?;
        driver.call(&observer,"await-state",json!({"source":filesystem,"revision":state_only["revision"].as_u64().unwrap()+1}),None).await?;
        {
            let seen=timeline.lock().unwrap();
            ensure(seen.iter().any(|e|e.correlation==list.correlation && e.message.kind=="state-changed"),"state-only feed missed delta")?;
            ensure(!seen.iter().any(|e|e.correlation==list.correlation && e.message.kind=="activity"),"event delivered without an event subscription")?;
        }
        driver.call(&observer,"unwatch",json!({"source":filesystem}),None).await?;
        let mut initial=BTreeMap::new();
        for target in &targets {
            driver.call(&observer,"watch",json!({"source":target}),None).await?;
            initial.insert(target.clone(),snapshot(&driver,target).await?);
        }
        let prompt=if failure {"fail-session"} else if fixture {"Review the available source through AOS."} else {"Review the source code available through this AOS system. Discover the actors and their descriptions, find the source capability, and read relevant source using the available interfaces. Report a concise code review with concrete findings and file/line references, or say what you checked if you find no issue. Mention files you actually read. Do not inspect credentials or unrelated personal data. Limit the investigation to at most 50 tool calls; prioritize core behavior and tests."};
        let prompt=if benchmark {"Review the source code available through this AOS system. Report a concise code review with concrete findings and file/line references, or say what you checked if you find no issue. Mention files you actually read. Do not modify files or inspect credentials or unrelated personal data. Limit the investigation to at most 50 tool calls; prioritize core behavior and tests."} else {prompt};
        driver.call(&codex_address,"review",json!({"prompt":prompt}),None).await?;
        // Queue a second request in deterministic coverage, demonstrating that
        // receive drives a retained conversation without concurrent turns.
        let expected=if fixture && !failure {2} else {1};
        if expected==2 {driver.call(&codex_address,"review",json!({"prompt":"Review the available source again."}),None).await?;}
        let health=driver.call(&codex_address,"health",json!({}),None).await?;
        ensure(health.message.kind=="healthy","Codex health blocked behind its turn")?;
        let while_working=snapshot(&driver,&codex_address).await?;
        let mut reviews=Vec::new();
        for _ in 0..expected {
            let message=deadline(Duration::from_secs(if fixture {30} else {600}),async {completed.recv().await.map_err(|e|e.to_string())}).await?;
            reviews.push(message.message.payload.clone());
        }
        if failure {
            ensure(reviews[0]["status"]=="failed","session termination was reported as success")?;
            phase(&driver,"codex.failed",1).await?;
            ensure(driver.call(&codex_address,"health",json!({}),None).await?.message.payload["status"]=="degraded","failed provider was not reflected in actor health")?;
        } else {
            ensure(reviews.iter().all(|r|r["status"]=="completed" && r["text"].as_str().is_some_and(|s|!s.is_empty())),"Codex did not produce completed review text")?;
            phase(&driver,"codex.turn-completed",expected).await?;
            phase(&driver,"stream.source-finished",expected).await?;
        }
        // Completion and state feeds are independent; wait for the observed revision before unsubscribing.
        for target in &targets {let current=snapshot(&driver,target).await?;if current["revision"].as_u64()>initial[target]["revision"].as_u64(){driver.call(&observer,"await-state",json!({"source":target,"revision":current["revision"]}),None).await?;}}
        driver.call(&observer,"unwatch",json!({}),None).await?;
        let mut final_states=BTreeMap::new();
        for target in &targets {
            let state=snapshot(&driver,target).await?;
            ensure(state["observation"]["events"]==false && state["observation"]["state"]==false,"subscription cleanup left an active feed")?;
            final_states.insert(target.clone(),state);
        }
        let events=timeline.lock().unwrap().clone();
        for target in &targets {replay(&initial[target],&events,target,&final_states[target])?;}
        if !failure {
            let requested: Vec<_>=events.iter().filter(|e|e.message.payload["phase"]=="codex.tool-requested").collect();
            if file_tools && !requested.iter().any(|e|["read_file","read_files"].contains(&e.message.payload["data"]["tool"].as_str().unwrap_or(""))) {return Err("review did not read source".into());}
            let required:&[&str]=if file_tools {&[]}else{&["aos_discover","aos_describe","aos_send","aos_read_stream"]};
            for tool in required {ensure(requested.iter().any(|e|e.message.payload["data"]["tool"]==*tool),"missing expected model tool operation in trace")?;}
            if file_tools {ensure(requested.iter().any(|e|["glob_file_search","grep_files"].iter().any(|tool|e.message.payload["data"]["tool"]==*tool)),"missing file search tool")?;}
            ensure(events.iter().any(|e|e.from.address==filesystem && e.message.payload["phase"]==if file_tools{"read-lines.completed"}else{"list.completed"}),"filesystem observation missing")?;
            ensure(events.iter().any(|e|e.from.address==codex_address && e.message.payload["phase"]==if file_tools{"file-tools.completed"}else{"codex.stream-consumed"}),"Codex byte consumption observation missing")?;
        }
        smol::fs::create_dir_all(output).await.map_err(|e|e.to_string())?;
        let lsp_stats=if let Some(helper)=&lsp {
            if !failure {ensure(events.iter().any(|e|e.message.payload["phase"]=="lsp-tools.completed" && e.message.payload["data"]["success"]==true),"no successful semantic query")?;}
            helper.lock().await.stats.clone()
        }else{Value::Null};
        let report=json!({"fixture":fixture,"fileTools":file_tools,"benchmark":benchmark,"prompt":prompt,"scenarioWallMs":started.elapsed().as_secs_f64()*1000.0,"expectedFailure":failure,"model":codex::MODEL,"effort":codex::EFFORT,"initial":initial,"whileWorking":while_working,"final":final_states,"reviews":reviews,"events":events,"independentFeedsVerified":true,"deltasReconstructed":true,"cleanup":false,"toolBoundary":"External tools disabled and dynamic AOS calls allowlisted. Codex coordinator primitives remain advertised; blanket exclusivity is not established."});
        let mut report=report;report["lspTools"]=json!(lsp.is_some());report["lspStats"]=lsp_stats;
        smol::fs::write(output.join("codex-report.json"),serde_json::to_vec_pretty(&report).map_err(|e|e.to_string())?).await.map_err(|e|e.to_string())?;
        Ok(())
    }.await;
    if let Err(error) = &result {
        let failure = json!({"fixture":fixture,"error":error,"codex":running.context.state_view(),"events":*timeline.lock().unwrap(),"cleanup":false});
        let _ = smol::fs::create_dir_all(output).await;
        let _ = smol::fs::write(
            output.join("codex-failure.json"),
            serde_json::to_vec_pretty(&failure).unwrap(),
        )
        .await;
    }
    let cleanup = running.shutdown().await;
    let lsp_cleanup = if let Some(helper) = lsp {
        helper.lock().await.shutdown().await
    } else {
        Ok(())
    };
    let transport_cleanup = transport::shutdown(&host, connection).await;
    result
        .and(cleanup)
        .and(lsp_cleanup)
        .and(transport_cleanup)?;
    let report_path = output.join("codex-report.json");
    let mut report: Value = serde_json::from_slice(
        &smol::fs::read(&report_path)
            .await
            .map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    report["cleanup"] = json!(true);
    smol::fs::write(report_path, serde_json::to_vec_pretty(&report).unwrap())
        .await
        .map_err(|e| e.to_string())?;
    println!(
        "{}",
        json!({"event":"codex-complete","fixture":fixture,"output":output})
    );
    Ok(())
}
