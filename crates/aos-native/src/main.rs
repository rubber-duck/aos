mod actors;
mod app;
mod app_chat;
mod app_code;
mod app_development;
mod app_editor;
mod app_launch;
mod app_screen;
mod app_server;
mod app_shell;
mod app_stages;
mod app_state;
mod app_voice;
mod audio;
mod authorization;
mod authorization_scenario;
mod byte_stream;
mod codex;
mod codex_scenario;
mod delivery;
mod dev_build;
mod file_ops;
mod file_scenario;
mod file_tools;
mod filesystem;
mod js_host;
mod js_scenario;
mod js_vm;
#[cfg(all(feature = "graph", not(target_family = "wasm")))]
mod knowledge_graph;
mod lsp_scenario;
mod lsp_tools;
mod lsp_view;
mod media;
mod observation;
mod packages;
mod persistent_files;
mod process_actor;
mod process_sandbox;
mod registry;
mod routing_scenario;
mod runtime;
mod rust_lsp;
mod scenario;
mod stage;
mod transport;
#[cfg(all(feature = "turso", not(target_family = "wasm")))]
mod turso_actor;
mod websocket;
mod wire;
mod workers;

use runtime::{Host, Result};
use serde_json::json;
use std::{io::Write, path::PathBuf};

fn argument(args: &[String], flag: &str) -> Result<String> {
    args.windows(2)
        .find(|pair| pair[0] == flag)
        .map(|pair| pair[1].clone())
        .ok_or_else(|| format!("missing {flag}"))
}

async fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("dev-build") => dev_build::run(
            &PathBuf::from(argument(&args, "--config")?),
            &PathBuf::from(argument(&args, "--bundle")?),
            &PathBuf::from(argument(&args, "--builder")?),
            &PathBuf::from(argument(&args, "--cache")?),
            &PathBuf::from(argument(&args, "--stage")?),
        ).await,
        Some("app-build") => app::build(
            &argument(&args, "--platform")?,
            &argument(&args, "--export").unwrap_or_else(|_| ".".into()),
            args.iter().any(|arg| arg == "--catalog"),
        ),
        Some("packages") => packages::command(&args[2..]),
        Some("app-host") => app::run(&PathBuf::from(argument(&args, "--bundle")?), argument(&args,"--state").ok()).await,
        Some("app-serve") => {
            app_server::serve(
                argument(&args,"--state").ok(),
                PathBuf::from(argument(&args, "--bundle")?),
                argument(&args, "--voice-bundle").ok().map(PathBuf::from),
                argument(&args, "--chat-bundle").ok().map(PathBuf::from),
                args.iter().any(|arg| arg == "--chat-fixture"),
                app_development::Roots::parse(&args)?,
                app_code::Project::parse(&args)?,
                argument(&args, "--port")?
                    .parse()
                    .map_err(|_| "invalid app port")?,
            )
            .await
        }
        Some("codex-stdio") => {
            let repository = PathBuf::from(args.get(2).ok_or("missing repository")?)
                .canonicalize()
                .map_err(|e| e.to_string())?;
            let fixture = match args.get(3).map(String::as_str) {
                Some("live") => false,
                Some("fixture") => true,
                _ => return Err("missing Codex provider mode".into()),
            };
            process_sandbox::providers::codex_stdio(&repository, fixture, &args[4..]).await
        }
        Some("authorization-peer") => {
            crate::authorization_scenario::peer(&argument(&args, "--connect")?).await
        }
        Some("js") => {
            let mut profiles = Vec::new();
            let mut excluded = Vec::new();
            let mut package_roots = Vec::new();
            for (index, flag) in args.iter().enumerate() {
                if flag == "--process-profile" {
                    let value = args.get(index + 1).ok_or("missing process profile")?;
                    let (name, program) = value
                        .split_once('=')
                        .ok_or("process profile must be NAME=EXECUTABLE")?;
                    if program.is_empty() {
                        return Err("empty process executable".into());
                    }
                    profiles.push((name.to_owned(), program.to_owned()));
                } else if flag == "--exclude-package" {
                    excluded.push(
                        args.get(index + 1)
                            .ok_or("missing excluded package")?
                            .clone(),
                    );
                } else if flag == "--package-root" {
                    package_roots.push(PathBuf::from(
                        args.get(index + 1).ok_or("missing package root")?,
                    ));
                }
            }
            let config = |flag: &str| {
                args.iter()
                    .position(|s| s == flag)
                    .map(|i| {
                        args.get(i + 1)
                            .filter(|s| !s.starts_with("--"))
                            .map(std::path::Path::new)
                            .ok_or_else(|| format!("missing {flag} path"))
                    })
                    .transpose()
            };
            js_scenario::run(
                &PathBuf::from(
                    argument(&args, "--repository")
                        .unwrap_or_else(|_| env!("CARGO_MANIFEST_DIR").to_owned() + "/../.."),
                ),
                &PathBuf::from(argument(&args, "--state")?),
                &PathBuf::from(argument(&args, "--root")?),
                &argument(&args, "--mode").unwrap_or_else(|_| "packages".into()),
                argument(&args, "--connect").ok().as_deref(),
                args.iter().any(|arg| arg == "--file-tools"),
                args.iter().any(|arg| arg == "--writable"),
                &profiles,
                &excluded,
                &package_roots,
                js_scenario::Databases {
                    graph: config("--graph-config")?,
                    turso: config("--turso-config")?,
                },
                args.iter().any(|arg| arg == "--shutdown-on-stdin"),
            )
            .await
        }
        Some("source") => {
            let root = PathBuf::from(argument(&args, "--root")?);
            let namespace = argument(&args, "--host").unwrap_or_else(|_| "/source".into());
            if !aos_core::routing::valid_host(&namespace) {
                return Err("invalid host prefix".into());
            }
            let host = Host::new_trusted(&namespace);
            registry::start(&host)?;
            if args.iter().any(|arg| arg == "--routing") {
                workers::start(&host)?;
            }
            let listener = smol::net::TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|e| e.to_string())?;
            let endpoint = format!("ws://{}", listener.local_addr().map_err(|e| e.to_string())?);
            let streams = filesystem::start(
                &host,
                &root,
                endpoint.clone(),
                args.iter().any(|a| a == "--writable"),
            )?;
            if args.iter().any(|arg| arg == "--processes") {
                let mut profiles = process_actor::command_profiles(&root);
                if let Ok(path) = argument(&args, "--process-fixture") {
                    profiles.insert(
                        "fixture".into(),
                        process_actor::Profile {
                            program: "node".into(),
                            arguments: vec![path],
                            cwd: root.clone(),
                            private_cwd: false,
                            sandbox: crate::process_sandbox::Sandbox::Unrestricted,
                            environment: std::collections::BTreeMap::new(),
                        },
                    );
                }
                if let Ok(path) = argument(&args, "--process-sandbox-fixture") {
                    let path = PathBuf::from(path)
                        .canonicalize()
                        .map_err(|e| e.to_string())?;
                    let mut policy = process_sandbox::Policy::offline();
                    policy.mounts.push(process_sandbox::Mount {
                        source: path.clone(),
                        target: path.clone(),
                        writable: false,
                    });
                    policy.network = process_sandbox::Network::Https {
                        hosts: vec!["example.com".into()],
                    };
                    if args.iter().any(|a| a == "--sandbox-resources") {
                        policy.limits = Some(process_sandbox::Limits {
                            memory_bytes: 512 * 1024 * 1024,
                            processes: 64,
                        });
                    }
                    profiles.insert(
                        "sandbox-fixture".into(),
                        process_actor::Profile {
                            program: "node".into(),
                            arguments: vec![path.to_string_lossy().into_owned()],
                            cwd: root.clone(),
                            private_cwd: true,
                            sandbox: process_sandbox::Sandbox::Required(policy),
                            environment: std::collections::BTreeMap::new(),
                        },
                    );
                }
                process_actor::Processes::start(&host, profiles, streams.clone())?;
            }
            println!(
                "{}",
                json!({"event":"ready","endpoint":endpoint,"pid":std::process::id()})
            );
            std::io::stdout().flush().map_err(|e| e.to_string())?;
            transport::serve(host, listener, streams).await
        }
        Some("lsp-source") => {
            let root = PathBuf::from(argument(&args, "--root")?);
            let server = PathBuf::from(
                argument(&args, "--server").unwrap_or_else(|_| "rust-analyzer".into()),
            );
            let host = Host::new_trusted("/lsp");
            registry::start(&host)?;
            let listener = smol::net::TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|e| e.to_string())?;
            let endpoint = format!("ws://{}", listener.local_addr().map_err(|e| e.to_string())?);
            let streams = filesystem::start(&host, &root, endpoint.clone(), false)?;
            let factory = rust_lsp::start(&host, &root, &server, streams.clone())?;
            println!(
                "{}",
                json!({"event":"ready","endpoint":endpoint,"pid":std::process::id()})
            );
            std::io::stdout().flush().map_err(|e| e.to_string())?;
            let result = transport::serve(host, listener, streams).await;
            let cleanup = factory.shutdown().await;
            result.and(cleanup)
        }
        Some("lsp-checks") => {
            lsp_scenario::run(
                &argument(&args, "--connect")?,
                &PathBuf::from(argument(&args, "--output")?),
                args.iter().any(|a| a == "--fixture"),
            )
            .await
        }
        Some("codex-review") => {
            let endpoint = argument(&args, "--connect")?;
            let output = PathBuf::from(argument(&args, "--output")?);
            let script = PathBuf::from(argument(&args, "--harness")?);
            codex_scenario::run(
                &endpoint,
                &output,
                &script,
                args.iter().any(|a| a == "--fixture"),
                args.iter().any(|a| a == "--failure"),
                if args.iter().any(|a| a == "--lsp-tools") {
                    codex_scenario::ToolProfile::Lsp
                } else if args.iter().any(|a| a == "--file-tools") {
                    codex_scenario::ToolProfile::Filesystem
                } else {
                    codex_scenario::ToolProfile::Discovery
                },
                args.iter().any(|a| a == "--benchmark"),
            )
            .await
        }
        Some("file-checks") => {
            file_scenario::run(
                &argument(&args, "--connect")?,
                &PathBuf::from(argument(&args, "--output")?),
                args.iter().any(|a| a == "--readonly"),
            )
            .await
        }
        Some("client") => {
            let endpoint = argument(&args, "--connect")?;
            let output = PathBuf::from(argument(&args, "--output")?);
            let mode = argument(&args, "--scenario").unwrap_or_else(|_| "demo".into());
            let namespace = argument(&args, "--host").unwrap_or_else(|_| "/client".into());
            let peer_alias = argument(&args, "--peer-alias").unwrap_or_else(|_| "/source".into());
            if !aos_core::routing::valid_host(&namespace) {
                return Err("invalid host prefix".into());
            }
            scenario::run(&endpoint, &output, &mode, &namespace, &peer_alias).await
        }
        _ => Err(concat!(
            "usage: aos-native source --root FOLDER [--host /HOST] [--routing] | ",
            "app-serve --bundle FOLDER --port PORT [--chat-bundle FOLDER [--project FOLDER] [--development AOS --ipp-root IPP]] | ",
            "js --mode serve --root FOLDER --state PRIVATE_DIR [--graph-config FILE] [--turso-config FILE] | ",
            "lsp-source --root PROJECTS [--server PROGRAM] | ",
            "codex-review --connect ENDPOINT --output FOLDER --harness SCRIPT | ",
            "client --connect ws://HOST:PORT --output FOLDER [--host /HOST] ",
            "[--peer-alias /ALIAS] [--scenario demo|checks|interrupt|routing]"
        )
        .into()),
    }
}
fn main() {
    #[cfg(target_os = "linux")]
    if std::env::args().nth(1).as_deref() == Some("sandbox-entry") {
        if let Err(error) = process_sandbox::entry() {
            eprintln!("AOS sandbox: {error}");
            std::process::exit(1);
        }
        return;
    }
    // V8 must initialize before smol creates worker threads on hosts with PKU.
    js_vm::initialize();
    if let Err(error) = smol::block_on(run()) {
        eprintln!("AOS failed: {error}");
        std::process::exit(1);
    }
}
