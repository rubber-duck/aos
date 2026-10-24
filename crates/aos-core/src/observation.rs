//! Revisioned inspection views and independent ordinary outbox feeds.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum FeedKind {
    State,
    Events,
}
impl FeedKind {
    pub fn suffix(self) -> &'static str {
        match self {
            Self::State => "_state-changes",
            Self::Events => "_events",
        }
    }
    pub fn for_subscriber(source: &str, subscriber: &str) -> Result<Self, String> {
        [Self::State, Self::Events]
            .into_iter()
            .find(|kind| subscriber == format!("{source}/{}", kind.suffix()))
            .ok_or_else(|| "subscribe through a designated source outbox".into())
    }
}

/// Changed top-level fields, including explicit null values, and removed keys.
/// Views are JSON objects. Arrays/nested values are replaced only when changed;
/// actors should keep growing transcripts out of their compact inspection view.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StateDelta {
    pub base_revision: u64,
    pub revision: u64,
    pub set: Map<String, Value>,
    pub remove: Vec<String>,
}
impl StateDelta {
    pub fn between(base_revision: u64, before: &Value, after: &Value) -> Self {
        let before = before.as_object().expect("inspection view is an object");
        let after = after.as_object().expect("inspection view is an object");
        Self {
            base_revision,
            revision: base_revision + 1,
            set: after
                .iter()
                .filter(|(k, v)| before.get(*k) != Some(*v))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            remove: before
                .keys()
                .filter(|k| !after.contains_key(*k))
                .cloned()
                .collect(),
        }
    }
    /// A gap or duplicate never partially mutates the view. Query state to resync.
    pub fn apply(&self, revision: &mut u64, state: &mut Value) -> Result<(), String> {
        if *revision != self.base_revision
            || Some(self.revision) != self.base_revision.checked_add(1)
        {
            return Err("state revision gap; query get-state to resynchronize".into());
        }
        let state = state
            .as_object_mut()
            .ok_or("inspection view must be an object")?;
        for key in &self.remove {
            state.remove(key);
        }
        state.extend(self.set.clone());
        *revision = self.revision;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn reconstructs_null_removal_and_detects_gap_without_mutation() {
        let mut state = json!({"phase":"idle","keep":"large unchanged value","removed":1});
        let next = json!({"phase":"running","keep":"large unchanged value","nullable":null});
        let delta = StateDelta::between(8, &state, &next);
        assert!(!delta.set.contains_key("keep"));
        let mut revision = 7;
        let original = state.clone();
        assert!(delta.apply(&mut revision, &mut state).is_err());
        assert_eq!(state, original);
        revision = 8;
        delta.apply(&mut revision, &mut state).unwrap();
        assert_eq!(state, next);
        assert_eq!(revision, 9);
        assert!(delta.apply(&mut revision, &mut state).is_err());
    }
}
