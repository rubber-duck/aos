//! What a user does on a Stage, and what of it an agent hears.
use super::*;

/// A conversation takes up to 8 KiB as its next prompt.
const PROMPT: usize = 7_500;

/// One thing the user did, ready to be told.
#[derive(Debug)]
pub struct Answer {
    pub id: String,
    pub event: String,
    /// What was picked or typed.
    pub value: Option<Value>,
    /// With a button, everything it was pressed for.
    pub values: Option<Fields>,
    /// Whether this settles what the Stage was asking.
    pub settles: bool,
    /// Set if something on the Stage changed with it.
    pub change: Change,
}

impl Answer {
    fn new(id: &str, event: &str) -> Self {
        Self {
            id: id.into(),
            event: event.into(),
            value: None,
            values: None,
            settles: false,
            change: Change::default(),
        }
    }
    /// The Stage itself went away.
    pub fn closed() -> Self {
        Self::new(ROOT, "closed")
    }
}

/// Several questions, or one that is typed, are sent together. If the agent
/// brought no button for that, the screen adds one, which presses the Stage.
fn submits(tree: &Tree) -> bool {
    let questions: Vec<_> = tree.iter().filter(|(_, e)| asks(e)).collect();
    match questions[..] {
        [] => false,
        [(_, only)] => only.kind() != "choice" || only.is("multiple"),
        _ => true,
    }
}
fn buttons(tree: &Tree) -> bool {
    tree.iter().any(|(_, e)| e.kind() == "button")
}

impl Tree {
    pub fn asks(&self) -> bool {
        self.iter().any(|(_, e)| asks(e) || e.kind() == "button")
    }
    /// The closest group around a button that asks for something.
    fn form(&self, id: &str) -> Vec<String> {
        self.above(id)
            .map(|parent| {
                let mut inside = self.below(parent);
                inside.retain(|id| asks(&self.elements[id]));
                inside
            })
            .find(|questions| !questions.is_empty())
            .unwrap_or_default()
    }
    fn values(&self, questions: &[String]) -> Result<Fields> {
        let mut values = Fields::new();
        for id in questions {
            let element = &self.elements[id];
            let field = match element.kind() {
                "input" => "value",
                _ => "selected",
            };
            match element.fields.get(field) {
                Some(value) => values.insert(id.clone(), value.clone()),
                None if element.kind() == "choice" && !element.is("multiple") => {
                    return Err(format!("Choose an option for {}", element.text("label")));
                }
                None => None,
            };
        }
        Ok(values)
    }
    fn accept(element: &Element, value: &Value) -> Result<Value> {
        let label = element.text("label");
        match element.kind() {
            "choice" => {
                let options = element.fields["options"].as_array().unwrap();
                let picked: Vec<_> = match value {
                    Value::Null => return Ok(Value::Null),
                    Value::Array(picked) if element.is("multiple") => picked.iter().collect(),
                    picked if !element.is("multiple") => vec![picked],
                    _ => return Err(format!("Unknown option for {label}")),
                };
                if picked.iter().any(|p| !options.contains(p)) {
                    return Err(format!("Unknown option for {label}"));
                }
                if !element.is("multiple") {
                    return Ok(value.clone());
                }
                // Keep the order of the options, once each.
                let picked: Vec<_> = options.iter().filter(|o| picked.contains(o)).collect();
                Ok(if picked.is_empty() {
                    Value::Null
                } else {
                    json!(picked)
                })
            }
            "input" => {
                let text = value.as_str().unwrap_or_default().trim();
                match element.text("kind") {
                    _ if text.is_empty() => Ok(Value::Null),
                    "number" => {
                        let n = text.parse::<f64>().ok().filter(|n| n.is_finite());
                        let n = n.ok_or_else(|| format!("Enter a number for {label}"))?;
                        // Write 12, not 12.0, while that is exact.
                        Ok(if n.fract() == 0.0 && n.abs() < 1e15 {
                            json!(n as i64)
                        } else {
                            json!(n)
                        })
                    }
                    "date" if !date(text) => Err(format!("Enter {label} as YYYY-MM-DD")),
                    _ => Ok(json!(text)),
                }
            }
            _ => match value {
                Value::Null => Ok(Value::Null),
                Value::String(row) if !row.is_empty() => Ok(value.clone()),
                _ => Err("Unknown row".into()),
            },
        }
    }

    /// What a user can do to this element itself. A table owns its row picks.
    fn interaction(&self, element: &Element) -> Option<&'static str> {
        match element.kind() {
            "button" => Some("press"),
            "choice" => Some("choose"),
            "table" if asks(element) => Some("choose"),
            "input" => Some("type"),
            "link" => Some("open"),
            "item"
                if !self
                    .get(element.parent())
                    .is_some_and(|p| p.kind() == "table") =>
            {
                Some("open")
            }
            "graph" => Some("focus"),
            _ => None,
        }
    }

    /// A container can listen for children that have yet to be added.
    pub fn check_listener(&self, id: &str, on: &BTreeSet<String>) -> Result<()> {
        let element = self
            .get(id)
            .ok_or_else(|| format!("There is no element {id}"))?;
        let direct = self.interaction(element);
        let supported: &[&str] = match element.kind() {
            ROOT => &["press", "choose", "type", "open", "focus", "closed"],
            "group" if self.in_graph(id) => &["open"],
            "group" => &["press", "choose", "type", "open", "focus"],
            "graph" => &["focus", "open"],
            _ => direct.as_slice(),
        };
        if supported.is_empty() {
            return Err(format!("{id} ({}) has no events", element.kind()));
        }
        if on.is_empty() || on.iter().any(|name| !supported.contains(&name.as_str())) {
            return Err(format!(
                "{id} ({}) supports {}",
                element.kind(),
                supported.join(", ")
            ));
        }
        Ok(())
    }

    /// Something the user did while looking at revision `seen`.
    pub fn act(&mut self, seen: u64, id: &str, event: &str, value: &Value) -> Result<Answer> {
        const CHANGED: &str = "This just changed. Check it and try again.";
        let element = self.elements.get(id).ok_or(CHANGED)?;
        if element.is("disabled") {
            return Err("This is not available right now.".into());
        }
        let allowed = self.interaction(element) == Some(event)
            || (event == "press" && id == ROOT && submits(self));
        if !allowed {
            return Err(format!("A {} cannot do that", element.kind()));
        }
        let mut answer = Answer::new(id, event);
        if event == "press" {
            // Everything that says what the button is for has to be what the
            // user saw. What only reports, such as progress, can move on.
            let around = self.above(id).next().unwrap_or(ROOT);
            let questions = if id == ROOT {
                self.below(ROOT)
                    .into_iter()
                    .filter(|id| asks(&self.elements[id]))
                    .collect()
            } else {
                self.form(id)
            };
            let changed = |id: &String| {
                matches!(self.elements[id].kind(), "text" | "choice" | "input")
                    && self.stale(id, seen)
            };
            if self.stale(id, seen)
                || self.children(around).any(changed)
                || questions.iter().any(changed)
            {
                return Err(CHANGED.into());
            }
            answer.values = Some(self.values(&questions)?);
            answer.settles = true;
            return Ok(answer);
        }
        if self.stale(id, seen) {
            return Err(CHANGED.into());
        }
        if matches!(event, "choose" | "type") {
            let value = Self::accept(element, value)?;
            let field = if event == "type" { "value" } else { "selected" };
            answer.settles =
                event == "choose" && !value.is_null() && !buttons(self) && !submits(self);
            answer.value = Some(value.clone());
            let mut patch = json!({"id":id});
            patch[field] = value;
            match self.update(USER, &json!({"base":self.revision,"set":[patch]}))? {
                Outcome::Applied(change) => answer.change = change,
                Outcome::Conflict(_) => return Err(CHANGED.into()),
            }
        }
        Ok(answer)
    }

    /// Whether whoever opened the Stage hears this without asking for it.
    /// What is sent with a button is not worth telling twice.
    pub fn tells(&self, answer: &Answer) -> bool {
        match answer.event.as_str() {
            "press" | "closed" => true,
            "choose" => answer.settles,
            "open" => self.get(&answer.id).is_some_and(|e| e.kind() == "link"),
            _ => false,
        }
    }

    /// The same in words, for an agent that takes prompts.
    pub fn sentence(&self, address: &str, answer: &Answer) -> String {
        let name = |id: &str| {
            let element = self.elements.get(id);
            let label = element.map_or("", |e| e.text("label"));
            format!("\"{}\"", if label.is_empty() { id } else { label })
        };
        let title = self.root().text("title");
        let did = match answer.event.as_str() {
            "press" if answer.id == ROOT => "sent".into(),
            "press" => format!("pressed {}", name(&answer.id)),
            "choose" => format!("chose for {}", name(&answer.id)),
            "type" => format!("entered {}", name(&answer.id)),
            "open" if self.in_graph(&answer.id) => {
                format!("open {} [{}]", name(&answer.id), answer.id)
            }
            "closed" => "closed it".into(),
            event => format!("{event} {}", name(&answer.id)),
        };
        let mut text = format!("On your Stage \"{title}\" ({address}): {did}");
        let write = |value: &Value| match value {
            Value::String(text) => text.clone(),
            Value::Array(items) => items
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", "),
            Value::Null => "nothing".into(),
            other => other.to_string(),
        };
        if let Some(value) = &answer.value {
            text.push_str(&format!(": {}", write(value)));
        }
        if let Some(values) = &answer.values {
            // In the order the user saw them.
            for id in self.below(ROOT) {
                if let Some(value) = values.get(&id) {
                    let label = match self.elements[&id].text("label") {
                        "" => &id,
                        label => label,
                    };
                    text.push_str(&format!("\n{label}: {}", write(value)));
                }
            }
        }
        // A prompt has to fit into one message, whatever was typed.
        if text.len() > PROMPT {
            let end = (0..=PROMPT).rev().find(|i| text.is_char_boundary(*i));
            text.truncate(end.unwrap_or(0));
            text.push_str("…\nSend stage.read for the rest.");
        }
        text
    }
}
