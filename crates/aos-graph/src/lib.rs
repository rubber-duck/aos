//! Scoped Grafeo graph, transactional writes, and portable read-only replicas.
mod storage;
use grafeo::{EdgeId, GrafeoDB, NodeId};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub type Result<T> = std::result::Result<T, String>;
pub type Scopes = BTreeSet<String>;
pub const FORMAT: &str = "aos.graph.snapshot/1";
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Embedding {
    pub model: String,
    pub vector: Vec<f32>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Data {
    Entity {
        label: String,
    },
    Assertion {
        subject: String,
        predicate: String,
        object: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        embedding: Option<Embedding>,
    },
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub id: String,
    pub scope: String,
    pub version: String,
    pub data: Data,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Put {
    pub id: String,
    pub scope: String,
    pub expected_version: Option<String>,
    pub data: Data,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Delete {
    pub id: String,
    pub expected_version: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Batch {
    #[serde(default)]
    pub puts: Vec<Put>,
    #[serde(default)]
    pub deletes: Vec<Delete>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    format: String,
    records: Vec<Record>,
}
#[derive(Serialize)]
pub struct Hit<'a> {
    pub id: &'a str,
    pub text: &'a str,
    pub score: f32,
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    In,
    Out,
    Both,
}

pub fn valid_name(s: &str) -> bool {
    !s.is_empty() && !s.chars().any(char::is_control)
}
pub fn validate_vector(v: &[f32]) -> Result<()> {
    let norm: f32 = v.iter().map(|x| x * x).sum();
    if v.is_empty() || !norm.is_finite() || norm <= 0.0 {
        return Err("invalid finite nonzero embedding".into());
    }
    Ok(())
}
fn new_version() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(u128::from_le_bytes(bytes).to_string())
}
type Records = BTreeMap<String, Record>;
fn entity<'a>(records: &'a Records, id: &str) -> Result<&'a Record> {
    records
        .get(id)
        .filter(|r| matches!(r.data, Data::Entity { .. }))
        .ok_or_else(|| "unavailable endpoint".into())
}
fn permitted(records: &Records, r: &Record, scopes: &Scopes) -> bool {
    if !scopes.contains(&r.scope) {
        return false;
    }
    match &r.data {
        Data::Entity { .. } => true,
        Data::Assertion {
            subject, object, ..
        } => [subject, object]
            .iter()
            .all(|id| entity(records, id).is_ok_and(|e| scopes.contains(&e.scope))),
    }
}
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
struct Partition {
    model: String,
    scopes: Scopes,
    dimensions: usize,
}
impl Partition {
    fn label(&self) -> String {
        // Grafeo 0.5 writes index definitions as "label:property" and splits at the first colon.
        self.legacy_label().replace('%', "%25").replace(':', "%3A")
    }

    fn legacy_label(&self) -> String {
        format!(
            "Vector{}",
            serde_json::to_string(self).expect("strings and usize serialize")
        )
    }
}

struct PartitionIndex {
    label: String,
    count: usize,
}

pub struct Graph {
    db: GrafeoDB,
    records: Records,
    entities: BTreeMap<String, NodeId>,
    facts: BTreeMap<String, (EdgeId, Option<NodeId>)>,
    edges: BTreeMap<EdgeId, String>,
    vectors: BTreeMap<NodeId, String>,
    partitions: BTreeMap<Partition, PartitionIndex>,
}

impl Graph {
    pub fn record_count(&self) -> usize {
        self.records.len()
    }

    pub fn scopes(&self) -> Scopes {
        self.records.values().map(|r| r.scope.clone()).collect()
    }
    pub fn restore(bytes: &[u8]) -> Result<Self> {
        let mut graph = Self::empty()?;
        graph.import(bytes)?;
        Ok(graph)
    }
    /// Import a complete logical snapshot into an empty database, preserving versions.
    pub fn import(&mut self, reader: impl std::io::Read) -> Result<()> {
        if !self.records.is_empty() {
            return Err("import requires an empty graph".into());
        }
        let snapshot: Snapshot = serde_json::from_reader(reader).map_err(|e| e.to_string())?;
        if snapshot.format != FORMAT {
            return Err("unsupported graph bundle".into());
        }
        let mut changes = BTreeMap::new();
        let mut scopes = Scopes::new();
        for r in snapshot.records {
            scopes.insert(r.scope.clone());
            if changes.insert(r.id.clone(), Some(r)).is_some() {
                return Err("duplicate graph ID".into());
            }
        }
        self.commit(changes, &scopes, || false)
    }
    pub fn write_snapshot(&self, mut out: impl std::io::Write, allowed: &Scopes) -> Result<Scopes> {
        let mut used = Scopes::new();
        write!(out, "{{\"format\":\"{FORMAT}\",\"records\":[").map_err(|e| e.to_string())?;
        let mut first = true;
        for r in self
            .records
            .values()
            .filter(|r| permitted(&self.records, r, allowed))
        {
            if !first {
                out.write_all(b",").map_err(|e| e.to_string())?
            }
            first = false;
            used.insert(r.scope.clone());
            serde_json::to_writer(&mut out, r).map_err(|e| e.to_string())?;
        }
        out.write_all(b"]}")
            .and_then(|_| out.flush())
            .map_err(|e| e.to_string())?;
        Ok(used)
    }
    pub fn snapshot(&self, allowed: &Scopes) -> Result<(Vec<u8>, Scopes)> {
        let mut bytes = Vec::new();
        let used = self.write_snapshot(&mut bytes, allowed)?;
        Ok((bytes, used))
    }
    /// Compare record membership and versions. A graph-wide replica watch uses
    /// exactly the same visibility predicate as its snapshot.
    pub fn watch_view(&self, target: Option<&str>, scopes: &Scopes) -> BTreeMap<String, String> {
        let Some(target) = target else {
            return self
                .records
                .values()
                .filter(|r| permitted(&self.records, r, scopes))
                .map(|r| (r.id.clone(), r.version.clone()))
                .collect();
        };
        let mut view = BTreeMap::new();
        let Ok(root) = entity(&self.records, target) else {
            return view;
        };
        if !scopes.contains(&root.scope) {
            return view;
        }
        view.insert(root.id.clone(), root.version.clone());
        let n = self.entities[target];
        let session = self.db.session();
        for (_, edge) in session
            .get_neighbors_outgoing(n)
            .into_iter()
            .chain(session.get_neighbors_incoming(n))
        {
            let r = &self.records[&self.edges[&edge]];
            if let Data::Assertion {
                subject, object, ..
            } = &r.data
                && permitted(&self.records, r, scopes)
            {
                for record in [r, &self.records[subject], &self.records[object]] {
                    view.insert(record.id.clone(), record.version.clone());
                }
            }
        }
        view
    }
    /// Record scopes and entity kinds are immutable. Only touched records can
    /// enter or leave a graph-wide projection under an unchanged scope grant.
    pub fn update_graph_watch(
        &self,
        view: &mut BTreeMap<String, String>,
        scopes: &Scopes,
        touched: &[String],
    ) -> bool {
        let mut changed = false;
        for id in touched {
            if let Some(r) = self
                .records
                .get(id)
                .filter(|r| permitted(&self.records, r, scopes))
            {
                changed |= view.get(id) != Some(&r.version);
                view.insert(id.clone(), r.version.clone());
            } else {
                changed |= view.remove(id).is_some();
            }
        }
        changed
    }
    pub fn search(
        &self,
        query: &[f32],
        model: &str,
        k: usize,
        allowed: &Scopes,
    ) -> Result<Vec<Hit<'_>>> {
        validate_vector(query)?;
        if k == 0 || !valid_name(model) {
            return Err("invalid search bounds or model".into());
        }
        let mut hits = vec![];
        for (part, index) in self
            .partitions
            .iter()
            .filter(|(p, _)| p.model == model && p.scopes.is_subset(allowed))
        {
            if part.dimensions != query.len() {
                return Err("query dimension mismatch".into());
            }
            for (node, distance) in self
                .db
                .vector_search(
                    &index.label,
                    "embedding",
                    query,
                    k.min(index.count),
                    None,
                    None,
                )
                .map_err(|e| e.to_string())?
            {
                let id = self.vectors.get(&node).ok_or("inconsistent vector index")?;
                let record = &self.records[id];
                if let Data::Assertion { text, .. } = &record.data
                    && permitted(&self.records, record, allowed)
                {
                    hits.push(Hit {
                        id: &record.id,
                        text,
                        score: 1.0 - distance,
                    });
                }
            }
        }
        hits.sort_by(|a, b| b.score.total_cmp(&a.score).then(a.id.cmp(b.id)));
        hits.truncate(k);
        Ok(hits)
    }
    pub fn traverse(
        &self,
        start: &str,
        direction: Direction,
        predicates: &Scopes,
        depth: usize,
        limit: usize,
        allowed: &Scopes,
    ) -> Result<(Vec<Vec<String>>, bool)> {
        if depth == 0 || limit == 0 {
            return Err("invalid traversal bounds".into());
        }
        let mut paths = Vec::new();
        if !entity(&self.records, start).is_ok_and(|r| allowed.contains(&r.scope)) {
            return Ok((paths, false));
        }
        let mut queue = VecDeque::from([(start.to_string(), vec![start.to_string()])]);
        let session = self.db.session();
        while let Some((at, path)) = queue.pop_front() {
            let n = self.entities[&at];
            let mut adjacent = vec![];
            if matches!(direction, Direction::Out | Direction::Both) {
                adjacent.extend(session.get_neighbors_outgoing(n));
            }
            if matches!(direction, Direction::In | Direction::Both) {
                adjacent.extend(session.get_neighbors_incoming(n));
            }
            adjacent.sort_by_key(|(_, edge)| &self.edges[edge]);
            adjacent.dedup();
            for (_, edge) in adjacent {
                let r = &self.records[&self.edges[&edge]];
                let Data::Assertion {
                    subject,
                    object,
                    predicate,
                    ..
                } = &r.data
                else {
                    unreachable!()
                };
                let to = if subject == &at { object } else { subject };
                if (!predicates.is_empty() && !predicates.contains(predicate))
                    || path.iter().step_by(2).any(|id| id == to)
                    || !permitted(&self.records, r, allowed)
                {
                    continue;
                }
                if paths.len() == limit {
                    return Ok((paths, true));
                }
                let mut next = path.clone();
                next.extend([r.id.clone(), to.clone()]);
                if next.len() / 2 < depth {
                    queue.push_back((to.clone(), next.clone()));
                }
                paths.push(next);
            }
        }
        Ok((paths, false))
    }
}

/// A cooperating caller's read-only replica. An invalidated replica stays
/// unavailable until a complete, validated replacement can be published.
#[derive(Default)]
pub struct Replica {
    installed: Option<Graph>,
    stale: bool,
}
impl Replica {
    pub fn invalidate(&mut self) {
        self.stale = true;
    }
    pub fn view(&self) -> Option<&Graph> {
        self.installed.as_ref().filter(|_| !self.stale)
    }
    /// The transport must verify the explicit successful end and byte count
    /// before resolving the input future with the complete bundle.
    pub async fn refresh(&mut self, transfer: impl Future<Output = Result<Vec<u8>>>) -> Result<()> {
        self.refresh_reader(async { transfer.await.map(std::io::Cursor::new) })
            .await
    }

    pub async fn refresh_reader<R: std::io::Read>(
        &mut self,
        transfer: impl Future<Output = Result<R>>,
    ) -> Result<()> {
        self.invalidate();
        let mut replacement = Graph::empty()?;
        replacement.import(transfer.await?)?;
        self.installed = Some(replacement);
        self.stale = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn endpoint_scopes_protect_search_traversal_watches_and_exports() -> Result<()> {
        let shared = Scopes::from(["shared".into()]);
        let both = Scopes::from(["shared".into(), "private".into()]);
        let puts = json!({"puts":[
            {"id":"a","scope":"shared","data":{"kind":"entity","label":"A"}},
            {"id":"b","scope":"private","data":{"kind":"entity","label":"B"}},
            {"id":"ab","scope":"shared","data":{"kind":"assertion","subject":"a","object":"b","predicate":"knows","text":"hidden by endpoint","embedding":{"model":"v1","vector":[1,0]}}}
        ]});
        let mut graph = Graph::empty()?;
        let versions = graph.apply(serde_json::from_value(puts).unwrap(), &both, &both, || {
            false
        })?;
        assert!(graph.search(&[1., 0.], "v1", 1, &shared)?.is_empty());
        assert!(
            graph
                .traverse("a", Direction::Both, &Scopes::new(), 8, 1, &shared)?
                .0
                .is_empty()
        );
        assert_eq!(
            graph.watch_view(Some("a"), &shared),
            BTreeMap::from([("a".into(), versions["a"].clone())])
        );
        let (bytes, scopes) = graph.snapshot(&shared)?;
        assert_eq!(scopes, shared);
        assert_eq!(
            Graph::restore(&bytes)?.watch_view(None, &both),
            graph.watch_view(Some("a"), &shared)
        );
        let deletes = json!({"deletes":[{"id":"ab","expectedVersion":versions["ab"]}]});
        assert!(
            graph
                .apply(
                    serde_json::from_value(deletes).unwrap(),
                    &shared,
                    &shared,
                    || false
                )
                .is_err()
        );
        let stale = json!({"puts":[{"id":"new","scope":"shared","data":{"kind":"entity","label":"New"}}],"deletes":[{"id":"a","expectedVersion":"old"}]});
        assert!(
            graph
                .apply(serde_json::from_value(stale).unwrap(), &both, &both, || {
                    false
                })
                .is_err()
        );
        let orphan = json!({"deletes":[{"id":"a","expectedVersion":versions["a"]}]});
        assert!(
            graph
                .apply(
                    serde_json::from_value(orphan).unwrap(),
                    &both,
                    &both,
                    || false
                )
                .is_err()
        );
        assert_eq!(graph.watch_view(None, &both).len(), 3);
        let (bytes, _) = graph.snapshot(&both)?;
        let mut bundle: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let duplicate = bundle["records"][0].clone();
        bundle["records"].as_array_mut().unwrap().push(duplicate);
        assert!(Graph::restore(&serde_json::to_vec(&bundle).unwrap()).is_err());
        Ok(())
    }
}
