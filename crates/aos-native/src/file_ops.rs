//! Scoped OS operations. Content is returned separately for the stream service.
use crate::{
    filesystem::{directory, open_entry, validate_relative},
    runtime::Result,
};
use aos_core::schema;
use cap_std::fs::{Dir, OpenOptions};
use globset::{GlobBuilder, GlobMatcher};
use regex::RegexBuilder;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    sync::atomic::{AtomicU64, Ordering},
};

pub const CONTENT_LIMIT: usize = 4 * 1024 * 1024;
const TEXT_LIMIT: usize = 1024 * 1024;
const OUTPUT_LIMIT: usize = 32 * 1024;
static TEMP: AtomicU64 = AtomicU64::new(0);
#[derive(Debug)]
pub struct Outcome {
    pub data: Value,
    pub content: Option<Vec<u8>>,
    pub mutated: bool,
}
fn result(data: Value, content: Option<Vec<u8>>, mutated: bool) -> Result<Outcome> {
    Ok(Outcome {
        data,
        content,
        mutated,
    })
}
pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn text(value: &Value, key: &str) -> Result<String> {
    value[key]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("missing {key}"))
}
fn number(value: &Value, key: &str, default: usize, max: usize) -> Result<usize> {
    let n = match value.get(key) {
        None => default,
        Some(v) => usize::try_from(v.as_u64().ok_or_else(|| format!("invalid {key}"))?)
            .map_err(|e| e.to_string())?,
    };
    if n > max {
        return Err(format!("{key} exceeds {max}"));
    }
    Ok(n)
}
pub fn definitions() -> BTreeMap<String, Value> {
    let path = json!({"type":"string","minLength":1,"maxLength":1024});
    let folder = json!({"type":"string","maxLength":1024});
    let n = json!({"type":"integer","minimum":1,"maximum":500});
    let sha = json!({"type":"string","pattern":"^[a-f0-9]{64}$"});
    let mut map = BTreeMap::new();
    for (name, properties, required, description) in [
        (
            "stat",
            json!({"entry":path}),
            vec!["entry"],
            "Inspect a relative file or directory; no symlinks",
        ),
        (
            "read-lines",
            json!({"entry":path,"offset":{"type":"integer","minimum":1},"limit":n}),
            vec!["entry"],
            "UTF-8 line range (one-based offset, default 1; limit default 200). Result content is a named stream; metadata includes whole-file sha256",
        ),
        (
            "glob",
            json!({"pattern":{"type":"string","maxLength":512},"directory":folder,"limit":n,"after":path}),
            vec!["pattern"],
            "Sorted root-relative file matches. * stays within a path segment; ** traverses directories. Default limit 200. A truncated reply has next; pass it as after to continue. Skips .git, .worktrees, target and node_modules",
        ),
        (
            "grep",
            json!({"pattern":{"type":"string","maxLength":1024},"directory":folder,"entry":path,"include":{"type":"string","maxLength":512},"limit":n,"caseSensitive":{"type":"boolean"},"contextLines":{"type":"integer","minimum":0,"maximum":10},"output":{"enum":["content","files"]},"after":path}),
            vec!["pattern"],
            "Rust regex search of UTF-8 files; bounded path:line:text results. Scope to a directory or a single entry, not both. Optional include glob; metadata reports truncation/skips. With output files, a truncated reply has next, to pass as after, and skipped names what could not be read",
        ),
        (
            "mkdir",
            json!({"entry":path,"parents":{"type":"boolean"}}),
            vec!["entry"],
            "Create directory; parents defaults false",
        ),
        (
            "delete",
            json!({"entry":path,"recursive":{"type":"boolean"}}),
            vec!["entry"],
            "Remove file or empty directory. Nonempty directory requires recursive true; never delete root",
        ),
        (
            "move",
            json!({"entry":path,"destination":path,"overwrite":{"type":"boolean"}}),
            vec!["entry", "destination"],
            "Rename scoped file/directory. Default rejects an existing destination; overwriting directories is unsupported",
        ),
        (
            "copy",
            json!({"entry":path,"destination":path,"overwrite":{"type":"boolean"}}),
            vec!["entry", "destination"],
            "Copy a regular file (up to 4 MiB), preserving bytes. Default rejects an existing destination",
        ),
        (
            "write",
            json!({"entry":path,"stream":schema::stream_ref(),"overwrite":{"type":"boolean"},"expectedSha256":sha}),
            vec!["entry", "stream"],
            "Consume a completed upload stream and replace/create a file; overwrite defaults false, digest optional",
        ),
        (
            "edit-lines",
            json!({"entry":path,"stream":schema::stream_ref(),"startLine":{"type":"integer","minimum":1},"deleteCount":{"type":"integer","minimum":0},"expectedSha256":sha}),
            vec![
                "entry",
                "stream",
                "startLine",
                "deleteCount",
                "expectedSha256",
            ],
            "Consume uploaded UTF-8 replacement; deleteCount=0 inserts before startLine. Digest must match current content",
        ),
    ] {
        map.insert(
            name.into(),
            schema::definition(
                &["incoming"],
                schema::object(properties, &required),
                description,
            ),
        );
    }
    map.insert(
        "file-result".into(),
        schema::definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Metadata and optional named content stream; no inline file contents",
        ),
    );
    map
}
fn parent(root: &Dir, path: &str) -> Result<(Dir, String)> {
    validate_relative(path, false)?;
    let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
    Ok((directory(root, folder)?, name.into()))
}
fn read(root: &Dir, path: &str, limit: usize) -> Result<Vec<u8>> {
    let (mut file, size) = open_entry(root, path)?;
    if size > limit as u64 {
        return Err(format!("file exceeds {limit} bytes"));
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > limit {
        return Err("file grew past read limit".into());
    }
    Ok(bytes)
}
fn check_hash(bytes: &[u8], expected: Option<&str>) -> Result<()> {
    if let Some(expected) = expected
        && digest(bytes) != expected
    {
        return Err("stale-content: sha256 changed; read again before editing".into());
    }
    Ok(())
}
fn write(
    root: &Dir,
    path: &str,
    bytes: &[u8],
    overwrite: bool,
    expected: Option<&str>,
) -> Result<()> {
    if bytes.len() > CONTENT_LIMIT {
        return Err("write exceeds content limit".into());
    }
    let (dir, name) = parent(root, path)?;
    let existing = match dir.symlink_metadata(&name) {
        Ok(m) => Some(m),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    if let Some(meta) = &existing {
        if !meta.is_file() || meta.is_symlink() {
            return Err("destination must be a regular file, not a symlink".into());
        }
        if !overwrite {
            return Err("destination exists; overwrite was not requested".into());
        }
    }
    if expected.is_some() {
        check_hash(&read(root, path, CONTENT_LIMIT)?, expected)?;
    }
    let temporary = format!(
        ".aos-write-{}-{}",
        std::process::id(),
        TEMP.fetch_add(1, Ordering::Relaxed)
    );
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    let mut file = dir
        .open_with(&temporary, &options)
        .map_err(|e| e.to_string())?;
    let outcome = (|| -> Result<()> {
        if let Some(meta) = existing {
            file.set_permissions(meta.permissions())
                .map_err(|e| e.to_string())?;
        }
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        if overwrite {
            dir.rename(&temporary, &dir, &name)
                .map_err(|e| e.to_string())?;
        } else {
            dir.hard_link(&temporary, &dir, &name)
                .map_err(|e| e.to_string())?;
        }
        dir.open(".")
            .map_err(|e| e.to_string())?
            .sync_all()
            .map_err(|e| e.to_string())?;
        Ok(())
    })();
    let _ = dir.remove_file(&temporary);
    outcome
}
pub fn run(
    root: &Dir,
    op: &str,
    p: &Value,
    content: Option<Vec<u8>>,
    writable: bool,
) -> Result<Outcome> {
    let mutation = matches!(
        op,
        "write" | "edit-lines" | "mkdir" | "delete" | "copy" | "move"
    );
    if mutation && !writable {
        return Err("filesystem is read-only".into());
    }
    if matches!(op, "glob" | "grep") {
        return search(root, op, p);
    }
    let path = text(p, "entry")?;
    validate_relative(&path, false)?;
    match op {
        "stat" => {
            let (dir, name) = parent(root, &path)?;
            let m = match dir.symlink_metadata(name) {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return result(json!({"entry":path,"exists":false}), None, false);
                }
                Err(e) => return Err(e.to_string()),
            };
            if m.is_symlink() {
                return Err("symlinks are unsupported".into());
            }
            result(
                json!({"entry":path,"exists":true,"kind":if m.is_dir(){"directory"}else if m.is_file(){"file"}else{"other"},"bytes":m.len()}),
                None,
                false,
            )
        }
        "read-lines" => {
            let bytes = read(root, &path, TEXT_LIMIT)?;
            let hash = digest(&bytes);
            let source = std::str::from_utf8(&bytes).map_err(|_| "file is not UTF-8")?;
            let lines: Vec<_> = source.split_inclusive('\n').collect();
            let offset = number(p, "offset", 1, usize::MAX)?;
            let limit = number(p, "limit", 200, 500)?;
            if offset == 0 || limit == 0 || offset > lines.len() + 1 {
                return Err("line range outside file".into());
            }
            let requested_end = (offset - 1).saturating_add(limit).min(lines.len());
            let mut end = requested_end;
            while end > offset - 1
                && lines[offset - 1..end]
                    .iter()
                    .map(|s| s.len())
                    .sum::<usize>()
                    > OUTPUT_LIMIT
            {
                end -= 1;
            }
            if end == offset - 1 && offset <= lines.len() {
                return Err("single line exceeds text output limit; use binary open".into());
            }
            let selected = lines[offset - 1..end].concat().into_bytes();
            result(
                json!({"entry":path,"offset":offset,"lines":end-(offset-1),"totalLines":lines.len(),"sha256":hash,"truncated":end<requested_end,"rangeComplete":end==requested_end,"hasMoreAfter":end<lines.len(),"nextOffset":if end<requested_end {Some(end+1)} else {None}}),
                Some(selected),
                false,
            )
        }
        "write" | "edit-lines" => {
            let mut bytes = content.ok_or("completed upload stream required")?;
            let overwrite = if op == "edit-lines" {
                let before = read(root, &path, TEXT_LIMIT)?;
                check_hash(
                    &before,
                    Some(
                        p["expectedSha256"]
                            .as_str()
                            .ok_or("expectedSha256 required")?,
                    ),
                )?;
                let source = std::str::from_utf8(&before).map_err(|_| "file is not UTF-8")?;
                let inserted = std::str::from_utf8(&bytes).map_err(|_| "edit text is not UTF-8")?;
                let lines: Vec<_> = source.split_inclusive('\n').collect();
                let start = number(p, "startLine", 0, usize::MAX)?;
                let delete = number(p, "deleteCount", 0, usize::MAX)?;
                if start == 0 || start > lines.len() + 1 || delete > lines.len() - (start - 1) {
                    return Err("edit range outside file".into());
                }
                let end = start - 1 + delete;
                if end < lines.len() && !inserted.is_empty() && !inserted.ends_with('\n') {
                    return Err("inserted text before remaining lines must end with newline".into());
                }
                bytes = format!(
                    "{}{}{}",
                    lines[..start - 1].concat(),
                    inserted,
                    lines[end..].concat()
                )
                .into_bytes();
                true
            } else {
                p["overwrite"].as_bool().unwrap_or(false)
            };
            write(root, &path, &bytes, overwrite, p["expectedSha256"].as_str())?;
            result(
                json!({"entry":path,"bytes":bytes.len(),"sha256":digest(&bytes)}),
                None,
                true,
            )
        }
        "mkdir" => {
            if p["parents"].as_bool().unwrap_or(false) {
                let mut current = root.try_clone().map_err(|e| e.to_string())?;
                for segment in path.split('/') {
                    match current.create_dir(segment) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                        Err(e) => return Err(e.to_string()),
                    }
                    current = directory(&current, segment)?;
                }
            } else {
                let (dir, name) = parent(root, &path)?;
                dir.create_dir(name).map_err(|e| e.to_string())?;
            }
            result(json!({"entry":path}), None, true)
        }
        "delete" => {
            let (dir, name) = parent(root, &path)?;
            let meta = dir.symlink_metadata(&name).map_err(|e| e.to_string())?;
            if meta.is_symlink() {
                return Err("symlinks are unsupported".into());
            }
            if meta.is_dir() {
                if p["recursive"].as_bool().unwrap_or(false) {
                    dir.remove_dir_all(&name)
                } else {
                    dir.remove_dir(&name)
                }
            } else if meta.is_file() {
                dir.remove_file(&name)
            } else {
                return Err("not a regular file/directory".into());
            }
            .map_err(|e| e.to_string())?;
            result(json!({"entry":path}), None, true)
        }
        "copy" | "move" => {
            let target = text(p, "destination")?;
            validate_relative(&target, false)?;
            if target == path || target.starts_with(&format!("{path}/")) {
                return Err("destination must not be source or its descendant".into());
            }
            let overwrite = p["overwrite"].as_bool().unwrap_or(false);
            if op == "copy" {
                let bytes = read(root, &path, CONTENT_LIMIT)?;
                write(root, &target, &bytes, overwrite, None)?;
            } else {
                let (from, name) = parent(root, &path)?;
                let source = from.symlink_metadata(&name).map_err(|e| e.to_string())?;
                if source.is_symlink() || (!source.is_file() && !source.is_dir()) {
                    return Err("not a regular file/directory".into());
                }
                let (to, dest) = parent(root, &target)?;
                match to.symlink_metadata(&dest) {
                    Ok(meta) => {
                        if !overwrite || !meta.is_file() || !source.is_file() {
                            return Err(
                                "destination exists (only regular-file overwrite supported)".into(),
                            );
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.to_string()),
                }
                if source.is_file() && !overwrite {
                    from.hard_link(&name, &to, &dest)
                        .map_err(|e| e.to_string())?;
                    from.remove_file(&name).map_err(|e| {
                        format!("destination created but source removal failed: {e}")
                    })?;
                } else {
                    from.rename(&name, &to, &dest).map_err(|e| e.to_string())?;
                }
            }
            result(json!({"entry":path,"destination":target}), None, true)
        }
        _ => Err("unknown filesystem operation".into()),
    }
}
fn search(root: &Dir, op: &str, p: &Value) -> Result<Outcome> {
    let folder = p["directory"].as_str().unwrap_or("");
    let single = p["entry"].as_str();
    if let Some(entry) = single {
        if op != "grep" || !folder.is_empty() {
            return Err("single-entry grep cannot also specify a directory".into());
        }
        let (dir, name) = parent(root, entry)?;
        let meta = dir.symlink_metadata(name).map_err(|e| e.to_string())?;
        if meta.is_symlink() || !meta.is_file() {
            return Err("grep entry must be a regular file, not a symlink".into());
        }
    } else {
        directory(root, folder)?;
    }
    let pattern = text(p, "pattern")?;
    let glob = GlobBuilder::new(if op == "glob" {
        &pattern
    } else {
        p["include"].as_str().unwrap_or("**/*")
    })
    .literal_separator(true)
    .build()
    .map_err(|e| e.to_string())?
    .compile_matcher();
    let regex = if op == "grep" {
        Some(
            RegexBuilder::new(&pattern)
                .case_insensitive(!p["caseSensitive"].as_bool().unwrap_or(true))
                .size_limit(1024 * 1024)
                .build()
                .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    let limit = number(p, "limit", 200, 500)?;
    if limit == 0 {
        return Err("limit must be positive".into());
    }
    let files_only = p["output"] == "files";
    let paged = op == "glob" || files_only;
    let after = match p["after"].as_str() {
        Some(_) if !paged => return Err("after needs glob, or grep with output files".into()),
        after => after.unwrap_or(""),
    };
    // Paths are taken in output order. A page that ends early names the last
    // one it finished, and `after` continues from there. Folders end in "/".
    let mut pending = match single {
        Some(entry) => Vec::from_iter(glob.is_match(entry).then(|| entry.to_owned())),
        None if folder.is_empty() => vec![String::new()],
        None => vec![format!("{folder}/")],
    };
    let mut finished: Option<String> = None;
    let mut visited = 0;
    let mut truncated = false;
    let mut output = String::new();
    let mut matches = 0;
    let mut skipped = Vec::new();
    let mut named = 0;
    let mut scanned = 0;
    let context = number(p, "contextLines", 0, 10)?;
    'paths: while let Some(path) = pending.pop() {
        // Other requests wait for this one, and its reply names what it skipped.
        // These bounds end a page, not the search.
        let folder = path.is_empty() || path.ends_with('/');
        if finished.is_some() && (folder && visited > 10000 || paged && named > OUTPUT_LIMIT / 2) {
            truncated = true;
            break;
        }
        let mut unreadable = None;
        if folder {
            match children(root, &path, &glob) {
                Ok((entries, mut found)) => {
                    if path.as_str() > after {
                        visited += entries;
                    }
                    found
                        .retain(|p| p.as_str() > after || p.ends_with('/') && after.starts_with(p));
                    pending.append(&mut found);
                }
                Err(error) => unreadable = Some(error),
            }
        } else if let Some(regex) = &regex {
            let source = read(root, &path, TEXT_LIMIT).and_then(|bytes| {
                scanned += bytes.len();
                String::from_utf8(bytes)
                    .ok()
                    .filter(|text| !text.contains('\0'))
                    .ok_or_else(|| "file is not UTF-8 text".into())
            });
            if scanned > 32 * 1024 * 1024 {
                truncated = true;
                break;
            }
            let source = source.unwrap_or_else(|error| {
                unreadable = Some(error);
                String::new()
            });
            let lines: Vec<_> = source.lines().collect();
            let mut emitted_end = 0;
            for (line, text) in lines.iter().enumerate() {
                if regex.is_match(text) {
                    let start = line.saturating_sub(context).max(emitted_end);
                    let end = (line + context + 1).min(lines.len());
                    let hit = if files_only {
                        format!("{path}\n")
                    } else {
                        (start..end)
                            .map(|n| format!("{path}:{}:{}\n", n + 1, lines[n]))
                            .collect::<String>()
                    };
                    if matches == limit || output.len() + hit.len() > OUTPUT_LIMIT {
                        truncated = true;
                        break 'paths;
                    }
                    output.push_str(&hit);
                    matches += 1;
                    emitted_end = end;
                    if files_only {
                        break;
                    }
                }
            }
        } else {
            let hit = format!("{path}\n");
            if matches == limit || output.len() + hit.len() > OUTPUT_LIMIT {
                truncated = true;
                break;
            }
            output.push_str(&hit);
            matches += 1;
        }
        if let Some(error) = unreadable {
            named += path.len() + error.len();
            skipped.push(json!({"entry":path.trim_end_matches('/'),"error":error}));
        }
        if path.as_str() > after {
            finished = Some(path);
        }
    }
    let mut data = json!({"matches":matches,"truncated":truncated,"skippedFiles":skipped.len(),"visitedEntries":visited,"scannedBytes":scanned});
    if paged {
        data["next"] = json!(finished.filter(|_| truncated));
        data["skipped"] = skipped.into();
    }
    result(data, Some(output.into_bytes()), false)
}
/// The number of entries in a folder, and those to search in reverse output order.
fn children(root: &Dir, folder: &str, glob: &GlobMatcher) -> Result<(usize, Vec<String>)> {
    let dir = directory(root, folder.trim_end_matches('/'))?;
    let mut entries = 0;
    let mut found = Vec::new();
    for entry in dir.entries().map_err(|e| e.to_string())? {
        entries += 1;
        let entry = entry.map_err(|e| e.to_string())?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if [".git", ".worktrees", "target", "node_modules"].contains(&name.as_str()) {
            continue;
        }
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        let path = format!("{folder}{name}");
        if kind.is_dir() {
            found.push(path + "/");
        } else if kind.is_file() && glob.is_match(&path) {
            found.push(path);
        }
    }
    found.sort_unstable_by(|a, b| b.cmp(a));
    Ok((entries, found))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn line_reads_and_edits_preserve_untouched_bytes_and_reject_stale_changes() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        let original = "first\r\n日本語\r\nlast";
        run(
            &dir,
            "write",
            &json!({"entry":"a.txt"}),
            Some(original.as_bytes().to_vec()),
            true,
        )
        .unwrap();
        let view = run(
            &dir,
            "read-lines",
            &json!({"entry":"a.txt","offset":2,"limit":1}),
            None,
            false,
        )
        .unwrap();
        assert_eq!(view.content.unwrap(), "日本語\r\n".as_bytes());
        assert_eq!(view.data["totalLines"], 3);
        assert!(view.data["nextOffset"].is_null());
        assert_eq!(view.data["rangeComplete"], true);
        assert_eq!(view.data["hasMoreAfter"], true);
        assert_eq!(view.data["truncated"], false);
        let args = json!({"entry":"a.txt","startLine":2,"deleteCount":0,"expectedSha256":view.data["sha256"]});
        run(
            &dir,
            "edit-lines",
            &args,
            Some(b"insert\r\n".to_vec()),
            true,
        )
        .unwrap();
        assert_eq!(
            read(&dir, "a.txt", 100).unwrap(),
            "first\r\ninsert\r\n日本語\r\nlast".as_bytes()
        );
        assert!(
            run(&dir, "edit-lines", &args, Some(b"stale\n".to_vec()), true)
                .unwrap_err()
                .contains("stale-content")
        );
        assert!(run(&dir, "write", &json!({"entry":"a.txt"}), Some(vec![]), true).is_err());
        assert!(run(&dir,"edit-lines",&json!({"entry":"a.txt","startLine":99,"deleteCount":0,"expectedSha256":digest(&read(&dir,"a.txt",100).unwrap())}),Some(vec![]),true).is_err());
        assert_eq!(
            read(&dir, "a.txt", 100).unwrap(),
            "first\r\ninsert\r\n日本語\r\nlast".as_bytes()
        );
        run(&dir, "write", &json!({"entry":"empty"}), Some(vec![]), true).unwrap();
        let empty = run(&dir, "read-lines", &json!({"entry":"empty"}), None, false).unwrap();
        assert_eq!(empty.data["totalLines"], 0);
        run(
            &dir,
            "edit-lines",
            &json!({"entry":"empty","startLine":1,"deleteCount":0,"expectedSha256":digest(b"")}),
            Some(b"new".to_vec()),
            true,
        )
        .unwrap();
        assert_eq!(read(&dir, "empty", 10).unwrap(), b"new");
    }
    #[test]
    fn filesystem_operations_enforce_mode_overwrite_and_scoped_names() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        assert!(run(&dir, "mkdir", &json!({"entry":"dir"}), None, false).is_err());
        run(
            &dir,
            "mkdir",
            &json!({"entry":"dir/nested","parents":true}),
            None,
            true,
        )
        .unwrap();
        run(
            &dir,
            "write",
            &json!({"entry":"dir/nested/a"}),
            Some(vec![0, 1, 255]),
            true,
        )
        .unwrap();
        run(
            &dir,
            "copy",
            &json!({"entry":"dir/nested/a","destination":"dir/b"}),
            None,
            true,
        )
        .unwrap();
        assert!(
            run(
                &dir,
                "copy",
                &json!({"entry":"dir/nested/a","destination":"dir/b"}),
                None,
                true
            )
            .is_err()
        );
        run(
            &dir,
            "move",
            &json!({"entry":"dir/b","destination":"moved"}),
            None,
            true,
        )
        .unwrap();
        assert_eq!(read(&dir, "moved", 9).unwrap(), vec![0, 1, 255]);
        assert!(run(&dir, "delete", &json!({"entry":"dir"}), None, true).is_err());
        for path in ["", "/", "..", "dir/../../outside", "dir/./bad", "dir//bad"] {
            assert!(
                run(
                    &dir,
                    "delete",
                    &json!({"entry":path,"recursive":true}),
                    None,
                    true
                )
                .is_err()
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path(), temp.path().join("link")).unwrap();
            for op in ["write", "delete", "copy", "move"] {
                assert!(
                    run(
                        &dir,
                        op,
                        &json!({"entry":"link","destination":"dest","overwrite":true}),
                        Some(b"bad".to_vec()),
                        true
                    )
                    .is_err()
                );
            }
            assert!(
                run(
                    &dir,
                    "write",
                    &json!({"entry":"link/escape"}),
                    Some(vec![]),
                    true
                )
                .is_err()
            );
        }
        run(
            &dir,
            "delete",
            &json!({"entry":"dir","recursive":true}),
            None,
            true,
        )
        .unwrap();
        assert!(!temp.path().join("dir").exists());
    }
    #[test]
    fn grep_can_scope_one_file_and_preserves_filters_and_path_boundaries() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("a.rs"), "before\nhit\nafter\n").unwrap();
        std::fs::write(temp.path().join("b.rs"), "hit elsewhere\n").unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        let found = run(
            &dir,
            "grep",
            &json!({"entry":"a.rs","pattern":"hit","contextLines":1}),
            None,
            false,
        )
        .unwrap();
        assert_eq!(
            found.content.unwrap(),
            b"a.rs:1:before\na.rs:2:hit\na.rs:3:after\n"
        );
        let excluded = run(
            &dir,
            "grep",
            &json!({"entry":"a.rs","pattern":"hit","include":"*.ts"}),
            None,
            false,
        )
        .unwrap();
        assert_eq!(excluded.data["matches"], 0);
        assert!(
            run(
                &dir,
                "grep",
                &json!({"entry":"../a.rs","pattern":"hit"}),
                None,
                false
            )
            .is_err()
        );
        assert!(
            run(
                &dir,
                "grep",
                &json!({"entry":"a.rs","directory":"nested","pattern":"hit"}),
                None,
                false
            )
            .is_err()
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path().join("a.rs"), temp.path().join("link.rs"))
                .unwrap();
            assert!(
                run(
                    &dir,
                    "grep",
                    &json!({"entry":"link.rs","pattern":"hit"}),
                    None,
                    false
                )
                .is_err()
            );
        }
    }

    #[test]
    fn search_context_merges_overlaps_and_files_mode_avoids_source() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("a.rs"), "before\nhit\nhit again\nafter\n").unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        let found = run(
            &dir,
            "grep",
            &json!({"pattern":"hit","contextLines":1}),
            None,
            false,
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(found.content.unwrap()).unwrap(),
            "a.rs:1:before\na.rs:2:hit\na.rs:3:hit again\na.rs:4:after\n"
        );
        let found = run(
            &dir,
            "grep",
            &json!({"pattern":"hit","output":"files"}),
            None,
            false,
        )
        .unwrap();
        assert_eq!(found.content.unwrap(), b"a.rs\n");
    }
    #[test]
    fn bounded_search_reports_truncation_and_only_matching_scoped_files() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("nested")).unwrap();
        std::fs::write(temp.path().join("a.rs"), "pub fn alpha() {}\nother\n").unwrap();
        std::fs::write(temp.path().join("nested/b.rs"), "pub fn beta() {}\n").unwrap();
        std::fs::write(temp.path().join("nested/ignored.txt"), "pub fn nope").unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        let found = run(&dir, "glob", &json!({"pattern":"*.rs"}), None, false).unwrap();
        assert_eq!(found.content.unwrap(), b"a.rs\n");
        let found = run(
            &dir,
            "glob",
            &json!({"pattern":"**/*.rs","limit":1}),
            None,
            false,
        )
        .unwrap();
        assert_eq!(found.data["truncated"], true);
        let found = run(
            &dir,
            "grep",
            &json!({"pattern":"fn (alpha|beta)","include":"**/*.rs"}),
            None,
            false,
        )
        .unwrap();
        assert_eq!(found.data["matches"], 2);
        assert!(
            String::from_utf8(found.content.unwrap())
                .unwrap()
                .contains("nested/b.rs:1:pub fn beta")
        );
        assert!(run(&dir, "grep", &json!({"pattern":"["}), None, false).is_err());
    }
    #[test]
    fn whole_file_searches_continue_and_name_what_they_could_not_read() {
        let temp = tempfile::tempdir().unwrap();
        let mut expected = vec!["a-b/z.rs".to_owned(), "a.rs".into(), "a/b/c.rs".into()];
        // One page visits no further folder after this many entries.
        expected.push("z/last.rs".into());
        std::fs::create_dir(temp.path().join("many")).unwrap();
        for n in 0..=10000 {
            std::fs::write(temp.path().join(format!("many/{n}")), "").unwrap();
        }
        expected.extend((0..700).map(|n| format!("a/m{n}.rs")));
        expected.sort();
        for path in &expected {
            let file = temp.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "wanted\n").unwrap();
        }
        std::fs::write(temp.path().join("a/large.rs"), vec![b' '; TEXT_LIMIT + 1]).unwrap();
        std::fs::write(temp.path().join("a/latin.rs"), b"wanted \xe9\n").unwrap();
        // Scoped paths cannot name this folder, so it stands in for an unreadable one.
        std::fs::create_dir(temp.path().join("a/12:30")).unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        for (op, request, unreadable) in [
            ("glob", json!({"pattern":"**/*.rs","limit":500}), 1),
            (
                "grep",
                json!({"pattern":"wanted","output":"files","limit":2}),
                3,
            ),
        ] {
            let mut request = request;
            let mut found = Vec::new();
            let mut skipped = std::collections::BTreeSet::new();
            loop {
                let page = run(&dir, op, &request, None, false).unwrap();
                let text = String::from_utf8(page.content.unwrap()).unwrap();
                found.extend(text.lines().map(str::to_owned));
                for item in page.data["skipped"].as_array().unwrap() {
                    skipped.insert(item["entry"].as_str().unwrap().to_owned());
                }
                assert_eq!(page.data["truncated"], !page.data["next"].is_null());
                if page.data["next"].is_null() {
                    break;
                }
                request["after"] = page.data["next"].clone();
            }
            assert_eq!(skipped.len(), unreadable, "{skipped:?}");
            found.retain(|path| !["a/large.rs", "a/latin.rs"].contains(&path.as_str()));
            assert_eq!(found, expected);
        }
        let content = json!({"pattern":"wanted","after":"a.rs"});
        assert!(run(&dir, "grep", &content, None, false).is_err());
    }
}
