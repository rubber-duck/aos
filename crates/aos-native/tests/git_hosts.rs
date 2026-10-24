//! Git changes are confined to disposable repositories and a local bare remote.
use serde_json::Value;
use std::{
    io::{BufRead, BufReader},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};
struct Process {
    child: Child,
    lines: mpsc::Receiver<String>,
    log: std::fs::File,
}
impl Process {
    fn start(root: &Path, name: &str, args: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_aos-native"))
            .args(args)
            .stdout(Stdio::piped())
            .stderr(std::fs::File::create(root.join(format!("{name}.stderr"))).unwrap())
            .spawn()
            .unwrap();
        let output = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines() {
                if tx.send(line.unwrap()).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            lines,
            log: std::fs::File::create(root.join(format!("{name}.stdout"))).unwrap(),
        }
    }
    fn event(&mut self, name: &str) -> Value {
        use std::io::Write;
        let deadline = Instant::now() + Duration::from_secs(90);
        loop {
            let line = self
                .lines
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|e| panic!("waiting for {name}: {e}"));
            writeln!(self.log, "{line}").unwrap();
            if let Ok(v) = serde_json::from_str::<Value>(&line)
                && v["event"] == name
            {
                return v;
            }
        }
    }
    fn success(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert!(status.success());
                return;
            }
            assert!(Instant::now() < deadline, "process did not exit");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
#[test]
fn git_factory_repository_operations_and_observation_across_processes() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("projects");
    std::fs::create_dir(&root).unwrap();
    let remote = temp.path().join("remote.git");
    git2::Repository::init_bare(&remote).unwrap();
    let output = temp.path().join("output");
    let result = std::panic::catch_unwind(|| {
        let mut source = Process::start(
            temp.path(),
            "source",
            &[
                "git-source",
                "--root",
                root.to_str().unwrap(),
                "--host",
                "/git-native",
                "--writable",
            ],
        );
        let ready = source.event("ready");
        let endpoint = ready["endpoint"].as_str().unwrap();
        let mut client = Process::start(
            temp.path(),
            "client",
            &[
                "git-checks",
                "--connect",
                endpoint,
                "--output",
                output.to_str().unwrap(),
                "--remote",
                remote.to_str().unwrap(),
            ],
        );
        client.event("git-complete");
        client.success();
        drop(source);
        let repo = git2::Repository::open(root.join("aos")).unwrap();
        assert_eq!(repo.state(), git2::RepositoryState::Clean);
        assert!(repo.find_reference("refs/tags/v1").is_ok());
        let clone = git2::Repository::open(root.join("clone")).unwrap();
        assert_eq!(
            repo.head().unwrap().target(),
            clone.head().unwrap().target()
        );
        let timeline: Vec<Value> =
            serde_json::from_slice(&std::fs::read(output.join("git-events.json")).unwrap())
                .unwrap();
        assert!(
            timeline
                .iter()
                .any(|m| m["message"]["type"] == "state-changed")
        );
        assert!(
            timeline
                .iter()
                .any(|m| m["message"]["payload"]["phase"] == "git-failed")
        );
    });
    if let Err(panic) = result {
        eprintln!("Git evidence retained at {}", temp.keep().display());
        std::panic::resume_unwind(panic);
    }
}
