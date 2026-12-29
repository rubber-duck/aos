//! What an agent did, one bounded phrase for each call. The agent puts the
//! phrase together from an allow-list. Arguments, results and correlation IDs
//! stay on the server.
use serde_json::{Value, json};

const CALLS: usize = 32;
/// Leaves room for the reply and the queue in one envelope.
const WORDS: usize = 96;

struct Call {
    id: Value,
    name: String,
    now: String,
    did: String,
    /// What it says if it did not work.
    not: String,
    kind: &'static str,
    status: &'static str,
    elapsed: Option<u64>,
    reason: Option<&'static str>,
}
#[derive(Default)]
pub(super) struct ToolLog {
    calls: Vec<Call>,
    omitted: usize,
    /// How many steps of this turn are over, also those that are not kept.
    finished: usize,
}

/// Control characters, and those that change direction or take no space.
fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{180e}'
            | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}'
            | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}')
}
/// One line of plain text with at most `limit` characters.
pub(super) fn line(text: &str, limit: usize) -> String {
    let words = text
        .split(|c: char| c.is_whitespace() || hidden(c))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    match words.char_indices().nth(limit) {
        None => words,
        Some(_) => {
            let cut: String = words.chars().take(limit - 1).collect();
            format!("{}…", cut.trim_end())
        }
    }
}

/// Words for an agent that sends none, from the name of the tool alone.
fn fallback(tool: &str) -> (String, String, &'static str) {
    let (now, did, kind) = match tool {
        "aos_discover" | "aos_describe" | "aos_list_roles" | "aos_role_status" => {
            ("Looks around", "Looked around", "look")
        }
        "aos_send" => ("Sends a message", "Sent a message", "ask"),
        "aos_receive" | "aos_accept_messages" => {
            ("Waits for an answer", "Waited for an answer", "look")
        }
        "aos_request_role" => ("Asks for access", "Asked for access", "ask"),
        "aos_list_skills" | "aos_read_skill" => ("Reads a guide", "Read a guide", "read"),
        "aos_view_image" => ("Looks at an image", "Looked at an image", "read"),
        "aos_update_work" => ("Notes its progress", "Noted its progress", "note"),
        "read_file" | "read_files" => ("Reads files", "Read files", "read"),
        "write_file" | "edit_file" => ("Edits a file", "Edited a file", "edit"),
        _ if tool.starts_with("process_") => ("Runs a command", "Ran a command", "run"),
        _ => {
            let name = line(
                &tool
                    .trim_start_matches("aos_")
                    .replace(['_', '.', '-'], " "),
                40,
            );
            return (format!("Uses {name}"), format!("Used {name}"), "ask");
        }
    };
    (now.into(), did.into(), kind)
}
fn kind(name: &Value) -> Option<&'static str> {
    ["look", "read", "ask", "edit", "run", "note"]
        .into_iter()
        .find(|kind| name == kind)
}
const LATE: &str = "No answer in time";
/// The only words about a failure. Its message can quote what was sent.
fn reason(code: &Value) -> Option<&'static str> {
    Some(match code.as_str()? {
        "denied" => "No access",
        "timeout" => LATE,
        "missing" => "Not found",
        "invalid" => "Not accepted",
        "exit" => "Ended with an error",
        _ => return None,
    })
}

impl Call {
    fn new(id: &Value, tool: &str, step: &Value) -> Self {
        let words =
            |name: &str| Some(line(step[name].as_str()?, WORDS)).filter(|text| !text.is_empty());
        let (now, did, kind) = match (words("now"), words("did"), kind(&step["kind"])) {
            (Some(now), Some(did), Some(kind)) => (now, did, kind),
            _ => fallback(tool),
        };
        let not = words("not").unwrap_or_else(|| did.clone());
        Self {
            id: id.clone(),
            name: tool.into(),
            now,
            did,
            not,
            kind,
            status: "running",
            elapsed: None,
            reason: None,
        }
    }
    fn public(&self, turn: &Value) -> Value {
        // Without a result nobody knows whether it had an effect. The outcome
        // of a turn that was stopped can arrive before that of its last call.
        let status = match (self.status, turn.as_str()) {
            ("running", Some("streaming")) => "running",
            ("running", Some("stopped")) => "stopped",
            ("running", _) => "unknown",
            (status, _) => status,
        };
        let text = match status {
            "running" => &self.now,
            // Without an answer in time it may have worked.
            "failed" if self.reason != Some(LATE) => &self.not,
            _ => &self.did,
        };
        let mut call = json!({"name":self.name,"kind":self.kind,"status":status,"text":text});
        if let Some(ms) = self.elapsed {
            call["elapsedMs"] = json!(ms);
        }
        if let Some(reason) = self.reason {
            call["reason"] = json!(reason);
        }
        call
    }
}

impl ToolLog {
    pub(super) fn observe(&mut self, phase: &str, data: &Value) -> bool {
        let result = phase.ends_with(".tool-result");
        if !result && !phase.ends_with(".tool-request") {
            return false;
        }
        let Some(tool) = data["tool"].as_str().filter(|name| {
            !name.is_empty()
                && name.len() <= 64
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        }) else {
            return false;
        };
        let id = &data["callId"];
        if !(id.is_number() || id.as_str().is_some_and(|s| s.len() <= 256)) {
            return false;
        }
        // Providers may reuse call ids on later turns. Match only outstanding
        // requests and tolerate a missing request on the best-effort stream.
        let pending = self
            .calls
            .iter()
            .position(|call| &call.id == id && call.name == tool && call.status == "running");
        let index = pending.unwrap_or_else(|| {
            self.make_room();
            self.calls.push(Call::new(id, tool, &data["step"]));
            self.calls.len() - 1
        });
        if result {
            let call = &mut self.calls[index];
            call.status = if data["reason"] == "stopped" {
                "stopped"
            } else if data["operationFailed"] == true
                || data["success"] == false
                || data["reason"] == "exit"
            {
                "failed"
            } else if data["success"] == true {
                "completed"
            } else {
                "unknown"
            };
            if call.status == "failed" {
                call.reason = reason(&data["reason"]);
            }
            call.elapsed = data["elapsedMs"].as_u64();
            // A note about progress is not a step.
            self.finished += usize::from(call.kind != "note");
        }
        true
    }

    /// The latest steps matter most, and so does everything that failed.
    fn make_room(&mut self) {
        if self.calls.len() < CALLS {
            return;
        }
        let oldest = |wanted: fn(&Call) -> bool| self.calls.iter().position(wanted);
        let index = oldest(|call| !matches!(call.status, "running" | "failed"))
            .or_else(|| oldest(|call| call.status != "running"))
            .unwrap_or(0);
        self.calls.remove(index);
        self.omitted += 1;
    }

    /// The step it is on now. Several can run at once, so take the latest.
    pub(super) fn running(&self) -> Option<&str> {
        let mut calls = self.calls.iter().rev();
        calls
            .find(|call| call.status == "running" && call.kind != "note")
            .map(|call| call.now.as_str())
    }

    pub(super) fn attach(&self, mut reply: Value) -> Value {
        if !self.calls.is_empty() {
            let turn = &reply["status"];
            reply["tools"] = self.calls.iter().map(|c| c.public(turn)).collect();
            if self.omitted > 0 {
                reply["toolsOmitted"] = json!(self.omitted);
            }
            reply["steps"] = json!(self.finished);
        }
        reply
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interleaved_calls_are_correlated_and_only_public_fields_survive() {
        let mut log = ToolLog::default();
        for id in ["private", "other"] {
            log.observe(
                "p.tool-request",
                &json!({"tool":"aos_send","callId":id,"arguments":"secret","step":
                    {"now":"Asks Jobs to run","did":"Asked Jobs to run","kind":"ask","payload":"secret"}}),
            );
        }
        log.observe(
            "p.tool-result",
            &json!({"tool":"aos_send","callId":"other","success":true,"reason":"denied",
            "operationFailed":true,"elapsedMs":45,"resultBytes":12,"result":"secret"}),
        );
        let live = log.attach(json!({"status":"streaming"}));
        assert_eq!(live["tools"][0]["status"], "running");
        assert_eq!(live["tools"][0]["text"], "Asks Jobs to run");
        assert_eq!(log.running(), Some("Asks Jobs to run"));
        // Only what is over counts as a step.
        assert_eq!(live["steps"], 1);
        let done = log.attach(json!({"status":"completed"}));
        assert_eq!(
            done["tools"],
            json!([
                {"name":"aos_send","kind":"ask","status":"unknown","text":"Asked Jobs to run"},
                {"name":"aos_send","kind":"ask","status":"failed","text":"Asked Jobs to run",
                 "elapsedMs":45,"reason":"No access"}
            ])
        );
        // What did not work is told as that, unless it may have worked.
        for (id, reason) in [("fourth", "invalid"), ("fifth", "timeout")] {
            let step = json!({"now":"Edits a.rs","did":"Edited a.rs","not":"Could not edit a.rs","kind":"edit"});
            let call = json!({"tool":"edit_file","callId":id,"step":step});
            log.observe("p.tool-request", &call);
            log.observe(
                "p.tool-result",
                &json!({"tool":"edit_file","callId":id,"success":false,"reason":reason}),
            );
        }
        let edits = log.attach(json!({"status":"completed"}));
        assert_eq!(edits["tools"][2]["text"], "Could not edit a.rs");
        assert_eq!(edits["tools"][3]["text"], "Edited a.rs");
        log.calls.truncate(2);
        // A reason that is not on the list can quote what was sent.
        log.observe(
            "p.tool-result",
            &json!({"tool":"aos_send","callId":"third","operationFailed":true,
                "reason":"token hunter2 refused"}),
        );
        let refused = log.attach(json!({"status":"completed"}));
        assert_eq!(refused["tools"][2]["status"], "failed");
        assert_eq!(refused["tools"][2].get("reason"), None);
        assert!(!refused.to_string().contains("hunter2"));
        let stopped = log.attach(json!({"status":"stopped"}));
        assert_eq!(stopped["tools"][0]["status"], "stopped");
        assert_eq!(stopped["tools"][1]["status"], "failed");
        assert!(!log.observe("p.tool-request", &json!({"tool":"bad\nname","callId":8})));
    }

    #[test]
    fn a_long_turn_keeps_its_failures_and_its_latest_steps() {
        let mut log = ToolLog::default();
        for i in 0..50 {
            log.observe(
                "p.tool-result",
                &json!({"tool":"fetch","callId":i,"success":i != 0,"elapsedMs":i}),
            );
        }
        let done = log.attach(json!({"status":"completed"}));
        let calls = done["tools"].as_array().unwrap();
        assert_eq!(calls.len(), CALLS);
        assert_eq!(calls[0]["status"], "failed");
        assert_eq!(calls[1]["elapsedMs"], 19);
        assert_eq!(calls[31]["elapsedMs"], 49);
        assert_eq!(done["toolsOmitted"], 18);
        assert_eq!(done["steps"], 50);
    }

    #[test]
    fn words_are_bounded_again_and_an_older_agent_gets_some() {
        let mut log = ToolLog::default();
        let step = json!({"now":format!("Runs\u{202e} it\n{}", "x".repeat(400)),"did":"Ran it","kind":"run"});
        log.observe(
            "p.tool-request",
            &json!({"tool":"process_start","callId":1,"step":step}),
        );
        let words = log.running().unwrap();
        assert!(words.starts_with("Runs it x") && words.chars().count() <= WORDS);
        // No step, or one with something missing.
        for (id, step) in [(2, Value::Null), (3, json!({"now":"Hi","kind":"other"}))] {
            log.observe(
                "p.tool-request",
                &json!({"tool":"aos_send","callId":id,"step":step}),
            );
            assert_eq!(log.running(), Some("Sends a message"));
        }
        log.observe("p.tool-request", &json!({"tool":"brand_new","callId":4}));
        assert_eq!(log.running(), Some("Uses brand new"));
        // A note about progress is not a step worth showing.
        log.observe(
            "p.tool-request",
            &json!({"tool":"aos_update_work","callId":5}),
        );
        assert_eq!(log.running(), Some("Uses brand new"));
        log.observe(
            "p.tool-result",
            &json!({"tool":"aos_update_work","callId":5,"success":true}),
        );
        assert_eq!(log.attach(json!({"status":"streaming"}))["steps"], 0);
        log.observe(
            "p.tool-result",
            &json!({"tool":"brand_new","callId":4,"success":false,"reason":"stopped"}),
        );
        let done = log.attach(json!({"status":"stopped"}));
        assert_eq!(done["tools"][3]["status"], "stopped");
        assert!(done["tools"][3]["reason"].is_null());
    }
}
