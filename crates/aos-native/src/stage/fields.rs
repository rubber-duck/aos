//! What the fields of an element can hold. The messages of a Stage publish
//! this, and every element is checked against it, however deep it was nested.
//! The viewers rely on it.
use super::Fields;
use crate::runtime::Result;
use aos_core::schema;
use jsonschema::{Validator, error::ValidationErrorKind};
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, sync::LazyLock};

type Rules = BTreeMap<String, Validator>;

/// One element as a message gives it. Null clears a field.
pub fn element() -> Value {
    let text = |note: &str| json!({"type":"string","description":note});
    let maybe = |note: &str| json!({"type":["string","null"],"description":note});
    let flag = |note: &str| json!({"type":["boolean","null"],"description":note});
    let texts = || json!({"type":"array","items":{"type":"string"}});
    let layout = json!({"type":["object","null"],"additionalProperties":false,
        "description":"graph: comes from the annotations in its Mermaid","properties":{
            "layers":{"type":"array","items":schema::object(json!({
                "id":{"type":"string"},"label":{"type":"string"},"members":texts()}), &["id","members"])},
            "rows":{"type":"array","items":{"type":"array","minItems":1,"items":{"type":"string"}}},
            "order":texts(),"hubs":texts(),
            "spacing":{"type":"number","minimum":1},
            "links":{"enum":["auto","all","bundled"]}}});
    let steps = |least: u8, note: &str| json!({"type":["integer","null"],"minimum":least,"description":note});
    let links = json!({"type":["array","null"],
        "description":"item in a graph: the nodes it points to, by ID or with a label and a style",
        "items":{"type":["string","object"],"required":["id"],"additionalProperties":false,"properties":{
            "id":{"type":"string"},"label":{"type":"string"},"dotted":{"type":"boolean"},
            "arrow":{"enum":["forward","both","none"],"description":"forward if left out"},
            "state":{"enum":["busy","error",null],"description":"busy while something runs over it, error if that failed"}}}});
    let mut all = json!({
        "type":"object","required":["id"],
        "properties":{
            "id":text("Your own name for it, unique on this Stage"),
            "type":text("group, item, text, link, image, button, choice, input, progress, table or graph. A new element needs it"),
            "label":text("What it says. One line of text"),
            "in":maybe("The group it belongs to. Null moves it to the top"),
            "after":maybe("The element before it. Null makes it the first"),
            "children":{"type":"array","items":{"type":"object"},"description":"Elements inside it, nested"},
            "attention":flag("The user must not miss this"),
            "disabled":flag("It cannot be used right now"),
            "emphasis":{"enum":["high","low",null],"description":"Highlight or mute a graph node"},
            "size":{"enum":["small","medium","large",null],"description":"On a graph, its available space. On an item in a graph, its block and label size"},
            "arrange":{"enum":["column","row","grid",null],"description":"How a group places its children"},
            "press":{"enum":["working","done","failed",null],"description":"button, choice: what came of the last press. Use the ID stage for the form that the screen sends. A new label counts as done"},
            "reason":maybe("With failed: why, in a few words"),
            "status":maybe("item, progress: a few words"),
            "detail":maybe("item: a second line"),
            "kind":maybe("item: what it is, in your own word. In a graph a figure of it stands on the block for words such as service, server, database, store, queue, cache, file, api, gateway, actor, agent, model, user, tool, sound, video, message, event, clock, lock, browser, phone, code or chart. Without it the last word of the label counts, and plain is a block without a figure. input: text, number or date"),
            "target":maybe("link: where it leads"),
        }
    });
    let mut more = json!({
            "options":{"type":"array","items":{"type":"string"},"description":"choice"},
            "multiple":flag("choice: several can be picked"),
            "selected":{"type":["string","boolean","array","null"],"items":{"type":"string"},"description":"choice, table: what is picked. item: true for the current one"},
            "value":{"type":["string","number","null"],"description":"progress: 0 to 1, or none while unknown. input: what was typed"},
            "done":steps(0, "progress: finished steps, instead of value"),
            "total":steps(1, "progress: all steps, if you know them"),
            "running":flag("progress: a step runs now"),
            "failed":flag("progress: a step has failed"),
            "placeholder":maybe("input"),
            "columns":{"type":"array","items":{"type":"string"},"description":"table"},
            "cells":{"type":["array","null"],"items":{"type":"string"},"description":"item in a table: one row"},
            "source":{"type":["object","null"],"properties":{"actor":{"type":"string"},"query":{"type":"object"}},
                "required":["actor"],"additionalProperties":false},
            "select":flag("table: a row can be picked"),
            "graph":text("Mermaid. Nodes become items named graph/node. Example annotations on separate lines are %% @kind database: A, %% @size large: A and %% @emphasis high: A, B"),
            "direction":{"enum":["LR","RL","TD","TB","BT",null],"description":"graph: comes from its Mermaid"},
            "layout":layout,
            "to":links,
            "shape":{"enum":["box","round","diamond","cylinder","circle",null],"description":"item in a graph: its block. A kind has one of its own"},
            "state":{"enum":["busy","attention","error","done",null],"description":"item in a graph: it works, waits for the user, failed or is done"}
    });
    let more = more.as_object_mut().unwrap();
    all["properties"].as_object_mut().unwrap().append(more);
    all
}

fn rules(object: &Value) -> Rules {
    let rule = |(name, rule): (&String, &Value)| {
        let rule = jsonschema::validator_for(rule).expect("the rule of a field");
        (name.clone(), rule)
    };
    let all = object["properties"].as_object().into_iter().flatten();
    all.map(rule).collect()
}
static FIELDS: LazyLock<Rules> = LazyLock::new(|| rules(&element()));
static LINK: LazyLock<Rules> = LazyLock::new(|| rules(&element()["properties"]["to"]["items"]));

/// Name the first field that does not hold what it can.
pub fn check(fields: &Fields) -> Result<()> {
    for (name, value) in fields {
        if let Some(rule) = FIELDS.get(name)
            && let Err(error) = rule.validate(value)
        {
            let why = match error.kind() {
                // All of them, so that the agent can pick one.
                ValidationErrorKind::Enum { options } => {
                    let options = options.as_array().into_iter().flatten();
                    let options: Vec<_> = options.filter_map(Value::as_str).collect();
                    format!("Use {}", options.join(", "))
                }
                _ => error.masked_with("it").to_string(),
            };
            return Err(format!("{name}{}: {why}", error.instance_path()));
        }
    }
    Ok(())
}

/// A message is checked as a whole before it is read, which only says that
/// something is wrong with it. Say what, if it is one of the elements.
pub fn explain(payload: &Value) -> Option<String> {
    let lists = ["elements", "replace", "set"].map(|name| payload[name].as_array());
    lists.into_iter().flatten().flatten().find_map(|element| {
        let error = check(element.as_object()?).err()?;
        Some(format!(
            "{}: {error}",
            element["id"].as_str().unwrap_or("?")
        ))
    })
}

/// Keep what fits. A viewer writes a number like text, so it stays as text.
fn keep(rules: &Rules, fields: &mut Map<String, Value>) {
    fn text(value: &Value) -> Value {
        match value {
            Value::Number(n) => json!(n.to_string()),
            Value::Array(items) => items.iter().map(text).collect(),
            other => other.clone(),
        }
    }
    fields.retain(|name, value| {
        let Some(rule) = rules.get(name) else {
            return true;
        };
        if !rule.is_valid(value) {
            *value = text(value);
        }
        rule.is_valid(value)
    });
}
/// Leave out what an earlier version accepted and no viewer can draw, and keep
/// the rest. `node` says whether a link can lead to an element.
pub fn mend(fields: &mut Fields, node: impl Fn(&str) -> bool) {
    if let Some(Value::Array(links)) = fields.get_mut("to") {
        links.retain(|link| target(link).is_some_and(&node));
        for link in links.iter_mut().filter_map(Value::as_object_mut) {
            link.retain(|name, _| LINK.contains_key(name));
            keep(&LINK, link);
        }
    }
    keep(&FIELDS, fields);
}
/// Where a link leads.
pub fn target(link: &Value) -> Option<&str> {
    link.as_str().or(link["id"].as_str())
}
