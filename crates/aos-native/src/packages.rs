//! AOS-owned source versions and immutable, completely resolved build graphs.
use crate::{js_vm::Vm, runtime::Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
/// The exact source and builds approved by a dry run. The editor cannot change
/// them between checking the draft and requesting publication.
pub(crate) struct CheckedRevision {
    source: Package,
    builds: Vec<Build>,
    sources: usize,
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
        let builds = self.promote(candidate, std::slice::from_ref(&id))?;
        Ok(json!({"package":id,"builds":builds}))
    }
    /// Copy an exact source version. Keep its identity, exports and dependency
    /// requirements. An edit never acquires the ability to replace host code.
    pub(crate) fn revision(&self, name: &str, base: &str, version: &str) -> Result<Package> {
        if name == "@aos" {
            return Err("@aos is supplied by the host".into());
        }
        let exact = |text| semver::Version::parse(text).map_err(|_| "Exact version required");
        let next = exact(version)?;
        if !next.cmp_precedence(&exact(base)?).is_gt() {
            return Err("Choose a newer version than the base".into());
        }
        if self.catalog.packages.contains_key(&key(name, version)) {
            return Err("Version already published".into());
        }
        let mut draft = self
            .catalog
            .packages
            .get(&key(name, base))
            .ok_or("Unknown base version")?
            .clone();
        draft.manifest.version = version.into();
        Ok(draft)
    }

    /// Snapshot just the sources while holding the registry lock. Run the
    /// compiler on the snapshot after unlocking so other users can still build,
    /// publish or launch while this check runs.
    pub(crate) fn prepare_revision(
        &self,
        base: &str,
        source: Package,
    ) -> Result<impl FnOnce() -> Result<CheckedRevision> + use<>> {
        let original = self.revision(&source.manifest.name, base, &source.manifest.version)?;
        if original.manifest != source.manifest
            || !original.modules.keys().eq(source.modules.keys())
        {
            return Err("The editor can only change existing module text".into());
        }
        let changed: Vec<_> = original
            .modules
            .keys()
            .filter(|name| source.modules[*name] != original.modules[*name])
            .cloned()
            .collect();
        if changed.is_empty() {
            return Err("Draft has no changes from its base".into());
        }
        let id = key(&source.manifest.name, &source.manifest.version);
        let mut candidate = Self {
            catalog: Catalog {
                packages: self.catalog.packages.clone(),
                builds: BTreeMap::new(),
            },
            root: self.root.clone(),
            compiler: self.compiler.clone(),
            bridge: self.bridge.clone(),
            offline_build: self.offline_build,
        };
        let sources = candidate.catalog.packages.len();
        candidate.catalog.packages.insert(id.clone(), source);
        Ok(move || {
            let builds = candidate.check_affected(&candidate.catalog, std::slice::from_ref(&id))?;
            // TypeScript checks the selected export graphs. Changes to a file
            // outside every graph would otherwise skip the compiler entirely.
            for member in changed {
                let output = module_path(
                    &id,
                    &format!(
                        "{}.js",
                        member
                            .strip_suffix(".ts")
                            .ok_or("Expected TypeScript member")?
                    ),
                );
                if !builds.iter().any(|b| b.files.contains_key(&output)) {
                    return Err(format!("{member} is not emitted by any export"));
                }
            }
            Ok(CheckedRevision {
                source: candidate.catalog.packages.remove(&id).unwrap(),
                builds,
                sources,
            })
        })
    }

    pub(crate) fn publish_revision(&mut self, revision: CheckedRevision) -> Result<Value> {
        // This local catalog is append-only. A new source can change which
        // dependencies resolve or add a new consumer since the dry run.
        let id = key(
            &revision.source.manifest.name,
            &revision.source.manifest.version,
        );
        if self.catalog.packages.contains_key(&id) {
            return Err("Version already published".into());
        }
        if self.catalog.packages.len() != revision.sources {
            return Err("Catalog changed, check the revision again".into());
        }
        let mut candidate = self.catalog.clone();
        candidate.packages.insert(id.clone(), revision.source);
        let builds = self.install(candidate, revision.builds)?;
        Ok(json!({"package":id,"builds":builds}))
    }

    fn promote(&mut self, candidate: Catalog, added: &[String]) -> Result<Vec<String>> {
        let checked = self.check_affected(&candidate, added)?;
        self.install(candidate, checked)
    }

    fn check_affected(&self, candidate: &Catalog, added: &[String]) -> Result<Vec<Build>> {
        let mut checked = Vec::new();
        for (root, p) in &candidate.packages {
            // All retained source versions are consumers; every selected platform
            // export is checked before a coherent catalog promotion.
            let mut graph = BTreeMap::new();
            Self::graph(candidate, p, &mut graph, &mut Vec::new())?;
            if !added.iter().any(|id| graph.contains_key(id)) {
                continue;
            }
            for (export, value) in &p.manifest.exports {
                for platform in ["native", "browser"] {
                    let Ok(member) = selected_export(value, platform) else {
                        continue;
                    };
                    let entry = module_path(root, &member);
                    if candidate.builds.values().any(|build| {
                        build.platform == platform && build.entry == entry && build.graph == graph
                    }) {
                        continue;
                    }
                    checked.push(self.compile(candidate, p, export, platform)?);
                }
            }
        }
        Ok(checked)
    }

    fn install(&mut self, mut candidate: Catalog, checked: Vec<Build>) -> Result<Vec<String>> {
        let ids = checked.iter().map(|b| b.id.clone()).collect();
        for build in checked {
            candidate.builds.insert(build.id.clone(), build);
        }
        self.save(&candidate)?;
        self.catalog = candidate;
        Ok(ids)
    }
    /// Offer the versions that a newer bundle brings. A saved version never
    /// changes, so applications keep building against the ones they name.
    pub fn add_bundled(&mut self, path: &Path) -> Result<Vec<String>> {
        let bundled: Catalog =
            serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
                .map_err(|e| format!("invalid bundled catalog: {e}"))?;
        let mut candidate = self.catalog.clone();
        let mut added = Vec::new();
        for (id, package) in &bundled.packages {
            if !candidate.packages.contains_key(id) {
                candidate.packages.insert(id.clone(), package.clone());
                added.push(id.clone());
            }
        }
        if added.is_empty() {
            return Ok(added);
        }
        // Bundled builds are checked already. They count here only if all their
        // sources are the ones this registry has.
        let known: BTreeMap<_, _> = bundled
            .packages
            .iter()
            .map(|(id, package)| {
                let same = serde_json::to_value(package).unwrap()
                    == serde_json::to_value(&candidate.packages[id]).unwrap();
                (id, same)
            })
            .collect();
        for (id, build) in bundled.builds {
            if build.graph.keys().all(|id| known.get(id) == Some(&true)) {
                candidate.builds.entry(id).or_insert(build);
            }
        }
        self.promote(candidate, &added)?;
        Ok(added)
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
    fn revisions_validate_exact_sources_and_commit_only_the_checked_graph() {
        let root = tempfile::tempdir().unwrap();
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let mut original = package("@test/base", "1.0.0", "export const x = 1;", json!({}));
        original
            .modules
            .insert("./unused.ts".into(), "export {};".into());
        registry.publish(original.clone()).unwrap();
        let old = registry.published_browser("@test/base", "1.0.0").unwrap();
        for (name, base, next) in [
            ("@aos", "1.0.0", "2.0.0"),
            ("@test/base", "^1.0.0", "2.0.0"),
            ("@test/base", "1.0.1", "2.0.0"),
            ("@test/base", "1.0.0", "1.0.0"),
            ("@test/base", "1.0.0", "1.0.0+build"),
            ("@test/base", "1.0.0", "0.1.0"),
            ("@test/base", "1.0.0", "^2.0.0"),
        ] {
            assert!(registry.revision(name, base, next).is_err());
        }
        let mut draft = registry.revision("@test/base", "1.0.0", "1.0.1").unwrap();
        assert!(registry.prepare_revision("1.0.0", draft.clone()).is_err());
        let mut changed = draft.clone();
        changed
            .modules
            .insert("./unused.ts".into(), "invalid source!".into());
        assert!(registry.prepare_revision("1.0.0", changed).unwrap()().is_err());
        let mut changed = draft.clone();
        changed
            .manifest
            .dependencies
            .insert("@extra".into(), "*".into());
        assert!(registry.prepare_revision("1.0.0", changed).is_err());
        draft
            .modules
            .insert("./index.ts".into(), "export const x = 2;".into());
        let run = registry.prepare_revision("1.0.0", draft.clone()).unwrap();
        assert_eq!(registry.list().as_array().unwrap().len(), 1);
        assert!(registry.published_browser("@test/base", "1.0.1").is_err());
        // A consumer published after the snapshot must still be checked.
        registry
            .publish(package(
                "@test/consumer",
                "1.0.0",
                "import {x} from '@test/base'; export const y: number = x;",
                json!({"@test/base":"^1.0.0"}),
            ))
            .unwrap();
        let stale = run().unwrap();
        assert!(
            registry
                .publish_revision(stale)
                .unwrap_err()
                .contains("Catalog changed")
        );
        let mut breaking = draft.clone();
        breaking
            .modules
            .insert("./index.ts".into(), "export const x = 'bad';".into());
        let Err(error) = registry.prepare_revision("1.0.0", breaking).unwrap()() else {
            panic!("missed consumer")
        };
        assert!(error.contains("@test/consumer"), "{error}");
        let checked = registry.prepare_revision("1.0.0", draft.clone()).unwrap()().unwrap();
        let concurrent = registry.prepare_revision("1.0.0", draft).unwrap()().unwrap();
        assert!(registry.published_browser("@test/base", "1.0.1").is_err());
        registry.publish_revision(checked).unwrap();
        assert!(registry.publish_revision(concurrent).is_err());
        let restored = Packages::new(root.path(), &repository).unwrap();
        assert_eq!(
            restored
                .published_browser("@test/base", "1.0.0")
                .unwrap()
                .id,
            old.id
        );
        assert_eq!(restored.artifact(&old.id).unwrap().files, old.files);
        assert_eq!(
            restored.catalog.packages["@test/base@1.0.0"].modules,
            original.modules
        );
        assert_eq!(
            restored.catalog.packages["@test/base@1.0.1"].modules["./index.ts"],
            "export const x = 2;"
        );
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
    fn a_newer_bundle_adds_versions_and_leaves_saved_ones_alone() {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let registry = |packages: &[Package]| {
            let root = tempfile::tempdir().unwrap();
            let mut registry = Packages::new(root.path(), &repository).unwrap();
            for package in packages {
                registry.publish(package.clone()).unwrap();
            }
            (root, registry)
        };
        let base = |version, source| package("@test/base", version, source, json!({}));
        let pinned = package(
            "@test/pinned",
            "1.0.0",
            "import {old} from '@test/base'; export const output: number = old;",
            json!({"@test/base":"1.0.0"}),
        );
        let ranged = package(
            "@test/ranged",
            "1.0.0",
            "import {old} from '@test/base'; export const output: number = old;",
            json!({"@test/base":"^1.0.0"}),
        );
        let first = base("1.0.0", "export const old: number = 1;");
        let renamed = base("2.0.0", "export const area: number = 1;");
        // The bundle has other sources for a version that is saved already.
        let (bundle, _) = registry(&[base("1.0.0", "export const old: number = 7;"), renamed]);
        let bundle = bundle.path().join("catalog.json");

        // A new registry takes everything as it is.
        let (_fresh, mut fresh) = registry(&[]);
        assert_eq!(fresh.add_bundled(&bundle).unwrap().len(), 2);
        fresh.published_browser("@test/base", "2.0.0").unwrap();

        let (saved, mut server) = registry(&[first, pinned, ranged]);
        let app = server.published_browser("@test/pinned", "1.0.0").unwrap();
        assert_eq!(server.add_bundled(&bundle).unwrap(), ["@test/base@2.0.0"]);
        assert!(server.add_bundled(&bundle).unwrap().is_empty());
        for name in ["@test/pinned", "@test/ranged"] {
            let build = server.published_browser(name, "1.0.0").unwrap();
            assert_eq!(
                build.graph[&format!("{name}@1.0.0")]["@test/base"],
                "@test/base@1.0.0"
            );
        }
        server.published_browser("@test/base", "2.0.0").unwrap();
        let old = server.published_browser("@test/base", "1.0.0").unwrap();
        assert!(!old.files.values().any(|text| text.contains("= 7")));

        // It would break an application that accepts it, so nothing changes.
        let (next, _) = registry(&[base("1.1.0", "export const other: number = 1;")]);
        let next = next.path().join("catalog.json");
        let failure = server.add_bundled(&next).unwrap_err();
        assert!(failure.contains("@test/ranged"), "{failure}");
        drop(server);
        let restored = Packages::new(saved.path(), &repository).unwrap();
        assert_eq!(restored.list().as_array().unwrap().len(), 4);
        restored.artifact(&app.id).unwrap();
        restored.published_browser("@test/ranged", "1.0.0").unwrap();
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
