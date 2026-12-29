//! Reuse a checked program only for the same source graph and compiler.
//! The input index is private to the registry. Actor pins remain output IDs.
use super::{
    BTreeMap, BTreeSet, COMPILER, Catalog, CheckedBuild, CompiledGraph, Digest, Graph, Path,
    Result, Sha256, Value, json, module_path, normalize, selected_export,
};
use crate::js_vm::Vm;

pub(super) struct Toolchain {
    typescript: String,
    bridge: String,
    libraries: BTreeMap<String, String>,
    digest: String,
    #[cfg(test)]
    pub(super) programs: std::sync::atomic::AtomicUsize,
}

impl Toolchain {
    pub(super) fn load(repository: &Path) -> Result<Self> {
        let lib = repository.join("node_modules/typescript/lib");
        let read = |path| std::fs::read_to_string(path).map_err(|e| e.to_string());
        let typescript = read(lib.join("typescript.js"))?;
        let bridge = read(repository.join("runtime/js/compiler.js"))?;
        let mut libraries = BTreeMap::new();
        for entry in std::fs::read_dir(&lib).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("lib.") && name.ends_with(".d.ts") {
                libraries.insert(format!("/lib/{name}"), read(entry.path())?);
            }
        }
        // Bump the resolver revision if the native import or root rules change.
        let mut hash = Sha256::new();
        for part in ["aos-resolver-v1", COMPILER, &typescript, &bridge]
            .into_iter()
            .chain(
                libraries
                    .iter()
                    .flat_map(|(name, text)| [name.as_str(), text.as_str()]),
            )
        {
            hash.update((part.len() as u64).to_le_bytes());
            hash.update(part);
        }
        Ok(Self {
            typescript,
            bridge,
            libraries,
            #[cfg(test)]
            programs: Default::default(),
            digest: format!("{:x}", hash.finalize()),
        })
    }
}

pub(super) struct Inputs(Sha256);
impl Inputs {
    pub(super) fn key(&self, entry: &str, platform: &str) -> String {
        let mut hash = self.0.clone();
        hash.update(platform);
        hash.update(entry);
        format!("{:x}", hash.finalize())
    }
}

// V8 stays on the calling worker and is discarded on any batch failure.
// Only the immutable compiler sources are shared with other workers.
pub(super) struct Compiler<'a> {
    toolchain: &'a Toolchain,
    vm: Option<Vm>,
    offline_build: bool,
}
impl<'a> Compiler<'a> {
    pub(super) fn new(toolchain: &'a Toolchain, offline_build: bool) -> Self {
        Self {
            toolchain,
            vm: None,
            offline_build,
        }
    }

    pub(super) fn inputs(&self, catalog: &Catalog, graph: &Graph) -> Result<Inputs> {
        let mut hash = Sha256::new();
        hash.update(&self.toolchain.digest);
        hash.update(serde_json::to_vec(graph).map_err(|e| e.to_string())?);
        for id in graph.keys() {
            catalog.available(id)?;
            // Hashes include the complete manifest, including platform exports,
            // and all source modules. Read and publication verify them.
            hash.update(&catalog.versions[id].hash);
        }
        Ok(Inputs(hash))
    }

    pub(super) fn check(
        &mut self,
        catalog: &Catalog,
        root: &str,
        graph: &Graph,
        inputs: &Inputs,
        only: Option<&str>,
    ) -> Result<Vec<CheckedBuild>> {
        let package = &catalog.packages[root];
        let selections = |platform: &str| {
            graph
                .keys()
                .flat_map(|id| catalog.packages[id].manifest.exports.values())
                .map(|value| selected_export(value, platform).ok())
                .collect::<Vec<_>>()
        };
        let requested = only.map(selections);
        let mut programs = BTreeMap::new();
        let mut checked = Vec::new();
        for platform in ["native", "browser"] {
            let selected = selections(platform);
            if requested.as_ref().is_some_and(|wanted| wanted != &selected) {
                continue;
            }
            let entries: BTreeSet<_> = package
                .manifest
                .exports
                .values()
                .filter_map(|value| selected_export(value, platform).ok())
                .map(|member| module_path(root, &member))
                .collect();
            for entry in entries {
                let key = inputs.key(&entry, platform);
                if catalog.cached(&key, graph, &entry, platform).is_some() {
                    continue;
                }
                let program = match programs.entry(selected.clone()) {
                    std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
                    std::collections::btree_map::Entry::Vacant(e) => {
                        e.insert(self.compile_graph(catalog, root, graph, platform)?)
                    }
                };
                checked.push(CheckedBuild {
                    inputs: key,
                    build: program.build(package, entry, platform)?,
                });
            }
        }
        Ok(checked)
    }
    fn compile_graph(
        &mut self,
        catalog: &Catalog,
        root: &str,
        graph: &Graph,
        platform: &str,
    ) -> Result<CompiledGraph> {
        #[cfg(test)]
        self.toolchain
            .programs
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut files = BTreeMap::new();
        let mut imports = BTreeMap::<String, BTreeMap<String, String>>::new();
        for id in graph.keys() {
            for (member, text) in &catalog.packages[id].modules {
                files.insert(module_path(id, member), text.clone());
            }
        }
        let vm = match &mut self.vm {
            Some(vm) => vm,
            slot => {
                let mut vm = Vm::new();
                vm.eval(&self.toolchain.typescript)?;
                vm.eval(&self.toolchain.bridge)?;
                // Keep the large standard library out of per-program scripts.
                let libs =
                    serde_json::to_string(&self.toolchain.libraries).map_err(|e| e.to_string())?;
                vm.eval(&format!("const aosLibraries = {libs};"))?;
                slot.insert(vm)
            }
        };
        let references: BTreeMap<String, Vec<String>> = serde_json::from_str(
            &vm.eval(&format!("JSON.stringify(aosImports({}))", json!(files)))?,
        )
        .map_err(|e| e.to_string())?;
        for (id, edges) in graph {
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
        let input = json!({"files":files,"imports":imports,"roots":roots});
        let script = format!("JSON.stringify(aosCompile({input}, aosLibraries))");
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
        files.extend(self.toolchain.libraries.clone());
        Ok(CompiledGraph {
            root: root.into(),
            graph: graph.clone(),
            files,
            imports,
            output,
        })
    }
}
