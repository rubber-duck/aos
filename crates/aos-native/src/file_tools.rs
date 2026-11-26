//! Provider-independent agent helpers: a configured actor binding, never local I/O.
use crate::{
    runtime::{Context, Result},
    transport,
};
use aos_core::Envelope;
use serde_json::{Value, json};

pub const NAMES: &[&str] = &[
    "read_file",
    "read_files",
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
    pub async fn call(self, name: &str, args: &Value) -> Result<ToolResult> {
        if name == "read_files" {
            return self.batch(args).await;
        }
        self.single(name, args).await
    }
    async fn single(mut self, name: &str, args: &Value) -> Result<ToolResult> {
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
                json!({"pattern":string("pattern")?,"directory":args.get("path").cloned().unwrap_or(json!("")),"include":args.get("include").cloned().unwrap_or(json!("**/*")),"limit":args.get("limit").cloned().unwrap_or(json!(200)),"caseSensitive":args.get("case_sensitive").cloned().unwrap_or(json!(true)),"contextLines":args.get("context_lines").cloned().unwrap_or(json!(0)),"output":args.get("output").cloned().unwrap_or(json!("content"))}),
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
    async fn batch(mut self, args: &Value) -> Result<ToolResult> {
        let ranges = merged_ranges(args)?;
        let budget = args
            .get("max_bytes")
            .map_or(Some(12 * 1024), Value::as_u64)
            .ok_or("max_bytes must be an integer")? as usize;
        if !(256..=24 * 1024).contains(&budget) {
            return Err("max_bytes must be 256..24576".into());
        }
        let mut used = 0;
        let mut remaining = budget;
        let mut results = Vec::new();
        let mut pending = Vec::new();
        for (path, offset, limit) in ranges {
            let request = json!({"file_path":path,"offset":offset,"limit":limit});
            if remaining == 0 {
                pending.push(request);
                continue;
            }
            match FilesystemTools::new(self.actor, self.filesystem, self.cause)
                .single("read_file", &request)
                .await
            {
                Ok(mut r) => {
                    self.stats.actor_calls += r.stats.actor_calls;
                    self.stats.downloads += r.stats.downloads;
                    self.stats.bytes_read += r.stats.bytes_read;
                    trim_read(&mut r.value, remaining);
                    let bytes = r.value["text"].as_str().unwrap_or("").len();
                    used += bytes;
                    remaining = remaining.saturating_sub(bytes);
                    if r.value["rangeComplete"] == false {
                        pending.push(json!({"file_path":path,"offset":r.value["nextOffset"],"limit":limit-r.value["lines"].as_u64().unwrap_or(0)}));
                        remaining = 0;
                    }
                    results.push(r.value);
                }
                Err(e) => results.push(json!({"entry":path,"offset":offset,"error":e})),
            }
        }
        Ok(ToolResult {
            value: json!({"results":results,"pending":pending,"truncated":!pending.is_empty(),"textBytes":used}),
            stats: self.stats,
        })
    }
}

// Batch ranges are validated before any I/O; overlap/adjacency merges within a file.
fn merged_ranges(args: &Value) -> Result<Vec<(String, u64, u64)>> {
    let reads = args["reads"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 8)
        .ok_or("reads must contain 1..8 ranges")?;
    let mut files = std::collections::BTreeMap::<String, Vec<(u64, u64)>>::new();
    for r in reads {
        let path = r["file_path"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)
            .ok_or("missing file_path")?;
        let start = r
            .get("offset")
            .map_or(Some(1), Value::as_u64)
            .filter(|n| *n > 0 && *n < 1_000_000_000)
            .ok_or("invalid offset")?;
        let limit = r
            .get("limit")
            .map_or(Some(100), Value::as_u64)
            .filter(|n| *n > 0 && *n <= 500)
            .ok_or("invalid limit")?;
        files
            .entry(path.into())
            .or_default()
            .push((start, start + limit));
    }
    let mut result = Vec::new();
    for (path, mut intervals) in files {
        intervals.sort_unstable();
        let mut merged: Vec<(u64, u64)> = Vec::new();
        for (start, end) in intervals {
            if let Some(last) = merged.last_mut()
                && start <= last.1
            {
                last.1 = last.1.max(end);
            } else {
                merged.push((start, end));
            }
        }
        for (mut start, end) in merged {
            while start < end {
                let n = (end - start).min(500);
                result.push((path.clone(), start, n));
                start += n;
            }
        }
    }
    Ok(result)
}
// Never cut a UTF-8 code point or a numbered line. Metadata describes actual output.
pub(crate) fn trim_read(value: &mut Value, budget: usize) {
    let text = value["text"].as_str().unwrap_or("");
    if text.len() <= budget {
        return;
    }
    let mut output = String::new();
    let mut count = 0;
    for line in text.lines() {
        let extra = line.len() + usize::from(!output.is_empty());
        if output.len() + extra > budget {
            break;
        }
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(line);
        count += 1;
    }
    let offset = value["offset"].as_u64().unwrap_or(1);
    value["text"] = json!(output);
    value["lines"] = json!(count);
    value["truncated"] = json!(true);
    value["rangeComplete"] = json!(false);
    value["nextOffset"] = json!(offset + count);
    value["hasMoreAfter"] = json!(true);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ranges_merge_and_budget_preserves_utf8_lines() {
        let ranges=merged_ranges(&json!({"reads":[{"file_path":"a","offset":3,"limit":5},{"file_path":"a","offset":1,"limit":3},{"file_path":"a","offset":8,"limit":1}]})).unwrap();
        assert_eq!(ranges, vec![("a".into(), 1, 8)]);
        assert!(merged_ranges(&json!({"reads":[{"file_path":"a","limit":0}]})).is_err());
        let mut value =
            json!({"text":"2: 日本語\n3: last","offset":2,"lines":2,"rangeComplete":true});
        trim_read(&mut value, 12);
        assert_eq!(value["text"], "2: 日本語");
        assert_eq!(value["nextOffset"], 3);
        assert_eq!(value["lines"], 1);
        assert_eq!(value["rangeComplete"], false);
    }
}
