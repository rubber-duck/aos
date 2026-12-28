//! Live keyset pagination. Tokens retain a position, never a record or a grant.
use super::*;
use std::collections::VecDeque;

type Key = (u8, String, String);
#[derive(Default)]
pub(crate) struct Pages(VecDeque<(String, String, Value, Key)>);

pub fn schema(actors: bool) -> Value {
    let field = json!({"type":"string","minLength":1,"maxLength":160});
    let mut fields = json!({"text":field,"prefix":field,"cursor":field,
        "limit":{"type":"integer","minimum":1,"maximum":20}});
    if actors {
        fields["actorType"] = field.clone();
        fields["accepts"] = field;
    }
    schema::object(fields, &[])
}

fn rank(text: &str, names: &[&str], description: &str) -> Option<u8> {
    if text.is_empty() || names.iter().any(|name| name.eq_ignore_ascii_case(text)) {
        return Some(0);
    }
    let words = text.split_whitespace();
    let names = names.join(" ").to_lowercase();
    if words.clone().all(|word| names.contains(word)) {
        return Some(1);
    }
    let description = description.to_lowercase();
    words
        .into_iter()
        .all(|word| names.contains(word) || description.contains(word))
        .then_some(2)
}
fn short(s: &str) -> String {
    s.chars().take(240).collect()
}
fn field<'a>(p: &'a Value, name: &str) -> &'a str {
    p[name].as_str().unwrap_or_default()
}

impl Pages {
    fn page(&mut self, caller: &str, p: &Value, rows: BTreeMap<Key, Value>) -> Result<Value> {
        let mut query = p.clone();
        let cursor = query.as_object_mut().unwrap().remove("cursor");
        let start = match cursor {
            None => std::ops::Bound::Unbounded,
            Some(token) => {
                let (_, _, _, key) = self
                    .0
                    .iter()
                    .find(|(t, c, q, _)| token == *t && c == caller && q == &query)
                    .ok_or("Unknown, expired or mismatched search cursor")?;
                std::ops::Bound::Excluded(key.clone())
            }
        };
        let limit = p["limit"].as_u64().unwrap_or(5) as usize;
        let mut results = vec![];
        let mut last = None;
        let mut next = None;
        let mut bytes = 0;
        for (key, row) in rows.range((start, std::ops::Bound::Unbounded)) {
            bytes += row.to_string().len() + 1;
            if results.len() == limit || bytes > 48 * 1024 {
                let key = last.ok_or("Search entry too large")?;
                let mut random = [0; 16];
                getrandom::fill(&mut random).map_err(|e| e.to_string())?;
                let token = format!("{:032x}", u128::from_le_bytes(random));
                if self.0.len() >= 512 {
                    self.0.pop_front();
                }
                self.0
                    .push_back((token.clone(), caller.to_owned(), query, key));
                next = Some(token);
                break;
            }
            results.push(row);
            last = Some(key.clone());
        }
        Ok(json!({"matches":results,"cursor":next}))
    }

    pub(super) fn actors(&mut self, host: &Host, caller: &str, p: &Value) -> Result<Value> {
        let mut rows = BTreeMap::new();
        let text = field(p, "text").trim().to_lowercase();
        for r in host.records() {
            let resource = host.authorization.resource(&r.actor);
            if !["discover", "describe"].iter().all(|action| {
                host.authorization
                    .check(caller, action, &resource.id)
                    .allowed()
            }) {
                continue;
            }
            let d = &r.description;
            let name = &r.actor.address;
            let kind = field(d, "actorType");
            if !name.starts_with(field(p, "prefix"))
                || p.get("actorType").is_some_and(|t| t != kind)
            {
                continue;
            }
            let description = field(d, "description");
            let mut best = None;
            if let Some(messages) = d["messages"].as_object() {
                for (action, def) in messages {
                    if !def["directions"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|v| v == "incoming"))
                        || p.get("accepts").is_some_and(|a| a != action)
                    {
                        continue;
                    }
                    let summary = field(def, "description");
                    if let Some(score) = rank(&text, &[action], summary) {
                        let candidate = (score, action, summary);
                        if best.is_none_or(|old| candidate < old) {
                            best = Some(candidate);
                        }
                    }
                }
            }
            let mut row =
                json!({"actor":r.actor,"actorType":kind,"description":short(description)});
            let general = rank(&text, &[name, kind], description);
            let score = if let Some((score, action, summary)) = best.filter(|(s, _, _)| {
                p.get("accepts").is_some() || (!text.is_empty() && general.is_none_or(|g| *s <= g))
            }) {
                row["action"] = json!(action);
                row["summary"] = json!(short(summary));
                if let Some(example) = d["messages"][action]["schema"]["examples"]
                    .get(0)
                    .filter(|v| v.to_string().len() <= 512)
                {
                    row["example"] = example.clone();
                }
                score
            } else if let Some(score) = general.filter(|_| p.get("accepts").is_none()) {
                score
            } else {
                continue;
            };
            rows.insert((score, name.clone(), r.actor.id), row);
        }
        self.page(caller, p, rows)
    }

    pub(crate) fn packages(&mut self, caller: &str, p: &Value, catalog: &Value) -> Result<Value> {
        static QUERY: std::sync::LazyLock<jsonschema::Validator> = std::sync::LazyLock::new(|| {
            jsonschema::validator_for(&schema(false)).expect("package search schema")
        });
        if !QUERY.is_valid(p) {
            return Err("Invalid package search".into());
        }
        let mut rows = BTreeMap::new();
        let text = field(p, "text").trim().to_lowercase();
        for package in catalog.as_array().ok_or("Invalid catalog")? {
            let name = field(package, "name");
            let version = field(package, "version");
            let description = field(package, "description");
            for export in package["exports"]
                .as_object()
                .ok_or("Missing exports")?
                .keys()
            {
                let import = format!("{name}{}", export.trim_start_matches('.'));
                if import.starts_with(field(p, "prefix"))
                    && let Some(score) = rank(&text, &[&import], description)
                {
                    rows.insert(
                        (score, import.clone(), format!("{name}@{version}")),
                        json!({
                            "import":import,
                            "name":name,
                            "version":version,
                            "description":short(description)
                        }),
                    );
                }
            }
        }
        self.page(caller, p, rows)
    }
}
