//! Bounded public summaries. Correlation IDs and raw results stay on the server.
use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct ToolLog {
    calls: Vec<(Value, Value)>,
    omitted: bool,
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
            .iter_mut()
            .find(|(key, call)| key == id && call["name"] == tool && call["status"] == "running");
        let call = if let Some((_, call)) = pending {
            call
        } else {
            if self.calls.len() >= 32 {
                self.omitted = true;
                return true;
            }
            self.calls
                .push((id.clone(), json!({"name":tool,"status":"running"})));
            &mut self.calls.last_mut().unwrap().1
        };
        if result {
            call["status"] = json!(
                if data["operationFailed"] == true || data["success"] == false {
                    "failed"
                } else if data["success"] == true {
                    "completed"
                } else {
                    "unknown"
                }
            );
            for field in ["elapsedMs", "resultBytes"] {
                if let Some(n) = data[field].as_u64() {
                    call[field] = json!(n);
                }
            }
        }
        true
    }

    pub(super) fn attach(&self, mut reply: Value) -> Value {
        if !self.calls.is_empty() {
            let finished = reply["status"] != "streaming";
            reply["tools"] = Value::Array(
                self.calls
                    .iter()
                    .map(|(_, call)| {
                        let mut summary = call.clone();
                        if finished && summary["status"] == "running" {
                            summary["status"] = json!("unknown");
                        }
                        summary
                    })
                    .collect(),
            );
            if self.omitted {
                reply["toolsTruncated"] = json!(true);
            }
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
                &json!({"tool":"lookup","callId":id,"arguments":"secret"}),
            );
        }
        log.observe(
            "p.tool-result",
            &json!({"tool":"lookup","callId":"other","success":true,
            "operationFailed":true,"elapsedMs":45,"resultBytes":12,"result":"secret"}),
        );
        let live = log.attach(json!({"status":"streaming"}));
        assert_eq!(live["tools"][0]["status"], "running");
        let done = log.attach(json!({"status":"completed"}));
        assert_eq!(
            done["tools"],
            json!([
                {"name":"lookup","status":"unknown"},
                {"name":"lookup","status":"failed","elapsedMs":45,"resultBytes":12}
            ])
        );
        assert!(!log.observe("p.tool-request", &json!({"tool":"bad\nname","callId":8})));
        for i in 0..50 {
            log.observe(
                "p.tool-result",
                &json!({"tool":"fetch","callId":i,"success":true}),
            );
        }
        let done = log.attach(json!({"status":"completed"}));
        assert_eq!(done["tools"].as_array().unwrap().len(), 32);
        assert_eq!(done["toolsTruncated"], true);
    }
}
