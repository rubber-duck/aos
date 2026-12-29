use crate::{
    actors, filesystem,
    js_host::JavaScript,
    packages::Packages,
    process_actor::{Processes, Profile},
    registry,
    runtime::{Host, Result},
    transport,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};

pub struct Databases<'a> {
    pub graph: Option<&'a Path>,
    pub turso: Option<&'a Path>,
}

#[cfg(all(any(feature = "graph", feature = "turso"), not(target_family = "wasm")))]
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetupPackage {
    pub name: String,
    pub version: semver::Version,
}

#[allow(clippy::too_many_arguments)]
async fn setup(
    repository: &Path,
    state: &Path,
    root: &Path,
    fixture: bool,
    writable: bool,
    extra_profiles: &[(String, String)],
    excluded_packages: &[String],
    package_roots: &[PathBuf],
    databases: Databases<'_>,
    persistent: bool,
) -> Result<(Arc<JavaScript>, String, smol::Task<Result<()>>)> {
    #[cfg(not(all(feature = "graph", not(target_family = "wasm"))))]
    if databases.graph.is_some() {
        return Err("--graph-config requires a native build with --features graph".into());
    }
    #[cfg(not(all(feature = "turso", not(target_family = "wasm"))))]
    if databases.turso.is_some() {
        return Err("--turso-config requires a native build with --features turso".into());
    }
    let normalized_repository = repository.canonicalize().map_err(|e| e.to_string())?;
    let repository = normalized_repository.as_path();
    let host = if persistent || databases.graph.is_some() || databases.turso.is_some() {
        Host::new("/js")
    } else {
        Host::new_trusted("/js")
    };
    registry::start(&host)?;
    let listener = smol::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let endpoint = format!("ws://{}", listener.local_addr().map_err(|e| e.to_string())?);
    let streams = filesystem::start(&host, root, endpoint.clone(), writable)?;
    #[cfg(all(feature = "graph", not(target_family = "wasm")))]
    let graph = match databases.graph {
        Some(config) => Some(crate::knowledge_graph::start_configured(
            &host,
            streams.clone(),
            state,
            root,
            config,
        )?),
        None if persistent => Some(crate::knowledge_graph::start_default(
            &host,
            streams.clone(),
            state,
            root,
        )?),
        None => None,
    };
    #[cfg(all(feature = "turso", not(target_family = "wasm")))]
    let turso = match databases.turso {
        Some(config) => {
            Some(crate::turso_actor::start_configured(&host, state, root, config).await?)
        }
        None if persistent => Some(crate::turso_actor::start_default(&host, state, root).await?),
        None => None,
    };
    let mut profiles = BTreeMap::from([(
        "rust-analyzer".into(),
        Profile {
            program: "rust-analyzer".into(),
            arguments: vec![],
            cwd: root.into(),
            private_cwd: false,
            sandbox: crate::process_sandbox::Sandbox::Unrestricted,
            environment: BTreeMap::new(),
        },
    )]);
    for name in [
        "codex",
        "codex-voice",
        "claude",
        "claude-stream",
        "agy",
        "agy-models",
        "muse",
    ] {
        profiles.insert(
            name.into(),
            crate::process_sandbox::providers::profile(repository, root, name, fixture)?,
        );
    }
    for (name, script, arguments) in [
        (
            "pyright",
            "node_modules/pyright/langserver.index.js",
            vec!["--stdio"],
        ),
        (
            "typescript-language-server",
            "node_modules/typescript-language-server/lib/cli.mjs",
            vec!["--stdio"],
        ),
        (
            "python-syntax",
            "runtime/languages/python-syntax.mjs",
            vec![],
        ),
        (
            "typescript-syntax",
            "runtime/languages/typescript-syntax.mjs",
            vec![],
        ),
    ] {
        profiles.insert(
            name.into(),
            Profile {
                program: "node".into(),
                arguments: std::iter::once(repository.join(script).to_string_lossy().into_owned())
                    .chain(arguments.into_iter().map(String::from))
                    .collect(),
                cwd: root.into(),
                private_cwd: false,
                sandbox: crate::process_sandbox::Sandbox::Unrestricted,
                environment: BTreeMap::new(),
            },
        );
    }
    if fixture {
        profiles.insert(
            "lsp-fixture".into(),
            Profile {
                program: "node".into(),
                arguments: vec![
                    repository
                        .join("crates/aos-native/tests/fixtures/lsp-server.mjs")
                        .to_string_lossy()
                        .into(),
                ],
                cwd: root.into(),
                private_cwd: false,
                sandbox: crate::process_sandbox::Sandbox::Unrestricted,
                environment: BTreeMap::new(),
            },
        );
    }
    std::fs::create_dir_all(state.join("state")).map_err(|e| e.to_string())?;
    filesystem::mount(
        &host,
        &host.address("filesystem/_state"),
        &state.join("state"),
        true,
        streams.clone(),
        None,
        None,
    )?;
    profiles.extend(crate::process_actor::command_profiles(root));
    for (name, program) in extra_profiles {
        if name.is_empty()
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            || profiles.contains_key(name)
        {
            return Err(format!("invalid or duplicate process profile: {name}"));
        }
        profiles.insert(
            name.clone(),
            Profile {
                program: program.into(),
                arguments: vec![],
                cwd: root.into(),
                private_cwd: false,
                sandbox: crate::process_sandbox::Sandbox::Unrestricted,
                environment: BTreeMap::new(),
            },
        );
    }
    let processes = Processes::start(&host, profiles, streams.clone())?;
    crate::websocket::start(&host, streams.clone())?;
    let audio = if fixture {
        crate::audio::Audio::start_fixture(&host, streams.clone())?
    } else {
        crate::audio::Audio::start(
            &host,
            streams.clone(),
            std::env::var("AOS_AUDIO_VIRTUAL").as_deref() == Ok("1"),
        )?
    };
    let repository = repository.to_owned();
    let state = state.to_owned();
    let state_root = state.canonicalize().map_err(|e| e.to_string())?;
    let repo = repository.clone();
    let excluded_packages = excluded_packages.to_vec();
    let mut roots = vec![repo.join("packages")];
    roots.extend(package_roots.iter().cloned());
    let packages = smol::unblock(move || {
        let mut packages = Packages::new(&state.join("packages"), &repo)?;
        packages.bootstrap(&roots, &excluded_packages)?;
        for line in packages.report() {
            eprintln!("Package registry: {line}");
        }
        Ok::<_, String>(packages)
    })
    .await?;
    let service = JavaScript::new(
        host.clone(),
        packages,
        processes,
        streams.clone(),
        &repository,
        &state_root,
        audio,
    )?;
    service.start_registry(None)?;
    #[cfg(all(any(feature = "graph", feature = "turso"), not(target_family = "wasm")))]
    for (kind, database) in [
        #[cfg(all(feature = "graph", not(target_family = "wasm")))]
        ("graph", graph),
        #[cfg(all(feature = "turso", not(target_family = "wasm")))]
        ("turso", turso),
    ] {
        let Some((actor, Some(package))) = database else {
            continue;
        };
        // Local operator-selected package provisions roles using the existing
        // AoS administration API. Connected peers start without bootstrap grants.
        let build = service
            .resolve(package.name, package.version.to_string(), ".".into())
            .await?;
        service
            .spawn(
                host.address(&format!("{kind}-setup")),
                build,
                json!({(kind):actor.actor.address}),
            )
            .await?;
    }
    let task = smol::spawn(transport::serve(host, listener, streams));
    Ok((service, endpoint, task))
}
#[allow(clippy::too_many_arguments)]
pub async fn run(
    repository: &Path,
    state: &Path,
    root: &Path,
    mode: &str,
    connect: Option<&str>,
    file_tools: bool,
    writable: bool,
    extra_profiles: &[(String, String)],
    excluded_packages: &[String],
    package_roots: &[PathBuf],
    databases: Databases<'_>,
    shutdown_on_stdin: bool,
) -> Result<()> {
    let (service, endpoint, server) = setup(
        repository,
        state,
        root,
        matches!(
            mode,
            "fixture" | "fixture-failure" | "lsp-fixture" | "serve-fixture"
        ),
        writable,
        extra_profiles,
        excluded_packages,
        package_roots,
        databases,
        mode == "serve",
    )
    .await?;
    println!("{}", json!({"event":"ready","endpoint":endpoint}));
    let connection = if let Some(endpoint) = connect {
        Some(transport::connect(service.host.clone(), endpoint, "/source").await?)
    } else {
        None
    };
    if matches!(mode, "serve" | "serve-fixture" | "serve-harness") {
        if shutdown_on_stdin {
            smol::unblock(|| {
                let mut line = String::new();
                std::io::stdin()
                    .read_line(&mut line)
                    .map_err(|e| e.to_string())
            })
            .await?;
            let result = service.stop_all().await;
            server.cancel().await;
            return result;
        }
        return server.await;
    }
    let result: Result<()> = async {
    if mode == "authorization" {
        let result = crate::authorization_scenario::run(&service, &endpoint).await?;
        println!("{}", json!({"event":"result","result":result}));
        return Ok(());
    }
    if mode == "lsp" || mode == "lsp-fixture" {
        let result = lsp_checks(&service, mode == "lsp-fixture").await;
        println!("{}", json!({"event":"result","result":result?}));
        return Ok(());
    }
    if mode == "browser" {
        let (counter, version) = ("@aos/counter".into(), "^1.0.0".into());
        let build = service
            .packages
            .build(counter, version, ".".into(), "browser".into())
            .await?;
        std::fs::write(
            state.join("browser-build.json"),
            serde_json::to_vec(&build).unwrap(),
        )
        .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let name = if mode == "packages" {
        "@aos/counter"
    } else {
        "@aos/codex"
    };
    let build = service
        .resolve(name.into(), "^1.0.0".into(), ".".into())
        .await?;
    let address = service.host.address(if mode == "packages" {
        "counter"
    } else {
        "codex"
    });
    let (_observer, timeline) = actors::start_observer(&service.host)?;
    let (driver, inbox) = service.host.register(
        &service.host.address("driver"),
        false,
        actors::with_client_protocol(aos_core::schema::description(
            "driver",
            "JavaScript actor scenario",
            BTreeMap::new(),
        )),
        json!({}),
    )?;
    service.spawn(address.clone(),build,json!({"processService":"/js/os/process","fixture":mode!="live","filesystem":if file_tools {json!("/source/filesystem")}else{Value::Null},"hookPath":repository.join("scripts/codex/deny-tools.mjs").to_string_lossy()})).await?;
    service.context(&address)?.description()?;
    driver
        .call("/js/observer", "watch", json!({"source":address}), None)
        .await?;
    if connection.is_some() {
        driver
            .call(
                "/js/observer",
                "watch",
                json!({"source":"/source/filesystem"}),
                None,
            )
            .await?;
    }
    let result: Value = if mode == "packages" {
        for _ in 0..1100 {
            driver.call(&address, "echo", json!({}), None).await?;
        }
        let initial = driver.call(&address,"get-state",json!({}),None).await?.message.payload;
        let first = driver
            .call(&address, "increment", json!({}), None)
            .await?
            .message
            .payload;
        let snapshot = driver.call(&address,"get-state",json!({}),None).await?.message.payload;
        crate::runtime::deadline(std::time::Duration::from_secs(5),async {
            loop {
                let mut revision=initial["revision"].as_u64().ok_or("snapshot revision missing")?;
                let mut view=initial["state"].clone();
                for event in timeline.lock().unwrap().iter().filter(|e|e.from.address==address && e.message.kind=="state-changed") {
                    let delta: aos_core::StateDelta=serde_json::from_value(event.message.payload.clone()).map_err(|e|e.to_string())?;
                    if delta.revision>revision {delta.apply(&mut revision,&mut view)?;}
                }
                if revision==snapshot["revision"].as_u64().unwrap() {
                    if view!=snapshot["state"] {return Err("state delta replay differs from get-state".into());}
                    break Ok(());
                }
                smol::Timer::after(std::time::Duration::from_millis(5)).await;
            }
        }).await?;
        driver
            .call("/js/observer", "unwatch", json!({"source":address}), None)
            .await?;
        let previous = service.context(&address)?.actor.id.clone();
        driver.call(&address, "restart", json!({}), None).await?;
        crate::runtime::deadline(std::time::Duration::from_secs(10), async {
            loop {
                if service
                    .context(&address)
                    .is_ok_and(|ctx| ctx.actor.id != previous)
                {
                    break Ok(());
                }
                smol::Timer::after(std::time::Duration::from_millis(10)).await;
            }
        })
        .await?;
        let second = driver
            .call(&address, "increment", json!({}), None)
            .await?
            .message
            .payload;
        if second["count"].as_u64() != first["count"].as_u64().map(|n| n + 1) {
            return Err("managed state was not restored".into());
        }
        let inspection = driver.call(&address,"get-state",json!({}),None).await?.message.payload;
        if inspection["state"].get("privateValue").is_some() { return Err("private state leaked into inspection".into()); }
        let generated = package_checks(&service, &driver, &address).await?;
        json!({"first":first,"restored":second,"messages":1100,"generated":generated})
    } else {
        driver.call(&address,"review",json!({"prompt":if mode=="fixture-failure"{"fail-session"}else{"Review the source code available through the filesystem actor. Find concrete correctness problems with file references, and explain uncertainty."}}),None).await?;
        crate::runtime::deadline(std::time::Duration::from_secs(300), async {
            loop {
                let message = inbox.recv().await.map_err(|e| e.to_string())?;
                if message.message.kind == "review-complete" {
                    break Ok(message.message.payload.clone());
                }
            }
        })
        .await?
    };
    println!(
        "{}",
        json!({"event":"result","result":result,"state":driver.call(&address,"get-state",json!({}),None).await?.message.payload,"observations":timeline.lock().unwrap().len()})
    );
    std::fs::write(
        state.join("observations.json"),
        serde_json::to_vec_pretty(&*timeline.lock().unwrap()).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(())
    }.await;
    let cleanup = service.stop_all().await;
    if let Some(connection) = connection {
        transport::shutdown(&service.host, connection).await?;
    }
    drop(server);
    result.and(cleanup)
}

fn source_package(name: &str, version: &str, source: &str, dependencies: Value) -> Value {
    json!({"manifest":{"manifestVersion":1,"name":name,"version":version,"description":"Generated actor scenario","exports":{".":"./index.ts"},"dependencies":dependencies},"modules":{"./index.ts":source}})
}

async fn package_checks(
    service: &Arc<JavaScript>,
    driver: &Arc<crate::runtime::Context>,
    publisher: &str,
) -> Result<Value> {
    let listed = driver
        .call("/js/_packages", "packages.list", json!({}), None)
        .await?
        .message
        .payload;
    if listed["packages"]
        .as_array()
        .is_none_or(|items| items.len() < 7)
    {
        return Err("package catalog listing missing built-in packages".into());
    }
    driver
        .call(
            publisher,
            "publish",
            source_package(
                "@test/value",
                "1.0.0",
                "// import '../not-an-import';\nexport const value: number = 1;",
                json!({}),
            ),
            None,
        )
        .await?;
    driver
        .call(
            publisher,
            "publish",
            source_package(
                "@test/generated",
                "1.0.0",
                r#"
import { defineActor, message } from '@aos';
export default defineActor({
  description: { actorType: 'generated', description: 'Generated pinned actor', messages: {
    value: message(['incoming'], 'Read a lazily imported dependency'),
    upgrade: message(['incoming'], 'Choose a replacement build'),
    result: message(['outgoing'], 'Pinned value and durable counter'),
  } },
  initialState: { reads: 0 },
  async receive(request, ctx) {
    if (request.message.type === 'upgrade') {
      await ctx.reply(request, 'result', {});
      await ctx.restart(request.message.payload.build as string);
      return;
    }
    const { value } = await import('@test/value');
    await ctx.update(state => { state.reads++; });
    await ctx.reply(request, 'result', { value, reads: ctx.state.reads });
  }
});
"#,
                json!({"@aos":"^2.0.0","@test/value":"^1.0.0"}),
            ),
            None,
        )
        .await?;
    let spawned = driver
        .call(publisher, "spawn", json!({}), None)
        .await?
        .message
        .payload;
    let address = spawned["address"]
        .as_str()
        .ok_or("generated actor address missing")?;
    let previous = service.context(address)?.actor.id.clone();
    driver
        .call(
            publisher,
            "publish",
            source_package(
                "@test/value",
                "1.1.0",
                "export const value: number = 2;",
                json!({}),
            ),
            None,
        )
        .await?;
    let pinned = driver
        .call(address, "value", json!({}), None)
        .await?
        .message
        .payload;
    if pinned["value"] != 1 {
        return Err("late import replaced a running actor dependency".into());
    }
    let replacement = driver
        .call(
            "/js/_packages",
            "packages.build",
            json!({"name":"@test/generated","version":"1.0.0"}),
            None,
        )
        .await?
        .message
        .payload;
    driver
        .call(
            address,
            "upgrade",
            json!({"build":replacement["build"]}),
            None,
        )
        .await?;
    crate::runtime::deadline(std::time::Duration::from_secs(10), async {
        loop {
            if service
                .context(address)
                .is_ok_and(|ctx| ctx.actor.id != previous)
            {
                break Ok(());
            }
            smol::Timer::after(std::time::Duration::from_millis(10)).await;
        }
    })
    .await?;
    let upgraded = driver
        .call(address, "value", json!({}), None)
        .await?
        .message
        .payload;
    if upgraded["value"] != 2 || upgraded["reads"] != 2 {
        return Err(format!("chosen upgrade did not preserve state: {upgraded}"));
    }
    Ok(json!({"pinned":pinned,"upgraded":upgraded}))
}

async fn lsp_checks(service: &Arc<JavaScript>, fixture: bool) -> Result<Value> {
    let (driver, inbox) = service.host.register(
        &service.host.address("lsp-driver"),
        false,
        actors::with_client_protocol(aos_core::schema::description(
            "driver",
            "LSP validation client",
            BTreeMap::new(),
        )),
        json!({}),
    )?;
    let build = service
        .resolve("@rust".into(), "^1.0.0".into(), ".".into())
        .await?;
    let factory = service.host.address("rust");
    service
        .spawn(
            factory.clone(),
            build,
            json!({"processService":"/js/os/process","profile":if fixture{"lsp-fixture"}else{"rust-analyzer"}}),
        )
        .await?;
    let opened = driver
        .call(
            &factory,
            "project.open",
            json!({"project":".","name":"project","mode":"raw"}),
            None,
        )
        .await?
        .message
        .payload;
    let address = opened["address"].as_str().ok_or("missing LSP child")?;
    driver.call(address,"lsp.send",json!({"message":{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":opened["rootUri"],"capabilities":{}}}}),None).await?;
    let initialized = crate::runtime::deadline(std::time::Duration::from_secs(30), async {
        loop {
            let message = inbox.recv().await.map_err(|e| e.to_string())?;
            if message.message.kind != "lsp.message" {
                continue;
            }
            let value = if let Some(name) = message.message.payload["stream"]["name"].as_str() {
                let resolved = driver
                    .call("/js/_streams", "resolve", json!({"name":name}), None)
                    .await?;
                let bytes = transport::read_stream(
                    resolved.message.payload["endpoint"]
                        .as_str()
                        .ok_or("missing stream endpoint")?,
                    name,
                    Default::default(),
                    |_| {},
                )
                .await?;
                serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string())?
            } else {
                message.message.payload["message"].clone()
            };
            if value["id"] == 1 {
                break Ok(value);
            }
        }
    })
    .await?;
    if !initialized["result"]["capabilities"].is_object() {
        return Err(format!("rust-analyzer failed initialize: {initialized}"));
    }
    driver
        .call(
            address,
            "lsp.send",
            json!({"message":{"jsonrpc":"2.0","method":"initialized","params":{}}}),
            None,
        )
        .await?;
    if fixture {
        let text = "日本語".repeat(35_000);
        let frame = json!({"jsonrpc":"2.0","id":2,"method":"fixture/echo","params":{"text":text}});
        let bytes = serde_json::to_vec(&frame).unwrap();
        let upload = driver
            .call(
                "/js/_streams",
                "create-upload",
                json!({"size":bytes.len()}),
                None,
            )
            .await?
            .message
            .payload;
        let resolved = driver
            .call("/js/_streams", "resolve", upload.clone(), None)
            .await?;
        transport::upload_stream(
            resolved.message.payload["endpoint"].as_str().unwrap(),
            upload["name"].as_str().unwrap(),
            &bytes,
        )
        .await?;
        driver
            .call(address, "lsp.send", json!({"stream":upload}), None)
            .await?;
        crate::runtime::deadline(std::time::Duration::from_secs(30),async {
            loop {
                let event=inbox.recv().await.map_err(|e|e.to_string())?;
                if event.message.kind!="lsp.message"{continue;}
                let body=if let Some(name)=event.message.payload["stream"]["name"].as_str(){
                    let resolved=driver.call("/js/_streams","resolve",json!({"name":name}),None).await?;
                    let bytes=transport::read_stream(resolved.message.payload["endpoint"].as_str().unwrap(),name,Default::default(),|_|{}).await?;
                    serde_json::from_slice::<Value>(&bytes).map_err(|e|e.to_string())?
                }else{event.message.payload["message"].clone()};
                if body["method"]=="workspace/applyEdit" {driver.call(address,"lsp.send",json!({"message":{"jsonrpc":"2.0","id":body["id"],"result":{"applied":true}}}),None).await?;}
                if body["id"]==2 {if body["result"]["text"]!=text{return Err("large LSP frame changed".into());}break Ok(());}
            }
        }).await?;
    }
    let health = driver
        .call(address, "health", json!({}), None)
        .await?
        .message
        .payload;
    let closed = driver
        .call(address, "project.close", json!({}), None)
        .await?
        .message
        .payload;
    if closed["forced"] != false || closed["success"] != true {
        return Err(format!(
            "language server failed graceful shutdown: {closed}"
        ));
    }
    if fixture {
        for (name, method) in [("failed", "fixture/crash"), ("eof", "fixture/closeStdout")] {
            let failed = driver
                .call(
                    &factory,
                    "project.open",
                    json!({"project":".","name":name,"mode":"raw"}),
                    None,
                )
                .await?
                .message
                .payload;
            let failed_address = failed["address"]
                .as_str()
                .ok_or("missing failure fixture")?;
            let _ = driver
                .call(
                    failed_address,
                    "lsp.send",
                    json!({"message":{"jsonrpc":"2.0","method":method}}),
                    None,
                )
                .await;
            crate::runtime::deadline(std::time::Duration::from_secs(10), async {
                loop {
                    let state = driver
                        .call(failed_address, "get-state", json!({}), None)
                        .await?
                        .message
                        .payload;
                    if state["state"]["phase"] == "failed" {
                        break Ok(());
                    }
                    smol::Timer::after(std::time::Duration::from_millis(10)).await;
                }
            })
            .await?;
            if driver
                .call(
                    failed_address,
                    "lsp.send",
                    json!({"message":{"jsonrpc":"2.0","id":3,"method":"fixture/echo","params":{}}}),
                    None,
                )
                .await
                .is_ok()
            {
                return Err("failed LSP session accepted more work".into());
            }
            driver
                .call(failed_address, "project.close", json!({}), None)
                .await?;
        }
        let bad_exit = driver
            .call(
                &factory,
                "project.open",
                json!({"project":".","name":"bad-exit","mode":"raw"}),
                None,
            )
            .await?
            .message
            .payload;
        let bad_address = bad_exit["address"]
            .as_str()
            .ok_or("bad-exit fixture missing")?;
        driver
            .call(
                bad_address,
                "lsp.send",
                json!({"message":{"jsonrpc":"2.0","method":"fixture/badExit"}}),
                None,
            )
            .await?;
        let outcome = driver
            .call(bad_address, "project.close", json!({}), None)
            .await?
            .message
            .payload;
        if outcome["forced"] != false || outcome["success"] != false {
            return Err(format!("nonzero LSP exit reported incorrectly: {outcome}"));
        }
        driver.call("/js/_packages","packages.publish",json!({"package":source_package("@test/rpc","1.0.0",r#"
import { defineActor, message } from '@aos';
import { FramedProcess as Process, JsonRpc } from '@aos/process';
export default defineActor({
  description: { actorType: 'rpc-test', description: 'Sustained RPC validation', messages: {
    run: message(['incoming'], 'Exercise completed RPC retirement'), result: message(['outgoing'], 'Count of replies'),
  } }, initialState: {},
  async receive(request, ctx) {
    const rpc = new JsonRpc(await Process.open(ctx, '/js/os/process', 'lsp-fixture', [], undefined, 'lsp'));
    const pump = rpc.pump();
    try {
      for (let n = 0; n < 300; n++) {
        const reply = await rpc.request('fixture/echo', { n });
        if (reply.n !== n) throw new Error('RPC response mismatch');
      }
      // No further frame will arrive while this request is outstanding.
      // Its own deadline must fire, and the same reader must remain usable.
      rpc.options.timeoutMs = 100;
      try {
        await rpc.request('fixture/wait', {});
        throw new Error('RPC failed to time out');
      } catch (error) {
        if (!String(error).includes('RPC timeout: fixture/wait')) throw error;
      }
      rpc.options.timeoutMs = 20000;
      const after = await rpc.request('fixture/echo', { n: 300 });
      if (after.n !== 300) throw new Error('RPC reader did not recover');
      await ctx.reply(request, 'result', { count: 300 });
    } finally { await rpc.close(); await pump; }
  }
});
"#,json!({"@aos":"^2.0.0","@aos/process":"^2.0.0"}))}),None).await?;
        let build = service
            .resolve("@test/rpc".into(), "1.0.0".into(), ".".into())
            .await?;
        service
            .spawn("/js/rpc-test".into(), build, json!({}))
            .await?;
        let replies = driver
            .call("/js/rpc-test", "run", json!({}), None)
            .await?
            .message
            .payload;
        if replies["count"] != 300 {
            return Err("RPC stress scenario did not complete".into());
        }
    }
    Ok(json!({"initialized":true,"health":health,"closed":closed}))
}
