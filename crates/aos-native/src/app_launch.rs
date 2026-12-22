//! Package delivery to one authenticated browser. The agent supplies neither
//! a destination nor an authority descriptor. Control stays on the actor link.
//! Shell messages from an agent follow the same route to the same browser.
use crate::{
    packages::Build,
    runtime::{Context, Result},
};
use aos_core::Envelope;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

#[derive(Clone)]
struct Browser {
    alias: String,
    controller: String,
    login: String,
}

struct Artifact {
    browser: Browser,
    bytes: Vec<u8>,
    build: String,
    name: String,
}

#[derive(Default)]
struct State {
    delivered: BTreeMap<(String, String), String>,
    browsers: BTreeMap<String, Browser>,
    turns: BTreeMap<(String, String), Browser>,
    artifacts: BTreeMap<String, Artifact>,
}

#[derive(Default)]
pub struct Launches {
    state: Mutex<State>,
}

pub struct Turn {
    launches: Arc<Launches>,
    key: (String, String),
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.launches.state.lock().unwrap().turns.remove(&self.key);
    }
}

impl Launches {
    pub fn connect(&self, controller: &str, alias: &str, login: &str) {
        self.state.lock().unwrap().browsers.insert(
            controller.into(),
            Browser {
                alias: alias.into(),
                controller: controller.into(),
                login: login.into(),
            },
        );
    }

    pub fn disconnect(&self, controller: &str) {
        let mut state = self.state.lock().unwrap();
        state.browsers.remove(controller);
        state.delivered.retain(|(c, _), _| c != controller);
        state.turns.retain(|_, b| b.controller != controller);
        state
            .artifacts
            .retain(|_, a| a.browser.controller != controller);
    }

    pub fn turn(self: &Arc<Self>, agent: &str, review: &str, controller: &str) -> Option<Turn> {
        let mut state = self.state.lock().unwrap();
        let browser = state.browsers.get(controller)?.clone();
        let key = (agent.to_owned(), review.to_owned());
        state.turns.insert(key.clone(), browser);
        Some(Turn {
            launches: self.clone(),
            key,
        })
    }

    pub fn claim(&self, ticket: &str, login: &str) -> Option<Vec<u8>> {
        let mut state = self.state.lock().unwrap();
        if state.artifacts.get(ticket)?.browser.login != login {
            return None;
        }
        // Register the exact pinned transfer before the browser can render
        // its first frame, which can race the install reply.
        let artifact = state.artifacts.remove(ticket)?;
        state
            .delivered
            .insert((artifact.browser.controller, artifact.build), artifact.name);
        Some(artifact.bytes)
    }

    fn destination(&self, request: &Envelope) -> Result<Browser> {
        self.state
            .lock()
            .unwrap()
            .turns
            .get(&(request.from.id.clone(), request.correlation.clone()))
            .cloned()
            .ok_or_else(|| "No connected browser for this turn".into())
    }

    pub async fn deliver(
        &self,
        registry: &Context,
        request: &Envelope,
        build: Build,
    ) -> Result<Value> {
        let browser = self.destination(request)?;
        self.install(registry, Some(request), browser, build).await
    }

    /// Pass a message on to one fixed service of the browser behind this turn.
    pub async fn forward(
        &self,
        actor: &Context,
        request: &Envelope,
        service: &str,
        answer: &str,
    ) -> Result<Value> {
        let address = format!("{}{service}", self.destination(request)?.alias);
        let message = &request.message;
        let reply = actor
            .call(
                &address,
                &message.kind,
                message.payload.clone(),
                Some(request),
            )
            .await?;
        if reply.from.address != address || reply.message.kind != answer {
            return Err("Unexpected answer from the browser".into());
        }
        Ok(reply.message.payload)
    }

    pub fn delivered(&self, controller: &str, id: &str, name: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .delivered
            .get(&(controller.into(), id.into()))
            .is_some_and(|path| path == name)
    }

    pub async fn restore(
        &self,
        registry: &Context,
        controller: &str,
        build: Build,
    ) -> Result<Value> {
        let browser = self
            .state
            .lock()
            .unwrap()
            .browsers
            .get(controller)
            .cloned()
            .ok_or("No connected browser")?;
        self.install(registry, None, browser, build).await
    }

    async fn install(
        &self,
        registry: &Context,
        parent: Option<&Envelope>,
        browser: Browser,
        build: Build,
    ) -> Result<Value> {
        let ticket = crate::app_server::secret()?;
        let bytes = serde_json::to_vec(&build).map_err(|e| e.to_string())?;
        {
            let mut state = self.state.lock().unwrap();
            if bytes.len() > 16 * 1024 * 1024 || state.artifacts.len() >= 8 {
                return Err("Browser package transfer capacity exceeded".into());
            }
            let name = format!(
                "{}-{}",
                build.package.trim_start_matches('@').replace('/', "-"),
                build.id.get(7..19).ok_or("Invalid build")?
            );
            state.artifacts.insert(
                ticket.clone(),
                Artifact {
                    browser: browser.clone(),
                    bytes,
                    build: build.id.clone(),
                    name,
                },
            );
        }
        let address = format!("{}/_packages", browser.alias);
        let payload = json!({"ticket":ticket, "controller":browser.controller, "build":build.id,
            "name":build.package, "version":build.version});
        let reply = registry
            .call(&address, "packages.install", payload, parent)
            .await;
        self.state.lock().unwrap().artifacts.remove(&ticket);
        let reply = reply?;
        let result = reply.message.payload;
        if reply.from.address != address
            || reply.message.kind != "packages.result"
            || result["build"] != build.id
        {
            return Err("Missing pinned browser launch receipt".into());
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn artifacts_are_login_bound_single_use_and_retired_with_the_link() {
        let launches = Arc::new(Launches::default());
        launches.connect("first", "/browser", "owner");
        launches.connect("second", "/browser-2", "owner");
        assert!(launches.turn("agent", "review", "unknown").is_none());
        let turn = launches.turn("agent", "review", "second").unwrap();
        {
            let mut state = launches.state.lock().unwrap();
            let target = state.turns[&turn.key].clone();
            assert_eq!(target.alias, "/browser-2");
            for ticket in ["live", "stale"] {
                state.artifacts.insert(
                    ticket.into(),
                    Artifact {
                        browser: target.clone(),
                        bytes: vec![42],
                        build: "id".into(),
                        name: "demo".into(),
                    },
                );
            }
        }
        assert_eq!(launches.claim("live", "another login"), None);
        assert_eq!(launches.claim("live", "owner"), Some(vec![42]));
        assert_eq!(launches.claim("live", "owner"), None);
        launches.disconnect("second");
        launches.connect("new", "/browser-2", "owner");
        assert_eq!(launches.claim("stale", "owner"), None);
        assert!(launches.state.lock().unwrap().turns.is_empty());
        drop(turn);
        let late = launches.turn("agent", "previous", "new").unwrap();
        let turn = launches.turn("agent", "next", "first").unwrap();
        drop(late);
        assert_eq!(
            launches.state.lock().unwrap().turns[&turn.key].alias,
            "/browser"
        );
        drop(turn);
        assert!(launches.state.lock().unwrap().turns.is_empty());
    }
}
