//! Host-scoped selection and host-owned actor records; no transport or executor.
use crate::{ActorRef, schema};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}
pub fn valid_host(host: &str) -> bool {
    host.starts_with('/') && valid_segment(&host[1..])
}
pub fn valid_address(address: &str) -> bool {
    address.starts_with('/')
        && address.len() <= 512
        && address[1..].split('/').all(valid_segment)
        && address[1..].contains('/')
}

#[derive(Clone, Debug)]
pub struct Pattern {
    pub host: String,
    segments: Vec<String>,
}
impl Pattern {
    pub fn parse(value: &str) -> Result<Self, String> {
        if !value.starts_with('/') || value.len() > 512 {
            return Err("address requires a literal host prefix".into());
        }
        let mut segments = value[1..].split('/');
        let host = segments.next().ok_or("missing host")?;
        if !valid_segment(host) {
            return Err("host prefix must be literal".into());
        }
        let segments: Vec<String> = segments.map(str::to_owned).collect();
        if segments.is_empty()
            || segments
                .iter()
                .any(|s| !valid_segment(s) && s != "*" && s != "**")
        {
            return Err(
                "address needs actor segments; wildcards must occupy entire segments".into(),
            );
        }
        Ok(Self {
            host: format!("/{host}"),
            segments,
        })
    }
    pub fn is_exact(&self) -> bool {
        !self.segments.iter().any(|s| s == "*" || s == "**")
    }
    pub fn matches(&self, address: &str) -> bool {
        let Some(suffix) = address.strip_prefix(&format!("{}/", self.host)) else {
            return false;
        };
        let parts: Vec<&str> = suffix.split('/').collect();
        // Dynamic programming avoids exponential backtracking for repeated **.
        let mut matched = vec![false; parts.len() + 1];
        matched[0] = true;
        for segment in &self.segments {
            let mut next = vec![false; parts.len() + 1];
            if segment == "**" {
                next[0] = matched[0];
                for i in 1..=parts.len() {
                    next[i] = matched[i] || next[i - 1];
                }
            } else {
                for i in 1..=parts.len() {
                    next[i] = matched[i - 1] && (segment == "*" || segment == parts[i - 1]);
                }
            }
            matched = next;
        }
        matched[parts.len()]
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActorRecord {
    pub actor: ActorRef,
    pub description: Value,
}

#[derive(Clone, Debug)]
pub struct Peer {
    pub alias: String,
    pub namespace: String,
    pub instance: String,
    /// The other host's local alias for this host.
    pub remote_alias: String,
}
impl Peer {
    /// Translate protocol-owned addresses into the recipient's namespace view.
    pub fn translate(&self, local_namespace: &str, address: &str) -> Result<String, String> {
        if let Some(suffix) = address.strip_prefix(&format!("{}/", self.alias)) {
            Ok(format!("{}/{suffix}", self.namespace))
        } else if let Some(suffix) = address.strip_prefix(&format!("{local_namespace}/")) {
            Ok(format!("{}/{suffix}", self.remote_alias))
        } else {
            Err(format!("address is not visible over this link: {address}"))
        }
    }
}

pub enum Selection {
    Local(Vec<ActorRef>),
    Remote(String),
}

pub struct Router {
    namespace: String,
    instance: String,
    next_id: u64,
    local: BTreeMap<String, ActorRecord>,
    peers: BTreeMap<String, Peer>,
}
impl Router {
    pub fn new(namespace: &str, instance: &str) -> Result<Self, String> {
        if !valid_host(namespace) || instance.is_empty() {
            return Err("invalid host namespace or instance".into());
        }
        Ok(Self {
            namespace: namespace.into(),
            instance: instance.into(),
            next_id: 0,
            local: BTreeMap::new(),
            peers: BTreeMap::new(),
        })
    }
    pub fn register(
        &mut self,
        address: &str,
        system: bool,
        description: Value,
    ) -> Result<ActorRef, String> {
        schema::validate_description(&description)?;
        if !valid_address(address)
            || !address.starts_with(&format!("{}/", self.namespace))
            || (!system && address[1..].split('/').any(|p| p.starts_with('_')))
            || self.local.contains_key(address)
        {
            return Err(format!(
                "invalid, reserved or duplicate registration: {address}"
            ));
        }
        if self.local.len() >= 256 {
            return Err("host registration limit reached".into());
        }
        self.next_id += 1;
        let actor = ActorRef {
            id: format!("{}:{}", self.instance, self.next_id),
            address: address.into(),
        };
        self.local.insert(
            address.into(),
            ActorRecord {
                actor: actor.clone(),
                description,
            },
        );
        Ok(actor)
    }
    pub fn update_description(
        &mut self,
        actor: &ActorRef,
        description: Value,
    ) -> Result<(), String> {
        schema::validate_description(&description)?;
        let record = self
            .local
            .get_mut(&actor.address)
            .filter(|r| r.actor == *actor)
            .ok_or("actor is no longer registered")?;
        record.description = description;
        Ok(())
    }
    pub fn remove(&mut self, actor: &ActorRef) -> Result<(), String> {
        if !self.is_local(actor) {
            return Err("actor is no longer registered".into());
        }
        self.local.remove(&actor.address);
        Ok(())
    }
    pub fn records(&self) -> Vec<ActorRecord> {
        self.local.values().cloned().collect()
    }
    pub fn record(&self, address: &str) -> Option<&ActorRecord> {
        self.local.get(address)
    }
    pub fn local_actors(&self) -> Vec<ActorRef> {
        self.local.values().map(|r| r.actor.clone()).collect()
    }
    pub fn is_local(&self, actor: &ActorRef) -> bool {
        self.local
            .get(&actor.address)
            .is_some_and(|r| r.actor == *actor)
    }
    pub fn is_remote(&self, actor: &ActorRef, alias: &str) -> bool {
        self.peers.get(alias).is_some_and(|p| {
            valid_address(&actor.address)
                && actor.address.starts_with(&format!("{alias}/"))
                && actor.id.starts_with(&format!("{}:", p.instance))
        })
    }
    pub fn choose_alias(&self, preferred: &str) -> Result<String, String> {
        if !valid_host(preferred) {
            return Err("invalid host alias".into());
        }
        let mut alias = preferred.to_owned();
        let mut suffix = 2;
        while alias == self.namespace || self.peers.contains_key(&alias) {
            alias = format!("{preferred}-{suffix}");
            suffix += 1;
        }
        Ok(alias)
    }
    pub fn mount(&mut self, peer: Peer) -> Result<(), String> {
        if !valid_host(&peer.namespace)
            || !valid_host(&peer.alias)
            || !valid_host(&peer.remote_alias)
            || peer.alias == self.namespace
            || peer.remote_alias == peer.namespace
            || peer.instance.is_empty()
            || peer.instance == self.instance
            || self.peers.contains_key(&peer.alias)
        {
            return Err("invalid or colliding host alias/identity".into());
        }
        self.peers.insert(peer.alias.clone(), peer);
        Ok(())
    }
    pub fn unmount(&mut self, alias: &str) {
        self.peers.remove(alias);
    }
    pub fn peer(&self, alias: &str) -> Option<&Peer> {
        self.peers.get(alias)
    }
    pub fn select(&self, address: &str) -> Result<Selection, String> {
        let pattern = Pattern::parse(address)?;
        if pattern.host != self.namespace {
            return if self.peers.contains_key(&pattern.host) {
                Ok(Selection::Remote(pattern.host))
            } else {
                Err("unknown host alias".into())
            };
        }
        let recipients: Vec<_> = self
            .local
            .values()
            .filter(|r| pattern.matches(&r.actor.address))
            .map(|r| r.actor.clone())
            .collect();
        if pattern.is_exact() && recipients.is_empty() {
            return Err(format!("unknown actor: {address}"));
        }
        Ok(Selection::Local(recipients))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn description() -> Value {
        schema::description("test", "Routing actor", Default::default())
    }
    fn recipients(router: &Router, pattern: &str) -> Vec<String> {
        let Selection::Local(actors) = router.select(pattern).unwrap() else {
            panic!("not local")
        };
        actors.into_iter().map(|a| a.address).collect()
    }
    #[test]
    fn host_owns_names_descriptions_and_identity() {
        let mut router = Router::new("/one", "boot-1").unwrap();
        assert!(router.register("/one/actor", false, Value::Null).is_err());
        assert!(
            router
                .register("/one/_system", false, description())
                .is_err()
        );
        assert!(router.register("/two/actor", false, description()).is_err());
        let actor = router.register("/one/actor", false, description()).unwrap();
        assert_ne!(actor.id, actor.address);
        assert!(router.register("/one/actor", false, description()).is_err());
        let mut changed = description();
        changed["description"] = json!("Updated");
        router.update_description(&actor, changed.clone()).unwrap();
        assert!(router.update_description(&actor, Value::Null).is_err());
        assert_eq!(router.record(&actor.address).unwrap().description, changed);
        router.remove(&actor).unwrap();
        assert!(router.record(&actor.address).is_none());
    }
    #[test]
    fn patterns_remain_within_a_literal_host_and_refresh_membership() {
        let mut router = Router::new("/worker", "boot").unwrap();
        for path in [
            "/worker/jobs",
            "/worker/jobs/a",
            "/worker/jobs/b",
            "/worker/jobs/nested/c",
            "/worker/_registry",
        ] {
            router.register(path, true, description()).unwrap();
        }
        assert_eq!(
            recipients(&router, "/worker/jobs/*"),
            vec!["/worker/jobs/a", "/worker/jobs/b"]
        );
        assert_eq!(recipients(&router, "/worker/jobs/**").len(), 4);
        assert_eq!(recipients(&router, "/worker/**").len(), 5);
        assert_eq!(
            recipients(&router, "/worker/jobs/**/**/c"),
            vec!["/worker/jobs/nested/c"]
        );
        for invalid in [
            "/*",
            "/**",
            "/*/jobs/**",
            "jobs/*",
            "/worker",
            "/worker/j*b",
            "/worker//a",
        ] {
            assert!(router.select(invalid).is_err(), "{invalid}");
        }
        let actor = router.record("/worker/jobs/a").unwrap().actor.clone();
        router.remove(&actor).unwrap();
        assert_eq!(
            recipients(&router, "/worker/jobs/*"),
            vec!["/worker/jobs/b"]
        );
        router
            .register("/worker/jobs/new", false, description())
            .unwrap();
        assert_eq!(recipients(&router, "/worker/jobs/*").len(), 2);
    }
    #[test]
    fn aliases_resolve_before_remote_expansion_without_colliding() {
        let mut router = Router::new("/worker", "local").unwrap();
        assert_eq!(router.choose_alias("/worker").unwrap(), "/worker-2");
        let peer = Peer {
            alias: "/worker-2".into(),
            namespace: "/worker".into(),
            remote_alias: "/home".into(),
            instance: "remote".into(),
        };
        router.mount(peer.clone()).unwrap();
        assert!(router.mount(peer.clone()).is_err());
        assert!(
            matches!(router.select("/worker-2/jobs/**").unwrap(),Selection::Remote(alias) if alias == "/worker-2")
        );
        assert_eq!(
            peer.translate("/worker", "/worker-2/jobs/a").unwrap(),
            "/worker/jobs/a"
        );
        assert_eq!(
            peer.translate("/worker", "/worker/jobs/a").unwrap(),
            "/home/jobs/a"
        );
    }
}
