//! The authenticated controller may save a layout. Registry builds must have
//! a pinned artifact transfer on this link before they can become restart candidates.
use crate::{app_launch::Launches, app_state::Documents, js_host::JavaScript, runtime::Result};
use aos_core::{Envelope, schema};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};

pub const ACTIONS: [&str; 3] = ["shell.load", "shell.save", "shell.restore"];
pub fn describe(description: &mut Value) {
    for action in ACTIONS {
        description["messages"][action] = schema::definition(
            &["incoming"],
            json!({"type":"object"}),
            "Manage this operator's layout",
        );
    }
    description["messages"]["shell.result"] = schema::definition(
        &["outgoing"],
        json!({"type":"object"}),
        "Shell session result",
    );
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Layout {
    status: Option<Status>,
    format: u8,
    apps: Vec<Application>,
    active: Option<(String, usize)>,
    view: String,
    pose: Option<[f64; 6]>,
    #[serde(rename = "bloom")]
    _bloom: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Status {
    #[serde(rename = "visible")]
    _visible: bool,
    #[serde(rename = "connection")]
    _connection: bool,
    clock: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Application {
    name: String,
    build: Option<String>,
    /// The agent that opened it. The host recorded that at launch.
    #[serde(default)]
    agent: Option<String>,
    shelves: Vec<[i32; 2]>,
}

pub struct Shell {
    pub clients: Mutex<BTreeMap<String, String>>,
    pub documents: Documents,
    pub registry: Option<Arc<crate::runtime::Context>>,
    pub service: Option<Arc<JavaScript>>,
    pub launches: Arc<Launches>,
    pub apps: Value,
}
impl Shell {
    pub async fn handle(&self, r: &Envelope) -> Result<Value> {
        let subject = &r.from.id;
        let key = self
            .clients
            .lock()
            .unwrap()
            .get(subject)
            .cloned()
            .ok_or("No authenticated session")?;
        let p = &r.message.payload;
        match r.message.kind.as_str() {
            "shell.load" => self.documents.load(&key),
            "shell.save" => {
                let layout: Layout =
                    serde_json::from_value(p["data"].clone()).map_err(|e| e.to_string())?;
                let mut names = BTreeSet::new();
                if layout
                    .status
                    .is_some_and(|s| !matches!(s.clock.as_str(), "12h" | "24h" | "off"))
                    || layout.format != 1
                    || layout.apps.len() > 48
                    || !matches!(layout.view.as_str(), "world" | "plan")
                    || layout
                        .pose
                        .is_some_and(|pose| pose[5] <= 0. || pose.iter().any(|n| n.abs() > 100000.))
                    || layout.active.is_some_and(|(name, index)| {
                        !layout
                            .apps
                            .iter()
                            .any(|a| a.name == name && index < a.shelves.len())
                    })
                    || layout.apps.iter().any(|a| {
                        !names.insert(&a.name)
                            || a.shelves.len() > 24
                            || a.agent.as_ref().is_some_and(|s| s.len() > 256)
                            || a.shelves.iter().flatten().any(|n| !(-32..32).contains(n))
                            || match &a.build {
                                Some(id) => !self.launches.delivered(subject, id, &a.name),
                                None => self.apps.get(&a.name).is_none(),
                            }
                    })
                {
                    return Err("Invalid application layout".into());
                }
                self.documents.save(
                    &key,
                    p["version"].as_u64().ok_or("Missing revision")?,
                    &p["data"],
                )
            }
            "shell.restore" => {
                let id = p["build"].as_str().ok_or("Expected build")?;
                let saved = self.documents.load(&key)?;
                let layout: Layout =
                    serde_json::from_value(saved["data"].clone()).map_err(|e| e.to_string())?;
                let app = layout
                    .apps
                    .into_iter()
                    .find(|a| a.build.as_deref() == Some(id))
                    .filter(|_| saved["version"] == p["version"])
                    .ok_or("No such saved launch")?;
                let service = self.service.as_ref().ok_or("No registry")?;
                let registry = self.registry.as_ref().ok_or("Registry unavailable")?;
                let build = service.packages.lock().unwrap().artifact(id)?;
                self.launches
                    .restore(registry, subject, build, app.agent)
                    .await
            }
            _ => Err("Unknown session operation".into()),
        }
    }
}
