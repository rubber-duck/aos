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
        &["phase", "detail", "requester", "request", "entry"],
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
    for kind in ["get-state", "health", "subscribe", "unsubscribe"] {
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
    messages.insert(
        "subscribed".into(),
        definition(
            &["outgoing"],
            object(json!({"active":{"type":"boolean"}}), &["active"]),
            "Feed readiness; no initial snapshot",
        ),
    );
    messages.insert(
        "unsubscribed".into(),
        definition(
            &["outgoing"],
            object(json!({"active":{"type":"boolean"}}), &["active"]),
            "Feed removal complete",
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

/// Portable structural validation; native registration additionally validates
/// each payload schema against the JSON Schema metaschema.
pub fn validate_description(value: &Value) -> Result<(), String> {
    use serde::Deserialize;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Description {
        actor_type: String,
        description: String,
        protocol_version: String,
        messages: BTreeMap<String, Definition>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Definition {
        directions: Vec<String>,
        schema: Value,
        description: Option<String>,
    }
    let description: Description =
        serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
    if description.actor_type.is_empty()
        || description.description.is_empty()
        || description.protocol_version != crate::PROTOCOL_VERSION
        || description.messages.is_empty()
        || value.to_string().len() > 32 * 1024
    {
        return Err("invalid or oversized actor description".into());
    }
    for (name, definition) in description.messages {
        if name.is_empty()
            || definition.directions.is_empty()
            || definition.directions.len() > 2
            || definition
                .directions
                .iter()
                .any(|d| d != "incoming" && d != "outgoing")
            || (definition.directions.len() == 2
                && definition.directions[0] == definition.directions[1])
            || (!definition.schema.is_boolean() && !definition.schema.is_object())
        {
            return Err("invalid message definition".into());
        }
        let _ = definition.description;
    }
    Ok(())
}
