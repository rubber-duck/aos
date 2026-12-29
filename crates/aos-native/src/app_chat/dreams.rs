//! Private one-way inbox for a future dreaming worker. Each workspace has a
//! single consumer. Read pending/*.json in filename order, unlink only after
//! processing, and use the filename as an idempotency key on retry.
use super::*;
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::Path};

pub(super) fn enqueue(dir: &Path, summary: &Value, messages: &[Value]) -> Result<()> {
    let (ordinal, role, text, event) = match (summary["status"].as_str(), messages) {
        (Some("accepted"), [.., user, _]) => (0, "user", user["prompt"].as_str(), user),
        (Some("completed"), [.., reply]) if reply["status"] == "completed" => {
            if reply["truncated"] == true {
                return Err("Cannot queue a partial reply".into());
            }
            (1, "assistant", reply["text"].as_str(), reply)
        }
        _ => return Ok(()),
    };
    let Some(text) = text.filter(|s| !s.trim().is_empty()) else {
        return Ok(());
    };
    let turn = summary["request"].as_str().ok_or("Missing turn")?;
    let timestamp = event["timestamp"].as_u64().ok_or("Missing timestamp")?;
    let id = format!("{:x}", Sha256::digest(format!("{}:{turn}", summary["id"])));
    let name = format!("{timestamp:020}-{id}-{ordinal}.json");
    // Deliberate allowlist. No tool results, files, activity, context,
    // settings, diagnostics or browser credentials enter this spool.
    let mut record = json!({"chat":summary["id"], "turn":id, "timestamp":timestamp,
                        "role":role, "text":text, "truncated":false});
    if event["spoken"] == true {
        // Written by the voice agent from what it heard.
        record["spoken"] = json!(true);
    }
    fs::create_dir_all(dir).map_err(io)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".writing-")
        .tempfile_in(dir)
        .map_err(io)?;
    writeln!(tmp, "{record}").map_err(io)?;
    tmp.as_file().sync_all().map_err(io)?;
    if let Err(e) = tmp.persist_noclobber(dir.join(name))
        && e.error.kind() != std::io::ErrorKind::AlreadyExists
    {
        return Err(io(e.error));
    }
    #[cfg(unix)]
    fs::File::open(dir).and_then(|d| d.sync_all()).map_err(io)?;
    Ok(())
}
fn io(e: std::io::Error) -> String {
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn never_publishes_a_truncated_preview_as_the_final_answer() {
        let d = tempfile::tempdir().unwrap();
        let summary = json!({"id":"abc","request":"turn","status":"completed"});
        let messages =
            [json!({"status":"completed","text":"prefix","truncated":true,"timestamp":42})];
        assert!(enqueue(d.path(), &summary, &messages).is_err());
        assert_eq!(fs::read_dir(d.path()).unwrap().count(), 0);
    }

    #[test]
    fn only_accepted_input_and_final_text_are_queued_once() {
        let d = tempfile::tempdir().unwrap();
        let mut summary = json!({"id":"abc","request":"turn","title":"private"});
        let mut messages = [
            json!({"prompt":"question","timestamp":123}),
            json!({"status":"completed","text":"answer","timestamp":124,"tools":[{"output":"private file"}]}),
        ];
        for status in [
            "ready",
            "accepted",
            "accepted",
            "streaming",
            "interrupted",
            "conflict",
            "failed",
            "completed",
            "completed",
        ] {
            summary["status"] = json!(status);
            enqueue(d.path(), &summary, &messages).unwrap();
        }
        messages[1]["text"] = json!("");
        messages[1]["timestamp"] = json!(125);
        enqueue(d.path(), &summary, &messages).unwrap();
        let mut files: Vec<_> = fs::read_dir(d.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        files.sort();
        assert_eq!(files.len(), 2);
        for (path, (role, text)) in files
            .iter()
            .zip([("user", "question"), ("assistant", "answer")])
        {
            let item: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
            assert_eq!(item["role"], role);
            assert_eq!(item["text"], text);
            assert!(!item.to_string().contains("private"));
        }
    }
}
