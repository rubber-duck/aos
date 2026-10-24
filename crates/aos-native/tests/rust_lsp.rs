//! Real AOS source/client subprocesses plus real rust-analyzer; a fixture covers
//! deterministic server-initiated requests and failure/extension behavior.
use futures_util::StreamExt;
use serde_json::{Value, json};
use smol::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command, Stdio},
};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

struct Process {
    child: Child,
    lines: smol::io::Lines<BufReader<smol::process::ChildStdout>>,
}
impl Process {
    fn spawn(args: &[&str], log: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_aos-native"))
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::from(fs::File::create(log).unwrap()))
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        Self { child, lines }
    }
    async fn event(&mut self, name: &str) -> Value {
        smol::future::race(
            async {
                while let Some(line) = self.lines.next().await {
                    let line = line.unwrap();
                    if let Ok(v) = serde_json::from_str::<Value>(&line)
                        && v["event"] == name
                    {
                        return v;
                    }
                }
                panic!("process exited before {name}")
            },
            async {
                smol::Timer::after(Duration::from_secs(100)).await;
                panic!("timeout waiting for {name}")
            },
        )
        .await
    }
}
fn rust_analyzer() -> PathBuf {
    let output = std::process::Command::new("rustup")
        .args(["which", "rust-analyzer"])
        .output()
        .expect("rustup must provide the pinned rust-analyzer component");
    assert!(
        output.status.success(),
        "install the pinned rust-analyzer component: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let path = PathBuf::from(String::from_utf8(output.stdout).unwrap().trim());
    assert!(path.is_file());
    path
}
fn exercise(fixture_server: bool) {
    smol::block_on(async {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("root");
        let project = root.join("project");
        let output = directory.path().join("output");
        fs::create_dir_all(project.join("src")).unwrap();
        fs::write(
            project.join("Cargo.toml"),
            "[package]\nname = \"lsp-fixture\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::write(
            project.join("src/lib.rs"),
            "pub fn answer() -> u32 { 42 }\npub fn example() -> u32 { answer() }\n",
        )
        .unwrap();
        let server = if fixture_server {
            let path = directory.path().join("fixture.mjs");
            fs::write(&path, include_str!("fixtures/lsp-server.mjs")).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            }
            path
        } else {
            rust_analyzer()
        };
        let mut source = Process::spawn(
            &[
                "lsp-source",
                "--root",
                root.to_str().unwrap(),
                "--server",
                server.to_str().unwrap(),
            ],
            &directory.path().join("source.log"),
        );
        let ready = source.event("ready").await;
        let mut args = vec![
            "lsp-checks",
            "--connect",
            ready["endpoint"].as_str().unwrap(),
            "--output",
            output.to_str().unwrap(),
        ];
        if fixture_server {
            args.push("--fixture");
        }
        let mut client = Process::spawn(&args, &directory.path().join("client.log"));
        // Retain all process evidence on failure instead of deleting it during unwind.
        let result = std::panic::AssertUnwindSafe(async {
            client.event("lsp-complete").await;
            assert!(client.child.status().await.unwrap().success());
            let report: Value =
                serde_json::from_slice(&fs::read(output.join("lsp-report.json")).unwrap()).unwrap();
            assert_eq!(report["cleanup"], true);
            assert_eq!(report["closed"]["forced"], false);
            assert_eq!(report["fixture"], fixture_server);
            #[cfg(target_os = "linux")]
            for pid in [
                report["pid"].as_u64(),
                report["crash"]["failure"]["pid"].as_u64(),
                report["crash"]["forced"]["pid"].as_u64(),
            ]
            .into_iter()
            .flatten()
            {
                assert!(
                    !PathBuf::from(format!("/proc/{pid}")).exists(),
                    "owned LSP process was not reaped"
                );
            }
            if fixture_server {
                assert_eq!(report["checks"]["largeBytes"], 105000);
                assert_eq!(report["checks"]["cancelled"]["error"]["code"], -32800);
            } else {
                assert!(report["checks"]["hover"]["result"].is_object());
            }
            println!(
                "{}",
                json!({"lspRealServer":!fixture_server,"status":"passed"})
            );
        });
        use futures_util::FutureExt;
        let result = result.catch_unwind().await;
        let _ = client.child.kill();
        let _ = client.child.status().await;
        let _ = source.child.kill();
        let _ = source.child.status().await;
        if let Err(error) = result {
            eprintln!("LSP evidence: {}", directory.keep().display());
            std::panic::resume_unwind(error);
        }
    });
}
#[test]
fn real_rust_analyzer_across_two_aos_processes() {
    exercise(false)
}
#[test]
fn lsp_server_requests_streams_and_cancellation_across_two_aos_processes() {
    exercise(true)
}
