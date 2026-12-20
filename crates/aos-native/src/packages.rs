//! AOS-owned source versions and immutable, completely resolved build graphs.
use crate::{js_vm::Vm, runtime::Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub manifest_version: u32,
    pub name: String,
    pub version: String,
    pub description: String,
    pub exports: BTreeMap<String, Value>,
    #[serde(default)]
    pub dependencies: BTreeMap<String, String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Package {
    pub manifest: Manifest,
    pub modules: BTreeMap<String, String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Build {
    pub id: String,
    pub package: String,
    pub version: String,
    pub platform: String,
    pub entry: String,
    pub files: BTreeMap<String, String>,
    pub imports: BTreeMap<String, BTreeMap<String, String>>,
    pub graph: BTreeMap<String, BTreeMap<String, String>>,
}
#[derive(Default, Clone, Serialize, Deserialize)]
struct Catalog {
    packages: BTreeMap<String, Package>,
    builds: BTreeMap<String, Build>,
}
pub struct Packages {
    catalog: Catalog,
    root: PathBuf,
    compiler: PathBuf,
    bridge: PathBuf,
    offline_build: bool,
}
fn key(name: &str, version: &str) -> String {
    format!("{name}@{version}")
}
fn module_path(package: &str, member: &str) -> String {
    format!("/{package}/{}", member.trim_start_matches("./"))
}
fn valid_member(s: &str) -> bool {
    s.starts_with("./")
        && !s.contains('\\')
        && !s[2..]
            .split('/')
            .any(|part| part.is_empty() || part == ".." || part == ".")
        && s.ends_with(".ts")
}
fn range(text: &str) -> Result<semver::VersionReq> {
    let base = text.trim_start_matches(['^', '~']);
    semver::Version::parse(base).map_err(|e| format!("range requires a complete version: {e}"))?;
    semver::VersionReq::parse(&if base == text {
        format!("={text}")
    } else {
        text.into()
    })
    .map_err(|e| e.to_string())
}
fn selected_export(value: &Value, platform: &str) -> Result<String> {
    value
        .as_str()
        .or_else(|| value.get(platform).and_then(Value::as_str))
        .or_else(|| value.get("default").and_then(Value::as_str))
        .map(str::to_owned)
        .ok_or_else(|| format!("export unavailable on {platform}"))
}
fn normalize(package: &str, parent: &str, relative: &str) -> Result<String> {
    let mut parts: Vec<_> = parent.rsplit_once('/').unwrap().0.split('/').collect();
    let floor = package.split('/').count() + 1; // leading slash and versioned package segments
    for part in relative.split('/') {
        match part {
            "." => {}
            ".." => {
                if parts.len() <= floor {
                    return Err("import escapes package".into());
                }
                parts.pop();
            }
            "" => return Err("empty import segment".into()),
            part => parts.push(part),
        }
    }
    Ok(parts.join("/"))
}
impl Packages {
    pub fn new(root: &Path, repository: &Path) -> Result<Self> {
        std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
        let file = root.join("catalog.json");
        let catalog = if file.exists() {
            serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?)
                .map_err(|e| format!("invalid package catalog: {e}"))?
        } else {
            Catalog::default()
        };
        Ok(Self {
            catalog,
            root: root.into(),
            compiler: repository.join("node_modules/typescript/lib"),
            bridge: repository.join("runtime/js/compiler.js"),
            offline_build: false,
        })
    }
    // Only the local app-build command creates this short-lived registry.
    pub fn for_build(root: &Path, repository: &Path) -> Result<Self> {
        Ok(Self {
            offline_build: true,
            ..Self::new(root, repository)?
        })
    }
    pub fn list(&self) -> Value {
        json!(
            self.catalog
                .packages
                .values()
                .map(|p| &p.manifest)
                .collect::<Vec<_>>()
        )
    }
    pub fn artifact(&self, id: &str) -> Result<Build> {
        self.catalog
            .builds
            .get(id)
            .cloned()
            .ok_or_else(|| "unknown pinned build".into())
    }
    /// Publishing already checks every export for the affected dependency
    /// graphs. A launch selects that artifact without running the compiler
    /// or giving the caller authority to write to the build catalog.
    pub fn published_browser(&self, name: &str, version: &str) -> Result<Build> {
        semver::Version::parse(version).map_err(|_| "exact version required")?;
        let root = key(name, version);
        let package = self
            .catalog
            .packages
            .get(&root)
            .ok_or("unknown package version")?;
        let export = package
            .manifest
            .exports
            .get(".")
            .ok_or("missing package export")?;
        let entry = module_path(&root, &selected_export(export, "browser")?);
        let mut graph = BTreeMap::new();
        Self::graph(&self.catalog, package, &mut graph, &mut Vec::new())?;
        self.catalog
            .builds
            .values()
            .find(|build| {
                build.package == name
                    && build.version == version
                    && build.platform == "browser"
                    && build.entry == entry
                    && build.graph == graph
            })
            .cloned()
            .ok_or_else(|| "no checked browser build for the current graph".into())
    }
    fn select<'a>(catalog: &'a Catalog, name: &str, requirement: &str) -> Result<&'a Package> {
        let requirement = range(requirement)?;
        catalog
            .packages
            .values()
            .filter(|p| p.manifest.name == name)
            .filter_map(|p| {
                semver::Version::parse(&p.manifest.version)
                    .ok()
                    .filter(|v| requirement.matches(v))
                    .map(|v| (v, p))
            })
            .max_by(|a, b| a.0.cmp(&b.0))
            .map(|(_, p)| p)
            .ok_or_else(|| format!("no published {name} matching {requirement}"))
    }
    fn graph(
        catalog: &Catalog,
        package: &Package,
        graph: &mut BTreeMap<String, BTreeMap<String, String>>,
        visiting: &mut Vec<String>,
    ) -> Result<()> {
        let id = key(&package.manifest.name, &package.manifest.version);
        if visiting.contains(&id) {
            return Err(format!(
                "dependency cycle: {} -> {id}",
                visiting.join(" -> ")
            ));
        }
        if graph.contains_key(&id) {
            return Ok(());
        }
        visiting.push(id.clone());
        let mut edges = BTreeMap::new();
        for (name, requirement) in &package.manifest.dependencies {
            let dependency =
                Self::select(catalog, name, requirement).map_err(|e| format!("{id}: {e}"))?;
            edges.insert(name.clone(), key(name, &dependency.manifest.version));
            Self::graph(catalog, dependency, graph, visiting)?;
        }
        visiting.pop();
        graph.insert(id, edges);
        Ok(())
    }
    fn compile(
        &self,
        catalog: &Catalog,
        package: &Package,
        export: &str,
        platform: &str,
    ) -> Result<Build> {
        if !["native", "browser"].contains(&platform) {
            return Err("unknown package platform".into());
        }
        let root = key(&package.manifest.name, &package.manifest.version);
        let entry = module_path(
            &root,
            &selected_export(
                package
                    .manifest
                    .exports
                    .get(export)
                    .ok_or("missing package export")?,
                platform,
            )?,
        );
        let mut graph = BTreeMap::new();
        Self::graph(catalog, package, &mut graph, &mut Vec::new())?;
        let mut files = BTreeMap::new();
        let mut imports = BTreeMap::<String, BTreeMap<String, String>>::new();
        for id in graph.keys() {
            for (member, text) in &catalog.packages[id].modules {
                files.insert(module_path(id, member), text.clone());
            }
        }
        let mut vm = Vm::new();
        vm.eval(
            &std::fs::read_to_string(self.compiler.join("typescript.js"))
                .map_err(|e| e.to_string())?,
        )?;
        vm.eval(&std::fs::read_to_string(&self.bridge).map_err(|e| e.to_string())?)?;
        let references: BTreeMap<String, Vec<String>> = serde_json::from_str(
            &vm.eval(&format!("JSON.stringify(aosImports({}))", json!(files)))?,
        )
        .map_err(|e| e.to_string())?;
        for (id, edges) in &graph {
            let source = &catalog.packages[id];
            for member in source.modules.keys() {
                let path = module_path(id, member);
                let mut resolved = BTreeMap::new();
                // Make all declared exports available for late/dynamic imports too.
                for (name, target) in
                    std::iter::once((&source.manifest.name, id)).chain(edges.iter())
                {
                    for (subpath, value) in &catalog.packages[target].manifest.exports {
                        if let Ok(member) = selected_export(value, platform) {
                            let specifier = if subpath == "." {
                                name.clone()
                            } else {
                                format!("{name}/{}", subpath.trim_start_matches("./"))
                            };
                            resolved.insert(specifier, module_path(target, &member));
                        }
                    }
                }
                for specifier in &references[&path] {
                    if specifier.starts_with('.') {
                        let mut target = normalize(id, &path, specifier)?;
                        if target.ends_with(".js") {
                            target.truncate(target.len() - 3);
                        }
                        if !target.ends_with(".ts") {
                            target.push_str(".ts");
                        }
                        resolved.insert(specifier.clone(), target);
                    }
                }
                imports.insert(path, resolved);
            }
        }
        let mut roots = Vec::new();
        for id in graph.keys() {
            for value in catalog.packages[id].manifest.exports.values() {
                if let Ok(member) = selected_export(value, platform) {
                    roots.push(module_path(id, &member));
                }
            }
        }
        for entry in std::fs::read_dir(&self.compiler).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("lib.") && name.ends_with(".d.ts") {
                files.insert(
                    format!("/lib/{name}"),
                    std::fs::read_to_string(entry.path()).map_err(|e| e.to_string())?,
                );
            }
        }
        let input = json!({"files":files,"imports":imports,"roots":roots});
        let script = format!("JSON.stringify(aosCompile({input}))");
        // Offline packaging checks several complete SDK graphs in parallel.
        // Keep the normal watchdog for actors and live registry requests.
        let compiled = if self.offline_build {
            vm.eval_with_timeout(&script, std::time::Duration::from_secs(60))
                .map_err(|error| format!("Compiling {root}: {error}"))?
        } else {
            vm.eval(&script)?
        };
        let result: Value = serde_json::from_str(&compiled).map_err(|e| e.to_string())?;
        if result["diagnostics"]
            .as_array()
            .is_none_or(|d| !d.is_empty())
        {
            return Err(format!("{root}: {}", result["diagnostics"]));
        }
        let output: BTreeMap<String, String> =
            serde_json::from_value(result["output"].clone()).map_err(|e| e.to_string())?;
        let content = json!({"root":root,"graph":graph,"files":files,"imports":imports,"platform":platform,"entry":entry,"compiler":"typescript@6.0.3","output":output});
        let id = format!(
            "sha256:{:x}",
            Sha256::digest(content.to_string().as_bytes())
        );
        Ok(Build {
            id,
            package: package.manifest.name.clone(),
            version: package.manifest.version.clone(),
            platform: platform.into(),
            entry,
            files: output,
            imports,
            graph,
        })
    }
    pub fn build(
        &mut self,
        name: &str,
        requirement: &str,
        export: &str,
        platform: &str,
    ) -> Result<Build> {
        let package = Self::select(&self.catalog, name, requirement)?;
        let build = self.compile(&self.catalog, package, export, platform)?;
        let mut candidate = self.catalog.clone();
        candidate.builds.insert(build.id.clone(), build.clone());
        self.save(&candidate)?;
        self.catalog = candidate;
        Ok(build)
    }
    pub fn publish(&mut self, package: Package) -> Result<Value> {
        let m = &package.manifest;
        if m.manifest_version != 1
            || m.description.is_empty()
            || !regex::Regex::new(r"^@[a-z0-9_-]+(?:/[a-z0-9_-]+)?$")
                .unwrap()
                .is_match(&m.name)
        {
            return Err("invalid package manifest".into());
        }
        semver::Version::parse(&m.version).map_err(|e| e.to_string())?;
        if m.exports.is_empty()
            || package.modules.is_empty()
            || package.modules.keys().any(|m| !valid_member(m))
        {
            return Err("invalid package members or exports".into());
        }
        for (name, value) in &m.exports {
            if name != "." && (!name.starts_with("./") || name.contains("..")) {
                return Err("invalid export name".into());
            }
            let variants: Vec<_> = if value.is_string() {
                vec![value]
            } else {
                value
                    .as_object()
                    .ok_or("invalid conditional export")?
                    .iter()
                    .map(|(k, v)| {
                        if ["native", "browser", "default"].contains(&k.as_str()) {
                            Ok(v)
                        } else {
                            Err("unknown export condition")
                        }
                    })
                    .collect::<std::result::Result<_, _>>()?
            };
            if variants.is_empty()
                || variants
                    .iter()
                    .any(|v| v.as_str().is_none_or(|s| !package.modules.contains_key(s)))
            {
                return Err("export references a missing module".into());
            }
        }
        let id = key(&m.name, &m.version);
        if let Some(existing) = self.catalog.packages.get(&id) {
            if serde_json::to_value(existing).unwrap() == serde_json::to_value(&package).unwrap() {
                return Ok(json!({"package":id,"unchanged":true}));
            }
            return Err("published source versions are immutable".into());
        }
        let mut candidate = self.catalog.clone();
        candidate.packages.insert(id.clone(), package);
        let mut checked = Vec::new();
        for p in candidate.packages.values() {
            // All retained source versions are consumers; every selected platform
            // export is checked before a coherent catalog promotion.
            let mut graph = BTreeMap::new();
            Self::graph(&candidate, p, &mut graph, &mut Vec::new())?;
            if !graph.contains_key(&id) {
                continue;
            }
            for (export, value) in &p.manifest.exports {
                for platform in ["native", "browser"] {
                    if selected_export(value, platform).is_err() {
                        continue;
                    }
                    let build = self.compile(&candidate, p, export, platform)?;
                    checked.push(build);
                }
            }
        }
        for build in &checked {
            candidate.builds.insert(build.id.clone(), build.clone());
        }
        self.save(&candidate)?;
        self.catalog = candidate;
        Ok(json!({"package":id,"builds":checked.iter().map(|b| &b.id).collect::<Vec<_>>()}))
    }
    fn save(&self, catalog: &Catalog) -> Result<()> {
        crate::persistent_files::atomic_write(
            &self.root.join("catalog.json"),
            &serde_json::to_vec(catalog).map_err(|e| e.to_string())?,
        )
    }
    pub fn bootstrap(&mut self, path: &Path, excluded: &[String]) -> Result<()> {
        let order = [
            "aos",
            "os-process",
            "filesystem",
            "agent-tools",
            "agent-runtime",
            "codex",
            "claude",
            "agy",
            "muse",
            "voice",
            "ipp",
            "rust",
            "python",
            "typescript",
            "counter",
        ];
        // Exclusion selects a fresh host's installed packages, not an authorization policy.
        for package in self.catalog.packages.values() {
            if excluded.contains(&package.manifest.name) {
                return Err(
                    "excluded package exists in saved catalog; use a fresh state directory".into(),
                );
            }
        }
        for directory in order {
            let path = path.join(directory);
            if !path.join("package.json").exists() {
                continue;
            }
            let manifest: Manifest = serde_json::from_slice(
                &std::fs::read(path.join("package.json")).map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string())?;
            if excluded.contains(&manifest.name) {
                continue;
            }
            let mut modules = BTreeMap::new();
            for entry in std::fs::read_dir(&path).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let name = entry.file_name().to_string_lossy().to_string();
                if name.ends_with(".ts") {
                    modules.insert(
                        format!("./{name}"),
                        std::fs::read_to_string(entry.path()).map_err(|e| e.to_string())?,
                    );
                }
            }
            self.publish(Package { manifest, modules })?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn package(name: &str, version: &str, source: &str, dependencies: Value) -> Package {
        serde_json::from_value(json!({"manifest":{"manifestVersion":1,"name":name,"version":version,"description":"Package test fixture","exports":{".":"./index.ts"},"dependencies":dependencies},"modules":{"./index.ts":source}})).unwrap()
    }
    #[test]
    fn checks_downstream_graphs_and_preserves_immutable_pins() {
        let root = tempfile::tempdir().unwrap();
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        registry
            .publish(package(
                "@test/base",
                "1.0.0",
                "export const value: number = 1;",
                json!({}),
            ))
            .unwrap();
        registry
            .publish(package(
                "@test/middle",
                "1.0.0",
                "export { value } from '@test/base';",
                json!({"@test/base":"^1.0.0"}),
            ))
            .unwrap();
        registry
            .publish(package(
                "@test/top",
                "1.0.0",
                "import {value} from '@test/middle'; export const output: number = value;",
                json!({"@test/middle":"^1.0.0"}),
            ))
            .unwrap();
        assert!(registry.published_browser("@test/top", "^1.0.0").is_err());
        let original = registry.published_browser("@test/top", "1.0.0").unwrap();
        assert_eq!(original.platform, "browser");
        let old = registry.build("@test/top", "1.0.0", ".", "native").unwrap();
        let failure = registry
            .publish(package(
                "@test/base",
                "1.1.0",
                "export const value: string = 'broken';",
                json!({}),
            ))
            .unwrap_err();
        assert!(failure.contains("@test/top"), "{failure}");
        assert_eq!(registry.list().as_array().unwrap().len(), 3);
        registry
            .publish(package(
                "@test/base",
                "1.1.0",
                "export const value: number = 2;",
                json!({}),
            ))
            .unwrap();
        let new = registry.build("@test/top", "1.0.0", ".", "native").unwrap();
        assert_ne!(new.id, old.id);
        let current = registry.published_browser("@test/top", "1.0.0").unwrap();
        assert_ne!(original.id, current.id);
        assert_eq!(current.graph, new.graph);
        assert_eq!(registry.artifact(&original.id).unwrap().graph, old.graph);
        assert_eq!(
            old.graph["@test/middle@1.0.0"]["@test/base"],
            "@test/base@1.0.0"
        );
        assert_eq!(
            new.graph["@test/middle@1.0.0"]["@test/base"],
            "@test/base@1.1.0"
        );
        assert_eq!(registry.artifact(&old.id).unwrap().graph, old.graph);
        assert!(
            registry
                .publish(package(
                    "@test/base",
                    "1.1.0",
                    "export const value = 3;",
                    json!({})
                ))
                .is_err()
        );
        drop(registry);
        let restored = Packages::new(root.path(), &repository).unwrap();
        assert_eq!(restored.artifact(&old.id).unwrap().graph, old.graph);
        assert!(range("1").is_err());
        assert!(range("*").is_err());
        assert!(
            range("^0.2.1")
                .unwrap()
                .matches(&semver::Version::parse("0.2.9").unwrap())
        );
        assert!(
            !range("^0.2.1")
                .unwrap()
                .matches(&semver::Version::parse("0.3.0").unwrap())
        );
        assert!(
            normalize(
                "@test/base@1.0.0",
                "/@test/base@1.0.0/index.ts",
                "../escape"
            )
            .is_err()
        );
    }

    #[test]
    fn root_packages_resolve_nested_imports_and_native_exports() {
        let root = tempfile::tempdir().unwrap();
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let mut source = package(
            "@rust",
            "1.0.0",
            "export { value } from './nested/read';",
            json!({}),
        );
        source
            .manifest
            .exports
            .insert(".".into(), json!({"native":"./index.ts"}));
        source.modules.insert(
            "./nested/read.ts".into(),
            "export { value } from '../value';".into(),
        );
        source
            .modules
            .insert("./value.ts".into(), "export const value = 42;".into());
        registry.publish(source.clone()).unwrap();
        let build = registry.build("@rust", "1.0.0", ".", "native").unwrap();
        assert_eq!(
            build.imports["/@rust@1.0.0/nested/read.ts"]["../value"],
            "/@rust@1.0.0/value.ts"
        );
        assert!(
            registry
                .build("@rust", "1.0.0", ".", "browser")
                .unwrap_err()
                .contains("export unavailable on browser")
        );
        let mut consumer = package(
            "@consumer",
            "1.0.0",
            "export { value } from '@rust';",
            json!({"@rust":"^1.0.0"}),
        );
        assert!(
            registry
                .publish(consumer.clone())
                .unwrap_err()
                .contains("@rust")
        );
        consumer
            .manifest
            .exports
            .insert(".".into(), json!({"native":"./index.ts"}));
        registry.publish(consumer).unwrap();
        let dependent = registry.build("@consumer", "1.0.0", ".", "native").unwrap();
        assert_eq!(dependent.graph["@consumer@1.0.0"]["@rust"], "@rust@1.0.0");
        source.manifest.version = "1.1.0".into();
        source.modules.insert(
            "./nested/read.ts".into(),
            "export { value } from '../../escape';".into(),
        );
        assert!(
            registry
                .publish(source)
                .unwrap_err()
                .contains("import escapes package")
        );
    }
}
