mod actors;
mod codex;
mod codex_scenario;
mod compiler_scenario;
mod file_ops;
mod file_scenario;
mod file_tools;
mod filesystem;
mod git_actor;
mod git_scenario;
mod lsp_scenario;
mod outbox;
mod registry;
mod routing_scenario;
mod runtime;
mod rust_compiler;
mod rust_lsp;
mod scenario;
mod transport;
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
        Some("compiler-source") => {
            rust_compiler::serve(&PathBuf::from(argument(&args, "--root")?)).await
        }
        Some("compiler-checks") => {
            compiler_scenario::run(
                &argument(&args, "--connect")?,
                &PathBuf::from(argument(&args, "--output")?),
                &argument(&args, "--mode").unwrap_or_else(|_| "success".into()),
            )
            .await
        }
        Some("git-checks") => {
            git_scenario::run(
                &argument(&args, "--connect")?,
                &PathBuf::from(argument(&args, "--output")?),
                &argument(&args, "--remote")?,
            )
            .await
        }
        Some("source") | Some("git-source") => {
            let root = PathBuf::from(argument(&args, "--root")?);
            let namespace = argument(&args, "--host").unwrap_or_else(|_| "/source".into());
            if !aos_core::routing::valid_host(&namespace) {
                return Err("invalid host prefix".into());
            }
            let host = Host::new(&namespace);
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
            if args.get(1).is_some_and(|a| a == "git-source") {
                git_actor::start(&host, streams.clone(), &root)?;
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
            let host = Host::new("/lsp");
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
                args.iter().any(|a| a == "--file-tools"),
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
            "compiler-source --root PROJECT | ",
            "lsp-source --root PROJECTS [--server PROGRAM] | ",
            "git-source --root REPOSITORIES [--host /HOST] | ",
            "codex-review --connect ENDPOINT --output FOLDER --harness SCRIPT | ",
            "client --connect ws://HOST:PORT --output FOLDER [--host /HOST] ",
            "[--peer-alias /ALIAS] [--scenario demo|checks|interrupt|routing]"
        )
        .into()),
    }
}
fn main() {
    if let Err(error) = smol::block_on(run()) {
        eprintln!("AOS failed: {error}");
        std::process::exit(1);
    }
}
