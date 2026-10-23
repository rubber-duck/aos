mod actors;
mod filesystem;
mod outbox;
mod registry;
mod routing_scenario;
mod runtime;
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
        Some("source") => {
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
            let streams = filesystem::start(&host, &root, endpoint.clone())?;
            println!(
                "{}",
                json!({"event":"ready","endpoint":endpoint,"pid":std::process::id()})
            );
            std::io::stdout().flush().map_err(|e| e.to_string())?;
            transport::serve(host, listener, streams).await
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
