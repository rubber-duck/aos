//! Real process/transport acceptance tests. No in-process stand-ins for the actors.
use futures_util::StreamExt;
use serde_json::{Value, json};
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

type RawSocket = async_tungstenite::WebSocketStream<smol::net::TcpStream>;
async fn raw_socket(endpoint: &str) -> RawSocket {
    let tcp = smol::net::TcpStream::connect(endpoint.strip_prefix("ws://").unwrap())
        .await
        .unwrap();
    async_tungstenite::client_async(endpoint, tcp)
        .await
        .unwrap()
        .0
}
async fn raw_next(socket: &mut RawSocket) -> async_tungstenite::tungstenite::Message {
    let reply = async {
        loop {
            // The host pings a link that has no regular frames of its own.
            let message = socket.next().await.unwrap().unwrap();
            if !message.is_ping() {
                return message;
            }
        }
    };
    smol::future::race(reply, async {
        smol::Timer::after(Duration::from_secs(5)).await;
        panic!("transport did not reply after heartbeat");
    })
    .await
}
async fn raw_json(socket: &mut RawSocket, value: Value) {
    socket
        .send(async_tungstenite::tungstenite::Message::Text(
            value.to_string().into(),
        ))
        .await
        .unwrap();
}
async fn raw_heartbeat(socket: &mut RawSocket) {
    use async_tungstenite::tungstenite::Message;
    socket
        .send(Message::Ping(b"heartbeat".to_vec().into()))
        .await
        .unwrap();
    assert_eq!(
        raw_next(socket).await,
        Message::Pong(b"heartbeat".to_vec().into())
    );
    socket
        .send(Message::Pong(b"unsolicited".to_vec().into()))
        .await
        .unwrap();
}

#[test]
fn websocket_heartbeats_preserve_control_and_binary_transfers() {
    smol::block_on(async {
        use async_tungstenite::tungstenite::Message;
        let fixture = Fixture::new();
        let mut source = Participant::launch(
            &fixture,
            "source",
            &["source", "--root", fixture.root.to_str().unwrap()],
        );
        let ready = source.event("ready").await;
        let endpoint = ready["endpoint"].as_str().unwrap();
        let mut control = raw_socket(endpoint).await;
        // Heartbeats are legal even before the AOS channel handshake.
        raw_heartbeat(&mut control).await;
        raw_json(
            &mut control,
            json!({"channel":"control", "version":aos_core::PROTOCOL_VERSION,
            "namespace":"/heartbeat", "instance":"heartbeat-test", "mount_alias":"/source"}),
        )
        .await;
        let hello: Value =
            serde_json::from_str(raw_next(&mut control).await.to_text().unwrap()).unwrap();
        assert_eq!(hello["channel"], "control");
        raw_heartbeat(&mut control).await;
        for (id, kind, payload) in [
            ("health", "health", json!({})),
            ("open", "open", json!({"entry":"binary.bin"})),
        ] {
            raw_json(
                &mut control,
                json!({"id":id,"from":{"id":"heartbeat-test:1","address":"/heartbeat/client"},
                "to":"/source/filesystem","correlation":id,"causation":null,"reply_to":null,
                "message":{"type":kind,"payload":payload}}),
            )
            .await;
            let response: Value =
                serde_json::from_str(raw_next(&mut control).await.to_text().unwrap()).unwrap();
            assert_eq!(response["reply_to"], id);
            if kind == "health" {
                assert_eq!(response["message"]["type"], "healthy");
                continue;
            }
            assert_eq!(response["message"]["type"], "stream");
            let mut stream = raw_socket(endpoint).await;
            raw_json(
                &mut stream,
                json!({"channel":"stream","name":response["message"]["payload"]["name"]}),
            )
            .await;
            let opened: Value =
                serde_json::from_str(raw_next(&mut stream).await.to_text().unwrap()).unwrap();
            assert_eq!(opened["status"], "opened");
            let mut bytes = Vec::new();
            loop {
                raw_heartbeat(&mut stream).await;
                raw_json(&mut stream, json!({"next":true})).await;
                match raw_next(&mut stream).await {
                    Message::Binary(chunk) => bytes.extend_from_slice(&chunk),
                    Message::Text(text) => {
                        let end: Value = serde_json::from_str(&text).unwrap();
                        assert_eq!(end, json!({"status":"end","bytes":fixture.binary.len()}));
                        break;
                    }
                    other => panic!("unexpected transfer response {other:?}"),
                }
            }
            assert_eq!(bytes, fixture.binary);
        }
        control.close(None).await.unwrap();
        source.stop().await;
    });
}

struct Fixture {
    directory: Option<tempfile::TempDir>,
    root: PathBuf,
    output: PathBuf,
    binary: Vec<u8>,
}
impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("source");
        let output = directory.path().join("output");
        fs::create_dir(&root).unwrap();
        let binary: Vec<u8> = (0..100_003)
            .map(|i| ((i * 73 + i / 251) % 256) as u8)
            .collect();
        fs::write(root.join("binary.bin"), &binary).unwrap();
        fs::write(root.join("empty.bin"), []).unwrap();
        fs::write(
            directory.path().join("outside.txt"),
            b"outside content must not escape",
        )
        .unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                directory.path().join("outside.txt"),
                root.join("escape.bin"),
            )
            .unwrap();
            std::os::unix::fs::symlink(root.join("binary.bin"), root.join("inside-link.bin"))
                .unwrap();
        }
        Self {
            directory: Some(directory),
            root,
            output,
            binary,
        }
    }
    fn path(&self) -> &Path {
        self.directory.as_ref().unwrap().path()
    }
    fn report(&self) -> Value {
        serde_json::from_slice(&fs::read(self.output.join("report.json")).unwrap()).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if std::thread::panicking() {
            let path = self.directory.take().unwrap().keep();
            eprintln!("Failed scenario evidence retained at {}", path.display());
        }
    }
}

struct Participant {
    child: Child,
    lines: smol::io::Lines<BufReader<ChildStdout>>,
    log: File,
}
impl Participant {
    fn launch(fixture: &Fixture, role: &str, args: &[&str]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_aos-native"));
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(
                File::create(fixture.path().join(format!("{role}.stderr.log"))).unwrap(),
            ))
            .kill_on_drop(true);
        let mut child = command.spawn().unwrap();
        let stdout = child.stdout.take().unwrap();
        Self {
            child,
            lines: BufReader::new(stdout).lines(),
            log: File::create(fixture.path().join(format!("{role}.stdout.log"))).unwrap(),
        }
    }
    async fn event(&mut self, name: &str) -> Value {
        let timeout = async {
            smol::Timer::after(Duration::from_secs(25)).await;
            panic!("timed out waiting for {name}");
        };
        let read = async {
            while let Some(line) = self.lines.next().await {
                let line = line.unwrap();
                writeln!(self.log, "{line}").unwrap();
                if let Ok(event) = serde_json::from_str::<Value>(&line)
                    && event["event"] == name
                {
                    return event;
                }
            }
            panic!("participant exited before {name}; inspect retained logs");
        };
        smol::future::race(read, timeout).await
    }
    async fn success(&mut self) {
        let status = smol::future::race(async { self.child.status().await.unwrap() }, async {
            smol::Timer::after(Duration::from_secs(5)).await;
            panic!("participant did not exit after completion");
        })
        .await;
        assert!(status.success(), "participant failed: {status}");
    }
    async fn stop(&mut self) {
        let _ = self.child.kill();
        self.child.status().await.unwrap();
    }
}

#[test]
fn filesystem_reader_observer_across_two_real_hosts() {
    smol::block_on(async {
        let fixture = Fixture::new();
        let mut source = Participant::launch(
            &fixture,
            "source",
            &["source", "--root", fixture.root.to_str().unwrap()],
        );
        let ready = source.event("ready").await;
        let mut client = Participant::launch(
            &fixture,
            "client",
            &[
                "client",
                "--connect",
                ready["endpoint"].as_str().unwrap(),
                "--output",
                fixture.output.to_str().unwrap(),
                "--scenario",
                "checks",
            ],
        );
        assert_ne!(source.child.id(), client.child.id());
        let subscribed = client.event("observation-ready").await;
        assert_eq!(subscribed["initialSnapshot"], false);
        client.event("complete").await;
        client.success().await;
        source.stop().await;
        assert_eq!(
            fs::read(fixture.output.join("binary.bin")).unwrap(),
            fixture.binary
        );
        assert_eq!(
            fs::read(fixture.output.join("empty.bin")).unwrap(),
            Vec::<u8>::new()
        );
        let console = fs::read_to_string(fixture.path().join("client.stdout.log")).unwrap();
        assert!(console.contains("OBSERVE state-changed:"));
        assert!(console.contains("requester=/client/reader"));
        let report = fixture.report();
        assert_eq!(report["subscriptionReady"], true);
        assert_eq!(report["cleanup"], true);
        assert_eq!(report["filesystem"]["observers"], 0);
        assert_eq!(report["filesystem"]["feedActive"], false);
        assert_eq!(report["reader"]["completed"], 2);
        assert_eq!(report["filesystem"]["sourcesFinished"], 2);
        assert_eq!(report["filesystem"]["sourcesFailed"], 1);
        assert_eq!(report["failures"].as_array().unwrap().len(), 14);
        let events = report["events"].as_array().unwrap();
        assert!(
            events
                .iter()
                .any(|e| e["message"]["type"] == "state-changed")
        );
        for phase in [
            "list.requested",
            "list.completed",
            "stream.requested",
            "stream.available",
            "stream.opened",
            "stream.source-finished",
        ] {
            let matching: Vec<_> = events
                .iter()
                .filter(|e| {
                    e["message"]["payload"]["phase"] == phase
                        && e["message"]["payload"]["requester"]["address"] == "/client/reader"
                })
                .collect();
            assert_eq!(matching.len(), 2, "phase {phase}");
            for event in matching {
                assert_eq!(event["from"]["address"], "/source/filesystem");
                assert_eq!(event["causation"], event["message"]["payload"]["request"]);
                assert_ne!(event["from"]["id"], event["from"]["address"]);
                assert!(
                    event["correlation"]
                        .as_str()
                        .unwrap()
                        .starts_with("client-")
                );
            }
        }
        let descriptions = report["descriptions"].as_object().unwrap();
        assert_eq!(descriptions.len(), 7);
        for description in descriptions.values() {
            assert!(jsonschema::is_valid(
                &aos_core::schema::description_schema(),
                description
            ));
            for kind in [
                "get-state",
                "health",
                "_observe.state",
                "_observe.activity",
                "_observe.traces",
                "_observe.logs",
                "_observe.metrics",
                "_unobserve",
            ] {
                assert!(
                    description["messages"][kind]["directions"]
                        .as_array()
                        .unwrap()
                        .contains(&json!("incoming"))
                );
            }
            assert!(description["messages"].get("ping").is_none());
        }
    });
}

#[test]
fn producer_death_is_failure_after_an_observed_binary_chunk() {
    smol::block_on(async {
        let fixture = Fixture::new();
        fs::write(
            fixture.root.join("interrupt.bin"),
            vec![0x91; 3 * 32 * 1024],
        )
        .unwrap();
        let mut source = Participant::launch(
            &fixture,
            "source",
            &["source", "--root", fixture.root.to_str().unwrap()],
        );
        let ready = source.event("ready").await;
        let mut client = Participant::launch(
            &fixture,
            "client",
            &[
                "client",
                "--connect",
                ready["endpoint"].as_str().unwrap(),
                "--output",
                fixture.output.to_str().unwrap(),
                "--scenario",
                "interrupt",
            ],
        );
        client.event("observation-ready").await;
        let first = client.event("first-chunk").await;
        assert!(first["bytes"].as_u64().unwrap() > 0);
        assert_eq!(first["readerState"]["phase"], "reading");
        source.stop().await;
        let mut input = client.child.stdin.take().unwrap();
        input.write_all(b"continue\n").await.unwrap();
        input.flush().await.unwrap();
        drop(input);
        client.event("complete").await;
        client.success().await;
        let report = fixture.report();
        assert_eq!(report["reader"]["phase"], "failed");
        assert_eq!(report["reader"]["completed"], 0);
        assert_eq!(report["reader"]["bytes"], first["bytes"]);
        assert!(!fixture.output.join("interrupt.bin").exists());
        assert_eq!(report["error"]["code"], "read-failed");
        assert!(
            report["error"]["message"]
                .as_str()
                .unwrap()
                .contains("interrupted")
        );
    });
}

#[test]
fn generic_description_schema_rejects_ambiguous_directions() {
    let schema = aos_core::schema::description_schema();
    let mut description =
        aos_core::schema::description("example", "Example actor", Default::default());
    description["messages"]["state"]["directions"] = json!(["incoming", "outgoing"]);
    assert!(jsonschema::is_valid(&schema, &description));
    for invalid in [json!([]), json!(["incoming", "incoming"]), json!(["event"])] {
        description["messages"]["state"]["directions"] = invalid;
        assert!(!jsonschema::is_valid(&schema, &description));
    }
    description["messages"]["state"]["directions"] = json!(["outgoing"]);
    description.as_object_mut().unwrap().remove("actorType");
    assert!(!jsonschema::is_valid(&schema, &description));
}

#[test]
fn colliding_hosts_use_aliases_for_globs_registry_and_binary_streams() {
    smol::block_on(async {
        let fixture = Fixture::new();
        let mut source = Participant::launch(
            &fixture,
            "source",
            &[
                "source",
                "--root",
                fixture.root.to_str().unwrap(),
                "--host",
                "/shared",
                "--routing",
            ],
        );
        let ready = source.event("ready").await;
        let mut client = Participant::launch(
            &fixture,
            "client",
            &[
                "client",
                "--connect",
                ready["endpoint"].as_str().unwrap(),
                "--output",
                fixture.output.to_str().unwrap(),
                "--scenario",
                "routing",
                "--host",
                "/shared",
                "--peer-alias",
                "/worker",
            ],
        );
        assert_ne!(source.child.id(), client.child.id());
        client.event("observation-ready").await;
        client.event("complete").await;
        client.success().await;
        source.stop().await;
        assert_eq!(
            fs::read(fixture.output.join("binary.bin")).unwrap(),
            fixture.binary
        );
        assert!(
            fs::read(fixture.output.join("empty.bin"))
                .unwrap()
                .is_empty()
        );
        let report = fixture.report();
        let routing = &report["routing"];
        assert_eq!(routing["nativeHost"], "/shared");
        assert_eq!(routing["remoteNativeHost"], "/shared");
        assert_eq!(routing["alias"], "/worker");
        assert_eq!(routing["reverseAlias"], "/shared-2");
        for field in [
            "busyLookupCompleted",
            "opaquePayloadPreserved",
            "wildcardsVerified",
            "requiredDescriptionVerified",
        ] {
            assert_eq!(routing[field], true, "{field}");
        }
        let records = routing["remoteAfter"].as_array().unwrap();
        assert!(
            records
                .iter()
                .all(|r| r["address"].as_str().unwrap().starts_with("/worker/"))
        );
        assert!(records.iter().any(|r| r["address"] == "/worker/jobs/d"));
        assert!(!records.iter().any(|r| r["address"] == "/worker/jobs/b"));
        let activity = report["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["message"]["payload"]["phase"] == "stream.source-finished")
            .unwrap();
        assert_eq!(activity["from"]["address"], "/worker/filesystem");
        assert_eq!(
            activity["message"]["payload"]["requester"]["address"],
            "/shared/reader"
        );
        assert_eq!(report["cleanup"], true);
    });
}

async fn codex_fixture_scenario(failure: bool, file_tools: bool, lsp: bool) {
    let fixture = Fixture::new();
    fs::create_dir(fixture.root.join("nested")).unwrap();
    fs::write(
        fixture.root.join("nested/review.rs"),
        b"pub fn example() -> u8 { 7 }\n",
    )
    .unwrap();
    fs::write(
        fixture.root.join("nested/budget.txt"),
        format!("{}\n", "日本語".repeat(20)).repeat(12),
    )
    .unwrap();
    if lsp {
        fs::write(fixture.root.join("Cargo.toml"), "[package]\nname=\"lsp-review\"\nversion=\"0.1.0\"\nedition=\"2024\"\n[lib]\npath=\"nested/review.rs\"\n[workspace]\n").unwrap();
        fs::write(
            fixture.root.join("nested/review.rs"),
            format!(
                "pub fn example() -> u8 {{ 7 }}\npub fn caller() -> u8 {{ example() }}\n{}",
                "// padding for a real side-channel didOpen\n".repeat(1000)
            ),
        )
        .unwrap();
    }
    let server = if lsp {
        let output = std::process::Command::new("rustup")
            .args(["which", "rust-analyzer"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "pinned rust-analyzer component must be installed"
        );
        String::from_utf8(output.stdout).unwrap()
    } else {
        String::new()
    };
    let mut source_args = vec![
        if lsp { "lsp-source" } else { "source" },
        "--root",
        fixture.root.to_str().unwrap(),
    ];
    if lsp {
        source_args.extend(["--server", server.trim()]);
    }
    let mut source = Participant::launch(&fixture, "source", &source_args);
    let ready = source.event("ready").await;
    let harness = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../scripts/codex/server.mjs")
        .canonicalize()
        .unwrap();
    let mut args = vec![
        "codex-review",
        "--connect",
        ready["endpoint"].as_str().unwrap(),
        "--output",
        fixture.output.to_str().unwrap(),
        "--harness",
        harness.to_str().unwrap(),
        "--fixture",
    ];
    if failure {
        args.push("--failure");
    }
    if file_tools {
        args.push("--file-tools");
    }
    if lsp {
        args.push("--lsp-tools");
    }
    let mut client = Participant::launch(&fixture, "codex-client", &args);
    client.event("codex-complete").await;
    client.success().await;
    source.stop().await;
    let report: Value =
        serde_json::from_slice(&fs::read(fixture.output.join("codex-report.json")).unwrap())
            .unwrap();
    assert_eq!(report["fixture"], true);
    assert_eq!(report["lspTools"], lsp);
    if lsp {
        assert!(report["lspStats"]["requests"].as_u64().unwrap() >= 5);
        assert!(report["lspStats"]["uploads"].as_u64().unwrap() >= 1);
    }
    assert_eq!(report["deltasReconstructed"], true);
    assert_eq!(report["independentFeedsVerified"], true);
    assert_eq!(report["cleanup"], true);
    let events = report["events"].as_array().unwrap();
    assert!(events.iter().any(
        |e| e["from"]["address"] == "/review/codex" && e["message"]["type"] == "state-changed"
    ));
    assert!(
        events
            .iter()
            .all(|e| e["message"]["type"] != "state-changed"
                || (e["message"]["payload"].get("set").is_some()
                    && e["message"]["payload"].get("state").is_none()))
    );
    if !failure {
        for event in events
            .iter()
            .filter(|e| e["message"]["payload"]["phase"] == "stream.failed")
        {
            let request = &event["message"]["payload"]["request"];
            assert!(
                !events
                    .iter()
                    .any(|e| e["message"]["type"] == "state-changed" && &e["causation"] == request),
                "failed file operation emitted a state delta without a state change"
            );
        }
        assert!(
            events
                .iter()
                .any(|e| e["message"]["payload"]["phase"] == "codex.tool-result"
                    && e["message"]["payload"]["data"]["success"] == false)
        );
        assert_eq!(report["reviews"].as_array().unwrap().len(), 2);
        assert_eq!(
            report["final"]["/review/codex"]["state"]["turnsCompleted"],
            2
        );
        if !file_tools {
            assert_eq!(report["final"]["/review/codex"]["state"]["bytesRead"], 58);
        } else {
            assert!(
                report["final"]["/review/codex"]["state"]["fileToolDownloads"]
                    .as_u64()
                    .unwrap()
                    >= 6
            );
        }
        assert!(events.iter().any(|e| e["message"]["payload"]["phase"]
            == if file_tools {
                "read-lines.failed"
            } else {
                "stream.failed"
            }));
        assert!(
            events
                .iter()
                .any(|e| e["message"]["payload"]["phase"] == "codex.output")
        );
    } else {
        assert_eq!(report["final"]["/review/codex"]["state"]["phase"], "failed");
    }
}
#[test]
fn codex_adapter_discovers_reads_and_observes_real_actor_hosts() {
    smol::block_on(codex_fixture_scenario(false, false, false));
}
#[test]
fn codex_adapter_reports_provider_exit_without_success() {
    smol::block_on(codex_fixture_scenario(true, false, false));
}

#[test]
fn common_file_tools_drive_codex_without_model_discovery() {
    smol::block_on(codex_fixture_scenario(false, true, false));
}

#[test]
fn filesystem_mutations_and_upload_failures_cross_real_hosts() {
    smol::block_on(async {
        for readonly in [false, true] {
            let fixture = Fixture::new();
            let mut args = vec!["source", "--root", fixture.root.to_str().unwrap()];
            if !readonly {
                args.push("--writable");
            }
            let mut source = Participant::launch(&fixture, "source", &args);
            let ready = source.event("ready").await;
            let mut args = vec![
                "file-checks",
                "--connect",
                ready["endpoint"].as_str().unwrap(),
                "--output",
                fixture.output.to_str().unwrap(),
            ];
            if readonly {
                args.push("--readonly");
            }
            let mut client = Participant::launch(&fixture, "file-client", &args);
            client.event("file-complete").await;
            client.success().await;
            source.stop().await;
            if readonly {
                assert!(!fixture.root.join("denied.txt").exists());
                assert!(fixture.root.join("empty.bin").exists());
            } else {
                assert_eq!(
                    fs::read(fixture.root.join("moved.txt")).unwrap(),
                    b"alpha\r\ninsert\nbeta\r\n"
                );
                assert_eq!(
                    fs::read(fixture.root.join("binary-upload")).unwrap(),
                    b"raw"
                );
                assert!(!fixture.root.join("work").exists());
            }
            assert_eq!(
                fs::read(fixture.path().join("outside.txt")).unwrap(),
                b"outside content must not escape"
            );
        }
    });
}

#[test]
fn codex_semantic_tools_use_real_rust_analyzer_across_hosts() {
    smol::block_on(codex_fixture_scenario(false, true, true));
}
