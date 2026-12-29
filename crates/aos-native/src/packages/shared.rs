//! The registry of a running host. Reading never waits for a change, which can
//! hold its turn for a whole compilation.
use super::{Build, Packages, Result};
use std::sync::{Arc, Mutex, RwLock};

pub struct Shared {
    /// The last complete state. Locked only to copy or replace the pointer.
    current: RwLock<Arc<Packages>>,
    /// Held by the one change that runs, never on an async thread.
    turn: Mutex<()>,
}
impl Shared {
    pub fn new(packages: Packages) -> Arc<Self> {
        Arc::new(Self {
            current: RwLock::new(Arc::new(packages)),
            turn: Mutex::new(()),
        })
    }
    /// The registry as the last finished change left it.
    pub fn read(&self) -> Arc<Packages> {
        self.current.read().unwrap().clone()
    }
    /// Change the registry on a blocking thread. When this returns, `read`
    /// shows the result.
    pub async fn change<T: Send + 'static>(
        self: &Arc<Self>,
        change: impl FnOnce(&mut Packages) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let shared = self.clone();
        smol::unblock(move || shared.apply(change)).await
    }
    /// The build that a request selects. Only one that is missing takes a turn.
    pub async fn build(
        self: &Arc<Self>,
        name: String,
        version: String,
        export: String,
        platform: String,
    ) -> Result<Build> {
        let shared = self.clone();
        smol::unblock(move || {
            let ready = shared.read().ready(&name, &version, &export, &platform)?;
            match ready {
                Some(build) => Ok(build),
                None => shared.apply(|p| p.build(&name, &version, &export, &platform)),
            }
        })
        .await
    }
    fn apply<T>(&self, change: impl FnOnce(&mut Packages) -> Result<T>) -> Result<T> {
        let _turn = self.turn.lock().unwrap();
        let mut packages = Packages::clone(&self.read());
        let result = change(&mut packages);
        // A failed change can still have left something, such as a notice. The
        // old state can be large, so it is freed after the lock is released.
        let next = Arc::new(packages);
        let old = std::mem::replace(&mut *self.current.write().unwrap(), next);
        drop(old);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Manifest, Package};
    use super::*;
    use crate::{
        app::{self, LocalHost},
        runtime::Host,
    };
    use serde_json::{Value, json};
    use std::{collections::BTreeMap, path::Path, sync::mpsc, time::Duration};

    fn repository() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
    }
    fn package(name: &str, version: &str, source: &str, dependencies: Value) -> Package {
        serde_json::from_value(json!({"manifest":{"manifestVersion":1,"name":name,"version":version,"description":"Shared registry fixture","exports":{".":"./index.ts"},"dependencies":dependencies},"modules":{"./index.ts":source}})).unwrap()
    }
    /// The framework as it comes with this repository.
    fn framework() -> Package {
        let directory = repository().join("packages/aos");
        let manifest = std::fs::read(directory.join("package.json")).unwrap();
        let manifest: Manifest = serde_json::from_slice(&manifest).unwrap();
        let modules = std::fs::read_dir(directory).unwrap().filter_map(|entry| {
            let path = entry.unwrap().path();
            let name = path.file_name()?.to_str()?.to_owned();
            name.ends_with(".ts")
                .then(|| (format!("./{name}"), std::fs::read_to_string(path).unwrap()))
        });
        Package {
            modules: modules.collect(),
            manifest,
        }
    }
    /// An actor that answers `ask` with this value.
    fn actor(name: &str, version: &str, value: &str, mut dependencies: Value) -> Package {
        dependencies["@aos"] = json!("^2.0.0");
        let source = format!(
            r#"import {{ defineActor, message }} from "@aos";
{value}
export default defineActor({{
  description: {{
    actorType: "probe",
    description: "Answers with a value from its dependencies",
    messages: {{ ask: message(["incoming"], "Ask"), result: message(["outgoing"], "Result") }},
  }},
  initialState: {{}},
  async receive(m, ctx) {{
    if (m.message.type === "ask") await ctx.reply(m, "result", {{ value }});
  }},
}});
"#
        );
        package(name, version, &source, dependencies)
    }
    /// A bundle as `app-build --catalog` writes it.
    fn bundle(packages: Vec<Package>) -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        let mut registry = Packages::new(root.path(), &repository()).unwrap();
        registry.publish_bundled(packages).unwrap();
        root
    }
    fn start(state: &Path, bundle: &tempfile::TempDir) -> LocalHost {
        let seed = bundle.path().join("catalog.json");
        let host = Host::new("/local");
        let local = smol::block_on(app::start_local(
            host,
            &repository(),
            Some(&seed),
            state,
            |_| Ok(BTreeMap::new()),
        ))
        .unwrap();
        local.service.start_registry(None).unwrap();
        local
    }
    fn stop(local: LocalHost) {
        smol::block_on(local.service.stop_all()).unwrap();
    }
    fn call(local: &LocalHost, to: &str, kind: &str, payload: Value) -> Result<Value> {
        let time = Duration::from_secs(60);
        let reply = local
            .driver
            .call_with_timeout(to, kind, payload, None, time);
        Ok(smol::block_on(reply)?.message.payload)
    }
    fn packages(local: &LocalHost, kind: &str, payload: Value) -> Result<Value> {
        call(local, "/local/_packages", kind, payload)
    }

    #[test]
    fn an_older_application_still_starts_after_an_upgrade_that_breaks_it() {
        // Two versions of this class are different types.
        let base = |version| {
            package(
                "@test/base",
                version,
                "export class Token { private n = 1; }",
                json!({}),
            )
        };
        let ui = |version, source: &str| {
            let source = format!("import {{ Token }} from '@test/base';\n{source}");
            package("@test/ui", version, &source, json!({"@test/base":"^1.0.0"}))
        };
        let old = bundle(vec![
            framework(),
            base("1.0.0"),
            ui(
                "1.0.0",
                "export const size = 1; export const take = (_: Token) => 1;",
            ),
        ]);
        let new = bundle(vec![
            framework(),
            base("1.1.0"),
            ui(
                "1.1.0",
                "export const size = 'large'; export const take = (_: Token) => 2;",
            ),
        ]);
        let ranged = |version, value| {
            let source = format!("import {{ size }} from '@test/ui'; const value: {value};");
            actor(
                "@demo/ranged",
                version,
                &source,
                json!({"@test/ui":"^1.0.0"}),
            )
        };
        let pinned = |version, pin| {
            actor(
                "@demo/pinned",
                version,
                "import { Token } from '@test/base'; import { take } from '@test/ui'; const value = take(new Token());",
                json!({"@test/base":pin,"@test/ui":"^1.0.0"}),
            )
        };
        let names = ["@demo/pinned", "@demo/ranged"];
        let request = |name: &str| json!({"name":name,"version":"1.0.0"});
        let state = tempfile::tempdir().unwrap();
        let run = |local: &LocalHost, mut request: Value| {
            request["address"] = json!("/local/app");
            let build = packages(local, "packages.spawn", request).unwrap()["build"].clone();
            let value = call(local, "/local/app", "ask", json!({})).unwrap()["value"].clone();
            smol::block_on(local.service.stop("/local/app")).unwrap();
            (build, value)
        };

        let host = start(state.path(), &old);
        for source in [ranged("1.0.0", "number = size"), pinned("1.0.0", "1.0.0")] {
            packages(&host, "packages.publish", json!({"package":source})).unwrap();
        }
        let before = names.map(|name| run(&host, request(name)));
        assert_eq!(before.each_ref().map(|(_, value)| value), [&json!(1); 2]);
        stop(host);

        // The upgrade, and a restart after it.
        for _ in 0..2 {
            let host = start(state.path(), &new);
            let list = packages(&host, "packages.list", json!({})).unwrap();
            let list = list["packages"].as_array().unwrap().iter();
            let held: Vec<_> = list
                .filter(|p| p["source"]["held"].is_string())
                .map(|p| p["name"].clone())
                .collect();
            assert_eq!(held, names);
            let report = host.service.packages.read().report();
            assert_eq!(report.len(), 2, "{report:?}");
            for (n, name) in names.iter().enumerate() {
                assert!(report[n].starts_with(&format!("{name}@1.0.0 does not build")));
                assert_eq!(run(&host, request(name)), before[n]);
                assert_eq!(run(&host, json!({"build":before[n].0})), before[n]);
            }
            let ui = packages(
                &host,
                "packages.build",
                json!({"name":"@test/ui","version":"^1.0.0"}),
            );
            assert!(ui.unwrap()["graph"].get("@test/ui@1.1.0").is_some());
            stop(host);
        }

        // Their owner publishes versions for the new packages.
        let host = start(state.path(), &new);
        for source in [ranged("1.0.1", "string = size"), pinned("1.0.1", "^1.0.0")] {
            packages(&host, "packages.publish", json!({"package":source})).unwrap();
        }
        let report = host.service.packages.read().report();
        assert_eq!(report, Vec::<String>::new());
        for (name, value) in names.into_iter().zip([json!(2), json!("large")]) {
            let newest = json!({"name":name,"version":"^1.0.0"});
            assert_eq!(run(&host, newest).1, value);
        }
        stop(host);
    }

    #[test]
    fn a_host_answers_while_a_compilation_has_its_turn() {
        let state = tempfile::tempdir().unwrap();
        let host = start(state.path(), &bundle(vec![framework()]));
        let app = |version| actor("@demo/app", version, "const value = 1;", json!({}));
        packages(&host, "packages.publish", json!({"package":app("1.0.0")})).unwrap();
        let named = |version: &str| json!({"name":"@demo/app","version":version});
        let build = packages(&host, "packages.build", named("1.0.0")).unwrap()["build"].clone();
        let pin = json!({ "build": build });

        // The publication starts, and compiles only after the answers below.
        let (started, start) = mpsc::channel();
        let (proceed, wait) = mpsc::channel();
        let publication = {
            let registry = host.service.packages.clone();
            let app = app("1.0.1");
            smol::spawn(async move {
                let publish = move |registry: &mut Packages| {
                    started.send(()).unwrap();
                    wait.recv().map_err(|e| e.to_string())?;
                    registry.publish_together(vec![app], None)
                };
                registry.change(publish).await
            })
        };
        start.recv().unwrap();
        for (kind, mut payload) in [
            ("packages.artifact", pin.clone()),
            ("packages.build", pin.clone()),
            ("packages.build", named("^1.0.0")),
            ("packages.list", json!({})),
            ("packages.spawn", pin),
        ] {
            if kind == "packages.spawn" {
                payload["address"] = json!("/local/app");
            }
            packages(&host, kind, payload).unwrap();
            call(&host, "/local/_registry", "health", json!({})).unwrap();
        }
        assert!(packages(&host, "packages.build", named("1.0.1")).is_err());
        assert!(!publication.is_finished());
        proceed.send(()).unwrap();
        let published = smol::block_on(publication).unwrap();
        for build in published["builds"].as_array().unwrap() {
            packages(&host, "packages.artifact", json!({ "build": build })).unwrap();
        }
        stop(host);
    }
}
