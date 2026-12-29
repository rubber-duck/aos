//! Mermaid is a short way to write a graph. This reads the same subset as
//! packages/ipp-graph/mermaid.ts and turns it into elements of the Stage.
use super::{Fields, line};
use crate::runtime::Result;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn plain(text: &str) -> String {
    let text = text.trim();
    let text = text
        .strip_prefix('"')
        .and_then(|t| t.strip_suffix('"'))
        .filter(|t| !t.contains('"'))
        .unwrap_or(text);
    let mut out = String::new();
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        // Line breaks are `<br>`, and reserved characters `#quot;` or `#35;`.
        if c == '<'
            && let Some(end) = rest.find('>')
            && rest.is_char_boundary(1)
            && rest[1..end]
                .trim_end_matches('/')
                .trim()
                .eq_ignore_ascii_case("br")
        {
            out.push(' ');
            rest = &rest[end + 1..];
            continue;
        }
        if c == '#'
            && let Some(end) = rest.find(';')
        {
            let code = &rest[1..end];
            let point = match code {
                "quot" => Some('"'),
                _ if code.len() <= 6 && code.bytes().all(|b| b.is_ascii_digit()) => code
                    .parse()
                    .ok()
                    .and_then(char::from_u32)
                    .filter(|c| !c.is_control()),
                _ => None,
            };
            if let Some(point) = point {
                out.push(point);
                rest = &rest[end + 1..];
                continue;
            }
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    line(&out)
}

fn names(text: &str) -> Result<Vec<String>> {
    let names: Vec<_> = text.split(',').map(|s| s.trim().to_owned()).collect();
    if names.iter().any(String::is_empty) {
        return Err("Expected names separated by commas".into());
    }
    Ok(names)
}

/// Split only outside quoted labels, shape brackets and labels of links.
fn statements(line: &str) -> Vec<&str> {
    let (mut found, mut start) = (Vec::new(), 0);
    let (mut quote, mut pipe, mut depth, mut last) = (false, false, 0, ' ');
    for (i, c) in line.char_indices() {
        if c == '"' && last != '\\' {
            quote = !quote;
        }
        last = c;
        if quote {
            continue;
        }
        if c == '|' && depth == 0 {
            pipe = !pipe;
        }
        if pipe {
            continue;
        }
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            ';' if depth == 0 => {
                found.push(&line[start..i]);
                start = i + 1;
            }
            _ => (),
        }
    }
    found.push(&line[start..]);
    found
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

const SHAPES: [(&str, &str, &str); 8] = [
    ("[(", ")]", "cylinder"),
    ("[[", "]]", "box"),
    ("([", "])", "round"),
    ("((", "))", "circle"),
    ("{{", "}}", "diamond"),
    ("[", "]", "box"),
    ("{", "}", "diamond"),
    ("(", ")", "round"),
];

/// A dash belongs to a name only between two of its characters.
fn name(text: &str) -> usize {
    let word = |c: char| c.is_alphanumeric() || matches!(c, '_' | '.');
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        let next = chars.peek().map(|(_, c)| *c);
        let dash = c == '-' && i > 0 && next.is_some_and(|c| c.is_alphanumeric() || c == '_');
        if !word(c) && !dash {
            return i;
        }
    }
    text.len()
}
struct Atom<'a> {
    id: &'a str,
    label: Option<(String, &'static str)>,
    tail: &'a str,
}
fn atom(text: &str) -> Result<Atom<'_>> {
    let end = name(text);
    if end == 0 {
        return Err("Expected node ID".into());
    }
    let (id, rest) = (&text[..end], text[end..].trim_start());
    for (open, close, shape) in SHAPES {
        let Some(inner) = rest.strip_prefix(open) else {
            continue;
        };
        let (mut quote, mut last) = (false, ' ');
        for (i, c) in inner.char_indices() {
            if c == '"' && last != '\\' {
                quote = !quote;
            }
            last = c;
            if quote || !inner[i..].starts_with(close) {
                continue;
            }
            let label = plain(&inner[..i]);
            if label.is_empty() {
                return Err("Empty label".into());
            }
            return Ok(Atom {
                id,
                label: Some((label, shape)),
                tail: inner[i + close.len()..].trim_start(),
            });
        }
        return Err("Unclosed label".into());
    }
    Ok(Atom {
        id,
        label: None,
        tail: rest,
    })
}

#[derive(Clone)]
struct Link {
    arrow: &'static str,
    dotted: bool,
    label: String,
}
/// The length of a run of `c`, which has to be at least `least` long.
fn run(text: &str, c: char, least: usize) -> Option<usize> {
    let n = text.chars().take_while(|x| *x == c).count();
    (n >= least).then_some(n)
}
fn link(text: &str) -> Result<(Link, &str)> {
    let (both, body) = match text.strip_prefix('<') {
        Some(body) => (true, body),
        None => (false, text),
    };
    let start = text.len() - body.len();
    // How long the arrow is, whether it is dotted and whether it has a head.
    let simple = || {
        if let Some(rest) = body.strip_prefix('-')
            && let Some(dots) = run(rest, '.', 1)
            && rest[dots..].starts_with('-')
        {
            let n = dots + 2;
            return Some((n, true, body[n..].starts_with('>')));
        }
        let c = body.chars().next().filter(|c| matches!(c, '-' | '='))?;
        let n = run(body, c, 2)?;
        match body[n..].starts_with('>') {
            true => Some((n, false, true)),
            false if n >= 3 => Some((n, false, false)),
            false => None,
        }
    };
    let (mut length, mut dotted, mut head) = (0, false, false);
    let mut label = String::new();
    if let Some((n, dots, arrow)) = simple().filter(|(_, _, head)| *head || !both) {
        (length, dotted, head) = (start + n + usize::from(arrow), dots, arrow);
    } else if !both {
        // `-- text -->`, where the text says what the link is.
        for (open, close, dots) in [
            ("--", "-->", false),
            ("==", "==>", false),
            ("-.", ".->", true),
        ] {
            if let Some(inner) = body.strip_prefix(open)
                && let Some(end) = inner.find(close)
                && !inner[..end].trim().is_empty()
            {
                label = inner[..end].to_owned();
                (length, dotted, head) = (open.len() + end + close.len(), dots, true);
                break;
            }
        }
    }
    if length == 0 {
        return Err("Expected an arrow".into());
    }
    let mut rest = text[length..].trim_start();
    if let Some(inner) = rest.strip_prefix('|') {
        let end = inner.find('|').ok_or("Unclosed edge label")?;
        label = inner[..end].to_owned();
        rest = inner[end + 1..].trim_start();
    }
    let arrow = match (both, head) {
        (true, _) => "both",
        (_, true) => "forward",
        _ => "none",
    };
    let label = plain(&label);
    Ok((
        Link {
            arrow,
            dotted,
            label,
        },
        rest,
    ))
}

struct Node {
    label: String,
    shape: &'static str,
    style: Fields,
    group: String,
    to: Vec<Value>,
}
#[derive(Default)]
struct Graph {
    order: Vec<(bool, String)>,
    nodes: BTreeMap<String, Node>,
    groups: BTreeMap<String, (String, String)>,
    stack: Vec<String>,
    edges: Vec<(String, String, Link)>,
}
impl Graph {
    fn group(&self) -> String {
        self.stack.last().cloned().unwrap_or_default()
    }
    fn vertex<'a>(&mut self, text: &'a str) -> Result<(String, &'a str)> {
        let Atom { id, label, tail } = atom(text)?;
        if self.groups.contains_key(id) {
            return Err("Link to group".into());
        }
        let group = self.group();
        if let Some(node) = self.nodes.get_mut(id) {
            if !group.is_empty() {
                if !node.group.is_empty() && node.group != group {
                    return Err("Conflicting groups".into());
                }
                node.group = group;
            }
            if let Some((label, shape)) = label {
                (node.label, node.shape) = (label, shape);
            }
        } else {
            let (label, shape) = label.unwrap_or_else(|| (id.to_owned(), "box"));
            self.order.push((false, id.into()));
            let to = Vec::new();
            self.nodes.insert(
                id.into(),
                Node {
                    label,
                    shape,
                    style: Fields::new(),
                    group,
                    to,
                },
            );
        }
        // Styles are for flat drawings.
        let tail = match tail.strip_prefix(":::") {
            Some(style) => style
                .trim_start_matches(|c: char| c.is_alphanumeric() || matches!(c, '_' | '-'))
                .trim_start(),
            None => tail,
        };
        Ok((id.into(), tail))
    }
    fn ends<'a>(&mut self, mut text: &'a str) -> Result<(Vec<String>, &'a str)> {
        let mut ids = Vec::new();
        loop {
            let (id, tail) = self.vertex(text)?;
            ids.push(id);
            match tail.strip_prefix('&') {
                Some(next) => text = next.trim_start(),
                None => return Ok((ids, tail)),
            }
        }
    }
    fn statement(&mut self, text: &str) -> Result<()> {
        let word = text.split_whitespace().next().unwrap_or_default();
        if word == "subgraph" && text.len() > 8 {
            let spec = text[8..].trim();
            let (id, title) = match spec.strip_suffix(']').and_then(|s| s.split_once('[')) {
                Some((id, title)) if !id.trim().contains(char::is_whitespace) => (id.trim(), title),
                _ => (spec, spec),
            };
            if id.is_empty() || self.groups.contains_key(id) || self.nodes.contains_key(id) {
                return Err("Invalid subgraph".into());
            }
            self.order.push((true, id.into()));
            self.groups.insert(id.into(), (plain(title), self.group()));
            self.stack.push(id.into());
        } else if text == "end" {
            self.stack.pop().ok_or("Unmatched end")?;
        } else if matches!(word, "classDef" | "style" | "class" | "linkStyle")
            || (word == "direction" && !self.stack.is_empty())
        {
            // Only for flat drawings.
        } else {
            let (mut sources, mut tail) = self.ends(text)?;
            while !tail.is_empty() {
                let (link, rest) = link(tail)?;
                let (targets, next) = self.ends(rest)?;
                for source in &sources {
                    for target in &targets {
                        self.edges
                            .push((source.clone(), target.clone(), link.clone()));
                    }
                }
                (sources, tail) = (targets, next);
            }
        }
        Ok(())
    }
}

/// `%% @layer id "Label": A, B` and the other annotations.
fn annotate(graph: &mut Graph, layout: &mut Fields, name: &str, rest: &str) -> Result<()> {
    if matches!(name, "kind" | "size" | "emphasis") {
        let (value, ids) = rest
            .split_once(':')
            .ok_or_else(|| format!("Expected @{name} value: nodes"))?;
        let value = value.trim();
        match (name, value) {
            ("size", "small" | "medium" | "large") | ("emphasis", "high" | "low") => {}
            // An agent may use a word of its own. The screen knows some of them.
            ("kind", word) if !word.is_empty() => {}
            ("kind", _) => return Err("Say what kind it is, such as database".into()),
            ("size", _) => return Err("Use small, medium or large for size".into()),
            _ => return Err("Use high or low for emphasis".into()),
        }
        for id in names(ids)? {
            let node = graph
                .nodes
                .get_mut(&id)
                .ok_or_else(|| format!("Unknown node {id}"))?;
            if node.style.insert(name.into(), json!(value)).is_some() {
                return Err(format!("Duplicate {name} for {id}"));
            }
        }
        return Ok(());
    }
    let known = |id: &String| {
        if graph.nodes.contains_key(id) || graph.groups.contains_key(id) {
            Ok(())
        } else {
            Err(format!("Unknown node or subgraph {id}"))
        }
    };
    let key = if name == "hub" { "hubs" } else { name };
    if !matches!(name, "layer" | "order") && layout.contains_key(key) {
        return Err(format!("Use @{name} once"));
    }
    let value = match name {
        "layer" => {
            let wrong = "Expected @layer name \"Label\": members";
            let (head, members) = rest.rsplit_once(':').ok_or(wrong)?;
            let (id, label) = match head.split_once('"') {
                Some((id, label)) => (id.trim(), plain(label.trim_end().trim_end_matches('"'))),
                None => (head.trim(), plain(head)),
            };
            if id.is_empty() || id.contains(|c: char| c.is_whitespace() || ",|".contains(c)) {
                return Err(wrong.into());
            }
            let members = names(members)?;
            members.iter().try_for_each(known)?;
            let mut layers = layout.get("layers").cloned().unwrap_or_else(|| json!([]));
            let layers_list = layers.as_array_mut().unwrap();
            for layer in layers_list.iter() {
                if layer["id"] == id {
                    return Err("Duplicate layer".into());
                }
                if let Some(id) = members
                    .iter()
                    .find(|m| layer["members"].as_array().unwrap().contains(&json!(m)))
                {
                    return Err(format!("{id} is on two layers"));
                }
            }
            layers_list.push(json!({"id":id,"label":label,"members":members}));
            layout.insert("layers".into(), layers);
            return Ok(());
        }
        "rows" => {
            let rows = rest.split('|').map(names).collect::<Result<Vec<_>>>()?;
            let layers = layout.get("layers").and_then(Value::as_array);
            for id in rows.iter().flatten() {
                if !layers.into_iter().flatten().any(|l| l["id"] == json!(id)) {
                    known(id)?;
                }
            }
            json!(rows)
        }
        "order" => {
            let mut order = layout.get("order").cloned().unwrap_or_else(|| json!([]));
            for id in names(rest)? {
                known(&id)?;
                let list = order.as_array_mut().unwrap();
                if list.contains(&json!(id)) {
                    return Err("Duplicate position in order".into());
                }
                list.push(json!(id));
            }
            order
        }
        "hub" if rest == "none" => json!([]),
        "hub" => {
            let hubs = names(rest)?;
            if hubs.iter().any(|id| !graph.nodes.contains_key(id)) {
                return Err("Only a node can be a hub".into());
            }
            json!(hubs)
        }
        "spacing" => {
            let factor = rest
                .parse::<f64>()
                .ok()
                .filter(|f| f.is_finite() && *f >= 1.0);
            json!(factor.ok_or("Spacing must be a number of at least 1")?)
        }
        _ if ["auto", "all", "bundled"].contains(&rest) => json!(rest),
        _ => return Err("Use auto, all or bundled links".into()),
    };
    layout.insert(key.into(), value);
    Ok(())
}

/// Read a flowchart into the elements inside `root`, and put what belongs to
/// the whole graph into its fields.
pub fn read(root: &str, source: &str, fields: &mut Fields) -> Result<Vec<Value>> {
    let mut graph = Graph::default();
    let mut direction = None;
    let mut notes = Vec::new();
    let mut fenced = false;
    for (index, line) in source.lines().enumerate() {
        let raw = line.trim();
        let at = |e: String| format!("Line {} {e}", index + 1);
        if raw.is_empty() {
            continue;
        }
        if direction.is_none() && raw.eq_ignore_ascii_case("```mermaid") {
            fenced = true;
            continue;
        }
        if fenced && raw == "```" {
            fenced = false;
            continue;
        }
        if let Some(note) = raw.strip_prefix("%%")
            && !note.starts_with('{')
        {
            if let Some(note) = note.trim_start().strip_prefix('@') {
                let (name, rest) = note.split_once(char::is_whitespace).unwrap_or((note, ""));
                if [
                    "layer", "rows", "order", "hub", "spacing", "links", "kind", "size", "emphasis",
                ]
                .contains(&name)
                {
                    notes.push((name == "rows", index, name, rest.trim()));
                }
            }
            continue;
        }
        for mut text in statements(raw) {
            if direction.is_none() {
                let mut words = text.splitn(3, char::is_whitespace);
                let start = words.next().unwrap_or_default().to_ascii_lowercase();
                let way = words.next().unwrap_or_default().to_ascii_uppercase();
                if !["flowchart", "graph"].contains(&start.as_str())
                    || !["TB", "TD", "BT", "LR", "RL"].contains(&way.as_str())
                {
                    return Err(at("Use flowchart or graph with LR, RL, TD, TB or BT".into()));
                }
                direction = Some(way);
                text = words.next().unwrap_or_default().trim_start();
                if text.is_empty() {
                    continue;
                }
            }
            graph.statement(text).map_err(at)?;
        }
    }
    if !graph.stack.is_empty() {
        return Err("Subgraph needs end".into());
    }
    let direction = direction.filter(|_| !graph.nodes.is_empty());
    let direction = direction.ok_or("Add at least one node")?;
    // Rows can name a layer from a later line.
    notes.sort();
    let mut layout = Fields::new();
    for (_, index, name, rest) in notes {
        annotate(&mut graph, &mut layout, name, rest)
            .map_err(|e| format!("Line {} {e}", index + 1))?;
    }
    fields.insert("direction".into(), json!(direction));
    let layout = (!layout.is_empty()).then_some(Value::Object(layout));
    fields.insert("layout".into(), layout.unwrap_or(Value::Null));

    // Mermaid also allows spaces in the name of a subgraph.
    let address = |id: &str| {
        let keep = |c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-');
        let id: String = id.chars().map(|c| if keep(c) { c } else { '-' }).collect();
        format!("{root}/{id}")
    };
    let mut linked = BTreeSet::new();
    for (source, target, link) in std::mem::take(&mut graph.edges) {
        let mut to = json!({"id":address(&target)});
        if !link.label.is_empty() {
            to["label"] = json!(link.label);
        }
        if link.dotted {
            to["dotted"] = json!(true);
        }
        if link.arrow != "forward" {
            to["arrow"] = json!(link.arrow);
        }
        if linked.insert(format!("{source}\n{to}")) {
            graph.nodes.get_mut(&source).unwrap().to.push(to);
        }
    }
    // Nested as Mermaid wrote it. Null clears what an older version had.
    fn inside(graph: &Graph, group: &str, address: &impl Fn(&str) -> String) -> Vec<Value> {
        let mut found = Vec::new();
        for (is_group, id) in &graph.order {
            if *is_group {
                let (label, parent) = &graph.groups[id];
                if parent == group {
                    found.push(json!({"id":address(id),"type":"group","label":label,
                        "children":inside(graph, id, address)}));
                }
            } else if graph.nodes[id].group == group {
                let node = &graph.nodes[id];
                let shape = (node.shape != "box").then_some(node.shape);
                let to = (!node.to.is_empty()).then_some(&node.to);
                found.push(json!({"id":address(id),"type":"item","label":node.label,
                    "kind":node.style.get("kind"),
                    "shape":shape,"size":node.style.get("size"),
                    "emphasis":node.style.get("emphasis"),"to":to}));
            }
        }
        found
    }
    Ok(inside(&graph, "", &address))
}
