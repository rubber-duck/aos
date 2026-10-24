//! Cargo runs in one real native host; a second host invokes it over WebSocket.
use futures_util::StreamExt;
use serde_json::Value;
use smol::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command, Stdio},
};
use std::{
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};

struct Fixture {
    directory: Option<tempfile::TempDir>,
    root: PathBuf,
    output: PathBuf,
}
impl Fixture {
    fn new(broken: bool) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("project");
        let output = directory.path().join("output");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("Cargo.toml"),"[package]\nname = \"aos-cargo-fixture\"\nversion = \"0.1.0\"\nedition = \"2024\"\n[workspace]\n").unwrap();
        fs::write(root.join("src/lib.rs"),if broken {"pub fn broken( {"} else {"pub fn answer()->u32 {42}\n#[test]\nfn verifies_answer(){assert_eq!(answer(),42);}\n"}).unwrap();
        fs::write(root.join("hold"), b"wait for actor health and busy checks").unwrap();
        fs::write(
            root.join("build.rs"),
            r#"fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:warning=compiler fixture output");
    std::fs::write("build-pid", std::process::id().to_string()).unwrap();
    while std::path::Path::new("hold").exists() {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}
"#,
        )
        .unwrap();
        Self {
            directory: Some(directory),
            root,
            output,
        }
    }
    fn path(&self) -> &Path {
        self.directory.as_ref().unwrap().path()
    }
    async fn build_pid(&self) -> u32 {
        smol::future::race(
            async {
                loop {
                    if let Ok(pid) = fs::read_to_string(self.root.join("build-pid")) {
                        break pid.parse().unwrap();
                    }
                    smol::Timer::after(Duration::from_millis(10)).await;
                }
            },
            async {
                smol::Timer::after(Duration::from_secs(20)).await;
                panic!("build script did not start")
            },
        )
        .await
    }
    fn report(&self) -> Value {
        serde_json::from_slice(&fs::read(self.output.join("report.json")).unwrap()).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!(
                "Compiler failure evidence: {}",
                self.directory.take().unwrap().keep().display()
            );
        }
    }
}
struct Participant {
    child: Child,
    lines: smol::io::Lines<BufReader<ChildStdout>>,
    log: File,
}
impl Participant {
    fn launch(f: &Fixture, role: &str, args: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_aos-native"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(
                File::create(f.path().join(format!("{role}.stderr.log"))).unwrap(),
            ))
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        Self {
            child,
            lines,
            log: File::create(f.path().join(format!("{role}.stdout.log"))).unwrap(),
        }
    }
    async fn event(&mut self, name: &str) -> Value {
        smol::future::race(
            async {
                while let Some(line) = self.lines.next().await {
                    let line = line.unwrap();
                    writeln!(self.log, "{line}").unwrap();
                    if let Ok(value) = serde_json::from_str::<Value>(&line)
                        && value["event"] == name
                    {
                        return value;
                    }
                }
                panic!("process exited before {name}")
            },
            async {
                smol::Timer::after(Duration::from_secs(60)).await;
                panic!("timeout waiting for {name}")
            },
        )
        .await
    }
    async fn success(&mut self) {
        let status = smol::future::race(async { self.child.status().await.unwrap() }, async {
            smol::Timer::after(Duration::from_secs(8)).await;
            panic!("process did not exit")
        })
        .await;
        assert!(status.success(), "{status}");
    }
    async fn stop(&mut self) {
        self.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"\n")
            .await
            .unwrap();
        self.event("compiler-stopped").await;
        self.success().await;
    }
}
impl Drop for Participant {
    fn drop(&mut self) {
        smol::block_on(async {
            // Closing stdin lets the service reap Cargo even when an assertion fails.
            self.child.stdin.take();
            let ended = smol::future::race(async { self.child.status().await.is_ok() }, async {
                smol::Timer::after(Duration::from_secs(4)).await;
                false
            })
            .await;
            if !ended {
                let _ = self.child.kill();
                let _ = self.child.status().await;
            }
        });
    }
}
fn launch_client(f: &Fixture, endpoint: &str, mode: &str) -> Participant {
    Participant::launch(
        f,
        "client",
        &[
            "compiler-checks",
            "--connect",
            endpoint,
            "--output",
            f.output.to_str().unwrap(),
            "--mode",
            mode,
        ],
    )
}

#[test]
fn cargo_operations_and_observation_across_two_processes() {
    smol::block_on(async {
        let f = Fixture::new(false);
        let mut source = Participant::launch(
            &f,
            "source",
            &["compiler-source", "--root", f.root.to_str().unwrap()],
        );
        let ready = source.event("ready").await;
        let mut client = launch_client(&f, ready["endpoint"].as_str().unwrap(), "success");
        assert_ne!(source.child.id(), client.child.id());
        client.event("compiler-running").await;
        f.build_pid().await;
        fs::remove_file(f.root.join("hold")).unwrap();
        client.event("compiler-complete").await;
        client.success().await;
        source.stop().await;
        let report = f.report();
        assert_eq!(report["operations"].as_array().unwrap().len(), 7);
        assert_eq!(report["cleanup"], true);
        assert!(
            fs::read_to_string(f.output.join("stderr.bin"))
                .unwrap()
                .contains("compiler fixture output")
        );
        assert_eq!(report["final"]["state"]["sourcesFinished"], 14);
        assert!(!f.root.join("target/debug/deps").exists());
    });
}
#[test]
fn cargo_failure_returns_stderr_and_exit_code() {
    smol::block_on(async {
        let f = Fixture::new(true);
        let mut source = Participant::launch(
            &f,
            "source",
            &["compiler-source", "--root", f.root.to_str().unwrap()],
        );
        let ready = source.event("ready").await;
        let mut client = launch_client(&f, ready["endpoint"].as_str().unwrap(), "failure");
        client.event("compiler-running").await;
        f.build_pid().await;
        fs::remove_file(f.root.join("hold")).unwrap();
        client.event("compiler-complete").await;
        client.success().await;
        source.stop().await;
        assert_eq!(f.report()["operations"][0]["exitCode"], 101);
        assert_eq!(f.report()["final"]["state"]["failed"], 1);
    });
}
#[cfg(target_os = "linux")]
async fn assert_not_running(pid: u32) {
    smol::future::race(
        async {
            loop {
                let stat = fs::read_to_string(format!("/proc/{pid}/stat"));
                if stat
                    .as_ref()
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                    || stat.as_ref().is_ok_and(|s| {
                        s.rsplit_once(')')
                            .is_some_and(|(_, tail)| tail.trim_start().starts_with('Z'))
                    })
                {
                    break;
                }
                smol::Timer::after(Duration::from_millis(10)).await;
            }
        },
        async {
            smol::Timer::after(Duration::from_secs(3)).await;
            panic!("owned process {pid} remains live")
        },
    )
    .await;
}
#[cfg(target_os = "linux")]
#[test]
fn cargo_timeout_and_host_shutdown_stop_build_descendants() {
    smol::block_on(async {
        for mode in ["timeout", "shutdown"] {
            let f = Fixture::new(false);
            let mut source = Participant::launch(
                &f,
                "source",
                &["compiler-source", "--root", f.root.to_str().unwrap()],
            );
            let ready = source.event("ready").await;
            let mut client = launch_client(&f, ready["endpoint"].as_str().unwrap(), mode);
            let running = client.event("compiler-running").await;
            let descendant = f.build_pid().await;
            client.event("compiler-complete").await;
            client.success().await;
            if mode == "shutdown" {
                source.stop().await;
            } else {
                assert_eq!(f.report()["operations"][0]["reason"], "timeout");
                source.stop().await;
            }
            assert_not_running(running["pid"].as_u64().unwrap() as u32).await;
            assert_not_running(descendant).await;
        }
    });
}
