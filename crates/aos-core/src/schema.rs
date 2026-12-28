//! Language-independent JSON Schemas for common protocol and actor payloads.
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object", "properties":properties, "required":required, "additionalProperties":false})
}
pub fn stream_ref() -> Value {
    object(json!({"name":{"type":"string","minLength":1}}), &["name"])
}
pub fn actor_ref() -> Value {
    object(
        json!({"id":{"type":"string","minLength":1},"address":{"type":"string","minLength":1}}),
        &["id", "address"],
    )
}
pub fn description_schema() -> Value {
    json!({
        "$schema":"https://json-schema.org/draft/2020-12/schema",
        "type":"object", "additionalProperties":false,
        "required":["actorType","description","protocolVersion","messages"],
        "properties":{
            "actorType":{"type":"string","minLength":1},
            "description":{"type":"string","minLength":1},
            "protocolVersion":{"const":crate::PROTOCOL_VERSION},
            "messages":{
                "type":"object", "minProperties":1,
                "propertyNames":{"minLength":1},
                "additionalProperties":{
                    "type":"object","additionalProperties":false,"required":["directions","schema"],
                    "properties":{
                        "directions":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["incoming","outgoing"]}},
                        "schema":{"type":["object","boolean"]},
                        "description":{"type":"string"}
                    }
                }
            }
        }
    })
}
pub fn definition(directions: &[&str], schema: Value, description: &str) -> Value {
    json!({"directions":directions,"schema":schema,"description":description})
}
pub fn activity_schema() -> Value {
    object(
        json!({
            "phase":{"type":"string"},"detail":{"type":"string"},
            "requester":actor_ref(),"request":{"type":"string"},
            "entry":{"type":["string","null"]},"data":{}
        }),
        &["phase", "detail", "request", "entry"],
    )
}
pub fn state_delta_schema() -> Value {
    object(
        json!({"baseRevision":{"type":"integer","minimum":0},"revision":{"type":"integer","minimum":1},"set":{"type":"object"},"remove":{"type":"array","items":{"type":"string"},"uniqueItems":true}}),
        &["baseRevision", "revision", "set", "remove"],
    )
}
pub fn description(actor_type: &str, text: &str, extra: BTreeMap<String, Value>) -> Value {
    let mut messages = BTreeMap::new();
    for kind in ["get-state", "health"] {
        messages.insert(
            kind.to_owned(),
            definition(
                &["incoming"],
                object(json!({}), &[]),
                "Standard actor request",
            ),
        );
    }
    messages.insert(
        "state".into(),
        definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Actor-owned inspectable view; not a checkpoint",
        ),
    );
    messages.insert(
        "healthy".into(),
        definition(
            &["outgoing"],
            object(
                json!({"status":{"enum":["ok","degraded"]},"detail":{"type":"string"}}),
                &["status", "detail"],
            ),
            "Actor-owned health",
        ),
    );
    messages.insert("error".into(), definition(&["outgoing"], object(json!({"code":{"type":"string"},"message":{"type":"string"},"origin":{"enum":["actor","host"]}}), &["code","message","origin"]), "Reported failure, not rollback"));
    messages.insert(
        "state-changed".into(),
        definition(
            &["outgoing"],
            state_delta_schema(),
            "Changed inspection fields, with base/new revisions; get-state resynchronizes gaps",
        ),
    );
    messages.extend(extra);
    json!({"actorType":actor_type,"description":text,"protocolVersion":crate::PROTOCOL_VERSION,"messages":messages})
}

/// One immutable snapshot per registration version. Only its public JSON
/// crosses the wire. Clones of the registration share the validators.
#[derive(Debug, serde::Serialize)]
#[serde(transparent)]
pub struct CompiledDescription {
    json: Value,
    #[serde(skip)]
    incoming: BTreeMap<String, jsonschema::Validator>,
}
impl std::ops::Deref for CompiledDescription {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.json
    }
}
impl CompiledDescription {
    pub fn compile(json: Value) -> Result<std::sync::Arc<Self>, String> {
        validate_description(&json)?;
        let mut incoming = BTreeMap::new();
        for (name, entry) in json["messages"].as_object().unwrap() {
            // validator_for checks the metaschema, including for outgoing
            // declarations. Only incoming messages need a retained validator.
            let validator = jsonschema::validator_for(&entry["schema"])
                .map_err(|e| format!("invalid payload schema for {name}: {e}"))?;
            if entry["directions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|d| d == "incoming")
            {
                incoming.insert(name.clone(), validator);
            }
        }
        Ok(std::sync::Arc::new(Self { json, incoming }))
    }
    pub fn json(&self) -> &Value {
        &self.json
    }
    pub fn accepts(&self, kind: &str) -> bool {
        self.incoming.contains_key(kind)
    }
    pub fn validate(&self, kind: &str, payload: &Value) -> Result<(), String> {
        let validator = self
            .incoming
            .get(kind)
            .ok_or_else(|| format!("unsupported incoming message: {kind}"))?;
        if !validator.is_valid(payload) {
            return Err("payload does not match the message JSON Schema".into());
        }
        Ok(())
    }
}

pub fn validate_description(value: &Value) -> Result<(), String> {
    static DESCRIPTION: std::sync::LazyLock<jsonschema::Validator> =
        std::sync::LazyLock::new(|| {
            jsonschema::validator_for(&description_schema())
                .expect("built-in actor description schema")
        });
    if !DESCRIPTION.is_valid(value) || value.to_string().len() > 32 * 1024 {
        return Err("invalid or oversized actor description".into());
    }
    Ok(())
}

/// Extend the application declaration before compiling and cataloguing actions.
pub fn runtime_controls(mut d: Value) -> Result<Value, String> {
    let messages = d
        .get_mut("messages")
        .and_then(Value::as_object_mut)
        .ok_or("missing messages")?;
    if messages.is_empty() {
        return Err("missing messages".into());
    }
    let reserved = messages
        .iter()
        .filter(|(k, _)| k.starts_with('_'))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect::<BTreeMap<_, _>>();
    messages.retain(|k, _| !k.starts_with('_'));
    for k in crate::observation::ACTIONS {
        let schema = if k == "_unobserve" {
            object(json!({"watch":{"type":"string","minLength":1}}), &["watch"])
        } else {
            object(json!({"filter":{"type":"object"}}), &[])
        };
        messages.insert(
            k.into(),
            definition(
                &["incoming"],
                schema,
                match k {
                    "_observe.state" => "Observe public state changes. Requires get-state.",
                    "_observe.activity" => "Observe application events and their public details.",
                    "_observe.metrics" => {
                        "Read cumulative counters, timing distributions and inbox pressure."
                    }
                    "_observe.traces" => {
                        "Observe message identities, participants, timings and outcomes."
                    }
                    "_observe.logs" => "Read structured logs and actor-supplied attributes.",
                    _ => "Release your own watch by ID.",
                },
            ),
        );
    }
    for k in ["_observed", "_unobserved", "_observation"] {
        messages.insert(
            k.into(),
            definition(
                &["outgoing"],
                json!({"type":"object"}),
                "Host-authenticated observation output",
            ),
        );
    }
    if reserved.iter().any(|(k, v)| messages.get(k) != Some(v)) {
        return Err("reserved system message".into());
    }
    Ok(d)
}
