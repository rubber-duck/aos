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

fn buttons(tree: &Tree) -> bool {
    tree.iter().any(|(_, e)| e.kind() == "button")
}

/// Such a choice is sent when it is picked. Nothing else is.
fn decides(tree: &Tree, event: &str) -> bool {
    event == "choose" && !buttons(tree) && !tree.submits()
}

impl Tree {
    /// Several questions, or one that is typed, are sent together. If the agent
    /// brought no button for that, the screen adds one, which presses the Stage.
    pub(super) fn submits(&self) -> bool {
        let questions: Vec<_> = self.iter().filter(|(_, e)| asks(e)).collect();
        match questions[..] {
            [] => false,
            [(_, only)] => only.kind() != "choice" || only.is("multiple"),
            _ => true,
        }
    }
    pub fn asks(&self) -> bool {
        self.iter().any(|(_, e)| asks(e) || e.kind() == "button")
    }
    /// Whether the last update answered what it changed of the questions, or
    /// asks something. Nothing if it was not about any of them. `result` says
    /// whether an element only shows what came of a press.
    pub fn settled(&self, change: &Change, result: impl Fn(&str) -> bool) -> Option<bool> {
        let changed = change.set.keys().filter(|id| !result(id));
        let changed = changed.filter_map(|id| self.elements.get(id));
        let questions = changed.filter(|e| asks(e) || e.kind() == "button");
        questions.fold(None, |settled, element| {
            // Writing down what the user said answers a question. Anything
            // else asks it again.
            let mut written = element
                .writes
                .iter()
                .filter(|(_, w)| w.revision == self.revision)
                .peekable();
            if written.peek().is_none() {
                // It only made room for a neighbour.
                return settled;
            }
            let answers = |(field, _): (&String, &Write)| {
                matches!(field.as_str(), "selected" | "value") && element.fields.contains_key(field)
            };
            Some(settled.unwrap_or(true) && written.all(answers))
        })
    }
    /// The closest group around a button that asks for something. Even if
    /// nothing is left to send, the Stage may have lost a question.
    fn form(&self, id: &str) -> (&str, Vec<String>) {
        for parent in self.above(id) {
            let mut inside = self.below(parent);
            inside.retain(|id| asks(&self.elements[id]));
            if !inside.is_empty() {
                return (parent, inside);
            }
        }
        (ROOT, Vec::new())
    }
    /// Everything on the screen that says what an answer is about: the element
    /// itself, what stands with it, the questions it sends, and what stands
    /// around those up to the title of the Stage. Any other group is about
    /// something else.
    fn about<'a>(&'a self, id: &'a str, form: &[String]) -> Vec<&'a str> {
        // Buttons in a row of their own belong to what the row stands with.
        let speaks = |id: &String| {
            let kind = self.elements[id].kind();
            !matches!(kind, "button" | "progress" | "group" | ROOT)
        };
        let own = self
            .above(id)
            .find(|group| self.below(group).iter().any(speaks))
            .unwrap_or(ROOT);
        let subjects = form.iter().map(String::as_str).chain([id]);
        let around: BTreeSet<_> = subjects.flat_map(|id| self.above(id)).collect();
        let mut found = vec![id];
        let mut stack = vec![(ROOT, own == ROOT)];
        while let Some((id, whole)) = stack.pop() {
            found.push(id);
            let inside = |child: &String| {
                let (child, element) = self.elements.get_key_value(child).unwrap();
                let whole = whole || child == own || element.kind() != "group";
                (whole || around.contains(child.as_str())).then_some((child.as_str(), whole))
            };
            let start = stack.len();
            stack.extend(self.children(id).filter_map(inside));
            stack[start..].reverse();
        }
        found
    }
    /// What the user cannot have seen, although it says what this is about.
    pub fn unseen(&self, seen: u64, id: &str, event: &str) -> Option<&str> {
        let (id, _) = self.elements.get_key_value(id)?;
        if seen > self.revision {
            return Some(id);
        }
        if event != "press" && !decides(self, event) {
            return self.elements[id].reworded(seen).then_some(id);
        }
        let changed = |id: &&str| {
            let element = &self.elements[*id];
            element.reworded(seen) || element.lost_words(seen)
        };
        let (group, questions) = self.form(id);
        let lost = self.elements[group]
            .lost_question
            .is_some_and(|revision| revision > seen);
        self.about(id, &questions)
            .into_iter()
            .find(changed)
            .or(lost.then_some(group))
    }
    /// What the user reads to recognise it, in a few words.
    fn called(&self, id: &str) -> String {
        let element = &self.elements[id];
        let cells = element.fields.get("cells").and_then(Value::as_array);
        let cells = cells.into_iter().flatten().filter_map(Value::as_str);
        let name = match (element.text("label"), element.text("title")) {
            ("", "") => cells.collect::<Vec<_>>().join(" · "),
            ("", title) => title.into(),
            (label, _) => label.into(),
        };
        match name.char_indices().nth(60) {
            Some((end, _)) => format!("{}…", name[..end].trim_end()),
            None if name.is_empty() => id.into(),
            None => name,
        }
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
        const GONE: &str = "This just changed, so it did not count. Check it and try again.";
        let element = self.elements.get(id).ok_or(GONE)?;
        if element.is("disabled") {
            return Err("This is not available right now.".into());
        }
        let allowed = self.interaction(element) == Some(event)
            || (event == "press" && id == ROOT && self.submits());
        if !allowed {
            return Err(format!("A {} cannot do that", element.kind()));
        }
        if let Some(changed) = self.unseen(seen, id, event) {
            return Err(format!(
                "\"{}\" just changed, so this did not count. Check it and try again.",
                self.called(changed)
            ));
        }
        let mut answer = Answer::new(id, event);
        if event == "press" {
            let (_, questions) = self.form(id);
            answer.values = Some(self.values(&questions)?);
            answer.settles = true;
            return Ok(answer);
        }
        if matches!(event, "choose" | "type") {
            let value = Self::accept(element, value)?;
            let field = if event == "type" { "value" } else { "selected" };
            answer.settles = !value.is_null() && decides(self, event);
            answer.value = Some(value.clone());
            let mut patch = json!({"id":id});
            patch[field] = value;
            match self.update(USER, &json!({"base":self.revision,"set":[patch]}))? {
                Outcome::Applied(change) => answer.change = change,
                Outcome::Conflict(_) => return Err(GONE.into()),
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
