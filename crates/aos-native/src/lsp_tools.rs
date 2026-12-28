//! Read-only semantic tools over the existing AOS LSP and filesystem actors.
use crate::{
    actors,
    file_tools::{FilesystemTools, trim_read},
    lsp_view::{View, line_range, relative_path},
    runtime::{Context, Host, Result, deadline},
    rust_lsp, transport,
};
use aos_core::{Envelope, schema};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::{Duration, Instant},
};

pub struct LspTools {
    context: Arc<Context>,
    inbox: crate::delivery::Inbox,
    pub child: String,
    root: url::Url,
    filesystem: String,
    streams: String,
    next: u64,
    opened: BTreeSet<String>,
    quiescent: bool,
    pub stats: Value,
    view: View,
}
impl LspTools {
    pub async fn connect(host: &Arc<Host>, filesystem: &str) -> Result<Self> {
        let started = Instant::now();
        let mut messages = BTreeMap::new();
        for (name, value) in rust_lsp::child_description()["messages"]
            .as_object()
            .unwrap()
        {
            let mut value = value.clone();
            value["directions"] = json!(["incoming", "outgoing"]);
            messages.insert(name.clone(), value);
        }
        let (context, inbox) = host.register(
            &host.address("_lsp-tools"),
            true,
            actors::with_client_protocol(schema::description(
                "lsp-tools",
                "Read-only semantic client for an AOS LSP child",
                messages,
            )),
            json!({}),
        )?;
        let remote = aos_core::Pattern::parse(filesystem)?.host;
        let opened = match context
            .call(
                &format!("{remote}/rust/lsp"),
                "lsp.open",
                json!({"project":".","name":"review"}),
                None,
            )
            .await
        {
            Ok(v) => v,
            Err(e) => {
                let _ = host.remove(&context.actor);
                return Err(e);
            }
        };
        let mut client = Self {
            context,
            inbox,
            child: opened.message.payload["address"]
                .as_str()
                .ok_or("missing LSP child")?
                .into(),
            root: url::Url::parse(
                opened.message.payload["rootUri"]
                    .as_str()
                    .ok_or("missing LSP root")?,
            )
            .map_err(|e| e.to_string())?,
            filesystem: filesystem.into(),
            streams: format!("{remote}/_streams"),
            next: 0,
            opened: BTreeSet::new(),
            quiescent: false,
            view: View::default(),
            stats: json!({"requests":0,"actorCalls":1,"bytesRead":0,"bytesWritten":0,"downloads":0,"uploads":0,"notifications":0}),
        };
        let cause = client.context.host.envelope(
            &client.context.actor,
            &client.child,
            "health",
            json!({}),
            None,
            false,
        );
        let initialized=client.rpc("initialize",json!({"processId":null,"rootUri":client.root.as_str(),"workspaceFolders":[{"uri":client.root.as_str(),"name":"review"}],"capabilities":{"experimental":{"serverStatusNotification":true},"workspace":{"configuration":true},"textDocument":{"documentSymbol":{"hierarchicalDocumentSymbolSupport":true},"hover":{"contentFormat":["plaintext"]}}},"initializationOptions":{"checkOnSave":false,"procMacro":{"enable":false},"cargo":{"buildScripts":{"enable":false}}}}),&cause).await;
        if let Err(error) = initialized {
            let _ = client.shutdown().await;
            return Err(error);
        }
        if let Err(error) = client
            .send(
                json!({"jsonrpc":"2.0","method":"initialized","params":{}}),
                &cause,
            )
            .await
        {
            let _ = client.shutdown().await;
            return Err(error);
        }
        client.stats["setupMs"] = json!(started.elapsed().as_secs_f64() * 1000.0);
        Ok(client)
    }
    fn count(&mut self, key: &str, n: u64) {
        self.stats[key] = json!(self.stats[key].as_u64().unwrap_or(0) + n);
    }
    async fn call(
        &mut self,
        to: &str,
        kind: &str,
        payload: Value,
        cause: &Envelope,
    ) -> Result<Value> {
        self.count("actorCalls", 1);
        Ok(self
            .context
            .call(to, kind, payload, Some(cause))
            .await?
            .message
            .payload)
    }
    async fn read_stream(&mut self, name: &str, cause: &Envelope) -> Result<Vec<u8>> {
        let service = self.streams.clone();
        let resolved = self
            .call(&service, "resolve", json!({"name":name}), cause)
            .await?;
        let bytes = transport::read_stream(
            resolved["endpoint"]
                .as_str()
                .ok_or("missing stream endpoint")?,
            &self.context.host.native_resource_name(name)?,
            Default::default(),
            |_| {},
        )
        .await?;
        self.count("bytesRead", bytes.len() as u64);
        self.count("downloads", 1);
        Ok(bytes)
    }
    async fn send(&mut self, value: Value, cause: &Envelope) -> Result<()> {
        let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        let payload = if bytes.len() > 24 * 1024 {
            let service = self.streams.clone();
            let upload = self
                .call(
                    &service,
                    "create-upload",
                    json!({"size":bytes.len()}),
                    cause,
                )
                .await?;
            let name = upload["name"].as_str().ok_or("missing upload")?;
            let resolved = self
                .call(&service, "resolve", json!({"name":name}), cause)
                .await?;
            transport::upload_stream(
                resolved["endpoint"].as_str().ok_or("missing endpoint")?,
                &self.context.host.native_resource_name(name)?,
                &bytes,
            )
            .await?;
            self.count("uploads", 1);
            self.count("bytesWritten", bytes.len() as u64);
            json!({"stream":upload})
        } else {
            json!({"message":value})
        };
        self.call(&self.child.clone(), "lsp.send", payload, cause)
            .await?;
        Ok(())
    }
    async fn rpc(&mut self, method: &str, params: Value, cause: &Envelope) -> Result<Value> {
        self.next += 1;
        let id = self.next;
        // References depend on the workspace index. While waiting, keep
        // servicing server requests, including workspace/configuration.
        let mut pending = Some(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}));
        let references = method == "textDocument/references";
        deadline(Duration::from_secs(60), async {
            loop {
                if (!references || self.quiescent)
                    && let Some(request) = pending.take()
                {
                    self.count("requests", 1);
                    self.send(request, cause).await?;
                }
                let message = self.inbox.recv().await.map_err(|e| e.to_string())?;
                if self.context.common(&message)? {
                    continue;
                }
                if message.message.kind == "lsp.terminated" {
                    return Err("language server terminated".into());
                }
                if message.message.kind != "lsp.message" {
                    continue;
                }
                let payload = message.message.payload.clone();
                let value = if let Some(v) = payload.get("message") {
                    v.clone()
                } else {
                    let bytes = self
                        .read_stream(
                            payload["stream"]["name"]
                                .as_str()
                                .ok_or("missing LSP stream")?,
                            cause,
                        )
                        .await?;
                    serde_json::from_slice(&bytes).map_err(|e| e.to_string())?
                };
                if value["id"] == id && value.get("method").is_none() {
                    if let Some(error) = value.get("error") {
                        return Err(format!("LSP {method}: {error}"));
                    }
                    if references && !self.quiescent {
                        return Err("rust-analyzer is still indexing, references incomplete".into());
                    }
                    return Ok(value["result"].clone());
                }
                if let Some(method) = value["method"].as_str() {
                    self.count("notifications", 1);
                    if method == "experimental/serverStatus" {
                        self.quiescent = value["params"]["quiescent"] == true;
                    }
                    if value.get("id").is_some() {
                        let result = match method {
                            "workspace/configuration" => Value::Array(
                                value["params"]["items"]
                                    .as_array()
                                    .map(|items| vec![Value::Null; items.len()])
                                    .unwrap_or_default(),
                            ),
                            "workspace/applyEdit" => {
                                json!({"applied":false,"failureReason":"read-only review"})
                            }
                            _ => Value::Null,
                        };
                        self.send(
                            json!({"jsonrpc":"2.0","id":value["id"],"result":result}),
                            cause,
                        )
                        .await?;
                    }
                }
            }
        })
        .await
    }
    pub async fn query(&mut self, args: &Value, cause: &Envelope) -> Result<Value> {
        let method = args["method"].as_str().ok_or("missing method")?;
        let limit = args
            .get("limit")
            .map_or(Some(30), Value::as_u64)
            .filter(|n| *n > 0 && *n <= 100)
            .ok_or("limit must be 1..100")? as usize;
        if let Some(cursor) = args["cursor"].as_str() {
            let mut result = self.view.page(method, cursor, limit)?;
            self.sources(&mut result, args, cause).await?;
            return Ok(result);
        }
        let location = args["symbol_ref"]
            .as_str()
            .map(|name| self.view.location(name))
            .transpose()?;
        if method == "read_symbol" {
            let loc = location.ok_or("read_symbol requires symbol_ref")?;
            let mut result = json!({"method":method,"items":[{"ref":args["symbol_ref"],"file":relative_path(&self.root,&loc.uri).unwrap_or(loc.uri),"lines":line_range(&loc.range)}],"next_cursor":null,"truncated":false});
            self.sources(&mut result, args, cause).await?;
            return Ok(result);
        }
        let mut document_uri = String::new();
        let mut params = if method == "workspace/symbol" {
            json!({"query":args["query"].as_str().ok_or("missing query")?})
        } else {
            if ![
                "textDocument/documentSymbol",
                "textDocument/hover",
                "textDocument/definition",
                "textDocument/references",
                "textDocument/implementation",
                "textDocument/typeDefinition",
            ]
            .contains(&method)
            {
                return Err("unsupported read-only LSP method".into());
            }
            let referenced_path = location
                .as_ref()
                .map(|loc| {
                    relative_path(&self.root, &loc.uri)
                        .ok_or("symbol is outside the configured source root")
                })
                .transpose()?;
            let path = referenced_path
                .as_deref()
                .or(args["file_path"].as_str())
                .ok_or("missing file_path or symbol_ref")?;
            if path.len() > 1024
                || path.split('/').any(|part| {
                    part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':'])
                })
            {
                return Err("file_path must be root-relative".into());
            }
            let mut uri = self.root.clone();
            uri.path_segments_mut()
                .map_err(|_| "invalid root URI")?
                .pop_if_empty()
                .extend(path.split('/'));
            document_uri = uri.to_string();
            if !self.opened.contains(path) {
                let opened = self
                    .call(
                        &self.filesystem.clone(),
                        "open",
                        json!({"entry":path}),
                        cause,
                    )
                    .await?;
                let bytes = self
                    .read_stream(opened["name"].as_str().ok_or("missing file stream")?, cause)
                    .await?;
                let text = String::from_utf8(bytes).map_err(|_| "source file is not UTF-8")?;
                if text.contains('\r') {
                    return Err(format!("{path}: source requires LF line endings"));
                }
                self.send(json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri.as_str(),"languageId":"rust","version":1,"text":text}}}),cause).await?;
                self.opened.insert(path.to_owned());
            }
            let mut params = json!({"textDocument":{"uri":uri.as_str()}});
            if let Some(loc) = &location {
                params["position"] = loc.position.clone();
            } else if method != "textDocument/documentSymbol" {
                let line = args["line"]
                    .as_u64()
                    .filter(|n| *n > 0)
                    .ok_or("line must be one-based")?;
                let column = args["column"]
                    .as_u64()
                    .filter(|n| *n > 0)
                    .ok_or("column must be one-based UTF-16")?;
                params["position"] = json!({"line":line-1,"character":column-1});
            }
            params
        };
        if method == "textDocument/references" {
            params["context"] = json!({"includeDeclaration":true});
        }
        // rust-analyzer can invalidate a request while its initial workspace
        // index changes. Retry this read-only query with a fresh RPC ID.
        let mut attempts = 0;
        let result = loop {
            match self.rpc(method, params.clone(), cause).await {
                Err(error) if error.contains("\"code\":-32801") && attempts < 3 => {
                    attempts += 1;
                    self.count("indexingRetries", 1);
                    smol::Timer::after(Duration::from_millis(200)).await;
                }
                result => break result?,
            }
        };
        let cursor = self.view.store(method, result, &document_uri, &self.root)?;
        let mut result = self.view.page(method, &cursor, limit)?;
        self.sources(&mut result, args, cause).await?;
        Ok(result)
    }
    async fn sources(&mut self, result: &mut Value, args: &Value, cause: &Envelope) -> Result<()> {
        if args["include_source"] != true && args["method"] != "read_symbol" {
            return Ok(());
        }
        let context = args
            .get("context_lines")
            .map_or(Some(2), Value::as_u64)
            .filter(|n| *n <= 10)
            .ok_or("context_lines must be 0..10")?;
        let max = args
            .get("max_lines")
            .map_or(Some(80), Value::as_u64)
            .filter(|n| *n > 0 && *n <= 200)
            .ok_or("max_lines must be 1..200")?;
        let mut remaining = 6 * 1024;
        let mut pending = Vec::new();
        for item in result["items"].as_array_mut().ok_or("missing items")? {
            let Some(name) = item["ref"].as_str() else {
                continue;
            };
            if remaining == 0 {
                pending.push(name.to_owned());
                continue;
            }
            let loc = self.view.location(name)?;
            let Some(path) = relative_path(&self.root, &loc.uri) else {
                item["sourceUnavailable"] = json!("outside source root");
                continue;
            };
            let [start, end] = line_range(&loc.range);
            let offset = start.saturating_sub(context).max(1);
            let requested = end + context - offset + 1;
            let read = FilesystemTools::new(&self.context, &self.filesystem, cause)
                .call(
                    "read_file",
                    &json!({"file_path":path,"offset":offset,"limit":requested.min(max)}),
                )
                .await;
            match read {
                Ok(mut read) => {
                    self.count("actorCalls", read.stats.actor_calls);
                    self.count("downloads", read.stats.downloads);
                    self.count("bytesRead", read.stats.bytes_read);
                    trim_read(&mut read.value, remaining);
                    remaining -= read.value["text"].as_str().unwrap_or("").len();
                    if requested > max && read.value["hasMoreAfter"] == true {
                        read.value["rangeComplete"] = json!(false);
                        read.value["truncated"] = json!(true);
                        read.value["nextOffset"] =
                            json!(offset + read.value["lines"].as_u64().unwrap_or(0));
                    }
                    item["source"] = read.value;
                }
                Err(error) => item["sourceUnavailable"] = json!(error),
            }
        }
        result["sourcePending"] = json!(pending);
        Ok(())
    }
    pub async fn shutdown(&mut self) -> Result<()> {
        let closed = self
            .context
            .call(&self.child, "lsp.close", json!({}), None)
            .await;
        let removed = self.context.host.remove(&self.context.actor);
        closed.and(removed)?;
        Ok(())
    }
}
