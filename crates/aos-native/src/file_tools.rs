//! Provider-independent agent helpers: a configured actor binding, never local I/O.
use crate::{
    runtime::{Context, Result},
    transport,
};
use aos_core::Envelope;
use serde_json::{Value, json};

pub const NAMES: &[&str] = &[
    "read_file",
    "glob_file_search",
    "grep_files",
    "write_file",
    "edit_file",
    "delete_file",
    "move_file",
    "copy_file",
    "make_directory",
    "file_info",
];
#[derive(Default)]
pub struct Stats {
    pub actor_calls: u64,
    pub downloads: u64,
    pub uploads: u64,
    pub bytes_read: u64,
    pub bytes_written: u64,
}
pub struct ToolResult {
    pub value: Value,
    pub stats: Stats,
}
pub struct FilesystemTools<'a> {
    pub actor: &'a Context,
    pub filesystem: &'a str,
    pub cause: &'a Envelope,
    stats: Stats,
}
impl<'a> FilesystemTools<'a> {
    pub fn new(actor: &'a Context, filesystem: &'a str, cause: &'a Envelope) -> Self {
        Self {
            actor,
            filesystem,
            cause,
            stats: Stats::default(),
        }
    }
    async fn request(&mut self, to: &str, kind: &str, payload: Value) -> Result<Value> {
        self.stats.actor_calls += 1;
        Ok(self
            .actor
            .call(to, kind, payload, Some(self.cause))
            .await?
            .message
            .payload)
    }
    async fn resolve(&mut self, name: &str) -> Result<String> {
        let host = aos_core::Pattern::parse(name)?.host;
        let r = self
            .request(&format!("{host}/_streams"), "resolve", json!({"name":name}))
            .await?;
        r["endpoint"]
            .as_str()
            .map(str::to_owned)
            .ok_or("missing stream endpoint".into())
    }
    pub async fn call(mut self, name: &str, args: &Value) -> Result<ToolResult> {
        if !NAMES.contains(&name) {
            return Err("unknown common file tool".into());
        }
        let string = |key: &str| args[key].as_str().ok_or_else(|| format!("missing {key}"));
        let path = || string("file_path");
        let (operation, mut payload) = match name {
            "read_file" => (
                "read-lines",
                json!({"entry":path()?,"offset":args.get("offset").cloned().unwrap_or(json!(1)),"limit":args.get("limit").cloned().unwrap_or(json!(200))}),
            ),
            "glob_file_search" => (
                "glob",
                json!({"pattern":string("pattern")?,"directory":args.get("path").cloned().unwrap_or(json!("")),"limit":args.get("limit").cloned().unwrap_or(json!(200))}),
            ),
            "grep_files" => (
                "grep",
                json!({"pattern":string("pattern")?,"directory":args.get("path").cloned().unwrap_or(json!("")),"include":args.get("include").cloned().unwrap_or(json!("**/*")),"limit":args.get("limit").cloned().unwrap_or(json!(200)),"caseSensitive":args.get("case_sensitive").cloned().unwrap_or(json!(true))}),
            ),
            "write_file" => (
                "write",
                json!({"entry":path()?,"overwrite":args.get("overwrite").cloned().unwrap_or(json!(false))}),
            ),
            "edit_file" => (
                "edit-lines",
                json!({"entry":path()?,"startLine":args["start_line"],"deleteCount":args["delete_count"],"expectedSha256":string("expected_sha256")?}),
            ),
            "delete_file" => (
                "delete",
                json!({"entry":path()?,"recursive":args.get("recursive").cloned().unwrap_or(json!(false))}),
            ),
            "make_directory" => (
                "mkdir",
                json!({"entry":path()?,"parents":args.get("parents").cloned().unwrap_or(json!(false))}),
            ),
            "move_file" | "copy_file" => (
                if name == "move_file" { "move" } else { "copy" },
                json!({"entry":path()?,"destination":string("destination")?,"overwrite":args.get("overwrite").cloned().unwrap_or(json!(false))}),
            ),
            "file_info" => ("stat", json!({"entry":path()?})),
            _ => return Err("unknown common file tool".into()),
        };
        if matches!(name, "write_file" | "edit_file") {
            let bytes = string("content")?.as_bytes();
            if bytes.len() > 48 * 1024 {
                return Err("tool text limit is 48 KiB".into());
            }
            let host = aos_core::Pattern::parse(self.filesystem)?.host;
            let reference = self
                .request(
                    &format!("{host}/_streams"),
                    "create-upload",
                    json!({"size":bytes.len()}),
                )
                .await?;
            let stream = reference["name"].as_str().ok_or("missing upload name")?;
            let endpoint = self.resolve(stream).await?;
            transport::upload_stream(
                &endpoint,
                &self.actor.host.native_resource_name(stream)?,
                bytes,
            )
            .await?;
            self.stats.uploads += 1;
            self.stats.bytes_written += bytes.len() as u64;
            payload["stream"] = reference;
            if let Some(hash) = args.get("expected_sha256") {
                payload["expectedSha256"] = json!(hash);
            }
        }
        let mut value = self.request(self.filesystem, operation, payload).await?;
        if let Some(stream) = value["stream"]["name"].as_str().map(str::to_owned) {
            let endpoint = self.resolve(&stream).await?;
            let bytes = transport::read_stream(
                &endpoint,
                &self.actor.host.native_resource_name(&stream)?,
                Default::default(),
                |_| {},
            )
            .await?;
            if bytes.len() > 48 * 1024 {
                return Err("file tool text exceeds 48 KiB".into());
            }
            self.stats.downloads += 1;
            self.stats.bytes_read += bytes.len() as u64;
            let source = String::from_utf8(bytes).map_err(|_| "file tool stream was not UTF-8")?;
            let text = if name == "read_file" {
                let offset = value["offset"].as_u64().unwrap_or(1);
                source
                    .lines()
                    .enumerate()
                    .map(|(i, line)| format!("{}: {line}", offset + i as u64))
                    .collect::<Vec<_>>()
                    .join("\n")
            } else {
                source
            };
            value.as_object_mut().unwrap().remove("stream");
            value["text"] = json!(text);
        }
        Ok(ToolResult {
            value,
            stats: self.stats,
        })
    }
}
