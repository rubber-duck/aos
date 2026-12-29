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
    workspace: String,
}

struct Capture {
    browser: Browser,
    bytes: Option<Vec<u8>>,
}

struct Artifact {
    browser: Browser,
    bytes: Vec<u8>,
    build: String,
    name: String,
}

#[derive(Default)]
struct State {
    /// The name and the login of what each controller runs. A link can be lost
    /// and opened again, so this stays until the login ends.
    delivered: BTreeMap<(String, String), (String, String)>,
    browsers: BTreeMap<String, Browser>,
    turns: BTreeMap<(String, String), Browser>,
    calls: BTreeMap<String, Browser>,
    artifacts: BTreeMap<String, Artifact>,
    captures: BTreeMap<String, Capture>,
}

#[derive(Default)]
pub struct Launches {
    state: Mutex<State>,
}

pub struct Turn {
    launches: Arc<Launches>,
    key: (String, String),
}

/// A live voice conversation. It has no prompt to follow, only one browser.
pub struct Call {
    launches: Arc<Launches>,
    agent: String,
}

impl Drop for Call {
    fn drop(&mut self) {
        let mut state = self.launches.state.lock().unwrap();
        state.calls.remove(&self.agent);
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.launches.state.lock().unwrap().turns.remove(&self.key);
    }
}

impl Launches {
    pub fn connect(&self, controller: &str, alias: &str, login: &str, workspace: &str) {
        self.state.lock().unwrap().browsers.insert(
            controller.into(),
            Browser {
                alias: alias.into(),
                controller: controller.into(),
                login: login.into(),
                workspace: workspace.into(),
            },
        );
    }

    /// Whether any screen of this login has a link.
    pub fn online(&self, login: &str) -> bool {
        let state = self.state.lock().unwrap();
        state.browsers.values().any(|b| b.login == login)
    }

    /// A turn or a call that still runs keeps its controller. It can use that
    /// screen again once the link is back.
    pub fn disconnect(&self, controller: &str) {
        let mut state = self.state.lock().unwrap();
        state.browsers.remove(controller);
        state
            .captures
            .retain(|_, c| c.browser.controller != controller);
        state
            .artifacts
            .retain(|_, a| a.browser.controller != controller);
    }

    pub fn expire(&self, login: &str) {
        let mut state = self.state.lock().unwrap();
        state.delivered.retain(|_, (_, owner)| owner != login);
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

    /// Everything this agent sends goes to one browser until the call ends.
    pub fn call(self: &Arc<Self>, agent: &str, controller: &str) -> Option<Call> {
        let mut state = self.state.lock().unwrap();
        let browser = state.browsers.get(controller)?.clone();
        state.calls.insert(agent.to_owned(), browser);
        Some(Call {
            launches: self.clone(),
            agent: agent.to_owned(),
        })
    }

    pub fn login(&self, controller: &str) -> Option<String> {
        let state = self.state.lock().unwrap();
        Some(state.browsers.get(controller)?.login.clone())
    }

    pub fn workspace(&self, controller: &str) -> Result<String> {
        let state = self.state.lock().unwrap();
        let browser = state.browsers.get(controller);
        Ok(browser.ok_or("Disconnected")?.workspace.clone())
    }

    /// The controller and workspace behind the prompt an agent is answering.
    pub fn screen(&self, request: &Envelope) -> Result<(String, String)> {
        let browser = self.destination(request)?;
        Ok((browser.controller, browser.workspace))
    }

    pub fn claim(&self, ticket: &str, login: &str) -> Option<Vec<u8>> {
        let mut state = self.state.lock().unwrap();
        if state.artifacts.get(ticket)?.browser.login != login {
            return None;
        }
        // Register the exact pinned transfer before the browser can render
        // its first frame, which can race the install reply.
        let artifact = state.artifacts.remove(ticket)?;
        state.delivered.insert(
            (artifact.browser.controller, artifact.build),
            (artifact.name, login.into()),
        );
        Some(artifact.bytes)
    }

    fn destination(&self, request: &Envelope) -> Result<Browser> {
        let state = self.state.lock().unwrap();
        state
            .turns
            .get(&(request.from.id.clone(), request.correlation.clone()))
            .or_else(|| state.calls.get(&request.from.id))
            .and_then(|asked| {
                let browser = state.browsers.get(&asked.controller)?;
                (browser.login == asked.login).then(|| browser.clone())
            })
            .ok_or_else(|| "No connected browser for this turn".into())
    }

    pub async fn deliver(
        &self,
        registry: &Context,
        request: &Envelope,
        build: Build,
    ) -> Result<Value> {
        let browser = self.destination(request)?;
        let root = registry.host.address("");
        let agent = request.from.address.strip_prefix(&root).map(str::to_owned);
        self.install(registry, Some(request), browser, build, agent)
            .await
    }

    /// Pass a message on to one fixed service of the browser behind this turn.
    pub async fn forward(
        &self,
        actor: &Context,
        request: &Envelope,
        payload: Value,
        service: &str,
        answer: &str,
    ) -> Result<Value> {
        let address = format!("{}{service}", self.destination(request)?.alias);
        let reply = actor
            .call(&address, &request.message.kind, payload, Some(request))
            .await?;
        if reply.from.address != address || reply.message.kind != answer {
            return Err("Unexpected answer from the browser".into());
        }
        Ok(reply.message.payload)
    }

    // Only the addressed Shell receives this upload ticket. Never accept a
    // stream reference or a destination supplied in the browser's reply.
    pub async fn capture(
        &self,
        actor: &Context,
        request: &Envelope,
        mut payload: Value,
    ) -> Result<Vec<u8>> {
        let browser = self.destination(request)?;
        let ticket = crate::app_server::secret()?;
        {
            let mut state = self.state.lock().unwrap();
            if state.captures.len() >= 8 {
                return Err("Screen capture busy".into());
            }
            state.captures.insert(
                ticket.clone(),
                Capture {
                    browser,
                    bytes: None,
                },
            );
        }
        payload["ticket"] = json!(ticket);
        let reply = self
            .forward(actor, request, payload, "/shell", "shell.result")
            .await;
        let capture = self.state.lock().unwrap().captures.remove(&ticket);
        reply?;
        let current = self.destination(request)?;
        capture
            .filter(|c| c.browser.controller == current.controller)
            .and_then(|c| c.bytes)
            .ok_or_else(|| "No image from the prompting screen".into())
    }

    pub fn can_upload(&self, ticket: &str, login: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .captures
            .get(ticket)
            .is_some_and(|c| c.browser.login == login && c.bytes.is_none())
    }

    pub fn upload(&self, ticket: &str, login: &str, bytes: Vec<u8>) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(capture) = state.captures.get_mut(ticket) else {
            return false;
        };
        if capture.browser.login != login || capture.bytes.is_some() {
            return false;
        }
        capture.bytes = Some(bytes);
        true
    }

    pub fn delivered(&self, controller: &str, id: &str, name: &str) -> bool {
        let state = self.state.lock().unwrap();
        let Some(browser) = state.browsers.get(controller) else {
            return false;
        };
        state
            .delivered
            .get(&(controller.into(), id.into()))
            .is_some_and(|(path, login)| path == name && *login == browser.login)
    }

    pub async fn restore(
        &self,
        registry: &Context,
        controller: &str,
        build: Build,
        agent: Option<String>,
    ) -> Result<Value> {
        let browser = self
            .state
            .lock()
            .unwrap()
            .browsers
            .get(controller)
            .cloned()
            .ok_or("No connected browser")?;
        self.install(registry, None, browser, build, agent).await
    }

    async fn install(
        &self,
        registry: &Context,
        parent: Option<&Envelope>,
        browser: Browser,
        build: Build,
        agent: Option<String>,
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
            "name":build.package, "version":build.version, "agent":agent});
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

    fn envelope(agent: &str, correlation: &str) -> Envelope {
        serde_json::from_value(json!({
            "id":"request","from":{"id":agent,"address":"/local/agent"},
            "to":"/local/screen","correlation":correlation,
            "message":{"type":"shell.read","payload":{}}
        }))
        .unwrap()
    }

    #[test]
    fn screen_uploads_are_single_use_and_retired_with_the_link() {
        let launches = Launches::default();
        launches.connect("first", "/browser", "owner", "home");
        {
            let mut state = launches.state.lock().unwrap();
            let browser = state.browsers["first"].clone();
            state.captures.insert(
                "live".into(),
                Capture {
                    browser,
                    bytes: None,
                },
            );
        }
        assert!(!launches.can_upload("live", "other"));
        assert!(!launches.upload("live", "other", vec![1]));
        assert!(launches.can_upload("live", "owner"));
        assert!(launches.upload("live", "owner", vec![2]));
        assert!(!launches.upload("live", "owner", vec![3]));
        launches.disconnect("first");
        assert!(launches.state.lock().unwrap().captures.is_empty());
    }

    #[test]
    fn artifacts_are_login_bound_single_use_and_retired_with_the_link() {
        let launches = Arc::new(Launches::default());
        launches.connect("first", "/browser", "owner", "home");
        launches.connect("second", "/browser-2", "owner", "home");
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
        launches.connect("new", "/browser-2", "owner", "home");
        assert_eq!(launches.claim("stale", "owner"), None);
        // The turn goes on without a screen. It never moves to another one.
        let request = envelope("agent", "review");
        assert!(launches.destination(&request).is_err());
        assert!(!launches.delivered("second", "id", "demo"));
        launches.connect("second", "/browser-3", "intruder", "home");
        assert!(launches.destination(&request).is_err());
        assert!(!launches.delivered("second", "id", "demo"));
        // The same controller of the same login is the same screen.
        launches.connect("second", "/browser-3", "owner", "home");
        assert_eq!(launches.destination(&request).unwrap().alias, "/browser-3");
        assert!(launches.delivered("second", "id", "demo"));
        assert!(!launches.delivered("second", "id", "other"));
        launches.expire("owner");
        assert!(!launches.delivered("second", "id", "demo"));
        drop(turn);
        assert!(launches.destination(&request).is_err());
        let late = launches.turn("agent", "previous", "new").unwrap();
        let turn = launches.turn("agent", "next", "first").unwrap();
        drop(late);
        assert_eq!(
            launches.state.lock().unwrap().turns[&turn.key].alias,
            "/browser"
        );
        drop(turn);
        assert!(launches.state.lock().unwrap().turns.is_empty());
        assert!(launches.call("voice", "unknown").is_none());
        let call = launches.call("voice", "first").unwrap();
        assert_eq!(
            launches.state.lock().unwrap().calls["voice"].alias,
            "/browser"
        );
        launches.disconnect("first");
        assert!(launches.destination(&envelope("voice", "any")).is_err());
        drop(call);
        assert!(launches.state.lock().unwrap().calls.is_empty());
    }
}
