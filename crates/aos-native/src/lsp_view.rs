//! Compact navigation over an immutable review snapshot. Raw LSP stays in lsp_tools.
use crate::runtime::Result;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};

#[derive(Clone)]
pub(crate) struct Location {
    pub uri: String,
    pub range: Value,
    pub position: Value,
}
#[derive(Default)]
pub(crate) struct View {
    serial: u64,
    refs: BTreeMap<u64, Location>,
    pages: VecDeque<(u64, String, Vec<Value>)>,
}
impl View {
    pub fn location(&self, name: &str) -> Result<Location> {
        name.strip_prefix('s')
            .and_then(|s| s.parse().ok())
            .and_then(|n| self.refs.get(&n))
            .cloned()
            .ok_or("unknown or expired symbol_ref; query symbols again".into())
    }
    fn item(
        &mut self,
        raw: &Value,
        uri: &str,
        container: Option<&str>,
        out: &mut Vec<Value>,
    ) -> Result<()> {
        if out.len() >= 4096 {
            return Err("over 4096 semantic results; narrow the query".into());
        }
        let uri = raw["targetUri"]
            .as_str()
            .or(raw["uri"].as_str())
            .or(raw["location"]["uri"].as_str())
            .unwrap_or(uri);
        let range = raw
            .get("targetRange")
            .or(raw.get("range"))
            .or(raw["location"].get("range"))
            .ok_or("LSP result has no source range")?;
        let position = raw
            .get("targetSelectionRange")
            .or(raw.get("selectionRange"))
            .unwrap_or(range)["start"]
            .clone();
        self.serial += 1;
        self.refs.insert(
            self.serial,
            Location {
                uri: uri.into(),
                range: range.clone(),
                position,
            },
        );
        while self.refs.len() > 8192 {
            self.refs.pop_first();
        }
        let mut item =
            json!({"ref":format!("s{}",self.serial),"file":uri,"lines":line_range(range)});
        if let Some(name) = raw["name"].as_str() {
            item["name"] = json!(name.chars().take(256).collect::<String>());
        }
        if let Some(kind) = raw["kind"].as_u64() {
            item["kind"] = json!(kind_name(kind));
        }
        if let Some(container) = raw["containerName"].as_str().or(container) {
            item["container"] = json!(container.chars().take(256).collect::<String>());
        }
        out.push(item);
        if let Some(children) = raw["children"].as_array() {
            for child in children {
                self.item(child, uri, raw["name"].as_str(), out)?;
            }
        }
        Ok(())
    }
    pub fn store(
        &mut self,
        method: &str,
        raw: Value,
        uri: &str,
        root: &url::Url,
    ) -> Result<String> {
        let mut items = Vec::new();
        if method == "textDocument/hover" {
            // Page textual hover content, never an arbitrary prefix of serialized JSON.
            if !raw.is_null() {
                let contents = &raw["contents"];
                let text = match contents {
                    Value::String(s) => s.clone(),
                    Value::Array(a) => a
                        .iter()
                        .map(|v| v.as_str().or(v["value"].as_str()).unwrap_or(""))
                        .collect::<Vec<_>>()
                        .join("\n"),
                    _ => contents["value"].as_str().unwrap_or("").into(),
                };
                let mut part = String::new();
                for ch in text.chars() {
                    if part.len() + ch.len_utf8() > 6000 {
                        items.push(json!({"text":part}));
                        part = String::new();
                    }
                    part.push(ch);
                }
                if !part.is_empty() {
                    items.push(json!({"text":part}));
                }
            }
        } else if let Some(array) = raw.as_array() {
            for item in array {
                self.item(item, uri, None, &mut items)?;
            }
        } else if !raw.is_null() {
            self.item(&raw, uri, None, &mut items)?;
        }
        for item in &mut items {
            if let Some(uri) = item["file"].as_str()
                && let Some(path) = relative_path(root, uri)
            {
                item["file"] = json!(path);
            }
        }
        self.serial += 1;
        let id = self.serial;
        self.pages.push_back((id, method.into(), items));
        while self.pages.len() > 8 {
            self.pages.pop_front();
        }
        Ok(format!("q{id}:0"))
    }
    pub fn page(&self, method: &str, cursor: &str, limit: usize) -> Result<Value> {
        let (id, offset) = cursor
            .strip_prefix('q')
            .and_then(|s| s.split_once(':'))
            .ok_or("invalid cursor")?;
        let id = id.parse::<u64>().map_err(|_| "invalid cursor")?;
        let offset = offset.parse::<usize>().map_err(|_| "invalid cursor")?;
        let (_, saved, items) = self
            .pages
            .iter()
            .find(|p| p.0 == id)
            .ok_or("expired cursor; repeat query")?;
        if saved != method || offset > items.len() {
            return Err("cursor does not match query".into());
        }
        let mut end = offset;
        let mut bytes = 0;
        while end < items.len() && end - offset < limit {
            let n = serde_json::to_vec(&items[end])
                .map_err(|e| e.to_string())?
                .len();
            if bytes + n > 10 * 1024 {
                break;
            }
            bytes += n;
            end += 1;
        }
        if end == offset && end < items.len() {
            return Err("semantic item exceeds output budget; narrow query".into());
        }
        Ok(
            json!({"method":method,"items":items[offset..end],"total":items.len(),"next_cursor":if end<items.len(){Some(format!("q{id}:{end}"))}else{None},"truncated":end<items.len()}),
        )
    }
}
pub(crate) fn relative_path(root: &url::Url, uri: &str) -> Option<String> {
    let root = root.to_file_path().ok()?;
    let path = url::Url::parse(uri).ok()?.to_file_path().ok()?;
    Some(path.strip_prefix(root).ok()?.to_str()?.replace('\\', "/"))
}
pub(crate) fn line_range(range: &Value) -> [u64; 2] {
    let start = range["start"]["line"].as_u64().unwrap_or(0) + 1;
    let end = range["end"]["line"].as_u64().unwrap_or(start - 1)
        + u64::from(range["end"]["character"].as_u64().unwrap_or(0) > 0);
    [start, end.max(start)]
}
fn kind_name(kind: u64) -> &'static str {
    [
        "unknown",
        "file",
        "module",
        "namespace",
        "package",
        "class",
        "method",
        "property",
        "field",
        "constructor",
        "enum",
        "interface",
        "function",
        "variable",
        "constant",
        "string",
        "number",
        "boolean",
        "array",
        "object",
        "key",
        "null",
        "enumMember",
        "struct",
        "event",
        "operator",
        "typeParameter",
    ]
    .get(kind as usize)
    .unwrap_or(&"unknown")
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pages_keep_coordinates_and_never_cut_json() {
        let mut view = View::default();
        let root = url::Url::parse("file:///project/").unwrap();
        let raw = json!([{"name":"example","kind":12,"range":{"start":{"line":2,"character":0},"end":{"line":8,"character":0}},"selectionRange":{"start":{"line":2,"character":7},"end":{"line":2,"character":14}},"children":[{"name":"inner","kind":13,"range":{"start":{"line":3,"character":4},"end":{"line":3,"character":8}}}]}]);
        let cursor = view
            .store("outline", raw, "file:///project/src/lib.rs", &root)
            .unwrap();
        let first = view.page("outline", &cursor, 1).unwrap();
        assert_eq!(first["items"][0]["lines"], json!([3, 8]));
        assert_eq!(first["items"][0]["file"], "src/lib.rs");
        let location = view
            .location(first["items"][0]["ref"].as_str().unwrap())
            .unwrap();
        assert_eq!(location.position, json!({"line":2,"character":7}));
        let second = view
            .page("outline", first["next_cursor"].as_str().unwrap(), 1)
            .unwrap();
        assert_eq!(second["items"][0]["container"], "example");
        assert!(second["next_cursor"].is_null());
        assert!(view.page("wrong", &cursor, 1).is_err());
        assert!(relative_path(&root, "file:///project-other/file.rs").is_none());
    }
}
