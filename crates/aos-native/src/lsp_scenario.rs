//! Real peer transport and rust-analyzer scenario; fixture supplements server requests.
use crate::{
    actors, registry,
    runtime::{Context, Host, Result, deadline},
    rust_lsp, transport,
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use smol::channel::Receiver;
use std::{
    collections::{BTreeMap, VecDeque},
    path::Path,
    time::Duration,
};

struct Client {
    context: std::sync::Arc<Context>,
    inbox: Receiver<Envelope>,
    deferred: VecDeque<Value>,
    child: String,
}
impl Client {
    async fn send(&self, value: Value) -> Result<()> {
        let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        let payload = if bytes.len() > 24 * 1024 {
            let upload = self
                .context
                .call(
                    "/remote/_streams",
                    "create-upload",
                    json!({"size":bytes.len()}),
                    None,
                )
                .await?;
            let name = upload.message.payload["name"]
                .as_str()
                .ok_or("missing upload name")?;
            let resolved = self
                .context
                .call("/remote/_streams", "resolve", json!({"name":name}), None)
                .await?;
            transport::upload_stream(
                resolved.message.payload["endpoint"]
                    .as_str()
                    .ok_or("missing endpoint")?,
                &self.context.host.native_resource_name(name)?,
                &bytes,
            )
            .await?;
            json!({"stream":{"name":name}})
        } else {
            json!({"message":value})
        };
        self.context
            .call(&self.child, "lsp.send", payload, None)
            .await?;
        Ok(())
    }
    async fn terminal(&mut self) -> Result<Envelope> {
        deadline(Duration::from_secs(3), async {
            loop {
                let message = self.inbox.recv().await.map_err(|e| e.to_string())?;
                if message.message.kind == "lsp.terminated" {
                    return Ok(message);
                }
                if message.message.kind != "lsp.message" {
                    return Err(format!(
                        "unexpected terminal-wait message: {}",
                        message.message.kind
                    ));
                }
            }
        })
        .await
    }
    async fn receive(&mut self) -> Result<Value> {
        let envelope = deadline(Duration::from_secs(60), async {
            self.inbox.recv().await.map_err(|e| e.to_string())
        })
        .await?;
        if envelope.message.kind != "lsp.message" {
            return Err(format!(
                "unexpected session envelope: {}",
                envelope.message.kind
            ));
        }
        if let Some(value) = envelope.message.payload.get("message") {
            return Ok(value.clone());
        }
        let name = envelope.message.payload["stream"]["name"]
            .as_str()
            .ok_or("missing stream name")?;
        let resolved = self
            .context
            .call("/remote/_streams", "resolve", json!({"name":name}), None)
            .await?;
        let bytes = transport::read_stream(
            resolved.message.payload["endpoint"]
                .as_str()
                .ok_or("missing endpoint")?,
            &self.context.host.native_resource_name(name)?,
            Default::default(),
            |_| {},
        )
        .await?;
        serde_json::from_slice(&bytes).map_err(|e| e.to_string())
    }
    async fn wait(&mut self, predicate: impl Fn(&Value) -> bool) -> Result<Value> {
        if let Some(position) = self.deferred.iter().position(&predicate) {
            return Ok(self.deferred.remove(position).unwrap());
        }
        deadline(Duration::from_secs(60),async {
            loop {
                let message=self.receive().await?;
                if predicate(&message) {return Ok(message);}
                if message.get("method").is_some() && message.get("id").is_some() {
                    let result=match message["method"].as_str().unwrap() {
                        "workspace/configuration"=>json!([null]),
                        "workspace/applyEdit"=>json!({"applied":false,"failureReason":"scenario does not apply server edits"}),
                        _=>Value::Null,
                    };
                    self.send(json!({"jsonrpc":"2.0","id":message["id"],"result":result})).await?;
                }
                if self.deferred.len()>=512 {return Err("scenario notification buffer full".into());}
                self.deferred.push_back(message);
            }
        }).await
    }
}
pub async fn run(endpoint: &str, output: &Path, fixture: bool) -> Result<()> {
    // Share the server's native namespace to exercise requester alias translation.
    let host = Host::new("/lsp");
    registry::start(&host)?;
    let mut extra = BTreeMap::new();
    for (name, entry) in rust_lsp::child_description()["messages"]
        .as_object()
        .unwrap()
    {
        let mut entry = entry.clone();
        entry["directions"] = json!(["incoming", "outgoing"]);
        extra.insert(name.clone(), entry);
    }
    let (context, inbox) = host.register(
        &host.address("driver"),
        false,
        actors::with_client_protocol(schema::description(
            "lsp-client",
            "Exercises full LSP transport",
            extra,
        )),
        json!({}),
    )?;
    let (_observer, timeline) = actors::start_observer(&host)?;
    let connection = transport::connect(host.clone(), endpoint, "/remote").await?;
    let mut client = Client {
        context,
        inbox,
        deferred: VecDeque::new(),
        child: String::new(),
    };
    let result = exercise(&mut client, output, fixture, &timeline).await;
    // Cleanup still happens if a protocol assertion fails.
    if !client.child.is_empty() {
        let _ = client
            .context
            .call(&client.child, "lsp.close", json!({}), None)
            .await;
    }
    let cleanup = transport::shutdown(&host, connection).await;
    result.and(cleanup)?;
    println!("{}", json!({"event":"lsp-complete"}));
    Ok(())
}
async fn exercise(
    client: &mut Client,
    output: &Path,
    fixture: bool,
    timeline: &actors::Timeline,
) -> Result<()> {
    for project in ["../escape", "/absolute"] {
        if client
            .context
            .call(
                "/remote/rust/lsp",
                "lsp.open",
                json!({"project":project,"name":"invalid"}),
                None,
            )
            .await
            .is_ok()
        {
            return Err("invalid project root was accepted".into());
        }
    }
    let opened = client
        .context
        .call(
            "/remote/rust/lsp",
            "lsp.open",
            json!({"project":"project","name":"demo"}),
            None,
        )
        .await?;
    client.child = opened.message.payload["address"]
        .as_str()
        .ok_or("missing child")?
        .to_owned();
    if client.child != "/remote/rust/lsp/demo" {
        return Err("child address did not translate across host aliases".into());
    }
    if client
        .context
        .call(
            "/remote/rust/lsp",
            "lsp.open",
            json!({"project":"project","name":"demo"}),
            None,
        )
        .await
        .is_ok()
    {
        return Err("duplicate child name was accepted".into());
    }
    let (other, _) = client.context.host.register(
        &client.context.host.address("other"),
        false,
        schema::description("other", "Nonowner inspection participant", BTreeMap::new()),
        json!({}),
    )?;
    other.call(&client.child, "health", json!({}), None).await?;
    if other
        .call(
            &client.child,
            "lsp.send",
            json!({"message":{"jsonrpc":"2.0","method":"exit"}}),
            None,
        )
        .await
        .is_ok()
    {
        return Err("another actor changed the conversation".into());
    }
    client.context.host.remove(&other.actor)?;
    let description = registry::lookup(&client.context, &client.child).await?;
    let root = opened.message.payload["rootUri"]
        .as_str()
        .ok_or("missing rootUri")?
        .to_owned();
    let uri = format!("{root}src/lib.rs");
    client
        .context
        .call(
            &client.context.host.address("observer"),
            "watch",
            json!({"source":client.child}),
            None,
        )
        .await?;
    let initialize = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":root,"capabilities":{"workspace":{"configuration":true,"workspaceFolders":true},"textDocument":{"publishDiagnostics":{"versionSupport":true},"hover":{"contentFormat":["plaintext"]}}},"initializationOptions":{"checkOnSave":false,"procMacro":{"enable":false},"cargo":{"buildScripts":{"enable":false}}},"workspaceFolders":[{"uri":root,"name":"project"}]}});
    client.send(initialize).await?;
    let initialized = client
        .wait(|v| v["id"] == 1 && v.get("method").is_none())
        .await?;
    if initialized["result"]["capabilities"].is_null() {
        return Err(format!("missing LSP capabilities: {initialized}"));
    }
    client
        .send(json!({"jsonrpc":"2.0","method":"initialized","params":{}}))
        .await?;
    let report = if fixture {
        fixture_checks(client).await?
    } else {
        let text = "pub fn answer() -> u32 { 42 }\npub fn example() -> u32 { answer() }\n";
        client.send(json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"rust","version":1,"text":text}}})).await?;
        // rust-analyzer loading is asynchronous; retry an empty hover until the
        // workspace is ready, preserving actual server replies as evidence.
        let hover=deadline(Duration::from_secs(60),async {
            let mut id=10;
            loop {
                client.send(json!({"jsonrpc":"2.0","id":id,"method":"textDocument/hover","params":{"textDocument":{"uri":uri},"position":{"line":1,"character":30}}})).await?;
                let response=client.wait(|v|v["id"]==id && v.get("method").is_none()).await?;
                if !response["result"].is_null() {break Ok(response);}
                if !response["error"].is_null() && response["error"]["code"]!=-32801 {return Err(format!("hover failed: {response}"));}
                id+=1;smol::Timer::after(Duration::from_millis(200)).await;
            }
        }).await?;
        client.send(json!({"jsonrpc":"2.0","id":"unknown-extension","method":"aos/notARealMethod","params":{"anything":[true,3]}})).await?;
        let unknown = client.wait(|v| v["id"] == "unknown-extension").await?;
        if unknown["error"]["code"] != -32601 {
            return Err(format!("unknown method not forwarded: {unknown}"));
        }
        client.send(json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"pub fn broken( {\n"}]}})).await?;
        let diagnostics = client
            .wait(|v| {
                v["method"] == "textDocument/publishDiagnostics"
                    && v["params"]["version"] == 2
                    && v["params"]["diagnostics"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty())
            })
            .await?;
        client.send(json!({"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}})).await?;
        json!({"hover":hover,"diagnostics":diagnostics,"unknownExtension":unknown})
    };
    let state = client
        .context
        .call(&client.child, "get-state", json!({}), None)
        .await?
        .message
        .payload;
    client
        .context
        .call(
            &client.context.host.address("observer"),
            "await-activity",
            json!({"phase":"lsp.sent","count":1}),
            None,
        )
        .await?;
    let closed = client
        .context
        .call(&client.child, "lsp.close", json!({}), None)
        .await?
        .message
        .payload;
    if closed["forced"] != false || closed["success"] != true {
        return Err(format!("LSP did not shut down cleanly: {closed}"));
    }
    if registry::lookup(&client.context, &client.child)
        .await
        .is_ok()
    {
        return Err("closed child remains in registry".into());
    }
    for suffix in ["_events", "_state-changes"] {
        if registry::lookup(&client.context, &format!("{}/{suffix}", client.child))
            .await
            .is_ok()
        {
            return Err("closed outbox remains in registry".into());
        }
    }
    let terminal = client.terminal().await?;
    if terminal.message.kind != "lsp.terminated" || terminal.message.payload["success"] != true {
        return Err("missing successful terminal session event".into());
    }
    let crashed = if fixture {
        let crash = crash_checks(client).await?;
        let forced = forced_close_checks(client).await?;
        Some(json!({"failure":crash,"forced":forced}))
    } else {
        None
    };
    let events = timeline.lock().unwrap().clone();
    if !events.iter().any(|e| e.message.kind == "state-changed")
        || !events.iter().any(|e| e.message.kind == "activity")
    {
        return Err("missing separate inspection/activity feeds".into());
    }
    if events
        .iter()
        .any(|e| e.message.kind == "activity" && e.message.payload.to_string().contains("pub fn"))
    {
        return Err("activity copied document content".into());
    }
    if events
        .iter()
        .filter(|e| e.message.kind == "activity")
        .any(|e| {
            e.message.payload["requester"]["address"]
                .as_str()
                .is_none_or(|address| {
                    !address.starts_with("/lsp/") && !address.starts_with("/remote/")
                })
        })
    {
        return Err("activity requester did not translate across colliding host aliases".into());
    }
    std::fs::create_dir_all(output).map_err(|e| e.to_string())?;
    std::fs::write(output.join("lsp-report.json"),serde_json::to_vec_pretty(&json!({"fixture":fixture,"description":description,"initialize":initialized,"checks":report,"crash":crashed,"pid":opened.message.payload["pid"],"state":state,"events":events,"closed":closed,"cleanup":true})).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
    client.child.clear();
    Ok(())
}
async fn fixture_checks(client: &mut Client) -> Result<Value> {
    let server_request = client
        .wait(|v| v["method"] == "workspace/applyEdit")
        .await?;
    client
        .send(json!({"jsonrpc":"2.0","id":server_request["id"],"result":{"applied":true}}))
        .await?;
    client
        .wait(|v| v["method"] == "fixture/replyReceived")
        .await?;
    client
        .send(json!({"jsonrpc":"2.0","method":"fixture/nullError"}))
        .await?;
    let null_error = client
        .wait(|v| v["id"].is_null() && v["error"]["code"] == -32700)
        .await?;
    let large = "abc🚀".repeat(15000);
    client.send(json!({"jsonrpc":"2.0","id":"large","method":"fixture/echo","params":{"content":large}})).await?;
    let echoed = client.wait(|v| v["id"] == "large").await?;
    if echoed["result"]["content"] != large {
        return Err("large bidirectional JSON stream changed bytes".into());
    }
    client
        .send(json!({"jsonrpc":"2.0","id":"cancel-me","method":"fixture/wait"}))
        .await?;
    if client
        .send(json!({"jsonrpc":"2.0","id":"cancel-me","method":"fixture/wait"}))
        .await
        .is_ok()
    {
        return Err("duplicate request id was accepted".into());
    }
    let health = client
        .context
        .call(&client.child, "health", json!({}), None)
        .await?;
    client
        .send(json!({"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":"cancel-me"}}))
        .await?;
    let cancelled = client.wait(|v| v["id"] == "cancel-me").await?;
    if cancelled["error"]["code"] != -32800 {
        return Err("cancellation response not forwarded".into());
    }
    Ok(
        json!({"serverRequest":server_request,"nullError":null_error,"largeBytes":large.len(),"cancelled":cancelled,"responsiveHealth":health.message.payload}),
    )
}

async fn crash_checks(client: &mut Client) -> Result<Value> {
    let opened = client
        .context
        .call(
            "/remote/rust/lsp",
            "lsp.open",
            json!({"project":"project","name":"crash"}),
            None,
        )
        .await?;
    client.child = opened.message.payload["address"].as_str().unwrap().into();
    client
        .send(json!({"jsonrpc":"2.0","id":"pending-crash","method":"fixture/wait"}))
        .await?;
    client
        .send(json!({"jsonrpc":"2.0","method":"fixture/crash"}))
        .await?;
    let failure = client.wait(|v| v["id"] == "pending-crash").await?;
    if failure["error"]["code"] != -32097 {
        return Err("process loss did not fail pending request".into());
    }
    let terminal = client.terminal().await?;
    if terminal.message.kind != "lsp.terminated" || terminal.message.payload["success"] != false {
        return Err("missing failed terminal event".into());
    }
    if registry::lookup(&client.context, &client.child)
        .await
        .is_ok()
    {
        return Err("crashed child remains registered".into());
    }
    Ok(
        json!({"failure":failure,"terminal":terminal.message.payload,"pid":opened.message.payload["pid"]}),
    )
}

async fn forced_close_checks(client: &mut Client) -> Result<Value> {
    let opened = client
        .context
        .call(
            "/remote/rust/lsp",
            "lsp.open",
            json!({"project":"project","name":"forced"}),
            None,
        )
        .await?;
    client.child = opened.message.payload["address"].as_str().unwrap().into();
    client
        .send(json!({"jsonrpc":"2.0","method":"fixture/ignoreShutdown"}))
        .await?;
    let closed = client
        .context
        .call(&client.child, "lsp.close", json!({}), None)
        .await?;
    if closed.message.payload["forced"] != true || closed.message.payload["success"] != false {
        return Err("unresponsive server was not reported as forced termination".into());
    }
    let terminal = client.terminal().await?;
    if terminal.message.payload["forced"] != true
        || registry::lookup(&client.context, &client.child)
            .await
            .is_ok()
    {
        return Err("forced close did not remove child".into());
    }
    Ok(json!({"closed":closed.message.payload,"pid":opened.message.payload["pid"]}))
}
