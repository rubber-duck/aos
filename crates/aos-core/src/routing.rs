//! Host-scoped selection and host-owned actor records; no transport or executor.
use crate::{ActorRef, schema};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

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

#[derive(Clone, Debug, Serialize)]
pub struct ActorRecord {
    pub actor: ActorRef,
    pub description: Arc<schema::CompiledDescription>,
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

pub const ACTOR_GONE: &str = "ActorGone";

pub enum Selection {
    Local(Vec<ActorRef>),
    Remote(String),
}

pub struct Router {
    namespace: String,
    instance: String,
    next_id: u64,
    registration_limit: usize,
    local: BTreeMap<String, ActorRecord>,
    local_roots: BTreeSet<String>,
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
            registration_limit: 256,
            local: BTreeMap::new(),
            local_roots: BTreeSet::new(),
            peers: BTreeMap::new(),
        })
    }
    pub(crate) fn registration_capacity(&self) -> usize {
        self.registration_limit
    }
    /// Launcher capacity for a shared service host with many actor-owned feeds.
    pub fn with_registration_limit(mut self, limit: usize) -> Self {
        self.registration_limit = limit;
        self
    }
    /// Opt in before mounting peers. Local roots are reserved names, never
    /// aliases for this host on the wire.
    pub fn reserve_local_root(&mut self, root: &str) -> Result<(), String> {
        if !valid_host(root)
            || root.starts_with("/_")
            || root.len() > 512
            || self.is_local_root(root)
            || self.peers.contains_key(root)
        {
            return Err("invalid or colliding local root".into());
        }
        self.local_roots.insert(root.to_owned());
        Ok(())
    }
    fn is_local_root(&self, root: &str) -> bool {
        root == self.namespace || self.local_roots.contains(root)
    }
    /// Whether this host owns the address, even after the registration retires.
    pub fn is_local_address(&self, address: &str) -> bool {
        self.local_roots.contains(address)
            || (valid_address(address)
                && address[1..]
                    .find('/')
                    .is_some_and(|end| self.is_local_root(&address[..=end])))
    }
    pub fn register(
        &mut self,
        address: &str,
        system: bool,
        description: Value,
    ) -> Result<ActorRef, String> {
        self.register_compiled(
            address,
            system,
            schema::CompiledDescription::compile(description)?,
        )
    }
    pub fn register_compiled(
        &mut self,
        address: &str,
        system: bool,
        description: Arc<schema::CompiledDescription>,
    ) -> Result<ActorRef, String> {
        if !self.is_local_address(address)
            || (!system && address[1..].split('/').any(|p| p.starts_with('_')))
            || self.local.contains_key(address)
        {
            return Err(format!(
                "invalid, reserved or duplicate registration: {address}"
            ));
        }
        if self.local.len() >= self.registration_limit {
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
        self.update_compiled(actor, schema::CompiledDescription::compile(description)?)
    }
    pub fn update_compiled(
        &mut self,
        actor: &ActorRef,
        description: Arc<schema::CompiledDescription>,
    ) -> Result<(), String> {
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
        while self.is_local_root(&alias) || self.peers.contains_key(&alias) {
            alias = format!("{preferred}-{suffix}");
            suffix += 1;
        }
        Ok(alias)
    }
    pub fn mount(&mut self, peer: Peer) -> Result<(), String> {
        if !valid_host(&peer.namespace)
            || !valid_host(&peer.alias)
            || !valid_host(&peer.remote_alias)
            || self.is_local_root(&peer.alias)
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
    /// Rebase a third-party reference using a mounted instance, never the
    /// requesting host's alias. Remote registration still needs confirmation.
    pub fn delegation_recipient(&self, actor: &ActorRef) -> Result<ActorRef, String> {
        let (instance, registration) = actor.id.rsplit_once(':').ok_or(ACTOR_GONE)?;
        registration.parse::<u64>().map_err(|_| ACTOR_GONE)?;
        if instance == self.instance && self.is_local(actor) {
            return Ok(actor.clone());
        }
        let pattern = Pattern::parse(&actor.address)?;
        if !pattern.is_exact() {
            return Err(ACTOR_GONE.into());
        }
        let root = if instance == self.instance {
            &self.namespace
        } else {
            &self
                .peers
                .values()
                .find(|peer| peer.instance == instance)
                .ok_or(ACTOR_GONE)?
                .alias
        };
        let address = format!("{root}{}", &actor.address[pattern.host.len()..]);
        self.select_target(&address, Some(&actor.id))?;
        Ok(ActorRef {
            id: actor.id.clone(),
            address,
        })
    }
    /// Resolve a name or pin one exact registration. Only the owning host
    /// can verify a remote registration, including on a cached grant.
    pub fn select_target(&self, address: &str, id: Option<&str>) -> Result<Selection, String> {
        let Some(id) = id else {
            return self.select(address);
        };
        if id.is_empty() || address.contains('*') {
            return Err("ActorRef requires one exact address and a nonempty ID".into());
        }
        if !self.local_roots.contains(address) {
            let host = Pattern::parse(address)?.host;
            if !self.is_local_root(&host) {
                let peer = self.peers.get(&host).ok_or("unknown host alias")?;
                if !id.starts_with(&format!("{}:", peer.instance)) {
                    return Err(ACTOR_GONE.into());
                }
                return Ok(Selection::Remote(host));
            }
        }
        let record = self
            .local
            .get(address)
            .filter(|r| r.actor.id == id)
            .ok_or(ACTOR_GONE)?;
        Ok(Selection::Local(vec![record.actor.clone()]))
    }

    pub fn select(&self, address: &str) -> Result<Selection, String> {
        if self.local_roots.contains(address) {
            let actor = self
                .local
                .get(address)
                .ok_or_else(|| format!("unknown actor: {address}"))?;
            return Ok(Selection::Local(vec![actor.actor.clone()]));
        }
        let pattern = Pattern::parse(address)?;
        if !self.is_local_root(&pattern.host) {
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
    fn exact_references_survive_neither_removal_nor_name_reuse() {
        let mut router = Router::new("/one", "boot").unwrap();
        router.reserve_local_root("/world").unwrap();
        for address in ["/one/actor", "/world", "/world/shell"] {
            let actor = router.register(address, false, description()).unwrap();
            let id = Some(actor.id.as_str());
            assert!(matches!(
                router.select_target(address, id),
                Ok(Selection::Local(_))
            ));
            router.remove(&actor).unwrap();
            assert_eq!(router.select_target(address, id).err().unwrap(), ACTOR_GONE);
            router.register(address, false, description()).unwrap();
            assert_eq!(router.select_target(address, id).err().unwrap(), ACTOR_GONE);
            assert!(router.select_target(address, None).is_ok());
            assert!(router.select_target("/one/*", id).is_err());
        }
    }

    #[test]
    fn local_roots_are_explicit_and_exclude_peer_aliases() {
        let mut router = Router::new("/one", "boot").unwrap();
        assert!(router.register("/world", false, description()).is_err());
        assert!(
            router
                .register("/world/shell", false, description())
                .is_err()
        );
        router.reserve_local_root("/world").unwrap();
        router.register("/world", false, description()).unwrap();
        router
            .register("/world/shell", false, description())
            .unwrap();
        assert_eq!(recipients(&router, "/world"), ["/world"]);
        assert_eq!(recipients(&router, "/world/*"), ["/world/shell"]);
        assert!(router.register("/worldly/x", false, description()).is_err());
        assert!(
            router
                .register("/world/_auth", false, description())
                .is_err()
        );
        assert_eq!(router.choose_alias("/world").unwrap(), "/world-2");
        let mut peer = Peer {
            alias: "/world".into(),
            namespace: "/other".into(),
            instance: "other".into(),
            remote_alias: "/one".into(),
        };
        assert!(router.mount(peer.clone()).is_err());
        peer.alias = "/apps".into();
        router.mount(peer).unwrap();
        assert!(router.reserve_local_root("/apps").is_err());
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
        assert_eq!(
            router.record(&actor.address).unwrap().description.json(),
            &changed
        );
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
        let resolve = |r: &Router| r.select_target("/worker-2/jobs/a", Some("remote:1"));
        assert!(matches!(resolve(&router), Ok(Selection::Remote(_))));
        router.unmount("/worker-2");
        assert_eq!(resolve(&router).err().unwrap(), "unknown host alias");
        router
            .mount(Peer {
                instance: "replacement".into(),
                ..peer
            })
            .unwrap();
        assert_eq!(resolve(&router).err().unwrap(), ACTOR_GONE);
    }
}
