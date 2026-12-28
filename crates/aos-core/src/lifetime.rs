//! Registry-owned observations. Adapters serialize requests with the router
//! and authorization policy. A subscription never follows a name.
use crate::{ActorRef, Envelope, Pattern, Router, authorization::Authorization, schema};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const GET: &str = "registry.lifetime.get";
pub const SUBSCRIBE: &str = "registry.lifetime.subscribe";
pub const UNSUBSCRIBE: &str = "registry.lifetime.unsubscribe";
pub const SNAPSHOT: &str = "registry.lifetime.snapshot";
pub const CHANGED: &str = "registry.lifetime.changed";
pub const RELEASED: &str = "registry.lifetime.released";

pub fn definitions() -> BTreeMap<String, Value> {
    let query = |description| {
        schema::definition(
            &["incoming"],
            schema::object(
                json!({"target":schema::actor_ref(),"health":{"type":"boolean"}}),
                &["target"],
            ),
            description,
        )
    };
    let outgoing =
        |description| schema::definition(&["outgoing"], json!({"type":"object"}), description);
    BTreeMap::from([
        (
            GET.into(),
            query("Check one exact registration without subscribing."),
        ),
        (
            SUBSCRIBE.into(),
            query(
                "Watch this registration through retirement. Optional health includes inbox and host pressure plus the last reported status.",
            ),
        ),
        (
            UNSUBSCRIBE.into(),
            schema::definition(
                &["incoming"],
                json!({"oneOf":[
                    schema::object(json!({"subscription":{"type":"string","minLength":1}}),&["subscription"]),
                    schema::object(json!({"all":{"const":true}}),&["all"])
                ]}),
                "Release your subscription by ID. The host sends all=true on subscriber exit.",
            ),
        ),
        (
            SNAPSHOT.into(),
            outgoing("Current registration and optional pressure and health facts."),
        ),
        (
            CHANGED.into(),
            outgoing("New snapshot. Retirement is terminal for this reference."),
        ),
        (RELEASED.into(), outgoing("Observation released.")),
    ])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    target: ActorRef,
    #[serde(default)]
    health: bool,
}

struct Watch {
    observer: ActorRef,
    query: Query,
    revision: u64,
    pressure: (bool, bool),
    reported: Option<&'static str>,
}

impl Watch {
    fn snapshot(&self, retired: bool, subscription: Option<&str>) -> Value {
        let mut value = json!({
            "target": self.query.target,
            "status": if retired {"retired"} else {"registered"},
        });
        if let Some(id) = subscription {
            value["subscription"] = json!(id);
            value["revision"] = json!(self.revision);
        }
        if self.query.health && !retired {
            value["inboxFull"] = json!(self.pressure.0);
            value["hostFull"] = json!(self.pressure.1);
            value["health"] = json!(if self.pressure.0 || self.pressure.1 {
                "degraded"
            } else {
                self.reported.unwrap_or("unknown")
            });
            value["lastReportedHealth"] = json!(self.reported);
        }
        value
    }

    fn authorized(&self, registry: &ActorRef, policy: &Authorization, action: &str) -> bool {
        let allowed = |action, id: &str| {
            policy
                .check(&self.observer.id, action, &format!("{id}::resource::actor"))
                .allowed()
        };
        allowed(action, &registry.id)
            && allowed("discover", &self.query.target.id)
            && (!self.query.health || allowed("health", &self.query.target.id))
    }
}

#[derive(Default)]
pub struct Lifetimes {
    serial: u64,
    watches: BTreeMap<String, Watch>,
    pressure: BTreeMap<String, (bool, bool)>,
    health: BTreeMap<String, &'static str>,
}

impl Lifetimes {
    /// Record only status from the host's actual health reply path. The
    /// registry neither probes actors nor exposes their private detail field.
    pub fn pressure(&mut self, actor: &ActorRef, inbox: bool, host: bool) -> bool {
        let before = self
            .pressure
            .insert(actor.id.clone(), (inbox, host))
            .unwrap_or_default();
        before != (inbox, host)
    }
    pub fn report(&mut self, actor: &ActorRef, status: &str) -> bool {
        let value = match status {
            "ok" => "ok",
            "degraded" => "degraded",
            _ => return false,
        };
        self.health.insert(actor.id.clone(), value) != Some(value)
    }

    pub fn remove(&mut self, actor: &ActorRef) {
        self.health.remove(&actor.id);
        self.pressure.remove(&actor.id);
        self.watches.retain(|_, w| w.observer != *actor);
    }

    pub fn request(
        &mut self,
        router: &Router,
        policy: &Authorization,
        registry: &ActorRef,
        message: &Envelope,
    ) -> Result<Value, String> {
        let observer = &message.from;
        let payload = &message.message.payload;
        let local = router.is_local(observer);
        if !local && !router.is_remote(observer, &Pattern::parse(&observer.address)?.host) {
            return Err("ActorGone".into());
        }
        let action = message.message.kind.as_str();
        if action == UNSUBSCRIBE {
            if payload == &json!({"all":true}) {
                self.watches.retain(|_, w| w.observer != *observer);
            } else {
                let id = payload["subscription"]
                    .as_str()
                    .ok_or("subscription ID required")?;
                self.release(observer, id);
            }
            return Ok(json!({"released":true}));
        }
        if !matches!(action, GET | SUBSCRIBE) {
            return Err("unknown lifetime operation".into());
        }
        let query: Query = serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let root = Pattern::parse(&registry.address)?.host;
        let instance = registry.id.rsplit_once(':').ok_or("invalid registry")?.0;
        if !router.is_local_address(&query.target.address)
            || (!local && !query.target.address.starts_with(&format!("{root}/")))
            || !query.target.id.starts_with(&format!("{instance}:"))
        {
            return Err("invalid registration on this host".into());
        }
        let mut watch = Watch {
            observer: observer.clone(),
            query,
            revision: 0,
            reported: None,
            pressure: (false, false),
        };
        if !watch.authorized(registry, policy, action) {
            return Err("PermissionDenied: lifetime observation".into());
        }
        let retired = !router.is_local(&watch.query.target);
        if watch.query.health {
            watch.pressure = self
                .pressure
                .get(&watch.query.target.id)
                .copied()
                .unwrap_or_default();
            watch.reported = self.health.get(&watch.query.target.id).copied();
        }
        if action == GET || retired {
            return Ok(watch.snapshot(retired, None));
        }
        // One watch per observer/target. Renewals have fresh IDs so a delayed
        // unsubscribe or callback cannot affect the new observation.
        self.watches
            .retain(|_, w| w.observer != *observer || w.query.target != watch.query.target);
        // Bound fan-out by the host's configured participant capacity. Each
        // observer can watch at most the set of live local registrations.
        if self
            .watches
            .values()
            .filter(|w| w.query.target == watch.query.target)
            .count()
            >= router.registration_capacity()
        {
            return Err("registration observer capacity reached".into());
        }
        self.serial += 1;
        let id = format!("{}:{}", registry.id, self.serial);
        let snapshot = watch.snapshot(false, Some(&id));
        self.watches.insert(id, watch);
        Ok(snapshot)
    }

    pub fn release(&mut self, observer: &ActorRef, id: &str) {
        if self
            .watches
            .get(id)
            .is_some_and(|w| w.observer == *observer)
        {
            self.watches.remove(id);
        }
    }

    pub fn disconnect(&mut self, alias: &str) {
        let prefix = format!("{alias}/");
        self.watches
            .retain(|_, w| !w.observer.address.starts_with(&prefix));
    }

    /// Take notices while the registry view is stable. Route them after
    /// releasing all locks, through ordinary exact sends and callback RBAC.
    pub fn reconcile(
        &mut self,
        router: &Router,
        policy: &Authorization,
        registry: &ActorRef,
    ) -> Vec<(ActorRef, Value)> {
        let mut notices = Vec::new();
        self.watches.retain(|id, w| {
            let visible = router.is_local(&w.observer)
                || Pattern::parse(&w.observer.address)
                    .is_ok_and(|p| router.is_remote(&w.observer, &p.host));
            if !visible || !w.authorized(registry, policy, SUBSCRIBE) {
                return false;
            }
            let retired = !router.is_local(&w.query.target);
            let pressure = self
                .pressure
                .get(&w.query.target.id)
                .copied()
                .unwrap_or_default();
            let report = self.health.get(&w.query.target.id).copied();
            if !retired && (!w.query.health || (w.reported == report && w.pressure == pressure)) {
                return true;
            }
            w.revision += 1;
            w.reported = report;
            w.pressure = pressure;
            notices.push((w.observer.clone(), w.snapshot(retired, Some(id))));
            !retired
        });
        notices
    }
}
