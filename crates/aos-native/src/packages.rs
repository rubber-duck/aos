//! AOS-owned source versions and immutable, completely resolved build graphs.
use crate::runtime::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
mod command;
mod compiler;
mod git;
mod shared;
pub use command::run as command;
use compiler::{Compiler, Failure, Toolchain};
pub use git::Author;
pub use shared::Shared;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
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
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
    pub graph: Graph,
}
type Graph = BTreeMap<String, BTreeMap<String, String>>;

// A coordinated SDK rebuild can touch every export. TypeScript checks and
// emits all roots together. Reuse that result only within the same immutable
// graph and identical export selections. Entry and platform remain part of
// each individual content hash.
struct CompiledGraph {
    root: String,
    graph: Graph,
    files: BTreeMap<String, String>,
    imports: BTreeMap<String, BTreeMap<String, String>>,
    output: BTreeMap<String, String>,
}
impl CompiledGraph {
    fn build(&self, package: &Package, entry: String, platform: &str) -> Result<Build> {
        let Self {
            root,
            graph,
            files,
            imports,
            output,
        } = self;
        let content = json!({"root":root,"graph":graph,"files":files,"imports":imports,"platform":platform,"entry":entry,"compiler":COMPILER,"output":output});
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
            files: output.clone(),
            imports: imports.clone(),
            graph: graph.clone(),
        })
    }
}

/// Where new versions of a package name come from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Store {
    /// Published on this host. The catalog holds the source.
    Internal,
    /// Comes with AOS. The catalog keeps a copy of the source.
    Bundle,
    /// Published on this host into a local git repository.
    Git {
        repository: String,
        directory: String,
    },
}
/// The commit that the source of a bundled version was built from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Origin {
    pub repository: String,
    pub commit: String,
    /// The source was not the one in the commit. Missing if that is not known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<bool>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Version {
    hash: String,
    /// Missing for versions saved before AOS recorded it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    store: Option<Store>,
    /// The commit that holds the source, if the store is git.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<Origin>,
    /// The hash in the current bundle, if it has other source for this version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bundled: Option<String>,
}
impl Version {
    /// A bundle has the same source. It stays where this registry keeps it.
    fn confirm(&mut self, bundled: Self) {
        if self.commit.is_none() {
            self.store = bundled.store;
        }
        self.origin = bundled.origin.or(self.origin.take());
        self.bundled = None;
    }
    fn new(package: &Package, store: Store) -> Self {
        Self {
            hash: source_hash(package),
            store: Some(store),
            commit: None,
            origin: None,
            bundled: None,
        }
    }
}
/// A version that a newer bundle left behind. It does not check with the newest
/// versions it accepts, so requests keep the graph that did. A later version
/// that makes it pass ends this.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Held {
    graph: Graph,
    reason: String,
}
#[derive(Default, Clone)]
struct Catalog {
    /// Every version with its source, wherever that is kept. One whose source
    /// is `unavailable` may have no modules.
    packages: BTreeMap<String, Package>,
    builds: BTreeMap<String, Build>,
    /// Digest of resolved inputs and toolchain to immutable build ID.
    inputs: BTreeMap<String, String>,
    /// What is known about each package version, by the same key.
    versions: BTreeMap<String, Version>,
    /// By package name.
    stores: BTreeMap<String, Store>,
    /// Local git repositories and who commits to them.
    repositories: BTreeMap<String, Author>,
    /// By version.
    held: BTreeMap<String, Held>,
    /// Why a source cannot be used, by version. Found out at every start.
    unavailable: BTreeMap<String, String>,
}
/// The catalog file. A version in git has only its manifest here.
#[derive(Serialize)]
struct Saved<'a> {
    packages: BTreeMap<&'a String, &'a Package>,
    manifests: BTreeMap<&'a String, &'a Manifest>,
    builds: &'a BTreeMap<String, Build>,
    inputs: &'a BTreeMap<String, String>,
    versions: &'a BTreeMap<String, Version>,
    stores: &'a BTreeMap<String, Store>,
    repositories: &'a BTreeMap<String, Author>,
    held: &'a BTreeMap<String, Held>,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Loaded {
    packages: BTreeMap<String, Package>,
    manifests: BTreeMap<String, Manifest>,
    builds: BTreeMap<String, Build>,
    inputs: BTreeMap<String, String>,
    versions: BTreeMap<String, Version>,
    stores: BTreeMap<String, Store>,
    repositories: BTreeMap<String, Author>,
    held: BTreeMap<String, Held>,
}
impl Catalog {
    fn add(&mut self, package: Package, version: Version) -> String {
        let id = key(&package.manifest.name, &package.manifest.version);
        if let Some(store) = &version.store {
            self.stores
                .insert(package.manifest.name.clone(), store.clone());
        }
        self.packages.insert(id.clone(), package);
        self.versions.insert(id.clone(), version);
        id
    }
    /// Everything except the builds, to check a draft against.
    fn sources(&self) -> Self {
        Self {
            packages: self.packages.clone(),
            builds: BTreeMap::new(),
            inputs: BTreeMap::new(),
            versions: self.versions.clone(),
            stores: self.stores.clone(),
            repositories: self.repositories.clone(),
            held: self.held.clone(),
            unavailable: self.unavailable.clone(),
        }
    }
    fn record(&mut self, checked: CheckedBuild) {
        let CheckedBuild { inputs, build } = checked;
        self.inputs.insert(inputs, build.id.clone());
        self.builds.insert(build.id.clone(), build);
    }
    fn cached(&self, inputs: &str, graph: &Graph, entry: &str, platform: &str) -> Option<&Build> {
        let id = self.inputs.get(inputs)?;
        let build = self.builds.get(id)?;
        (build.id == *id
            && build.entry == entry
            && build.platform == platform
            && &build.graph == graph)
            .then_some(build)
    }
    /// A checked build of exactly this graph, whichever compiler made it.
    fn saved(&self, graph: &Graph, entry: &str, platform: &str) -> Option<&Build> {
        self.builds.values().find(|build| {
            build.entry == entry && build.platform == platform && &build.graph == graph
        })
    }
    /// The exact versions that a request for this one gets.
    fn selection(&self, package: &Package) -> Result<Graph> {
        let id = key(&package.manifest.name, &package.manifest.version);
        match self.held.get(&id) {
            Some(held) if held.graph.is_empty() => Err(format!("{id}: {}", held.reason)),
            Some(held) => Ok(held.graph.clone()),
            None => Packages::resolve(self, package),
        }
    }
    fn available(&self, id: &str) -> Result<()> {
        match self.unavailable.get(id) {
            Some(reason) => Err(format!("The source of {id} is unavailable: {reason}")),
            None => Ok(()),
        }
    }
}
/// A bundle also says where its sources come from.
#[derive(Deserialize)]
struct Bundle {
    packages: BTreeMap<String, Package>,
    builds: BTreeMap<String, Build>,
    #[serde(default)]
    inputs: BTreeMap<String, String>,
    #[serde(default)]
    origins: BTreeMap<String, Origin>,
}
/// The exact source and builds approved by a dry run. The editor cannot change
/// them between checking the draft and requesting publication.
pub(crate) struct CheckedRevision {
    source: Package,
    checked: Checked,
    sources: usize,
}

struct CheckedBuild {
    inputs: String,
    build: Build,
}

/// What a check found for every version that would use an added one.
struct Checked {
    builds: Vec<CheckedBuild>,
    /// All versions that are held afterwards.
    held: BTreeMap<String, Held>,
}

#[derive(Clone)]
pub struct Packages {
    /// Replaced as a whole by each change, so that a copy stays complete.
    catalog: Arc<Catalog>,
    root: PathBuf,
    repository: PathBuf,
    toolchain: Arc<OnceLock<Toolchain>>,
    offline_build: bool,
    /// Trouble with a repository since the start, for the report.
    notices: Vec<String>,
    /// An older AOS saved this catalog, without a store for each name.
    unrecorded: bool,
}
const COMPILER: &str = "typescript@6.0.3";
/// It is generated from the IPP build in the bundle and works with no other, so
/// clients run every application with the one they came with. The registry keeps
/// the same source, because it has to check applications against what they run.
const RENDERER_SDK: &str = "@ipp/sdk";
fn key(name: &str, version: &str) -> String {
    format!("{name}@{version}")
}
/// Hash the parsed manifest and the modules, with all keys sorted. The layout of
/// a package.json and the order of its keys make no difference.
fn source_hash(package: &Package) -> String {
    let source = serde_json::to_value(package).unwrap().to_string();
    format!("sha256:{:x}", Sha256::digest(source))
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
/// Map package names to directories. A package belongs to one repository, so
/// two directories with the same name are an error.
fn find(roots: &[PathBuf]) -> Result<BTreeMap<String, PathBuf>> {
    let mut found = BTreeMap::new();
    for root in roots {
        for entry in std::fs::read_dir(root).map_err(|e| format!("{}: {e}", root.display()))? {
            let path = entry.map_err(|e| e.to_string())?.path();
            let Ok(text) = std::fs::read(path.join("package.json")) else {
                continue;
            };
            let manifest: Value =
                serde_json::from_slice(&text).map_err(|e| format!("{}: {e}", path.display()))?;
            // An npm package has the same file name and no manifestVersion.
            let (Some(_), Some(name)) = (
                manifest.get("manifestVersion"),
                manifest.get("name").and_then(Value::as_str),
            ) else {
                continue;
            };
            if let Some(other) = found.insert(name.to_owned(), path.clone()) {
                return Err(format!(
                    "{name} is in both {} and {}",
                    other.display(),
                    path.display()
                ));
            }
        }
    }
    Ok(found)
}
impl Packages {
    pub fn new(root: &Path, repository: &Path) -> Result<Self> {
        let mut registry = Self::read(root, repository)?;
        for name in registry
            .catalog
            .repositories
            .keys()
            .cloned()
            .collect::<Vec<_>>()
        {
            // Its versions say what is wrong with a damaged repository.
            if registry.repository(&name).path().exists()
                && let Err(error) = registry.recover(&name)
            {
                registry.notices.push(format!("Repository {name}: {error}"));
            }
        }
        Ok(registry)
    }
    /// Load the catalog without finishing interrupted work. A running host may
    /// be using it.
    pub fn read(root: &Path, repository: &Path) -> Result<Self> {
        std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
        let file = root.join("catalog.json");
        let loaded: Loaded = if file.exists() {
            serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?)
                .map_err(|e| format!("invalid package catalog: {e}"))?
        } else {
            Loaded::default()
        };
        let mut registry = Self {
            catalog: Arc::new(Catalog {
                packages: loaded.packages,
                builds: loaded.builds,
                inputs: loaded.inputs,
                versions: loaded.versions,
                stores: loaded.stores,
                repositories: loaded.repositories,
                held: loaded.held,
                unavailable: BTreeMap::new(),
            }),
            root: root.into(),
            repository: repository.into(),
            toolchain: Arc::default(),
            offline_build: false,
            notices: Vec::new(),
            unrecorded: false,
        };
        registry.unrecorded =
            registry.catalog.stores.is_empty() && !registry.catalog.packages.is_empty();
        for (id, manifest) in loaded.manifests {
            if !registry.catalog.versions.contains_key(&id) {
                return Err(format!("invalid package catalog: {id} has no source"));
            }
            let loaded = registry.load(&id);
            let catalog = Arc::make_mut(&mut registry.catalog);
            let package = loaded.unwrap_or_else(|reason| {
                catalog.unavailable.insert(id.clone(), reason);
                Package {
                    manifest,
                    modules: BTreeMap::new(),
                }
            });
            catalog.packages.insert(id, package);
        }
        let catalog = Arc::make_mut(&mut registry.catalog);
        for (id, package) in &catalog.packages {
            catalog
                .stores
                .entry(package.manifest.name.clone())
                .or_insert(Store::Internal);
            if catalog.unavailable.contains_key(id) {
                continue;
            }
            let hash = source_hash(package);
            let version = catalog.versions.entry(id.clone()).or_insert(Version {
                hash: hash.clone(),
                store: None,
                commit: None,
                origin: None,
                bundled: None,
            });
            if version.hash != hash {
                catalog.unavailable.insert(
                    id.clone(),
                    "it does not match the hash recorded at publication".into(),
                );
            }
        }
        Ok(registry)
    }
    fn repository(&self, name: &str) -> git::Repository {
        git::Repository::new(self.root.join("repositories").join(format!("{name}.git")))
    }
    /// Read the source of a version from its commit.
    fn load(&self, id: &str) -> Result<Package> {
        let version = self.catalog.versions.get(id);
        let (
            Some(Store::Git {
                repository,
                directory,
            }),
            Some(commit),
        ) = (
            version.and_then(|v| v.store.as_ref()),
            version.and_then(|v| v.commit.as_ref()),
        )
        else {
            return Err("the catalog does not say where it is".into());
        };
        let repository = self.repository(repository);
        if !repository.path().exists() {
            return Err(format!("{} is missing", repository.path().display()));
        }
        repository
            .read(commit, directory)?
            .ok_or_else(|| format!("commit {commit} has nothing in {directory}"))
    }
    /// Finish or drop what an interruption left behind. The catalog decides
    /// whether the versions in that commit exist.
    fn recover(&self, name: &str) -> Result<()> {
        let repository = self.repository(name);
        let Some(commit) = repository.pending()? else {
            return Ok(());
        };
        let published = self.catalog.versions.values().any(|version| {
            version.commit.as_ref() == Some(&commit)
                && matches!(&version.store, Some(Store::Git { repository, .. }) if repository == name)
        });
        if published {
            repository.finish()
        } else {
            repository.discard()
        }
    }
    // Only the local app-build command creates this short-lived registry.
    pub fn for_build(root: &Path, repository: &Path) -> Result<Self> {
        Ok(Self {
            offline_build: true,
            ..Self::new(root, repository)?
        })
    }
    pub fn list(&self) -> Value {
        let entry = |(id, package): (&String, &Package)| {
            let mut entry = json!(package.manifest);
            entry["source"] = json!(self.catalog.versions[id]);
            if let Some(reason) = self.catalog.unavailable.get(id) {
                entry["source"]["unavailable"] = json!(reason);
            }
            if let Some(held) = self.catalog.held.get(id) {
                entry["source"]["held"] = json!(held.reason);
            }
            entry
        };
        self.catalog.packages.iter().map(entry).collect()
    }
    /// What the operator should know about this catalog, one line each.
    pub fn report(&self) -> Vec<String> {
        let mut lines = self.notices.clone();
        lines.extend(self.catalog.unavailable.iter().map(|(id, reason)| {
            format!("The source of {id} is unavailable: {reason}. Its builds still start, but nothing that uses it can be built or published")
        }));
        for (id, held) in &self.catalog.held {
            let manifest = &self.catalog.packages[id].manifest;
            let version = |m: &Manifest| semver::Version::parse(&m.version).ok();
            // A newer version that works is the fix.
            if self.catalog.packages.iter().any(|(other, package)| {
                package.manifest.name == manifest.name
                    && version(&package.manifest) > version(manifest)
                    && !self.catalog.held.contains_key(other)
            }) {
                continue;
            }
            let until = match self.writable(&manifest.name) {
                Ok(()) => " until you publish a newer version that does",
                Err(_) => "",
            };
            lines.push(format!(
                "{id} does not build with the newest versions it accepts. It keeps the ones it was last built with{until}: {}",
                held.reason
            ));
        }
        let mut strangers = Vec::new();
        for (id, version) in &self.catalog.versions {
            let name = &self.catalog.packages[id].manifest.name;
            if let Some(bundled) = &version.bundled {
                lines.push(format!(
                    "{id}: this bundle has other source for the same version. The saved source stays in use. Saved {}, bundle {bundled}",
                    version.hash
                ));
            } else if self.catalog.stores[name] == Store::Bundle
                && version.store != Some(Store::Bundle)
            {
                strangers.push(id.as_str());
            }
        }
        if !strangers.is_empty() {
            lines.push(format!(
                "Versions of bundled packages from elsewhere, or saved before AOS recorded where they came from: {}",
                strangers.join(", ")
            ));
        }
        lines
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
        let graph = self.catalog.selection(package)?;
        self.catalog
            .saved(&graph, &entry, "browser")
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
    /// The newest versions that a package and its dependencies accept.
    fn resolve(catalog: &Catalog, package: &Package) -> Result<Graph> {
        let mut graph = Graph::new();
        Self::graph(catalog, package, &mut graph, &mut Vec::new())?;
        Ok(graph)
    }
    fn graph(
        catalog: &Catalog,
        package: &Package,
        graph: &mut Graph,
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
    fn compiler(&self) -> Result<Compiler<'_>> {
        // A registry and its concurrent draft checks use the same immutable
        // toolchain. Do not initialize it for list, inspection or pinned starts.
        let toolchain = match self.toolchain.get() {
            Some(t) => t,
            None => {
                let loaded = Toolchain::load(&self.repository)?;
                self.toolchain.get_or_init(|| loaded)
            }
        };
        Ok(Compiler::new(toolchain, self.offline_build))
    }

    /// The version, entry module and graph that a request selects.
    fn request(
        &self,
        name: &str,
        requirement: &str,
        export: &str,
        platform: &str,
    ) -> Result<(String, String, Graph)> {
        let package = Self::select(&self.catalog, name, requirement)?;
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
        Ok((root, entry, self.catalog.selection(package)?))
    }
    /// The build that a request selects, if it needs no compiler run. A version
    /// that is held gets the build it had before, even with a newer compiler or
    /// without its source.
    fn ready(
        &self,
        name: &str,
        requirement: &str,
        export: &str,
        platform: &str,
    ) -> Result<Option<Build>> {
        let (root, entry, graph) = self.request(name, requirement, export, platform)?;
        if self.catalog.held.contains_key(&root)
            && let Some(build) = self.catalog.saved(&graph, &entry, platform)
        {
            return Ok(Some(build.clone()));
        }
        let inputs = self.compiler()?.inputs(&self.catalog, &graph)?;
        let key = inputs.key(&entry, platform);
        let build = self.catalog.cached(&key, &graph, &entry, platform);
        Ok(build.cloned())
    }

    pub fn build(
        &mut self,
        name: &str,
        requirement: &str,
        export: &str,
        platform: &str,
    ) -> Result<Build> {
        if let Some(build) = self.ready(name, requirement, export, platform)? {
            return Ok(build);
        }
        let (root, entry, graph) = self.request(name, requirement, export, platform)?;
        let mut compiler = self.compiler()?;
        let inputs = compiler.inputs(&self.catalog, &graph)?;
        let key = inputs.key(&entry, platform);
        // An older catalog or a changed toolchain needs a fresh check. Index
        // every export emitted by that program, just as on publication.
        let checked = compiler.check(&self.catalog, &root, &graph, &inputs, Some(platform))?;
        let mut candidate = Catalog::clone(&self.catalog);
        for build in checked {
            candidate.record(build);
        }
        let build = candidate
            .cached(&key, &graph, &entry, platform)
            .ok_or("compiler did not produce the requested build")?
            .clone();
        self.save(&candidate)?;
        self.catalog = Arc::new(candidate);
        Ok(build)
    }
    #[cfg(test)]
    pub fn publish(&mut self, package: Package) -> Result<Value> {
        self.publish_together(vec![package], None)
    }
    /// Publish several packages that need each other. They are checked as one
    /// set, and either all of the versions exist afterwards or none do. The
    /// note becomes part of the commit for packages that are kept in git.
    pub fn publish_together(
        &mut self,
        packages: Vec<Package>,
        note: Option<&str>,
    ) -> Result<Value> {
        self.add(packages, false, note)
    }
    /// Check the final set of bundled packages together, so no intermediate
    /// graphs are compiled or written while installing a distribution.
    pub fn publish_bundled(&mut self, packages: Vec<Package>) -> Result<()> {
        self.add(packages, true, None).map(drop)
    }
    /// The store for a new version that is published on this host.
    fn store(&self, name: &str) -> Store {
        self.catalog
            .stores
            .get(name)
            .cloned()
            .unwrap_or(Store::Internal)
    }
    /// A bundled package changes only in the repository that owns it. A later
    /// bundle could otherwise use the same version for other source.
    pub fn writable(&self, name: &str) -> Result<()> {
        if name == "@aos" || self.catalog.stores.get(name) == Some(&Store::Bundle) {
            return Err(format!(
                "{name} comes with AOS, so only a newer AOS brings a new version. To change it, publish a copy under a name of your own"
            ));
        }
        Ok(())
    }
    fn validate(package: &Package) -> Result<()> {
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
        Ok(())
    }
    fn add(&mut self, packages: Vec<Package>, bundled: bool, note: Option<&str>) -> Result<Value> {
        let mut candidate = Catalog::clone(&self.catalog);
        let mut bundle = Catalog::default();
        let mut added = Vec::new();
        let mut ids = Vec::new();
        for package in packages {
            Self::validate(&package)?;
            let name = &package.manifest.name;
            let id = key(name, &package.manifest.version);
            if ids.contains(&id) {
                return Err(format!("{id} is there twice"));
            }
            ids.push(id.clone());
            let store = if bundled {
                Store::Bundle
            } else {
                self.store(name)
            };
            let version = Version::new(&package, store.clone());
            if bundled {
                bundle.add(package.clone(), version.clone());
            }
            if let Some(existing) = candidate.versions.get_mut(&id) {
                if existing.hash != version.hash {
                    return Err(format!("{id}: published source versions are immutable"));
                }
                if bundled {
                    existing.confirm(version);
                    candidate.stores.insert(name.clone(), store);
                }
                continue;
            }
            if !bundled {
                self.writable(name)?;
            }
            added.push(candidate.add(package, version));
        }
        let package = match ids.as_slice() {
            [] => return Err("Expected a package".into()),
            [id] => json!({ "package": id }),
            _ => json!({ "packages": ids }),
        };
        let mut result = package;
        if added.is_empty() {
            self.update(candidate)?;
            result["unchanged"] = json!(true);
        } else {
            let checked = if bundled {
                self.check_bundle(bundle, &mut candidate, &added)?
            } else {
                self.check(&candidate, &added)?
            };
            result["builds"] = json!(self.install(candidate, checked, &added, "Publish", note)?);
        }
        Ok(result)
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
        let id = key(name, base);
        let package = self.catalog.packages.get(&id);
        let mut draft = package.ok_or("Unknown base version")?.clone();
        self.catalog.available(&id)?;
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
        self.writable(&source.manifest.name)?;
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
        let registry = self.clone();
        let mut candidate = self.catalog.sources();
        let sources = candidate.packages.len();
        let version = Version::new(&source, self.store(&source.manifest.name));
        candidate.add(source, version);
        Ok(move || {
            let checked = registry.check(&candidate, std::slice::from_ref(&id))?;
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
                let emitted = |b: &CheckedBuild| b.build.files.contains_key(&output);
                if !checked.builds.iter().any(emitted) {
                    return Err(format!("{member} is not emitted by any export"));
                }
            }
            Ok(CheckedRevision {
                source: candidate.packages.remove(&id).unwrap(),
                checked,
                sources,
            })
        })
    }

    pub(crate) fn publish_revision(
        &mut self,
        revision: CheckedRevision,
        note: Option<&str>,
    ) -> Result<Value> {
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
        let mut candidate = Catalog::clone(&self.catalog);
        let store = self.store(&revision.source.manifest.name);
        let version = Version::new(&revision.source, store);
        candidate.add(revision.source, version);
        let added = std::slice::from_ref(&id);
        let builds = self.install(candidate, revision.checked, added, "Publish", note)?;
        Ok(json!({"package":id,"builds":builds}))
    }

    /// Check a publication on this host. It must not break any version that
    /// checks today. One that is held is broken already, and refuses nothing.
    fn check(&self, candidate: &Catalog, added: &[String]) -> Result<Checked> {
        let held = |id: &str| Some(candidate.held.get(id)?.graph.clone());
        Self::check_affected(&mut self.compiler()?, candidate, added, held)
    }
    /// Check a distribution. Its packages must pass on their own, so that what
    /// else is in this registry cannot refuse them. A version that does not
    /// pass together with them keeps the graph it has.
    fn check_bundle(
        &self,
        mut bundle: Catalog,
        candidate: &mut Catalog,
        added: &[String],
    ) -> Result<Checked> {
        let mut compiler = self.compiler()?;
        compiler.unattended = true;
        let own = Self::check_affected(&mut compiler, &bundle, added, |_| None)?;
        for build in own.builds {
            bundle.record(build);
        }
        // These builds count here only if all their sources are the ones this
        // registry has.
        let same = |id: &String| {
            let hash = |catalog: &Catalog| Some(catalog.versions.get(id)?.hash.clone());
            hash(candidate).is_some_and(|saved| hash(&bundle) == Some(saved))
        };
        let builds: Vec<_> = bundle
            .builds
            .values()
            .filter(|build| build.graph.keys().all(same))
            .cloned()
            .collect();
        for build in builds {
            candidate.builds.entry(build.id.clone()).or_insert(build);
        }
        for (inputs, id) in &bundle.inputs {
            if candidate.builds.contains_key(id) {
                candidate.inputs.entry(inputs.clone()).or_insert(id.clone());
            }
        }
        let checked = Self::check_affected(&mut compiler, candidate, added, |id| {
            let graph = |catalog: &Catalog| catalog.selection(catalog.packages.get(id)?).ok();
            // Without either, no request for it worked before.
            Some(
                graph(&self.catalog)
                    .or_else(|| graph(&bundle))
                    .unwrap_or_default(),
            )
        })?;
        // A new version can be held as well, if this registry has other source
        // for something it needs. Then the bundle has the only build of it.
        for (id, held) in &checked.held {
            if !self.catalog.packages.contains_key(id) {
                for build in bundle.builds.values().filter(|build| {
                    key(&build.package, &build.version) == *id && build.graph == held.graph
                }) {
                    candidate.builds.insert(build.id.clone(), build.clone());
                }
            }
        }
        Ok(checked)
    }
    /// Check every version whose newest graph contains an added source, on all
    /// its platforms. One that fails goes back to the graph from `fallback`.
    /// Without such a graph, the failure is an error.
    fn check_affected(
        compiler: &mut Compiler,
        candidate: &Catalog,
        added: &[String],
        fallback: impl Fn(&str) -> Option<Graph>,
    ) -> Result<Checked> {
        let mut builds = Vec::new();
        let mut held = candidate.held.clone();
        let mut check = |root: &str, package| {
            let graph = Self::resolve(candidate, package)?;
            if !added.iter().any(|id| graph.contains_key(id)) {
                return Ok(None);
            }
            let inputs = compiler.inputs(candidate, &graph)?;
            let builds = compiler.check(candidate, root, &graph, &inputs, None)?;
            Ok::<_, Failure>(Some(builds))
        };
        for (root, package) in &candidate.packages {
            match check(root, package) {
                Ok(None) => {}
                Ok(Some(checked)) => {
                    builds.extend(checked);
                    held.remove(root);
                }
                Err(failure) => {
                    let graph = fallback(root).ok_or_else(|| String::from(&failure))?;
                    let reason = failure.brief();
                    held.insert(root.clone(), Held { graph, reason });
                }
            }
        }
        Ok(Checked { builds, held })
    }

    /// Make the added versions exist. The source of a linked package goes into
    /// a commit first, then the catalog is saved, then the branch and tags move.
    fn install(
        &mut self,
        mut candidate: Catalog,
        checked: Checked,
        added: &[String],
        verb: &str,
        note: Option<&str>,
    ) -> Result<Vec<String>> {
        let ids = checked.builds.iter().map(|b| b.build.id.clone()).collect();
        for build in checked.builds {
            candidate.record(build);
        }
        candidate.held = checked.held;
        let repositories = self.commit(&mut candidate, added, verb, note)?;
        // If this fails, the commit stays pending until the next publication
        // or start, which asks the catalog again.
        self.save(&candidate)?;
        self.catalog = Arc::new(candidate);
        for name in repositories {
            // The versions exist. Only their branch and tags are not in place.
            if let Err(error) = self.repository(&name).finish() {
                let notice = format!("Repository {name}: {error}");
                eprintln!("Package registry: {notice}");
                self.notices.push(notice);
            }
        }
        Ok(ids)
    }
    /// Commit the added versions of linked packages, one commit per repository.
    fn commit(
        &self,
        candidate: &mut Catalog,
        added: &[String],
        verb: &str,
        note: Option<&str>,
    ) -> Result<BTreeSet<String>> {
        let mut linked = BTreeMap::<String, Vec<(&String, String)>>::new();
        for id in added {
            if let Some(Store::Git {
                repository,
                directory,
            }) = &candidate.versions[id].store
            {
                linked
                    .entry(repository.clone())
                    .or_default()
                    .push((id, directory.clone()));
            }
        }
        let mut done = BTreeSet::new();
        for (name, members) in linked {
            let author = candidate
                .repositories
                .get(&name)
                .ok_or_else(|| format!("Unknown repository {name}"))?;
            let releases: Vec<_> = members
                .iter()
                .map(|(id, directory)| {
                    Ok(git::Release {
                        package: &candidate.packages[*id],
                        directory,
                        checked: Self::checked_with(candidate, id)?,
                    })
                })
                .collect::<Result<_>>()?;
            let versions: Vec<_> = releases
                .iter()
                .map(|r| format!("{} {}", r.package.manifest.name, r.package.manifest.version))
                .collect();
            let mut message = format!("{verb} {}\n", versions.join(" and "));
            let note = note.unwrap_or_default().replace('\0', "");
            if !note.trim().is_empty() {
                message += &format!("\n{}\n", note.trim());
            }
            let known = |package: &Package| {
                let id = key(&package.manifest.name, &package.manifest.version);
                let version = self.catalog.versions.get(&id);
                version.is_some_and(|version| version.hash == source_hash(package))
            };
            let repository = self.repository(&name);
            self.recover(&name)?;
            let commit = match repository.prepare(author, &message, &releases, &known) {
                Ok(commit) => commit,
                Err(error) => {
                    for name in done.iter().chain([&name]) {
                        let _ = self.repository(name).discard();
                    }
                    return Err(error);
                }
            };
            for (id, _) in members {
                candidate.versions.get_mut(id).unwrap().commit = Some(commit.clone());
            }
            done.insert(name);
        }
        Ok(done)
    }
    /// The compiler and the exact dependencies of a version, for its tag.
    fn checked_with(catalog: &Catalog, id: &str) -> Result<String> {
        let package = &catalog.packages[id];
        let graph = catalog.selection(package)?;
        let mut text = format!(
            "{} {}\n\nSource: {}\nCompiler: {COMPILER}",
            package.manifest.name, package.manifest.version, catalog.versions[id].hash
        );
        for dependency in graph.keys().filter(|dependency| *dependency != id) {
            text += &format!(
                "\nDependency: {dependency} {}",
                catalog.versions[dependency].hash
            );
        }
        Ok(text)
    }
    /// Keep new versions of these packages in a local git repository. Each gets
    /// a directory there. The newest version is the first one in git, and older
    /// ones stay in the catalog.
    pub fn link(
        &mut self,
        repository: &str,
        author: Option<Author>,
        packages: &BTreeMap<String, String>,
    ) -> Result<Value> {
        if !regex::Regex::new(r"^[a-z0-9][a-z0-9_-]*$")
            .unwrap()
            .is_match(repository)
        {
            return Err("Name the repository with a-z, 0-9, - and _".into());
        }
        if packages.is_empty() {
            return Err("Choose at least one package".into());
        }
        if self.unrecorded {
            return Err("Start the server with this version of AOS once first, so that the registry knows which packages come with it".into());
        }
        let mut candidate = Catalog::clone(&self.catalog);
        if let Some(author) = author {
            author.check()?;
            candidate.repositories.insert(repository.into(), author);
        }
        if !candidate.repositories.contains_key(repository) {
            return Err("A new repository needs the author name and email for its commits".into());
        }
        let mut added = Vec::new();
        for (name, directory) in packages {
            self.writable(name)?;
            git::check_directory(directory)?;
            if let Some(Store::Git { repository, .. }) = self.catalog.stores.get(name) {
                return Err(format!("{name} is already in repository {repository}"));
            }
            for (other, store) in &candidate.stores {
                if let Store::Git {
                    repository: used,
                    directory: taken,
                } = store
                    && used == repository
                    && git::overlap(directory, taken)
                {
                    return Err(format!("{directory} overlaps {taken}, which has {other}"));
                }
            }
            let id = self
                .catalog
                .packages
                .iter()
                .filter(|(_, package)| package.manifest.name == *name)
                .filter_map(|(id, package)| {
                    let version = semver::Version::parse(&package.manifest.version).ok()?;
                    Some((version, id))
                })
                .max()
                .map(|(_, id)| id.clone())
                .ok_or_else(|| format!("No published version of {name}"))?;
            self.catalog.available(&id)?;
            let store = Store::Git {
                repository: repository.into(),
                directory: directory.clone(),
            };
            candidate.stores.insert(name.clone(), store.clone());
            candidate.versions.get_mut(&id).unwrap().store = Some(store);
            added.push(id);
        }
        std::fs::create_dir_all(self.root.join("repositories")).map_err(|e| e.to_string())?;
        let target = self.repository(repository);
        target.create()?;
        let unchecked = Checked {
            builds: Vec::new(),
            held: candidate.held.clone(),
        };
        self.install(candidate, unchecked, &added, "Add", None)?;
        let commit = &self.catalog.versions[&added[0]].commit;
        Ok(json!({"repository":target.path(),"commit":commit,"packages":added}))
    }
    /// Save changes that need no check, if there are any.
    fn update(&mut self, candidate: Catalog) -> Result<()> {
        let current = &self.catalog;
        if candidate.versions != current.versions || candidate.stores != current.stores {
            self.save(&candidate)?;
            self.catalog = Arc::new(candidate);
        }
        Ok(())
    }
    /// Offer the versions that a newer bundle brings. A saved version never
    /// changes, so applications keep building against the ones they name. If the
    /// bundle has other source for one of them, remember that for the report.
    /// The one exception is the renderer's SDK, which the bundle replaces.
    /// Only a bundle that does not check on its own is refused.
    pub fn add_bundled(&mut self, path: &Path) -> Result<Vec<String>> {
        let bundled: Bundle =
            serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
                .map_err(|e| format!("invalid bundled catalog: {e}"))?;
        let mut bundle = Catalog {
            builds: bundled.builds,
            inputs: bundled.inputs,
            ..Catalog::default()
        };
        bundle.builds.retain(|id, build| build.id == *id);
        let mut origins = bundled.origins;
        for (id, package) in bundled.packages {
            let mut version = Version::new(&package, Store::Bundle);
            version.origin = origins.remove(&id);
            bundle.add(package, version);
        }
        let mut candidate = Catalog::clone(&self.catalog);
        for version in candidate.versions.values_mut() {
            version.bundled = None;
        }
        candidate.stores.extend(bundle.stores.clone());
        let mut new = Vec::new();
        for (id, version) in &bundle.versions {
            match candidate.versions.get_mut(id) {
                Some(saved) if saved.hash != version.hash => {
                    saved.bundled = Some(version.hash.clone());
                    if bundle.packages[id].manifest.name == RENDERER_SDK {
                        new.push(id.clone());
                    }
                }
                Some(saved) => saved.confirm(version.clone()),
                None => new.push(id.clone()),
            }
        }
        // Keep this even if the new versions cannot be added.
        self.update(candidate)?;
        if new.is_empty() {
            return Ok(new);
        }
        let mut candidate = Catalog::clone(&self.catalog);
        for id in &new {
            candidate.add(bundle.packages[id].clone(), bundle.versions[id].clone());
        }
        let checked = self.check_bundle(bundle, &mut candidate, &new)?;
        self.install(candidate, checked, &new, "Add", None)?;
        Ok(new)
    }
    fn save(&self, catalog: &Catalog) -> Result<()> {
        let (linked, packages): (Vec<_>, Vec<_>) = catalog
            .packages
            .iter()
            .partition(|(id, _)| catalog.versions[*id].commit.is_some());
        let saved = Saved {
            packages: packages.into_iter().collect(),
            manifests: linked
                .into_iter()
                .map(|(id, package)| (id, &package.manifest))
                .collect(),
            builds: &catalog.builds,
            inputs: &catalog.inputs,
            versions: &catalog.versions,
            stores: &catalog.stores,
            repositories: &catalog.repositories,
            held: &catalog.held,
        };
        crate::persistent_files::atomic_write(
            &self.root.join("catalog.json"),
            &serde_json::to_vec(&saved).map_err(|e| e.to_string())?,
        )
    }
    /// Publish the stock packages. Each root holds package directories, and the
    /// roots can belong to different repositories.
    pub fn bootstrap(&mut self, roots: &[PathBuf], excluded: &[String]) -> Result<()> {
        let order = [
            "@aos",
            "@aos/process",
            "@aos/filesystem",
            "@aos/agent-tools",
            "@aos/agent-runtime",
            "@aos/codex",
            "@aos/claude",
            "@aos/agy",
            "@aos/muse",
            "@aos/voice",
            "@ipp",
            "@rust",
            "@python",
            "@typescript",
            "@aos/code-editor",
            "@aos/counter",
        ];
        // Exclusion selects a fresh host's installed packages, not an authorization policy.
        for package in self.catalog.packages.values() {
            if excluded.contains(&package.manifest.name) {
                return Err(
                    "excluded package exists in saved catalog; use a fresh state directory".into(),
                );
            }
        }
        let found = find(roots)?;
        let mut bundled = Vec::new();
        for name in order {
            let Some(path) = found.get(name) else {
                continue;
            };
            if excluded.iter().any(|excluded| excluded == name) {
                continue;
            }
            let manifest: Manifest = serde_json::from_slice(
                &std::fs::read(path.join("package.json")).map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let mut modules = BTreeMap::new();
            for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let name = entry.file_name().to_string_lossy().to_string();
                if name.ends_with(".ts") {
                    modules.insert(
                        format!("./{name}"),
                        std::fs::read_to_string(entry.path()).map_err(|e| e.to_string())?,
                    );
                }
            }
            bundled.push(Package { manifest, modules });
        }
        if !bundled.is_empty() {
            self.publish_bundled(bundled)?;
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
    fn programs(registry: &Packages) -> usize {
        registry.toolchain.get().map_or(0, |toolchain| {
            toolchain
                .programs
                .load(std::sync::atomic::Ordering::Relaxed)
        })
    }

    #[test]
    fn checks_each_distinct_program_once_and_reuses_all_its_exports() {
        let root = tempfile::tempdir().unwrap();
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let mut shared = package("@test/shared", "1.0.0", "export const x = 1;", json!({}));
        shared
            .manifest
            .exports
            .insert("./alias".into(), json!("./index.ts"));
        shared
            .manifest
            .exports
            .insert("./other".into(), json!("./other.ts"));
        shared
            .modules
            .insert("./other.ts".into(), "export const y = 2;".into());
        let mut split = package(
            "@test/split",
            "1.0.0",
            "export const x = 3;",
            json!({"@test/shared":"^1.0.0"}),
        );
        split.manifest.exports.insert(
            ".".into(),
            json!({"native":"./index.ts","browser":"./web.ts"}),
        );
        split
            .modules
            .insert("./web.ts".into(), "export const x = 4;".into());
        registry
            .publish_bundled(vec![shared.clone(), split.clone()])
            .unwrap();
        assert_eq!(programs(&registry), 3);
        assert_eq!(registry.catalog.builds.len(), 6);
        let pins = registry.catalog.builds.clone();
        let check = |registry: &mut Packages| {
            for source in [&shared, &split] {
                for export in source.manifest.exports.keys() {
                    for platform in ["native", "browser"] {
                        let b = registry
                            .build(&source.manifest.name, "^1.0.0", export, platform)
                            .unwrap();
                        let selected =
                            selected_export(&source.manifest.exports[export], platform).unwrap();
                        assert!(b.entry.ends_with(&selected[1..]));
                        assert_eq!(b.platform, platform);
                        assert_eq!(b.files, pins[&b.id].files);
                    }
                }
            }
        };
        check(&mut registry);
        assert_eq!(programs(&registry), 3);
        let mut restored = Packages::new(root.path(), &repository).unwrap();
        check(&mut restored);
        assert_eq!(programs(&restored), 0);
        let other = tempfile::tempdir().unwrap();
        let mut seeded = Packages::new(other.path(), &repository).unwrap();
        seeded
            .add_bundled(&root.path().join("catalog.json"))
            .unwrap();
        check(&mut seeded);
        assert_eq!(programs(&seeded), 0);

        // A later distribution cannot rewrite an existing local pin.
        registry
            .publish_bundled(vec![package("@test/new", "1.0.0", "export {};", json!({}))])
            .unwrap();
        let id = pins.keys().next().unwrap();
        let catalog = Arc::make_mut(&mut registry.catalog);
        catalog.builds.get_mut(id).unwrap().files.clear();
        registry.save(&registry.catalog).unwrap();
        seeded
            .add_bundled(&root.path().join("catalog.json"))
            .unwrap();
        assert_eq!(seeded.artifact(id).unwrap().files, pins[id].files);
        assert_eq!(programs(&seeded), 0);

        // A catalog predating the index still has valid pins. The first
        // named request for each program populates its entire set of exports.
        Arc::make_mut(&mut restored.catalog).inputs.clear();
        check(&mut restored);
        check(&mut restored);
        assert_eq!(programs(&restored), 3);
        assert_eq!(restored.catalog.builds.len(), pins.len());
    }

    #[test]
    fn changed_toolchain_rechecks_the_program_without_losing_pins() {
        let root = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let dir = "node_modules/typescript/lib";
        let lib = repo.path().join(dir);
        std::fs::create_dir_all(&lib).unwrap();
        for entry in std::fs::read_dir(source.join(dir)).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().into_string().unwrap();
            if name == "typescript.js" || name.starts_with("lib.") && name.ends_with(".d.ts") {
                std::fs::copy(entry.path(), lib.join(name)).unwrap();
            }
        }
        let bridge = repo.path().join("runtime/js/compiler.js");
        std::fs::create_dir_all(bridge.parent().unwrap()).unwrap();
        std::fs::copy(source.join("runtime/js/compiler.js"), &bridge).unwrap();
        let open = || Packages::new(root.path(), repo.path()).unwrap();
        let build = |r: &mut Packages| r.build("@test/a", "1.0.0", ".", "native");
        let mut first = open();
        first
            .publish(package(
                "@test/a",
                "1.0.0",
                "export const x = 1;",
                json!({}),
            ))
            .unwrap();
        let pin = build(&mut first).unwrap();
        assert_eq!(programs(&first), 1);
        for path in [
            lib.join("typescript.js"),
            bridge.clone(),
            lib.join("lib.es2022.d.ts"),
        ] {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
            writeln!(file, "\n// Changed toolchain input").unwrap();
            let mut registry = open();
            let checked = build(&mut registry).unwrap();
            assert_eq!(build(&mut registry).unwrap().id, checked.id);
            assert_eq!(programs(&registry), 1);
            let mut restart = open();
            assert_eq!(build(&mut restart).unwrap().id, checked.id);
            assert_eq!(programs(&restart), 0);
            assert_eq!(restart.artifact(&pin.id).unwrap().files, pin.files);
        }
        let path = root.path().join("catalog.json");
        let before = std::fs::read(&path).unwrap();
        std::fs::write(&bridge, "throw Error('broken compiler')").unwrap();
        let mut broken = open();
        assert!(build(&mut broken).unwrap_err().contains("broken compiler"));
        assert_eq!(broken.artifact(&pin.id).unwrap().files, pin.files);
        assert_eq!(std::fs::read(path).unwrap(), before);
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
                .publish_revision(stale, None)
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
        registry.publish_revision(checked, None).unwrap();
        assert!(registry.publish_revision(concurrent, None).is_err());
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
    fn finds_packages_by_name_in_several_repositories() {
        let (one, two) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let write = |root: &Path, directory: &str, manifest: Value| {
            let path = root.join(directory);
            std::fs::create_dir(&path).unwrap();
            std::fs::write(path.join("package.json"), manifest.to_string()).unwrap();
            path
        };
        let aos = write(
            one.path(),
            "aos",
            json!({"manifestVersion":1,"name":"@aos"}),
        );
        let graph = write(
            two.path(),
            "any-directory",
            json!({"manifestVersion":1,"name":"@ipp/graph"}),
        );
        write(two.path(), "client", json!({"name":"@ipp/client"}));
        std::fs::create_dir(two.path().join("empty")).unwrap();
        let roots = [one.path().to_owned(), two.path().to_owned()];
        assert_eq!(
            find(&roots).unwrap(),
            BTreeMap::from([("@aos".into(), aos), ("@ipp/graph".into(), graph)])
        );
        write(
            one.path(),
            "copy",
            json!({"manifestVersion":1,"name":"@ipp/graph"}),
        );
        assert!(find(&roots).unwrap_err().contains("@ipp/graph is in both"));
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

        // It breaks an application that accepts it. That one keeps its build.
        let ranged = server.published_browser("@test/ranged", "1.0.0").unwrap();
        let (next, _) = registry(&[base("1.1.0", "export const other: number = 1;")]);
        let next = next.path().join("catalog.json");
        assert_eq!(server.add_bundled(&next).unwrap(), ["@test/base@1.1.0"]);
        drop(server);
        let mut restored = Packages::new(saved.path(), &repository).unwrap();
        assert_eq!(restored.list().as_array().unwrap().len(), 5);
        restored.artifact(&app.id).unwrap();
        let kept = restored.published_browser("@test/ranged", "1.0.0").unwrap();
        assert_eq!(kept.id, ranged.id);
        let native = restored
            .build("@test/ranged", "^1.0.0", ".", "native")
            .unwrap();
        assert_eq!(native.graph, ranged.graph);
        assert_eq!(programs(&restored), 0);
    }

    #[test]
    fn a_bundle_replaces_the_sdk_of_the_renderer_it_brings() {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let bundle = |sdk: &str| {
            let root = tempfile::tempdir().unwrap();
            let mut registry = Packages::new(root.path(), &repository).unwrap();
            let sdk = package(RENDERER_SDK, "1.1.0", sdk, json!({}));
            registry.publish_bundled(vec![sdk]).unwrap();
            root
        };
        let old = bundle("export const contract: number = 1; export const gone = 1;");
        let next = bundle("export const contract: number = 2;");
        let root = tempfile::tempdir().unwrap();
        let mut server = Packages::new(root.path(), &repository).unwrap();
        let add = |server: &mut Packages, bundle: &tempfile::TempDir| {
            server.add_bundled(&bundle.path().join("catalog.json"))
        };
        add(&mut server, &old).unwrap();
        let app = |name, member: &str| {
            let source = format!("export {{{member}}} from '@ipp/sdk';");
            package(name, "1.0.0", &source, json!({RENDERER_SDK: "1.1.0"}))
        };
        server.publish(app("@test/works", "contract")).unwrap();
        server.publish(app("@test/breaks", "gone")).unwrap();
        let broken = server.published_browser("@test/breaks", "1.0.0").unwrap();

        assert_eq!(add(&mut server, &next).unwrap(), ["@ipp/sdk@1.1.0"]);
        assert!(add(&mut server, &next).unwrap().is_empty());
        let mut server = Packages::new(root.path(), &repository).unwrap();
        let sdk = |build: &Build| build.files["/@ipp/sdk@1.1.0/index.js"].clone();
        let build = server
            .build("@test/works", "1.0.0", ".", "browser")
            .unwrap();
        assert!(sdk(&build).contains("contract = 2"));
        let error = server.publish(app("@test/late", "gone")).unwrap_err();
        assert!(error.contains("gone"), "{error}");
        // What no longer checks keeps its build, and the operator is told.
        let kept = server.published_browser("@test/breaks", "1.0.0").unwrap();
        assert_eq!(kept.id, broken.id);
        let report = server.report();
        assert_eq!(report.len(), 1, "{report:?}");
        assert!(report[0].starts_with("@test/breaks@1.0.0 does not build"));
    }

    #[test]
    fn a_bundle_is_refused_only_for_its_own_mistakes() {
        let root = tempfile::tempdir().unwrap();
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let base = |version, source| package("@test/base", version, source, json!({}));
        let uses = |name, version, dependency: &str, source: &str| {
            let source = format!("import {{x}} from '{dependency}'; {source}");
            package(name, version, &source, json!({ dependency: "^1.0.0" }))
        };
        let number = "const y: number = x; export {y as x};";
        let text = "const y: string = x; export {y as x};";
        registry
            .publish_bundled(vec![base("1.0.0", "export const x: number = 1;")])
            .unwrap();
        let own = [
            uses("@demo/lib", "1.0.0", "@test/base", number),
            uses("@demo/app", "1.0.0", "@demo/lib", number),
            package("@demo/text", "1.0.0", "export const x = 'x';", json!({})),
            uses("@demo/user", "1.0.0", "@demo/text", text),
        ];
        for package in own {
            registry.publish(package).unwrap();
        }
        let app = |registry: &mut Packages| {
            registry
                .build("@demo/app", "^1.0.0", ".", "native")
                .unwrap()
        };
        let before = app(&mut registry);

        // A bundle that does not check on its own is a broken release.
        let ui = |source| uses("@test/ui", "1.0.0", "@test/base", source);
        let changed = base("1.1.0", "export const x: string = 'x';");
        let error = registry
            .publish_bundled(vec![changed.clone(), ui(number)])
            .unwrap_err();
        assert!(error.contains("@test/ui@1.0.0"), "{error}");
        assert_eq!(registry.list().as_array().unwrap().len(), 5);

        // Two versions do not check with this one. They stay as they are.
        registry.publish_bundled(vec![changed, ui(text)]).unwrap();
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let report = registry.report();
        assert_eq!(report.len(), 2, "{report:?}");
        for (line, id) in report.iter().zip(["@demo/app@1.0.0", "@demo/lib@1.0.0"]) {
            assert!(line.starts_with(&format!("{id} does not build")), "{line}");
            assert!(line.contains("'string' is not assignable"), "{line}");
        }
        assert_eq!(app(&mut registry).id, before.id);

        // A publication on this host must still not break a working version.
        let error = registry
            .publish(package(
                "@demo/text",
                "1.1.0",
                "export const x = 1;",
                json!({}),
            ))
            .unwrap_err();
        assert!(error.contains("@demo/user@1.0.0"), "{error}");
        // The two refuse nothing. A fix of one lets the other pass as well.
        let fixed = "const y: number = x.length; export {y as x};";
        registry
            .publish(uses("@demo/lib", "1.0.1", "@test/base", fixed))
            .unwrap();
        assert_eq!(registry.report(), Vec::<String>::new());
        let held: Vec<_> = registry.catalog.held.keys().collect();
        assert_eq!(held, ["@demo/lib@1.0.0"]);
        let graph = app(&mut registry).graph;
        assert!(graph.contains_key("@demo/lib@1.0.1") && graph.contains_key("@test/base@1.1.0"));
    }

    #[test]
    fn other_source_under_a_bundled_version_does_not_refuse_the_bundle() {
        let root = tempfile::tempdir().unwrap();
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let base = |source| package("@test/base", "1.0.0", source, json!({}));
        registry.publish(base("export const mine = 1;")).unwrap();
        let ui = package(
            "@test/ui",
            "1.0.0",
            "export { theirs } from '@test/base';",
            json!({"@test/base":"^1.0.0"}),
        );
        let bundle = root.path().join("bundle.json");
        let packages =
            json!({"@test/base@1.0.0":base("export const theirs = 2;"),"@test/ui@1.0.0":ui});
        std::fs::write(
            &bundle,
            json!({"packages":packages,"builds":{}}).to_string(),
        )
        .unwrap();
        assert_eq!(registry.add_bundled(&bundle).unwrap(), ["@test/ui@1.0.0"]);
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let report = registry.report();
        assert_eq!(report.len(), 2, "{report:?}");
        assert!(report[0].starts_with("@test/ui@1.0.0 does not build"));
        assert!(report[1].starts_with("@test/base@1.0.0: this bundle has other source"));
        // It runs with what it was released with, and nothing else does.
        let output = |build: Build| build.files["/@test/base@1.0.0/index.js"].clone();
        let ui = registry.published_browser("@test/ui", "1.0.0").unwrap();
        assert!(output(ui).contains("theirs = 2"));
        let base = registry.build("@test/base", "1.0.0", ".", "browser");
        assert!(output(base.unwrap()).contains("mine = 1"));
    }

    #[test]
    fn a_source_hash_ignores_formatting_and_stays_the_same_across_hosts() {
        let hash = |text: &str| source_hash(&serde_json::from_str(text).unwrap());
        // A new optional field in the manifest must not change this value.
        let expected = "sha256:f0a779be7c6ff147e835927eec000a5c4f9ae3fb4e4a7383d084675919af828c";
        assert_eq!(
            hash(
                r#"{"manifest":{"manifestVersion":1,"name":"@test/a","version":"1.0.0","description":"é","exports":{".":{"native":"./n.ts","browser":"./b.ts"}}},"modules":{"./n.ts":"1","./b.ts":"2"}}"#
            ),
            expected
        );
        assert_eq!(
            hash(
                r#"{ "modules": {"./b.ts": "2", "./n.ts": "1"}, "manifest": {"dependencies": {}, "exports":
                {".": {"browser": "./b.ts", "native": "./n.ts"}}, "description": "\u00e9",
                "version": "1.0.0", "name": "@test/a", "manifestVersion": 1} }"#
            ),
            expected
        );
        assert_ne!(
            hash(
                r#"{"manifest":{"manifestVersion":1,"name":"@test/a","version":"1.0.0","description":"é","exports":{".":{"native":"./n.ts","browser":"./b.ts"}}},"modules":{"./n.ts":"1 ","./b.ts":"2"}}"#
            ),
            expected
        );
    }

    #[test]
    fn a_saved_catalog_gets_hashes_and_a_differing_bundle_is_reported() {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let base = |version, source| package("@test/base", version, source, json!({}));
        let app = package("@test/app", "1.0.0", "export const n = 1;", json!({}));
        let same = base("1.0.0", "export const x = 1;");
        let old = base("1.1.0", "export const x = 2;");
        let changed = base("1.1.0", "export const x = 3;");
        let new = base("1.2.0", "export const x = 4;");
        let id = |p: &Package| key(&p.manifest.name, &p.manifest.version);

        // A catalog as hosts wrote it before versions had hashes.
        let root = tempfile::tempdir().unwrap();
        let saved: BTreeMap<_, _> = [&same, &old, &app].map(|p| (id(p), p)).into();
        std::fs::write(
            root.path().join("catalog.json"),
            json!({"packages":saved,"builds":{}}).to_string(),
        )
        .unwrap();
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        assert!(registry.report().is_empty());
        // Nobody knows yet that @test/base comes with AOS.
        let members = BTreeMap::from([("@test/base".into(), "base".into())]);
        let error = registry
            .link("apps", Linked::author(), &members)
            .unwrap_err();
        assert!(error.contains("Start the server"), "{error}");
        let source = |registry: &Packages, id: &str| {
            let list = registry.list();
            let entry = list
                .as_array()
                .unwrap()
                .iter()
                .find(|p| key(p["name"].as_str().unwrap(), p["version"].as_str().unwrap()) == id)
                .unwrap()
                .clone();
            entry["source"].clone()
        };
        assert_eq!(
            source(&registry, "@test/base@1.1.0"),
            json!({"hash":source_hash(&old)})
        );

        let bundle = root.path().join("bundle.json");
        let bundled: BTreeMap<_, _> = [&same, &changed, &new].map(|p| (id(p), p)).into();
        std::fs::write(
            &bundle,
            json!({"packages":bundled,"builds":{},"origins":{
                "@test/base@1.0.0":{"repository":"aos","commit":"c1","modified":false},
                "@test/base@1.2.0":{"repository":"aos","commit":"c1","modified":true}
            }})
            .to_string(),
        )
        .unwrap();
        assert_eq!(registry.add_bundled(&bundle).unwrap(), ["@test/base@1.2.0"]);
        let check = |registry: &Packages| {
            let report = registry.report();
            assert_eq!(report.len(), 1, "{report:?}");
            assert!(report[0].starts_with("@test/base@1.1.0: "), "{report:?}");
            assert!(report[0].contains(&source_hash(&old)));
            assert!(report[0].contains(&source_hash(&changed)));
            assert_eq!(
                registry.catalog.packages["@test/base@1.1.0"].modules,
                old.modules
            );
            assert_eq!(
                source(registry, "@test/base@1.1.0"),
                json!({"hash":source_hash(&old),"bundled":source_hash(&changed)})
            );
            assert_eq!(
                source(registry, "@test/base@1.2.0"),
                json!({"hash":source_hash(&new),"store":{"kind":"bundle"},
                    "origin":{"repository":"aos","commit":"c1","modified":true}})
            );
            assert_eq!(
                registry.catalog.stores,
                BTreeMap::from([
                    ("@test/app".into(), Store::Internal),
                    ("@test/base".into(), Store::Bundle)
                ])
            );
        };
        check(&registry);
        // The operator still sees it after a restart, until a bundle agrees.
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let error = registry
            .link("apps", Linked::author(), &members)
            .unwrap_err();
        assert!(error.contains("@test/base comes with AOS"), "{error}");
        check(&registry);
        let agreed: BTreeMap<_, _> = [(id(&old), &old)].into();
        std::fs::write(&bundle, json!({"packages":agreed,"builds":{}}).to_string()).unwrap();
        assert!(registry.add_bundled(&bundle).unwrap().is_empty());
        assert!(
            Packages::new(root.path(), &repository)
                .unwrap()
                .report()
                .is_empty()
        );
    }

    #[test]
    fn bundled_packages_get_new_versions_only_from_a_bundle() {
        let root = tempfile::tempdir().unwrap();
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut registry = Packages::new(root.path(), &repository).unwrap();
        let base = |version| package("@test/base", version, "export const x = 1;", json!({}));
        // An agent published this version before the bundle had the package.
        registry.publish(base("1.1.0")).unwrap();
        let bundle = root.path().join("bundle.json");
        std::fs::write(
            &bundle,
            json!({"packages":{"@test/base@1.0.0":base("1.0.0")},"builds":{}}).to_string(),
        )
        .unwrap();
        registry.add_bundled(&bundle).unwrap();
        let before = std::fs::read(root.path().join("catalog.json")).unwrap();
        let refused = |result: Result<Value>| {
            let error = result.unwrap_err();
            assert!(error.contains("@test/base comes with AOS"), "{error}");
        };
        refused(registry.publish(base("1.2.0")));
        // Its source can still be read, for example to make a copy of it.
        let mut draft = registry.revision("@test/base", "1.0.0", "1.2.0").unwrap();
        draft
            .modules
            .insert("./index.ts".into(), "export const x = 2;".into());
        refused(
            registry
                .prepare_revision("1.0.0", draft.clone())
                .map(|_| json!({})),
        );
        // Sending the same source again was never a new version.
        registry.publish(base("1.0.0")).unwrap();
        assert_eq!(
            std::fs::read(root.path().join("catalog.json")).unwrap(),
            before
        );
        registry.published_browser("@test/base", "1.1.0").unwrap();
        let report = registry.report();
        assert_eq!(report.len(), 1, "{report:?}");
        assert!(report[0].ends_with(": @test/base@1.1.0"), "{report:?}");

        draft.manifest.name = "@demo/base".into();
        registry.publish(draft).unwrap();
        registry.publish_bundled(vec![base("1.2.0")]).unwrap();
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

    /// A registry with `@test/base`, `@test/app`, which uses it, and
    /// `@test/other`, and somebody's own checkout of its linked repository.
    struct Linked {
        root: tempfile::TempDir,
        registry: Packages,
    }
    impl Linked {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let mut registry = Self::open(root.path());
            registry.publish(Self::base("1.0.0", 1)).unwrap();
            registry.publish(Self::base("1.1.0", 2)).unwrap();
            registry.publish(Self::app("1.0.0", "^1.0.0")).unwrap();
            registry
                .publish(package("@test/other", "1.0.0", "export {};", json!({})))
                .unwrap();
            Self { root, registry }
        }
        fn open(root: &Path) -> Packages {
            let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
            Packages::new(root, &repository).unwrap()
        }
        fn base(version: &str, x: u32) -> Package {
            let source = format!("export const x: number = {x};");
            package("@test/base", version, &source, json!({}))
        }
        fn app(version: &str, base: &str) -> Package {
            let source = "import { x } from '@test/base'; export const y: number = x;";
            package("@test/app", version, source, json!({ "@test/base": base }))
        }
        fn author() -> Option<Author> {
            Some(Author {
                name: "Test".into(),
                email: "test@example.invalid".into(),
            })
        }
        fn link(&mut self, members: &[(&str, &str)]) -> Result<Value> {
            let members = members
                .iter()
                .map(|(name, directory)| ((*name).into(), (*directory).into()))
                .collect();
            self.registry.link("apps", Self::author(), &members)
        }
        fn both(&mut self) {
            self.link(&[("@test/base", "libraries/base"), ("@test/app", "app")])
                .unwrap();
        }
        fn restart(&mut self) {
            self.registry = Self::open(self.root.path());
        }
        fn repository(&self) -> PathBuf {
            self.root.path().join("repositories/apps.git")
        }
        /// The user's git, on the repository or on the user's checkout of it.
        fn git(&self, args: &[&str]) -> String {
            let output = std::process::Command::new("git")
                .args([
                    "-c",
                    "user.name=User",
                    "-c",
                    "user.email=user@example.invalid",
                ])
                .args(args)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .current_dir(self.repository())
                .output()
                .unwrap();
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(output.status.success(), "git {args:?}: {error}");
            String::from_utf8(output.stdout).unwrap().trim().to_owned()
        }
        fn edit(&self, path: &str, text: &str) {
            let work = self.root.path().join("checkout");
            let checkout = work.to_str().unwrap().to_owned();
            if work.exists() {
                std::fs::remove_dir_all(&work).unwrap();
            }
            self.git(&["clone", "-q", ".", &checkout]);
            std::fs::create_dir_all(work.join(path).parent().unwrap()).unwrap();
            std::fs::write(work.join(path), text).unwrap();
            self.git(&["-C", &checkout, "add", "-A"]);
            self.git(&["-C", &checkout, "commit", "-qm", "Edit"]);
            self.git(&["-C", &checkout, "push", "-q", "origin", "HEAD:main"]);
        }
        fn refs(&self) -> Vec<String> {
            self.git(&["for-each-ref", "--format=%(refname)"])
                .lines()
                .map(str::to_owned)
                .collect()
        }
        fn saved(&self) -> Value {
            let file = std::fs::read(self.root.path().join("catalog.json")).unwrap();
            serde_json::from_slice(&file).unwrap()
        }
    }

    #[test]
    fn linked_packages_keep_their_source_in_one_git_repository() {
        let mut linked = Linked::new();
        linked.both();
        assert_eq!(
            linked.git(&["ls-tree", "-r", "--name-only", "main"]),
            "app/index.ts\napp/package.json\nlibraries/base/index.ts\nlibraries/base/package.json"
        );
        // Only the newest version moves. The older one stays in the catalog.
        let saved = linked.saved();
        assert_eq!(saved["packages"].get("@test/base@1.1.0"), None);
        assert!(saved["packages"].get("@test/base@1.0.0").is_some());
        assert_eq!(saved["manifests"]["@test/base@1.1.0"]["name"], "@test/base");

        // Files that are not part of a package belong to the user.
        linked.edit("README.md", "Mine");
        linked.edit("app/LICENSE", "Mine too");
        // Neither package compiles without the other's new version.
        let mut base = Linked::base("2.0.0", 0);
        base.modules
            .insert("./index.ts".into(), "export const x: string = 'x';".into());
        base.modules.insert(
            "./more/names.ts".into(),
            "export const names = ['ü'];".into(),
        );
        let mut app = Linked::app("2.0.0", "^2.0.0");
        app.modules.insert(
            "./index.ts".into(),
            "import { x } from '@test/base'; export const y: string = x;".into(),
        );
        assert!(linked.registry.publish(app.clone()).is_err());
        let published = linked
            .registry
            .publish_together(vec![app.clone(), base.clone()], Some("Use text.\n"))
            .unwrap();
        assert_eq!(
            published["packages"],
            json!(["@test/app@2.0.0", "@test/base@2.0.0"])
        );
        assert_eq!(
            linked.git(&[
                "log",
                "-1",
                "--format=%an <%ae> %ad%n%B",
                "--date=format:%z",
                "main"
            ]),
            "Test <test@example.invalid> +0000\nPublish @test/app 2.0.0 and @test/base 2.0.0\n\nUse text."
        );
        assert_eq!(linked.git(&["show", "main:README.md"]), "Mine");
        assert_eq!(linked.git(&["show", "main:app/LICENSE"]), "Mine too");
        assert_eq!(
            linked.refs(),
            [
                "refs/heads/main",
                "refs/tags/@test/app@1.0.0",
                "refs/tags/@test/app@2.0.0",
                "refs/tags/@test/base@1.1.0",
                "refs/tags/@test/base@2.0.0"
            ]
        );
        let tag = linked.git(&[
            "for-each-ref",
            "--format=%(contents)",
            "refs/tags/@test/app@2.0.0",
        ]);
        for line in [
            format!("Source: {}", source_hash(&app)),
            format!("Compiler: {COMPILER}"),
            format!("Dependency: @test/base@2.0.0 {}", source_hash(&base)),
        ] {
            assert!(tag.contains(&line), "{tag}");
        }

        // A module that a new version no longer has leaves the repository too.
        linked
            .registry
            .publish(Linked::base("2.0.1", 3))
            .unwrap_err();
        base.manifest.version = "2.0.1".into();
        base.modules.remove("./more/names.ts");
        linked.registry.publish(base.clone()).unwrap();
        assert!(
            !linked
                .git(&["ls-tree", "-r", "--name-only", "main"])
                .contains("names.ts")
        );

        // Only the recorded commit counts, wherever the branch and tags are.
        linked.git(&["tag", "-f", "@test/base@2.0.1", "@test/base@1.1.0^{}"]);
        linked.git(&["tag", "-d", "@test/app@2.0.0"]);
        linked.restart();
        assert_eq!(linked.registry.report(), Vec::<String>::new());
        assert_eq!(linked.registry.catalog.packages["@test/base@2.0.1"], base);
        assert_eq!(linked.registry.catalog.packages["@test/app@2.0.0"], app);
        linked
            .registry
            .build("@test/app", "2.0.0", ".", "native")
            .unwrap();
        // The same source again is no new version, and other source is refused.
        assert_eq!(linked.registry.publish(base).unwrap()["unchanged"], true);
        assert!(linked.registry.publish(Linked::base("2.0.1", 9)).is_err());
    }

    #[test]
    fn a_publication_that_stops_partway_is_finished_or_dropped() {
        let mut linked = Linked::new();
        linked.both();
        let tip = linked.git(&["rev-parse", "main"]);
        let id = "@test/base@1.2.0".to_owned();
        let prepare = |linked: &Linked| {
            let mut candidate = Catalog::clone(&linked.registry.catalog);
            let source = Linked::base("1.2.0", 3);
            let store = linked.registry.store("@test/base");
            let version = Version::new(&source, store);
            candidate.add(source, version);
            let added = std::slice::from_ref(&id);
            linked
                .registry
                .commit(&mut candidate, added, "Publish", None)
                .unwrap();
            candidate
        };
        let pending = |linked: &Linked| linked.refs().iter().any(|name| name.contains("pending"));

        // Stopped before the catalog was saved: there is no such version.
        prepare(&linked);
        assert!(pending(&linked));
        assert_eq!(linked.git(&["rev-parse", "main"]), tip);
        linked.restart();
        assert!(!pending(&linked));
        assert_eq!(linked.git(&["rev-parse", "main"]), tip);
        assert!(!linked.registry.catalog.packages.contains_key(&id));

        // Without a restart, the next publication drops it.
        prepare(&linked);
        linked.registry.publish(Linked::base("1.1.1", 4)).unwrap();
        assert!(!pending(&linked));
        assert!(!linked.registry.catalog.packages.contains_key(&id));

        // Stopped after the catalog was saved: the version exists.
        let candidate = prepare(&linked);
        linked.registry.save(&candidate).unwrap();
        // Reading beside a running host leaves its work alone.
        let reader = Packages::read(linked.root.path(), Path::new(".")).unwrap();
        assert!(reader.catalog.packages.contains_key(&id));
        assert!(pending(&linked));
        linked.restart();
        assert!(!pending(&linked));
        let commit = candidate.versions[&id].commit.clone().unwrap();
        assert_eq!(linked.git(&["rev-parse", "main"]), commit);
        assert_eq!(
            linked.git(&["rev-parse", "@test/base@1.2.0^{commit}"]),
            commit
        );
        assert_eq!(linked.registry.report(), Vec::<String>::new());

        // The branch moved while the host was down. Nothing is overwritten.
        let mut candidate = Catalog::clone(&linked.registry.catalog);
        let source = Linked::base("1.3.0", 5);
        let version = Version::new(&source, linked.registry.store("@test/base"));
        let id = candidate.add(source, version);
        let added = std::slice::from_ref(&id);
        linked
            .registry
            .commit(&mut candidate, added, "Publish", None)
            .unwrap();
        linked.registry.save(&candidate).unwrap();
        linked.edit("README.md", "Mine");
        linked.restart();
        assert_eq!(linked.git(&["show", "main:README.md"]), "Mine");
        assert!(linked.refs().contains(&format!("refs/tags/{id}")));
        let report = linked.registry.report();
        assert_eq!(report.len(), 1, "{report:?}");
        assert!(report[0].contains("Somebody moved refs/heads/main"));
        linked.registry.publish(Linked::base("1.3.1", 6)).unwrap();
        assert_eq!(linked.git(&["show", "main:README.md"]), "Mine");
    }

    #[test]
    fn a_missing_repository_stops_only_what_needs_its_source() {
        let mut linked = Linked::new();
        linked.both();
        let build = linked
            .registry
            .build("@test/app", "1.0.0", ".", "native")
            .unwrap();
        let away = linked.root.path().join("away.git");
        std::fs::rename(linked.repository(), &away).unwrap();
        linked.restart();
        let report = linked.registry.report();
        assert_eq!(report.len(), 2, "{report:?}");
        assert!(report[0].contains("@test/app@1.0.0") && report[1].contains("@test/base@1.1.0"));
        linked.registry.artifact(&build.id).unwrap();
        let other = |version| package("@test/other", version, "export {};", json!({}));
        linked.registry.publish(other("1.1.0")).unwrap();
        for result in [
            linked.registry.publish(Linked::base("1.2.0", 3)),
            linked
                .registry
                .build("@test/app", "1.0.0", ".", "native")
                .map(|_| json!({})),
            linked
                .registry
                .revision("@test/app", "1.0.0", "1.0.1")
                .map(|_| json!({})),
        ] {
            let error = result.unwrap_err();
            assert!(error.contains("unavailable"), "{error}");
        }
        // Saving meanwhile forgot nothing.
        std::fs::rename(&away, linked.repository()).unwrap();
        linked.restart();
        assert_eq!(linked.registry.report(), Vec::<String>::new());
        linked.registry.publish(Linked::base("1.2.0", 3)).unwrap();

        // A bundle does not wait for the source either.
        let request = |linked: &mut Linked| {
            linked
                .registry
                .build("@test/app", "1.0.0", ".", "native")
                .unwrap()
        };
        let build = request(&mut linked);
        std::fs::rename(linked.repository(), &away).unwrap();
        linked.restart();
        let bundled = Linked::base("1.3.0", 4);
        linked.registry.publish_bundled(vec![bundled]).unwrap();
        assert_eq!(request(&mut linked).id, build.id);
    }

    #[test]
    fn linking_and_publishing_refuse_to_overwrite_what_is_there() {
        let mut linked = Linked::new();
        let refused = |result: Result<Value>, text: &str| {
            let error = result.unwrap_err();
            assert!(error.contains(text), "{error}");
        };
        for directory in [
            "", ".", "/app", "app/", "../app", "a/.git/b", "a\\b", "a\nb",
        ] {
            refused(
                linked.link(&[("@test/app", directory)]),
                "is not a directory",
            );
        }
        refused(
            linked.link(&[("@test/app", "app"), ("@test/base", "app/base")]),
            "overlaps",
        );
        refused(
            linked.link(&[("@test/none", "app")]),
            "No published version",
        );
        refused(linked.link(&[]), "at least one");
        let one = BTreeMap::from([("@test/app".into(), "app".into())]);
        refused(
            linked.registry.link("../apps", Linked::author(), &one),
            "Name",
        );
        refused(linked.registry.link("apps", None, &one), "author name");
        assert_eq!(linked.saved().get("repositories"), Some(&json!({})));

        linked.link(&[("@test/app", "app")]).unwrap();
        refused(linked.link(&[("@test/app", "other")]), "already in");
        // The rest can join later, without the author again.
        let base = BTreeMap::from([("@test/base".into(), "base".into())]);
        linked.registry.link("apps", None, &base).unwrap();

        // Someone edited the package in the repository, under the same version.
        linked.edit("base/index.ts", "export const x: number = 100;");
        refused(
            linked.registry.publish(Linked::base("1.2.0", 3)),
            "not a published version",
        );
        linked.edit(
            "base/index.ts",
            &Linked::base("1.1.0", 2).modules["./index.ts"],
        );
        // Someone already used the version's tag.
        linked.git(&["tag", "@test/base@1.2.0", "main"]);
        refused(
            linked.registry.publish(Linked::base("1.2.0", 3)),
            "already has a tag",
        );
        linked.git(&["tag", "-d", "@test/base@1.2.0"]);
        // The same package in a second directory.
        linked.edit(
            "copy/package.json",
            &serde_json::to_string(&Linked::base("1.1.0", 2).manifest).unwrap(),
        );
        refused(
            linked.registry.publish(Linked::base("1.2.0", 3)),
            "already has @test/base in copy",
        );
        // An npm package with that name is somebody else's.
        linked.edit("copy/package.json", r#"{"name":"@test/base"}"#);
        linked.registry.publish(Linked::base("1.2.0", 3)).unwrap();
        assert!(
            !linked
                .registry
                .catalog
                .packages
                .contains_key("@test/base@1.3.0")
        );

        // A repository that already has the published source is not changed.
        linked.edit("other/README.md", "Mine");
        let other = package("@test/other", "1.0.0", "export {};", json!({}));
        linked.edit("other/index.ts", &other.modules["./index.ts"]);
        linked.edit(
            "other/package.json",
            &serde_json::to_string(&other.manifest).unwrap(),
        );
        let tip = linked.git(&["rev-parse", "main"]);
        linked.link(&[("@test/other", "other")]).unwrap();
        assert_eq!(linked.git(&["rev-parse", "main"]), tip);
        linked.restart();
        assert_eq!(linked.registry.report(), Vec::<String>::new());
    }
}
