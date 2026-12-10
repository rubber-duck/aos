use super::*;
use grafeo::{Session, Value};

type Entities = BTreeMap<String, NodeId>;
type Changes = BTreeMap<String, Option<Record>>;
type Facts = BTreeMap<String, (EdgeId, Option<NodeId>)>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl Data {
    fn endpoints(&self) -> Option<(&str, &str, &str)> {
        match self {
            Self::Entity { .. } => None,
            Self::Assertion {
                subject,
                predicate,
                object,
                ..
            } => Some((subject, predicate, object)),
        }
    }
    fn embedding(&self) -> Option<&Embedding> {
        match self {
            Self::Assertion { embedding, .. } => embedding.as_ref(),
            _ => None,
        }
    }
}

fn partition<'a>(r: &Record, lookup: impl Fn(&str) -> Option<&'a Record>) -> Option<Partition> {
    let embedding = r.data.embedding()?;
    let (from, _, to) = r.data.endpoints()?;
    Some(Partition {
        model: embedding.model.clone(),
        dimensions: embedding.vector.len(),
        scopes: [
            r.scope.clone(),
            lookup(from)?.scope.clone(),
            lookup(to)?.scope.clone(),
        ]
        .into(),
    })
}

impl Graph {
    fn with_db(db: GrafeoDB) -> Self {
        Self {
            db,
            records: Records::new(),
            entities: BTreeMap::new(),
            facts: Facts::new(),
            edges: BTreeMap::new(),
            vectors: BTreeMap::new(),
            partitions: BTreeMap::new(),
        }
    }

    pub fn empty() -> Result<Self> {
        Ok(Self::with_db(GrafeoDB::new_in_memory()))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn open(path: &std::path::Path) -> Result<Self> {
        let mut graph = Self::with_db(GrafeoDB::open(path).map_err(err)?);
        let mut vector_ids = BTreeMap::new();
        for n in graph.db.iter_nodes() {
            if let Some(Value::String(id)) = n.get_property("assertion") {
                let [label] = n.labels.as_slice() else {
                    return Err("invalid stored vector label".into());
                };
                if vector_ids
                    .insert(id.to_string(), (n.id, label.clone()))
                    .is_some()
                {
                    return Err("duplicate stored vector".into());
                }
                graph.vectors.insert(n.id, id.to_string());
            } else {
                let Some(Value::String(json)) = n.get_property("record") else {
                    return Err("missing stored entity".into());
                };
                let r: Record = serde_json::from_str(json).map_err(err)?;
                if !matches!(r.data, Data::Entity { .. }) {
                    return Err("invalid stored entity".into());
                }
                graph.entities.insert(r.id.clone(), n.id);
                if graph.records.insert(r.id.clone(), r).is_some() {
                    return Err("duplicate stored entity".into());
                }
            }
        }
        for e in graph.db.iter_edges() {
            let Some(Value::String(json)) = e.get_property("record") else {
                return Err("missing stored assertion".into());
            };
            let r: Record = serde_json::from_str(json).map_err(err)?;
            let (from, predicate, to) = r.data.endpoints().ok_or("invalid stored edge")?;
            if graph.entities.get(from) != Some(&e.src)
                || graph.entities.get(to) != Some(&e.dst)
                || predicate != e.edge_type.as_str()
            {
                return Err("inconsistent stored edge".into());
            }
            let stored = vector_ids.remove(&r.id);
            let node = stored.as_ref().map(|(node, _)| *node);
            if node.is_some() != r.data.embedding().is_some() {
                return Err("inconsistent stored embedding".into());
            }
            if let (Some(key), Some((_, label))) =
                (partition(&r, |id| graph.records.get(id)), stored)
            {
                if label.as_str() != key.label() && label.as_str() != key.legacy_label() {
                    return Err("inconsistent stored vector label".into());
                }
                let index = graph
                    .partitions
                    .entry(key)
                    .or_insert_with(|| PartitionIndex {
                        label: label.to_string(),
                        count: 0,
                    });
                if index.label != label.as_str() {
                    return Err("inconsistent stored partition".into());
                }
                index.count += 1;
            }
            graph.edges.insert(e.id, r.id.clone());
            graph.facts.insert(r.id.clone(), (e.id, node));
            if graph.records.insert(r.id.clone(), r).is_some() {
                return Err("duplicate stored ID".into());
            }
        }
        if !vector_ids.is_empty() {
            return Err("orphan stored embedding".into());
        }
        for key in graph.partitions.keys() {
            graph.ensure_index(key)?;
        }
        Ok(graph)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn close(self) -> Result<()> {
        self.db.close().map_err(err)
    }

    fn index_label(&self, key: &Partition) -> String {
        self.partitions
            .get(key)
            .map_or_else(|| key.label(), |index| index.label.clone())
    }

    fn ensure_index(&self, key: &Partition) -> Result<()> {
        let label = self.index_label(key);
        if !self.db.graph_store().has_vector_index(&label, "embedding") {
            self.db
                .create_vector_index(
                    &label,
                    "embedding",
                    Some(key.dimensions),
                    Some("cosine"),
                    None,
                    None,
                    None,
                )
                .map_err(err)?;
        }
        Ok(())
    }

    pub fn apply(
        &mut self,
        batch: Batch,
        read: &Scopes,
        write: &Scopes,
        cancelled: impl FnOnce() -> bool,
    ) -> Result<BTreeMap<String, String>> {
        let mut changes = Changes::new();
        let mut versions = BTreeMap::new();
        for put in batch.puts {
            let old = self.records.get(&put.id);
            if changes.contains_key(&put.id)
                || !write.contains(&put.scope)
                || old.map(|r| r.version.as_str()) != put.expected_version.as_deref()
                || old.is_some_and(|r| {
                    r.scope != put.scope
                        || std::mem::discriminant(&r.data) != std::mem::discriminant(&put.data)
                })
            {
                return Err("write denied or version conflict".into());
            }
            let version = new_version()?;
            versions.insert(put.id.clone(), version.clone());
            changes.insert(
                put.id.clone(),
                Some(Record {
                    id: put.id,
                    version,
                    scope: put.scope,
                    data: put.data,
                }),
            );
        }
        for del in batch.deletes {
            let old = self
                .records
                .get(&del.id)
                .ok_or("write denied or version conflict")?;
            if !write.contains(&old.scope)
                || old.version != del.expected_version
                || changes.insert(del.id, None).is_some()
            {
                return Err("write denied or version conflict".into());
            }
        }
        self.commit(changes, read, cancelled)?;
        Ok(versions)
    }

    fn validate_changes(
        &self,
        changes: &Changes,
        read: &Scopes,
    ) -> Result<BTreeMap<Partition, isize>> {
        let after = |id: &str| {
            changes
                .get(id)
                .map_or_else(|| self.records.get(id), Option::as_ref)
        };
        let mut counts = BTreeMap::<Partition, isize>::new();
        for (id, new) in changes {
            let old = self.records.get(id);
            if let Some(r) = old {
                if let Some((from, _, to)) = r.data.endpoints() {
                    for id in [from, to] {
                        if !read.contains(&entity(&self.records, id)?.scope) {
                            return Err("unavailable endpoint".into());
                        }
                    }
                }
                if let Some(key) = partition(r, |id| self.records.get(id)) {
                    *counts.entry(key).or_default() -= 1
                }
            }
            let Some(r) = new else { continue };
            if !valid_name(id) || !valid_name(&r.scope) || !valid_name(&r.version) {
                return Err("invalid record identity".into());
            }
            match &r.data {
                Data::Entity { label } if !valid_name(label) => {
                    return Err("invalid entity label".into());
                }
                Data::Assertion {
                    subject,
                    predicate,
                    object,
                    embedding,
                    ..
                } => {
                    if !valid_name(predicate) {
                        return Err("invalid assertion predicate".into());
                    }
                    for id in [subject, object] {
                        if !after(id).is_some_and(|n| {
                            matches!(&n.data, Data::Entity { .. }) && read.contains(&n.scope)
                        }) {
                            return Err("unavailable endpoint".into());
                        }
                    }
                    if let Some(v) = embedding {
                        if !valid_name(&v.model) {
                            return Err("invalid embedding model".into());
                        }
                        validate_vector(&v.vector)?;
                        *counts.entry(partition(r, after).unwrap()).or_default() += 1;
                    }
                }
                _ => {}
            }
        }
        // Check new partitions against the final membership. An entire vector space
        // can change dimension atomically when its last old vector is replaced.
        for (key, delta) in &counts {
            if *delta <= 0 || self.partitions.contains_key(key) {
                continue;
            }
            if self.partitions.iter().any(|(p, n)| {
                p.model == key.model
                    && p.dimensions != key.dimensions
                    && n.count.checked_add_signed(*counts.get(p).unwrap_or(&0)) != Some(0)
            }) || counts
                .iter()
                .any(|(p, n)| p.model == key.model && p.dimensions != key.dimensions && *n > 0)
            {
                return Err("inconsistent model dimension".into());
            }
        }
        Ok(counts)
    }

    fn stage_entities(&self, tx: &Session, changes: &Changes) -> Result<Entities> {
        let mut entities = Entities::new();
        // Remove changed topology before deleting entities. Grafeo rejects an
        // entity deletion if any surviving incident edge still references it.
        for (id, new) in changes {
            if let Some((edge, _)) = self.facts.get(id)
                && self.records[id].data.endpoints()
                    != new.as_ref().and_then(|r| r.data.endpoints())
            {
                tx.delete_edge(*edge).map_err(err)?;
            }
        }
        for (id, new) in changes {
            if let Some(r) = new
                .as_ref()
                .filter(|r| matches!(r.data, Data::Entity { .. }))
            {
                let json = serde_json::to_string(r).map_err(err)?;
                if let Some(n) = self.entities.get(id) {
                    tx.set_node_property(*n, "record", json.into())
                        .map_err(err)?;
                } else {
                    entities.insert(
                        id.clone(),
                        tx.create_node_with_props(&["Entity"], [("record", json)])
                            .map_err(err)?,
                    );
                }
            } else if new.is_none()
                && let Some(n) = self.entities.get(id)
            {
                tx.delete_node(*n)
                    .map_err(|_| "entity has remaining assertions".to_string())?;
            }
        }
        Ok(entities)
    }

    fn stage_facts(&self, tx: &Session, changes: &Changes, entities: &Entities) -> Result<Facts> {
        let mut facts = Facts::new();
        let node = |id: &str| *entities.get(id).unwrap_or_else(|| &self.entities[id]);
        let after = |id: &str| {
            changes
                .get(id)
                .map_or_else(|| self.records.get(id), Option::as_ref)
        };
        for (id, new) in changes {
            let old = self.records.get(id);
            let old_vector = self.facts.get(id).and_then(|(_, v)| *v);
            let next = new.as_ref();
            let old_key = old.and_then(|r| partition(r, |id| self.records.get(id)));
            let key = next.and_then(|r| partition(r, after));
            let mut vector = old_vector;
            if old_key != key {
                if let Some(n) = old_vector {
                    tx.delete_node(n).map_err(err)?;
                }
                vector = None;
            }
            let Some(r) = next else { continue };
            let Some((from, predicate, to)) = r.data.endpoints() else {
                continue;
            };
            let json = serde_json::to_string(r).map_err(err)?;
            let edge = if old.and_then(|r| r.data.endpoints()) == r.data.endpoints() {
                let edge = self.facts[id].0;
                tx.set_edge_property(edge, "record", json.into())
                    .map_err(err)?;
                edge
            } else {
                tx.create_edge_with_props(node(from), node(to), predicate, [("record", json)])
                    .map_err(err)?
            };
            if let Some(v) = r.data.embedding() {
                if vector.is_none() {
                    vector = Some(
                        tx.create_node_with_props(
                            &[&self.index_label(&key.unwrap())],
                            [("assertion", id.as_str())],
                        )
                        .map_err(err)?,
                    );
                }
                if vector != old_vector || old.and_then(|r| r.data.embedding()) != Some(v) {
                    tx.set_node_property(
                        vector.unwrap(),
                        "embedding",
                        Value::Vector(v.vector.clone().into()),
                    )
                    .map_err(err)?;
                }
            }
            facts.insert(id.clone(), (edge, vector));
        }
        Ok(facts)
    }

    pub(super) fn commit(
        &mut self,
        changes: Changes,
        read: &Scopes,
        cancelled: impl FnOnce() -> bool,
    ) -> Result<()> {
        let counts = self.validate_changes(&changes, read)?;
        let new_indexes: Vec<_> = counts
            .keys()
            .filter(|key| !self.partitions.contains_key(key))
            .collect();
        let write = || -> Result<_> {
            for key in &new_indexes {
                self.ensure_index(key)?;
            }
            let mut tx = self.db.session();
            tx.begin_transaction().map_err(err)?;
            // Session drop rolls back staged writes on every early return.
            let entities = self.stage_entities(&tx, &changes)?;
            let facts = self.stage_facts(&tx, &changes, &entities)?;
            if cancelled() {
                return Err("DeliveryCancelled: graph write was cancelled before commit".into());
            }
            tx.commit().map_err(err)?;
            Ok((entities, facts))
        };
        let (entities, facts) = write().inspect_err(|_| {
            for key in new_indexes {
                self.db.drop_vector_index(&key.label(), "embedding");
            }
        })?;
        for (id, new) in changes {
            if let Some((edge, vec)) = self.facts.remove(&id) {
                self.edges.remove(&edge);
                if let Some(n) = vec {
                    self.vectors.remove(&n);
                }
            }
            if let Some(r) = new {
                self.records.insert(id, r);
            } else {
                self.entities.remove(&id);
                self.records.remove(&id);
            }
        }
        self.entities.extend(entities);
        for (id, (edge, vec)) in facts {
            self.edges.insert(edge, id.clone());
            if let Some(n) = vec {
                self.vectors.insert(n, id.clone());
            }
            self.facts.insert(id, (edge, vec));
        }
        for (key, delta) in counts {
            let index = self
                .partitions
                .entry(key.clone())
                .or_insert_with(|| PartitionIndex {
                    label: key.label(),
                    count: 0,
                });
            index.count = index
                .count
                .checked_add_signed(delta)
                .expect("validated partition membership");
            if index.count == 0 {
                self.db.drop_vector_index(&index.label, "embedding");
                self.partitions.remove(&key);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value as Json, json};

    fn batch(value: Json) -> Batch {
        serde_json::from_value(value).unwrap()
    }
    fn entity_put(id: &str, scope: &str) -> Json {
        json!({"id":id,"scope":scope,"data":{"kind":"entity","label":id}})
    }
    fn fact(id: &str, to: &str, vector: Json) -> Json {
        json!({"id":id,"scope":"public","data":{"kind":"assertion","subject":"a","predicate":"link","object":to,"embedding":{"model":"v","vector":vector},"text":id}})
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn reopen_scalar_and_legacy_partitions_then_append() -> Result<()> {
        let dir = std::env::temp_dir().join(new_version()?);
        std::fs::create_dir(&dir).map_err(err)?;
        let allowed = Scopes::from(["public".into()]);
        let model = "mail:%3A";
        let key = Partition {
            model: model.into(),
            dimensions: 2,
            scopes: allowed.clone(),
        };
        let mut ab = fact("ab", "b", json!([1, 0]));
        ab["data"]["embedding"]["model"] = json!(model);
        for legacy in [false, true] {
            let path = dir.join(if legacy {
                "legacy.grafeo"
            } else {
                "scalar.grafeo"
            });
            let mut graph = Graph::open(&path)?;
            let label = if legacy {
                key.legacy_label()
            } else {
                key.label()
            };
            // Seed the plain index and node layout used by existing AoS databases.
            if legacy {
                graph.partitions.insert(
                    key.clone(),
                    PartitionIndex {
                        label: label.clone(),
                        count: 0,
                    },
                );
                graph.ensure_index(&key)?;
            }
            graph.apply(
                batch(json!({"puts": [entity_put("a", "public"), entity_put("b","public"), ab]})),
                &allowed,
                &allowed,
                || false,
            )?;
            if !legacy {
                assert!(!label.contains(':'));
                graph
                    .db
                    .create_vector_index(
                        &label,
                        "embedding",
                        Some(2),
                        Some("cosine"),
                        None,
                        None,
                        Some("scalar"),
                    )
                    .map_err(err)?;
            }
            graph.close()?;
            let mut graph = Graph::open(&path)?;
            let index = graph
                .db
                .store()
                .get_vector_index(&label, "embedding")
                .expect("persisted index");
            assert_eq!(
                index.quantization_type().map(|t| t.name()),
                (!legacy).then_some("scalar")
            );
            assert_eq!(index.len(), 1);
            drop(index);
            assert_eq!(graph.search(&[1., 0.], model, 1, &allowed)?[0].id, "ab");
            let mut second = ab.clone();
            second["id"] = json!("second");
            second["data"]["embedding"]["vector"] = json!([0, 1]);
            graph.apply(batch(json!({"puts": [second]})), &allowed, &allowed, || {
                false
            })?;
            graph.close()?;
            let graph = Graph::open(&path)?;
            let hits = graph.search(&[0., 1.], model, 2, &allowed)?;
            assert_eq!(
                hits.iter().map(|h| h.id).collect::<Vec<_>>(),
                ["second", "ab"]
            );
            graph.close()?;
        }
        std::fs::remove_dir_all(dir).map_err(err)
    }

    #[test]
    fn incremental_rewire_reindex_delete_and_rollback() -> Result<()> {
        let mut g = Graph::empty()?;
        let public = Scopes::from(["public".into()]);
        let all = Scopes::from(["public".into(), "private".into()]);
        let mut ab = fact("ab", "b", json!([1, 0]));
        let mut ac = fact("ac", "c", json!([0, 1]));
        let initial = batch(
            json!({"puts":[ab,ac,entity_put("a","public"),entity_put("b","public"),entity_put("c","public"),entity_put("d","private")]}),
        );
        let versions = g.apply(initial, &all, &all, || false)?;
        let untouched = g.facts["ac"];
        ab["expectedVersion"] = json!(versions["ab"]);
        let original_handles = g.facts["ab"];
        ab["data"]["embedding"]["vector"] = json!([-1, 0]);
        assert!(
            g.apply(batch(json!({"puts":[ab]})), &all, &all, || true)
                .is_err()
        );
        assert_eq!(g.search(&[1., 0.], "v", 1, &public)?[0].id, "ab");
        let changed = g.apply(batch(json!({"puts":[ab]})), &all, &all, || false)?;
        assert_eq!(g.facts["ab"], original_handles);
        assert_eq!(g.search(&[1., 0.], "v", 1, &public)?[0].id, "ac");
        ab["expectedVersion"] = json!(changed["ab"]);
        ab["data"]["embedding"]["vector"] = json!([1, 0]);
        ab["data"]["object"] = json!("d");
        let change = json!({"puts":[ab],"deletes":[{"id":"b","expectedVersion":versions["b"]}]});
        let before = g.snapshot(&all)?.0;
        assert!(g.apply(batch(change.clone()), &all, &all, || true).is_err());
        assert_eq!(g.snapshot(&all)?.0, before);
        assert_eq!(g.search(&[1., 0.], "v", 2, &public)?[0].id, "ac");
        assert_eq!(
            g.traverse("b", Direction::In, &Scopes::new(), 1, 10, &public)?
                .0
                .len(),
            1
        );

        let updated = g.apply(batch(change), &all, &all, || false)?;
        assert_eq!(
            g.search(&[1., 0.], "v", 2, &public)?
                .iter()
                .map(|h| h.id)
                .collect::<Vec<_>>(),
            ["ac"]
        );
        assert_eq!(g.search(&[1., 0.], "v", 2, &all)?[0].id, "ab");
        assert_eq!(g.facts["ac"], untouched);
        assert!(
            g.traverse("b", Direction::In, &Scopes::new(), 1, 10, &all)?
                .0
                .is_empty()
        );
        assert_eq!(
            g.traverse("d", Direction::In, &Scopes::new(), 1, 10, &all)?
                .0
                .len(),
            1
        );

        ac["expectedVersion"] = json!(versions["ac"]);
        ac["data"]["embedding"]["vector"] = json!([1, 0, 0]);
        assert!(
            g.apply(batch(json!({"puts":[ac]})), &all, &all, || false)
                .is_err()
        );
        g.apply(
            batch(json!({"puts":[ac],"deletes":[{"id":"ab","expectedVersion":updated["ab"]}]})),
            &all,
            &all,
            || false,
        )?;
        assert!(g.search(&[1., 0.], "v", 2, &all).is_err());
        let hits = g.search(&[1., 0., 0.], "v", 2, &all)?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "ac");
        Ok(())
    }
}
