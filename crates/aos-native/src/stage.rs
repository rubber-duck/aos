//! A tree of elements that several actors edit, one update at a time. An
//! update applies as a whole or not at all. Nobody overwrites what they have
//! not seen. The rules are in docs/architecture/stage.md.
use crate::runtime::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

mod answers;
pub mod fields;
mod mermaid;
mod press;
pub use answers::Answer;
pub use press::{End, Press, Presses, State, Word};

/// The Stage itself is an element too, and holds everything at the top.
pub const ROOT: &str = "stage";
/// Who wrote what was picked or typed on a screen. Actors start with a slash.
pub const USER: &str = "user";
/// Room between neighbours, so that most insertions touch nothing else.
const STEP: i64 = 1 << 20;
/// One element has to fit into one message, next to the envelope.
const LARGEST: usize = 40_000;

type Fields = Map<String, Value>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Write {
    by: String,
    revision: u64,
    /// The last change that said something, if later ones only reported how
    /// that is going.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worded: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Element {
    pub fields: Fields,
    order: i64,
    /// The last update that changed how it looks to a reader.
    pub revision: u64,
    /// The last update that took something out of it.
    #[serde(default)]
    lost: u64,
    /// The last one that took out more than a report. A Stage saved before
    /// this was kept only has `lost`.
    #[serde(default)]
    silenced: Option<u64>,
    /// The last time a question left this subtree. A button may depend
    /// on a question in a sibling group that no longer asks anything.
    #[serde(default)]
    lost_question: Option<u64>,
    /// Who last wrote each field, and when. `in` stands for its position.
    writes: BTreeMap<String, Write>,
}
impl Element {
    pub fn kind(&self) -> &str {
        self.fields["type"].as_str().unwrap_or_default()
    }
    pub fn text(&self, field: &str) -> &str {
        self.fields
            .get(field)
            .and_then(Value::as_str)
            .unwrap_or_default()
    }
    pub fn is(&self, field: &str) -> bool {
        self.fields.get(field) == Some(&Value::Bool(true))
    }
    pub fn author(&self, field: &str) -> Option<&str> {
        self.writes.get(field).map(|w| w.by.as_str())
    }
    pub fn written_since(&self, field: &str, revision: u64) -> bool {
        self.writes
            .get(field)
            .is_some_and(|w| w.revision > revision)
    }
    /// The nodes it points to.
    fn links(&self) -> impl Iterator<Item = &str> {
        let links = self.fields.get("to").and_then(Value::as_array);
        links.into_iter().flatten().filter_map(fields::target)
    }
    fn parent(&self) -> &str {
        match self.text("in") {
            "" => ROOT,
            id => id,
        }
    }
    /// Whether it only says how something is going.
    fn reports(&self) -> bool {
        self.kind() == "progress"
    }
    /// Whether an agent changed what it says after `seen`.
    fn reworded(&self, seen: u64) -> bool {
        let says = |(field, w): (&String, &Write)| {
            let said = w.worded.unwrap_or(w.revision);
            w.by != USER && said > seen && !REPORTS.contains(&field.as_str())
        };
        !self.reports() && self.writes.iter().any(says)
    }
    /// Whether something that said more than a report was taken out of it.
    fn lost_words(&self, seen: u64) -> bool {
        self.silenced.unwrap_or(self.lost) > seen
    }
    /// The first change by somebody else after `base`.
    fn news(&self, by: &str, base: u64) -> Option<u64> {
        self.writes
            .values()
            .filter(|w| w.by != by && w.revision > base)
            .map(|w| w.revision)
            .min()
    }
    fn seen_by_reader(&self) -> Value {
        let mut fields = self.fields.clone();
        fields.insert("order".into(), json!(self.order));
        Value::Object(fields)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Tree {
    pub revision: u64,
    elements: BTreeMap<String, Element>,
    /// What was removed, so that others can be told.
    gone: BTreeMap<String, Write>,
    /// How far back the removals of each writer have been forgotten.
    #[serde(default)]
    forgotten: BTreeMap<String, u64>,
    #[serde(skip)]
    children: BTreeMap<String, BTreeSet<(i64, String)>>,
}

/// What an update did, as the state feed reports it.
#[derive(Debug, Default)]
pub struct Change {
    pub set: Fields,
    pub remove: Vec<String>,
    /// What the writer says about presses. The tree does not keep this.
    pub said: Vec<(String, Word)>,
}
impl Change {
    pub fn is_empty(&self) -> bool {
        self.set.is_empty() && self.remove.is_empty()
    }
}
#[derive(Debug)]
pub enum Outcome {
    Applied(Change),
    Conflict(Vec<Value>),
}

/// Keep text on one line, without characters that hide or reorder it.
pub fn line(text: &str) -> String {
    let plain: String = text
        .chars()
        .map(|c| match c {
            '\u{61c}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{feff}' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn clean(value: &mut Value) {
    match value {
        Value::String(text) => *text = line(text),
        Value::Array(items) => items.iter_mut().for_each(clean),
        Value::Object(link) => link.values_mut().for_each(clean),
        _ => (),
    }
}
pub fn date(text: &str) -> bool {
    let parts: Vec<_> = text.split('-').collect();
    let [year, month, day] = parts[..] else {
        return false;
    };
    let number = |s: &str, n: usize| {
        (s.len() == n && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<u32>().ok())
            .flatten()
    };
    let (Some(year), Some(month), Some(day)) = (number(year, 4), number(month, 2), number(day, 2))
    else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 => 28 + u32::from(leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return false,
    };
    (1..=days).contains(&day)
}
fn valid_id(id: &str) -> bool {
    id.len() <= 256
        && id.split('/').all(|part| {
            !part.is_empty()
                && part
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'))
        })
}

/// What an element may have besides a type, a label and its position.
fn known(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        ROOT => &["title", "place", "size"],
        "group" => &["arrange"],
        "item" => &[
            "kind", "status", "detail", "selected", "cells", "to", "shape", "state",
        ],
        "text" | "image" | "button" => &[],
        "link" => &["target"],
        "choice" => &["options", "multiple", "selected"],
        "input" => &["kind", "value", "placeholder"],
        "progress" => &["value", "status", "done", "total", "running", "failed"],
        "table" => &["columns", "source", "select", "selected"],
        "graph" => &["direction", "layout"],
        _ => return None,
    })
}
const COMMON: [&str; 7] = [
    "type",
    "label",
    "in",
    "attention",
    "disabled",
    "emphasis",
    "size",
];

/// Fields that only say how something is going. They can change while the user
/// decides. Every other one says what a button beside it is about.
const REPORTS: [&str; 3] = ["status", "attention", "state"];
/// Links without what runs over them.
fn routes(links: &Value) -> Vec<Value> {
    let route = |link: &Value| match link {
        Value::Object(link) => {
            let mut link = link.clone();
            link.remove("state");
            Value::Object(link)
        }
        id => json!({"id":id}),
    };
    links.as_array().into_iter().flatten().map(route).collect()
}

fn asks(element: &Element) -> bool {
    match element.kind() {
        "choice" | "input" => true,
        "table" => element.is("select"),
        _ => false,
    }
}

/// A new or changed element, taken out of its nesting.
struct Patch {
    id: String,
    fields: Fields,
    /// What became of its last press.
    said: Option<Word>,
    /// The container it was written in.
    inside: Option<String>,
}
fn id_of(value: &Value) -> Result<String> {
    let id = value["id"].as_str().unwrap_or_default();
    if !valid_id(id) {
        return Err(format!(
            "An ID needs letters, digits, dots, dashes or underscores, not {id:?}"
        ));
    }
    Ok(id.into())
}
fn flatten(value: &Value, inside: Option<&str>, out: &mut Vec<Patch>) -> Result<()> {
    let id = id_of(value)?;
    let mut fields = value.as_object().ok_or("Expected an element")?.clone();
    fields.remove("id");
    let children = fields.remove("children");
    let said = Word::take(&id, &mut fields)?;
    let mut inner = Vec::new();
    if let Some(source) = fields.remove("graph") {
        let source = source.as_str().ok_or("Expected Mermaid text")?;
        if children.is_some() {
            return Err(format!("Give {id} a graph or children, not both"));
        }
        inner = mermaid::read(&id, source, &mut fields).map_err(|e| format!("{id}: {e}"))?;
        fields.insert("graph".into(), json!(true));
    }
    for (name, value) in fields.iter_mut() {
        // Names of actors and queries are not text on a screen.
        if !matches!(name.as_str(), "source" | "layout") {
            clean(value);
        }
    }
    out.push(Patch {
        id: id.clone(),
        fields,
        said,
        inside: inside.map(str::to_owned),
    });
    for child in children
        .iter()
        .flat_map(|c| c.as_array().into_iter().flatten())
        .chain(&inner)
    {
        flatten(child, Some(&id), out)?;
    }
    Ok(())
}

struct Edit<'a> {
    tree: &'a mut Tree,
    by: &'a str,
    base: u64,
    /// Elements a condition proved the writer has seen, and as of when.
    seen: BTreeMap<String, u64>,
    before: BTreeMap<String, Option<Element>>,
    conflicts: Vec<Value>,
}
impl Edit<'_> {
    fn next(&self) -> u64 {
        self.tree.revision + 1
    }
    fn write(&self) -> Write {
        Write {
            by: self.by.into(),
            revision: self.next(),
            worded: None,
        }
    }
    fn base(&self, id: &str) -> u64 {
        self.base.max(self.seen.get(id).copied().unwrap_or(0))
    }
    /// Change one element, and remember how it was.
    fn element(&mut self, id: &str) -> &mut Element {
        let element = self.tree.elements.get_mut(id).expect("a known element");
        self.before
            .entry(id.into())
            .or_insert_with(|| Some(element.clone()));
        element
    }
    fn clash(&mut self, id: &str, field: &str) {
        let base = self.base(id);
        if let Some(w) = self
            .tree
            .elements
            .get(id)
            .and_then(|e| e.writes.get(field))
            .filter(|w| w.by != self.by && w.revision > base)
        {
            self.conflicts
                .push(json!({"id":id,"field":field,"by":w.by}));
        }
    }
    /// Somebody else removed it, and the writer does not know yet.
    fn taken(&self, id: &str) -> bool {
        let gone = self.tree.gone.get(id);
        gone.is_some_and(|w| w.by != self.by && w.revision > self.base(id))
    }
    /// That is a conflict. Any other unknown ID is a mistake.
    fn missing(&mut self, id: &str) -> Result<()> {
        if !self.taken(id) {
            return Err(format!("There is no element {id}"));
        }
        let by = &self.tree.gone[id].by;
        self.conflicts.push(json!({"id":id,"check":"gone","by":by}));
        Ok(())
    }
    fn detach(&mut self, id: &str) {
        let (parent, order) = {
            let element = &self.tree.elements[id];
            (element.parent().to_owned(), element.order)
        };
        let own = self
            .tree
            .children
            .get_mut(&parent)
            .is_some_and(|c| c.remove(&(order, id.into())));
        if own && self.tree.elements.contains_key(&parent) {
            let revision = self.next();
            self.element(&parent).lost = revision;
        }
    }
    /// It says nothing in its group from now on.
    fn silence(&mut self, id: &str) {
        let element = &self.tree.elements[id];
        let parent = element.parent().to_owned();
        if !element.reports() && self.tree.elements.contains_key(&parent) {
            let revision = self.next();
            self.element(&parent).silenced = Some(revision);
        }
    }
    fn set(&mut self, id: &str, fields: &Fields) {
        for (name, value) in fields {
            if matches!(name.as_str(), "in" | "after" | "graph") {
                continue;
            }
            self.clash(id, name);
            let old = self.tree.elements[id]
                .fields
                .get(name)
                .unwrap_or(&Value::Null);
            if old == value {
                continue;
            }
            let reports = name == "to" && routes(old) == routes(value);
            let mut write = self.write();
            let element = self.element(id);
            if reports && let Some(last) = element.writes.get(name) {
                write.worded = last.worded.or(Some(last.revision));
            }
            if value.is_null() {
                element.fields.remove(name);
            } else {
                element.fields.insert(name.clone(), value.clone());
            }
            element.writes.insert(name.clone(), write);
        }
    }
    /// Put it into `parent`, after a neighbour, first, or last.
    fn place(&mut self, id: &str, parent: &str, after: Option<Option<&str>>) -> Result<()> {
        if !self.tree.elements.contains_key(id) {
            // Already reported as a conflict.
            return Ok(());
        }
        if !self.tree.elements.contains_key(parent) {
            return self.missing(parent);
        }
        if parent == id || self.tree.above(parent).any(|above| above == id) {
            return Err(format!("{id} cannot be inside itself"));
        }
        self.clash(id, "in");
        let order = self.tree.elements[id].order;
        let siblings = self.tree.children.get(parent);
        let key = (order, id.to_owned());
        let here = siblings.is_some_and(|s| s.contains(&key));
        let before = |key: &(i64, String)| {
            siblings.and_then(|s| s.range(..key.clone()).next_back().cloned())
        };
        let (low, high) = match after {
            None if here => return Ok(()),
            None => (siblings.and_then(|s| s.last()).map(|(o, _)| *o), None),
            Some(None) => {
                if here && before(&key).is_none() {
                    return Ok(());
                }
                (None, siblings.and_then(|s| s.first()).map(|(o, _)| *o))
            }
            Some(Some(neighbour)) => {
                let Some(other) = self.tree.elements.get(neighbour) else {
                    return self.missing(neighbour);
                };
                let place = (other.order, neighbour.to_owned());
                if neighbour == id || !siblings.is_some_and(|s| s.contains(&place)) {
                    return Err(format!("{neighbour} is not beside {id}"));
                }
                if here && before(&key).as_ref() == Some(&place) {
                    return Ok(());
                }
                let next = siblings
                    .unwrap()
                    .range((place.0, format!("{neighbour}\0"))..)
                    .find(|(_, other)| other != id)
                    .map(|(o, _)| *o);
                (Some(place.0), next)
            }
        };
        let order = match (low, high) {
            (Some(low), Some(high)) if high - low < 2 => {
                self.spread(parent);
                return self.place(id, parent, after);
            }
            (Some(low), Some(high)) => low + (high - low) / 2,
            (Some(low), None) => low + STEP,
            (None, Some(high)) => high - STEP,
            (None, None) => 0,
        };
        if self.tree.elements[id].parent() != parent {
            self.silence(id);
        }
        self.detach(id);
        let write = self.write();
        let element = self.element(id);
        element.order = order;
        if parent == ROOT {
            element.fields.remove("in");
        } else {
            element.fields.insert("in".into(), json!(parent));
        }
        element.writes.insert("in".into(), write);
        self.tree
            .children
            .entry(parent.into())
            .or_default()
            .insert((order, id.into()));
        Ok(())
    }
    /// Make room between neighbours. Nobody wrote this.
    fn spread(&mut self, parent: &str) {
        let old = self.tree.children.remove(parent).unwrap_or_default();
        let mut spread = BTreeSet::new();
        for (i, (_, id)) in old.into_iter().enumerate() {
            let order = i as i64 * STEP;
            self.element(&id).order = order;
            spread.insert((order, id));
        }
        self.tree.children.insert(parent.into(), spread);
    }
    fn create(&mut self, id: &str) {
        self.before.entry(id.into()).or_insert(None);
        let mut element = Element {
            fields: Fields::new(),
            order: 0,
            revision: self.next(),
            lost: 0,
            silenced: Some(0),
            lost_question: Some(0),
            writes: BTreeMap::new(),
        };
        // Not in any list of children until it is placed.
        element.fields.insert("in".into(), json!("\0"));
        self.tree.elements.insert(id.into(), element);
    }
    /// Remove one element. What was inside stays to be placed or removed.
    fn drop(&mut self, id: &str) {
        let fields: Vec<_> = self.tree.elements[id].writes.keys().cloned().collect();
        for field in fields {
            self.clash(id, &field);
        }
        self.silence(id);
        self.detach(id);
        self.element(id);
        self.tree.elements.remove(id);
    }
    fn remove(&mut self, id: &str) -> Result<()> {
        if id == ROOT {
            return Err("Close the Stage instead of removing it".into());
        }
        for id in self.tree.below(id).into_iter().rev() {
            self.drop(&id);
        }
        Ok(())
    }

    /// Change the given fields, and leave everything else alone.
    fn merge(&mut self, patches: &[Patch]) -> Result<()> {
        let mut fresh = BTreeSet::new();
        for Patch { id, fields, .. } in patches {
            if !self.tree.elements.contains_key(id) {
                let typed = fields.get("type").is_some_and(Value::is_string);
                if !typed || self.taken(id) {
                    self.missing(id)?;
                    continue;
                }
                self.create(id);
                fresh.insert(id.as_str());
            } else if let Some(kind) = fields.get("type")
                && self.tree.elements[id].fields.get("type") != Some(kind)
                && !fresh.contains(id.as_str())
            {
                self.clash(id, "type");
                if self.conflicts.is_empty() {
                    return Err(format!(
                        "{id} is a {}. Use replace to make it something else",
                        self.tree.elements[id].kind()
                    ));
                }
            }
            self.set(id, fields);
        }
        for patch in patches {
            let Patch {
                id, fields, inside, ..
            } = patch;
            if !self.tree.elements.contains_key(id) {
                continue;
            }
            // Mermaid describes all of a graph, so the rest of it goes.
            if fields.contains_key("graph") {
                let keep: BTreeSet<_> = patches.iter().map(|p| p.id.as_str()).collect();
                for old in self.tree.below(id).into_iter().skip(1).rev() {
                    if !keep.contains(old.as_str()) {
                        self.drop(&old);
                    }
                }
            }
            let after = match fields.get("after") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(value) => Some(Some(value.as_str().ok_or("Expected an ID in after")?)),
            };
            let new = fresh.contains(id.as_str());
            let parent = match (inside, fields.get("in")) {
                (Some(parent), _) => parent.clone(),
                (None, Some(Value::Null)) => ROOT.into(),
                (None, Some(value)) => value.as_str().ok_or("Expected an ID in in")?.into(),
                (None, None) => match after.flatten() {
                    Some(next) => match self.tree.elements.get(next) {
                        Some(next) => next.parent().to_owned(),
                        None => {
                            self.missing(next)?;
                            continue;
                        }
                    },
                    None if new => self.home(id),
                    None if after.is_some() => self.tree.elements[id].parent().to_owned(),
                    None => continue,
                },
            };
            if id == ROOT {
                return Err("The Stage itself cannot be moved".into());
            }
            self.place(id, &parent, after)?;
        }
        Ok(())
    }
    /// `map/parser` belongs to `map`, unless it says otherwise.
    fn home(&self, id: &str) -> String {
        id.rsplit_once('/')
            .map(|(parent, _)| parent)
            .filter(|parent| self.tree.elements.contains_key(*parent))
            .unwrap_or(ROOT)
            .into()
    }

    /// Make a subtree look exactly like this one. What is the same stays.
    fn replace(&mut self, patches: &[Patch]) -> Result<()> {
        let root = &patches[0];
        if root.id == ROOT {
            return Err("Replace what is on the Stage, not the Stage itself".into());
        }
        let keep: BTreeSet<_> = patches.iter().map(|p| p.id.as_str()).collect();
        for old in self.tree.below(&root.id).into_iter().rev() {
            if !keep.contains(old.as_str()) {
                self.drop(&old);
            }
        }
        let mut fresh = BTreeSet::new();
        for Patch { id, fields, .. } in patches {
            if !fields.get("type").is_some_and(Value::is_string) {
                return Err(format!("{id} needs a type"));
            }
            if !self.tree.elements.contains_key(id) {
                if self.taken(id) {
                    self.missing(id)?;
                    continue;
                }
                self.create(id);
                fresh.insert(id.as_str());
            }
            let kind = self.tree.elements[id].fields.get("type");
            if kind.is_some() && kind != fields.get("type") {
                self.silence(id);
            }
            let old = &self.tree.elements[id];
            let mut fields = fields.clone();
            for name in old.fields.keys() {
                // What the user entered stays while it still means something.
                let entered = old.writes.get(name).is_some_and(|w| w.by == USER)
                    && old.fields.get("type") == fields.get("type")
                    && old.fields.get("options") == fields.get("options")
                    && old.fields.get("kind") == fields.get("kind");
                if name != "in" && !entered && !fields.contains_key(name) {
                    fields.insert(name.clone(), Value::Null);
                }
            }
            self.set(id, &fields);
        }
        let mut last: BTreeMap<&str, &str> = BTreeMap::new();
        for Patch {
            id, fields, inside, ..
        } in patches
        {
            match inside {
                Some(parent) => {
                    let after = last.insert(parent, id);
                    self.place(id, parent, Some(after))?;
                }
                None => {
                    let parent = match fields.get("in").and_then(Value::as_str) {
                        Some(parent) => parent.to_owned(),
                        None if fresh.contains(id.as_str()) => self.home(id),
                        None => continue,
                    };
                    self.place(id, &parent, None)?;
                }
            }
        }
        Ok(())
    }

    fn conditions(&mut self, checks: &[Value]) {
        for check in checks {
            let id = check["id"].as_str().unwrap_or_default();
            let element = self.tree.elements.get(id);
            if let Some(expected) = check["exists"].as_bool()
                && expected != element.is_some()
            {
                self.conflicts.push(json!({"id":id,"check":"exists"}));
            }
            for (field, value) in check["is"].as_object().into_iter().flatten() {
                let now = element.and_then(|e| e.fields.get(field));
                if now.unwrap_or(&Value::Null) != value {
                    let by = element.and_then(|e| e.writes.get(field)).map(|w| &w.by);
                    self.conflicts.push(json!({"id":id,"field":field,"by":by}));
                }
            }
            let Some(since) = check["since"].as_u64() else {
                continue;
            };
            if element.is_none() {
                self.conflicts.push(json!({"id":id,"check":"gone"}));
                continue;
            }
            let subtree = check["subtree"] == true;
            let covered = if subtree {
                self.tree.below(id)
            } else {
                vec![id.to_owned()]
            };
            for id in covered {
                let element = &self.tree.elements[&id];
                let last = element.writes.values().max_by_key(|w| w.revision);
                if let Some(w) = last.filter(|w| w.revision > since) {
                    self.conflicts
                        .push(json!({"id":id,"check":"since","by":w.by}));
                } else if subtree && element.lost > since {
                    self.conflicts.push(json!({"id":id,"check":"since"}));
                }
                let seen = self.seen.entry(id).or_default();
                *seen = since.max(*seen);
            }
        }
    }

    /// Check what changed, and where something else depends on it.
    fn check(&mut self) -> Result<()> {
        let changed: Vec<_> = self.before.keys().cloned().collect();
        let mut groups = BTreeSet::new();
        for id in &changed {
            let Some(element) = self.tree.elements.get(id) else {
                continue;
            };
            if id != ROOT {
                let parent = element.parent();
                let container = self
                    .tree
                    .elements
                    .get(parent)
                    .ok_or_else(|| format!("{id} was left without a container"))?;
                let fits = match container.kind() {
                    ROOT => true,
                    "graph" => matches!(element.kind(), "group" | "item"),
                    "table" => element.kind() == "item",
                    "group" => {
                        !self.tree.in_graph(id) || matches!(element.kind(), "group" | "item")
                    }
                    _ => false,
                };
                if !fits {
                    return Err(format!(
                        "A {} cannot hold {id}, which is a {}",
                        container.kind(),
                        element.kind()
                    ));
                }
            }
            if let Err(error) = check_fields(id, element) {
                // It may only clash with something the writer has not seen,
                // such as an option that was just picked.
                let unseen: Vec<_> = element
                    .writes
                    .iter()
                    .filter(|(_, w)| w.by != self.by && w.revision > self.base(id))
                    .map(|(field, w)| json!({"id":id,"field":field,"by":w.by}))
                    .collect();
                if unseen.is_empty() {
                    return Err(format!("{id}: {error}"));
                }
                self.conflicts.extend(unseen);
                continue;
            }
            let old = self.before[id].as_ref();
            if element.kind() == "group" && old.is_none_or(|e| e.kind() != "group") {
                groups.insert(id.as_str());
            }
            let links = element.fields.get("to");
            if links == old.and_then(|e| e.fields.get("to")) {
                continue;
            }
            for other in element.links() {
                match self.tree.elements.get(other).map(Element::kind) {
                    // A node can go later. Its links then wait for it.
                    None => return Err(format!("{id} links to {other}, which does not exist")),
                    Some("group") => return Err(leads_to_group(id, other)),
                    _ => (),
                }
            }
        }
        // A link can also have waited for what is a group now.
        if !groups.is_empty() {
            for (id, element) in &self.tree.elements {
                if let Some(other) = element.links().find(|other| groups.contains(other)) {
                    return Err(leads_to_group(id, other));
                }
            }
        }
        Ok(())
    }
    fn undo(self) {
        for (id, old) in self.before {
            match old {
                Some(element) => self.tree.elements.insert(id, element),
                None => self.tree.elements.remove(&id),
            };
        }
        self.tree.index();
    }
    /// A vanished question no longer leads a press to its group. Remember
    /// the loss on every form it belonged to, using the old parent links.
    fn lost_questions(&mut self) {
        let before = |id: &str| match self.before.get(id) {
            Some(old) => old.as_ref(),
            None => self.tree.get(id),
        };
        let mut forms = BTreeSet::new();
        let mut record = |question: &Element| {
            let mut parent = question.parent();
            while forms.insert(parent.to_owned()) && parent != ROOT {
                parent = before(parent).unwrap().parent();
            }
        };
        for (id, old) in &self.before {
            let Some(old) = old else { continue };
            let now = self.tree.get(id);
            if asks(old) && now.is_none_or(|e| !asks(e) || e.parent() != old.parent()) {
                record(old);
            } else if old.kind() == "group" && now.is_some_and(|e| e.parent() != old.parent()) {
                // Moving a container also moves questions with no edits of their own.
                for child in self.tree.below(id) {
                    if let Some(question) = before(&child).filter(|e| asks(e)) {
                        record(question);
                    }
                }
            }
        }
        let revision = self.next();
        for id in forms {
            if let Some(form) = self.tree.elements.get_mut(&id) {
                form.lost_question = Some(revision);
            }
        }
    }
    fn commit(mut self) -> Change {
        let mut change = Change::default();
        // Writing everything again changes nothing, and is no revision that
        // anybody could have seen.
        let same = |(id, old): (&String, &Option<Element>)| match (old, self.tree.get(id)) {
            (Some(old), Some(now)) => old.fields == now.fields && old.order == now.order,
            (old, now) => old.is_none() && now.is_none(),
        };
        if self.before.iter().all(same) {
            self.undo();
            return change;
        }
        self.lost_questions();
        let write = self.write();
        for (id, old) in self.before {
            let now = self.tree.elements.get_mut(&id);
            match (old, now) {
                (Some(_), None) => {
                    self.tree.gone.insert(id.clone(), write.clone());
                    self.tree.children.remove(&id);
                    change.remove.push(id);
                }
                (old, Some(element))
                    if old
                        .as_ref()
                        .is_none_or(|o| o.fields != element.fields || o.order != element.order) =>
                {
                    element.revision = write.revision;
                    self.tree.gone.remove(&id);
                    change.set.insert(id, element.seen_by_reader());
                }
                _ => (),
            }
        }
        if !change.is_empty() {
            self.tree.revision = write.revision;
            self.tree.forget();
        }
        change
    }
}

fn leads_to_group(id: &str, other: &str) -> String {
    format!("{id} links to {other}, which is a group. A link leads from one node to another")
}
fn check_fields(id: &str, element: &Element) -> Result<()> {
    let fields = &element.fields;
    let kind = element.kind();
    if (id == ROOT) != (kind == ROOT) {
        return Err(format!("The ID {ROOT} is taken by the Stage itself"));
    }
    if let Some(own) = known(kind)
        && let Some(name) = fields
            .keys()
            .find(|f| !COMMON.contains(&f.as_str()) && !own.contains(&f.as_str()))
    {
        return Err(format!("A {kind} has no {name}"));
    }
    let named = match kind {
        ROOT => element.text("title"),
        "item" if fields.contains_key("cells") => "a row",
        _ => element.text("label"),
    };
    if named.is_empty() {
        return Err("It needs a label with visible text".into());
    }
    fields::check(fields)?;
    let one_of = |field: &str, values: &[&str]| match fields.get(field) {
        Some(value) if !value.as_str().is_some_and(|v| values.contains(&v)) => {
            Err(format!("Use {} for {field}", values.join(", ")))
        }
        _ => Ok(()),
    };
    one_of("place", &["grid", "shell"])?;
    match kind {
        "choice" => {
            let options = fields.get("options").and_then(Value::as_array);
            let options = options.ok_or("A choice needs options")?;
            let distinct: BTreeSet<_> = options.iter().filter_map(Value::as_str).collect();
            if distinct.len() != options.len() || distinct.len() < 2 || distinct.contains("") {
                return Err("A choice needs two or more options that look different".into());
            }
            let picked = match fields.get("selected") {
                Some(Value::Array(picked)) if element.is("multiple") => &picked[..],
                Some(picked @ Value::String(_)) if !element.is("multiple") => {
                    std::slice::from_ref(picked)
                }
                None => &[],
                _ => return Err("Expected one option, or a list with multiple".into()),
            };
            if picked.iter().any(|p| !options.contains(p)) {
                return Err("The selected option is not one of its options".into());
            }
        }
        "input" => one_of("kind", &["text", "number", "date"])?,
        "progress" => {
            if let Some(value) = fields.get("value")
                && !value.as_f64().is_some_and(|v| (0.0..=1.0).contains(&v))
            {
                return Err("Progress goes from 0 to 1".into());
            }
            let steps = |field: &str| fields.get(field).and_then(Value::as_u64);
            if let (Some(done), Some(total)) = (steps("done"), steps("total"))
                && done > total
            {
                return Err("There are fewer steps in total than done".into());
            }
        }
        "table"
            if !fields
                .get("columns")
                .and_then(Value::as_array)
                .is_some_and(|c| !c.is_empty()) =>
        {
            return Err("A table needs columns".into());
        }
        _ => (),
    }
    if Value::Object(fields.clone()).to_string().len() > LARGEST {
        return Err("It is too large for one message. Split it into several elements".into());
    }
    Ok(())
}

impl Tree {
    pub fn new(by: &str, title: &str, elements: &Value, more: Fields) -> Result<Self> {
        let mut tree = Self::default();
        let mut root = more;
        root.insert("type".into(), json!(ROOT));
        root.insert("title".into(), json!(line(title)));
        let writes = root
            .keys()
            .map(|name| {
                let by = by.to_owned();
                let write = Write {
                    by,
                    revision: 1,
                    worded: None,
                };
                (name.clone(), write)
            })
            .collect();
        let root = Element {
            fields: root,
            order: 0,
            revision: 1,
            lost: 0,
            silenced: Some(0),
            lost_question: Some(0),
            writes,
        };
        check_fields(ROOT, &root).map_err(|e| e.replace("a label", "a title"))?;
        tree.elements.insert(ROOT.into(), root);
        // Opening is the first revision, so that zero means having seen nothing.
        match tree.update(by, &json!({"set":elements}))? {
            Outcome::Applied(_) => (),
            Outcome::Conflict(_) => return Err("Two elements share an ID".into()),
        }
        tree.revision = 1;
        Ok(tree)
    }
    /// Bring a Stage up to date that an earlier version accepted and saved.
    pub fn mend(&mut self) {
        let groups: BTreeSet<_> = self
            .iter()
            .filter(|(_, e)| e.kind() == "group")
            .map(|(id, _)| id.clone())
            .collect();
        for element in self.elements.values_mut() {
            fields::mend(&mut element.fields, |id| !groups.contains(id));
        }
    }
    /// Lists of children are not saved.
    pub fn index(&mut self) {
        self.children.clear();
        for (id, element) in &self.elements {
            if id != ROOT {
                self.children
                    .entry(element.parent().into())
                    .or_default()
                    .insert((element.order, id.clone()));
            }
        }
        // Earlier saves know that a group lost something, but not whether
        // it was a question. Carry that uncertainty up once, at restoration.
        if self.get(ROOT).is_some_and(|e| e.lost_question.is_none()) {
            for id in self.below(ROOT).into_iter().rev() {
                let element = &self.elements[&id];
                let lost = element.silenced.unwrap_or(element.lost);
                let revision = self
                    .children(&id)
                    .filter_map(|child| self.elements[child].lost_question)
                    .fold(lost, u64::max);
                self.elements.get_mut(&id).unwrap().lost_question = Some(revision);
            }
        }
    }
    pub fn get(&self, id: &str) -> Option<&Element> {
        self.elements.get(id)
    }
    pub fn root(&self) -> &Element {
        &self.elements[ROOT]
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &Element)> {
        self.elements.iter().filter(|(id, _)| *id != ROOT)
    }
    pub fn children(&self, id: &str) -> impl Iterator<Item = &String> {
        self.children
            .get(id)
            .into_iter()
            .flatten()
            .map(|(_, id)| id)
    }
    /// An element and everything in it, in the order it is shown.
    pub fn below(&self, id: &str) -> Vec<String> {
        let mut found = Vec::new();
        let mut stack: Vec<&str> = self
            .elements
            .get_key_value(id)
            .map(|(id, _)| id.as_str())
            .into_iter()
            .collect();
        while let Some(id) = stack.pop() {
            found.push(id.to_owned());
            let start = stack.len();
            stack.extend(self.children(id).map(String::as_str));
            stack[start..].reverse();
        }
        found
    }
    /// Its containers, from the closest to the Stage itself.
    pub fn above<'a>(&'a self, id: &str) -> impl Iterator<Item = &'a str> {
        let first = self.elements.get(id).map(Element::parent);
        std::iter::successors(first, |id| {
            (*id != ROOT).then(|| self.elements.get(*id).map(Element::parent))?
        })
    }
    fn in_graph(&self, id: &str) -> bool {
        self.above(id)
            .any(|id| self.elements.get(id).is_some_and(|e| e.kind() == "graph"))
    }
    /// Removals are only kept so that others can be told about them.
    fn forget(&mut self) {
        let room = self.elements.len() + 1000;
        if self.gone.len() <= room * 2 {
            return;
        }
        let mut all: Vec<_> = self
            .gone
            .iter()
            .map(|(id, w)| (w.revision, id.clone()))
            .collect();
        all.sort();
        for (revision, id) in &all[..all.len() - room] {
            if let Some(w) = self.gone.remove(id) {
                let last = self.forgotten.entry(w.by).or_default();
                *last = (*last).max(*revision);
            }
        }
    }

    /// Apply `if`, `remove`, `replace` and `set` as a whole, or not at all.
    pub fn update(&mut self, by: &str, payload: &Value) -> Result<Outcome> {
        let list = |name: &str| {
            payload[name]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default()
        };
        let mut merged = Vec::new();
        for value in list("set") {
            flatten(value, None, &mut merged)?;
        }
        let mut replaced = Vec::new();
        for value in list("replace") {
            let mut patches = Vec::new();
            flatten(value, None, &mut patches)?;
            replaced.push(patches);
        }
        let mut ids = BTreeSet::new();
        for patch in merged.iter().chain(replaced.iter().flatten()) {
            if !ids.insert(patch.id.as_str()) {
                return Err(format!("{} appears twice", patch.id));
            }
        }
        let mut edit = Edit {
            by,
            // Nobody has seen what is still to come.
            base: payload["base"].as_u64().unwrap_or(0).min(self.revision),
            tree: self,
            seen: BTreeMap::new(),
            before: BTreeMap::new(),
            conflicts: Vec::new(),
        };
        edit.conditions(list("if"));
        let mut result = Ok(());
        for id in list("remove") {
            result = result.and_then(|()| edit.remove(id.as_str().unwrap_or_default()));
        }
        for patches in &replaced {
            result = result.and_then(|()| edit.replace(patches));
        }
        result = result
            .and_then(|()| edit.merge(&merged))
            // Nothing else is worth checking once somebody was in between.
            .and_then(|()| match edit.conflicts.is_empty() {
                true => edit.check(),
                false => Ok(()),
            });
        // What went wrong can be the consequence of a conflict.
        if !edit.conflicts.is_empty() {
            let conflicts = std::mem::take(&mut edit.conflicts);
            edit.undo();
            return Ok(Outcome::Conflict(conflicts));
        }
        if let Err(error) = result {
            edit.undo();
            return Err(error);
        }
        let mut change = edit.commit();
        let patches = replaced.into_iter().flatten().chain(merged);
        change.said = patches
            .filter_map(|p| p.said.map(|word| (p.id, word)))
            .collect();
        Ok(Outcome::Applied(change))
    }

    fn shown(&self, id: &str, element: &Element, place: bool) -> Value {
        let mut fields = element.fields.clone();
        fields.insert("id".into(), json!(id));
        if place && id != ROOT {
            let before = self
                .children
                .get(element.parent())
                .and_then(|c| c.range(..(element.order, id.to_owned())).next_back());
            fields.insert("after".into(), json!(before.map(|(_, id)| id)));
        }
        Value::Object(fields)
    }

    /// What others did since `base`, and how far this brings the reader. If
    /// not all of it fits, the new base covers only what is listed.
    pub fn news(&self, by: &str, base: u64, room: usize) -> Value {
        let base = base.min(self.revision);
        enum News<'a> {
            Changed(&'a String, &'a Element),
            Removed(&'a String),
        }
        let mut news: Vec<_> = self
            .elements
            .iter()
            .filter_map(|(id, e)| Some((e.news(by, base)?, News::Changed(id, e))))
            .chain(
                self.gone
                    .iter()
                    .filter(|(_, w)| w.by != by && w.revision > base)
                    .map(|(id, w)| (w.revision, News::Removed(id))),
            )
            .collect();
        news.sort_by_key(|(revision, _)| *revision);
        let (mut changed, mut removed, mut used) = (Vec::new(), Vec::new(), 0);
        let (mut covered, mut more) = (self.revision, false);
        for (revision, item) in news {
            let value = match item {
                News::Changed(id, e) => {
                    let moved = e
                        .writes
                        .get("in")
                        .is_some_and(|w| w.by != by && w.revision > base);
                    self.shown(id, e, moved)
                }
                News::Removed(id) => json!(id),
            };
            used += value.to_string().len();
            if used > room && !(changed.is_empty() && removed.is_empty()) {
                (covered, more) = (revision - 1, true);
                break;
            }
            if value.is_string() {
                removed.push(value);
            } else {
                changed.push(value);
            }
        }
        let mut reply = json!({"base":covered,"changed":changed,"removed":removed});
        if more {
            reply["more"] = json!(true);
        }
        if self
            .forgotten
            .iter()
            .any(|(writer, revision)| writer != by && *revision > base)
        {
            // Too long ago to say what is gone. Only a full read helps.
            reply["base"] = json!(base);
            reply["reread"] = json!(true);
        }
        reply
    }

    /// The Stage, one subtree, or what changed since a revision, in pages.
    pub fn read(&self, query: &Value, room: usize) -> Result<Value> {
        let id = query["id"].as_str().unwrap_or(ROOT);
        if !self.elements.contains_key(id) {
            return Err(format!("There is no element {id}"));
        }
        let since = query["since"].as_u64();
        if since.is_some_and(|since| self.forgotten.values().any(|r| *r > since)) {
            return Err("That is too long ago. Read the whole Stage".into());
        }
        let all = self.below(id);
        let (start, revision) = match query["next"].as_str() {
            None => (0, self.revision),
            Some(next) => {
                let (revision, last) = next.split_once(':').ok_or("Unknown page")?;
                let at = all.iter().position(|id| id == last);
                (
                    at.ok_or("This page has gone. Start again")? + 1,
                    revision.parse().map_err(|_| "Unknown page")?,
                )
            }
        };
        let (mut elements, mut used, mut next) = (Vec::new(), 0, None);
        let mut last = "";
        for id in &all[start.min(all.len())..] {
            let element = &self.elements[id];
            if since.is_some_and(|since| element.revision <= since) {
                last = id;
                continue;
            }
            let mut value = self.shown(id, element, since.is_some());
            value["revision"] = json!(element.revision);
            used += value.to_string().len();
            if used > room && !elements.is_empty() {
                next = Some(format!("{revision}:{last}"));
                break;
            }
            elements.push(value);
            last = id;
        }
        let mut reply = json!({"revision":revision,"elements":elements});
        // Whoever has read only a part has not seen the rest.
        if id == ROOT && next.is_none() {
            reply["base"] = json!(revision);
        }
        if let Some(since) = since
            && start == 0
        {
            let gone = self.gone.iter().filter(|(_, w)| w.revision > since);
            reply["removed"] = gone.map(|(id, _)| json!(id)).collect();
        }
        if let Some(next) = next {
            reply["next"] = json!(next);
        }
        Ok(reply)
    }

    /// What a screen or another reader does not have yet. `None` means that
    /// it has to start again.
    pub fn since(&self, revision: u64) -> Option<Change> {
        if self.forgotten.values().any(|r| *r > revision) && revision > 0 {
            return None;
        }
        Some(Change {
            set: self
                .elements
                .iter()
                .filter(|(_, e)| e.revision > revision)
                .map(|(id, e)| (id.clone(), e.seen_by_reader()))
                .collect(),
            remove: self
                .gone
                .iter()
                .filter(|(_, w)| w.revision > revision && revision > 0)
                .map(|(id, _)| id.clone())
                .collect(),
            said: Vec::new(),
        })
    }
    /// The whole Stage as one inspection view.
    pub fn view(&self) -> Value {
        Value::Object(self.since(0).unwrap_or_default().set)
    }
}

#[cfg(test)]
mod tests;
