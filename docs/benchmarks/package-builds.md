# Reusing checked package builds

Opening a scoped Codex session through the [agent factory](../../packages/agent-runtime/factory.ts#L115) took **1,675 ms before and 23.66 ms after** in the release comparison, a 98.6% reduction. The factory still supplies a package name and a version range. It gets the same benefit as any other caller of the registry.

## Why the registry was compiling again

AOS computes immutable build IDs from the emitted output as well as the resolved program. A caller with a pin could fetch the result immediately. For a version request the registry had no way to look up a build by its inputs. It started V8, checked and emitted the program, calculated the same ID, cloned the catalog and atomically replaced it. Publication already shared a check between exports with identical compiler inputs, but that sharing ended with the publication.

[Version resolution](../../crates/aos-native/src/packages.rs#L621) now selects the highest matching version on each edge and verifies source availability in the registry snapshot. The [input key](../../crates/aos-native/src/packages/compiler.rs#L82) includes the graph, every package's source hash, target, resolved entry, native resolver revision and the compiler snapshot. This covers TypeScript itself, options in the bridge and all library declarations. The catalog persists the mapping to the existing pin. A matching request skips V8, emission and the catalog write. It still pays for resolution, copying the requested build and, for launches, actor startup.

A host takes the compiler snapshot on first use and keeps it until restart. A catalog made before this index existed can still serve pins. Its first named request per distinct program fills the missing entries. The index belongs to the catalog. A separate offline `app-build` process with a fresh private catalog still needs to check its inputs.

## Release measurements

| Operation | Before | With reuse | By pin before | By pin after |
| --- | --: | --: | --: | --: |
| Warm counter build | 1,071 ms | 0.39 ms | 0.54 ms | 0.32 ms |
| Warm counter spawn | 1,084 ms | 6.42 ms | 8.20 ms | 6.26 ms |
| Warm Codex spawn | 1,944 ms | 21.47 ms | 21.52 ms | 19.75 ms |
| Warm scoped session open | 1,675 ms | 23.66 ms | — | — |

The first counter build by version after reopening its registry took 1,065 ms before and 22.30 ms after. That first call includes reading and hashing the installed compiler inputs. A lookup by pin requires no compiler. Across four runs, the 148 measured named operations on unchanged packages, including warmups, replaced the catalog 148 times before and zero times after. Pin lookups never replaced it.

| Startup and changes                                   |  Before | With reuse |
| ----------------------------------------------------- | ------: | ---------: |
| Fresh stock host, 15 packages                         | 28.35 s |    16.05 s |
| Same host reopened with saved state                   |  140 ms |   97.66 ms |
| Publish a new matching dependency                     |  896 ms |     510 ms |
| Request its consumer by version immediately afterward |  502 ms |    0.44 ms |

The stock host now installs one batch. A disposable copy of the compiler bridge tagged each output with its invocation number. The 51 build records grouped into 20 distinct programs by resolved graph and platform selections. Each group carried one unique number in the sequence 1 through 20, confirming one check per program in a single isolate. A separate `strace` run saw opens of `typescript.js` fall from 20 to 1 and atomic catalog replacements from 15 to 1. All 51 native and browser build records, including IDs, emitted files and imports, matched the baseline. The new catalog also held 51 input keys.

The dependency fixture published a consumer with a caret range, then changed its dependency from 1.0.0 to 1.1.0. Every follow-up selected the new graph and returned an ID produced by that publication. The previous pin retained its original graph. A separate upgrade check reopened the baseline catalog, requested the native and browser builds of the same counter version, and confirmed that just those two input entries were added. It then reopened the registry without TypeScript and launched a working counter by its existing pin.

The [package tests](../../crates/aos-native/src/packages.rs) count program checks and exercise platform selection, transitive upgrades, changed compiler files, missing Git sources and failed checks. The [linked-package scenario](../../scripts/js/packages-git.test.mjs) concurrently requested an exact version, a range and a live launch after restart.

## Reproduction

Build each native executable with `cargo build --release --locked -p aos-native`. For the same embedded repository path, save the baseline binary outside the target directory before rebuilding in the same checkout. Run the [driver](../../scripts/benchmarks/package-builds.mjs) against both binaries with the same packages, compiler and bridge installed. It creates disposable hosts, checks IDs and catalog contents and verifies counter replies, Codex health and scoped grants. It opens fixture sessions without calling an external provider.

```sh
taskset -c 1-4 node scripts/benchmarks/package-builds.mjs /path/to/aos-native
```

[Measurements](package-builds.json) compare `fcec144` with the reuse implementation on Linux, Rust 1.98.1, Node 22.22.2 and TypeScript 6.0.3. Four pairs alternated which binary went first. Each timed request includes local WebSocket transport. The driver alternated version and pin order and measured nine warm calls per path after one warmup, or six warm calls after one warmup for the factory. The tables use pooled medians. Startup, first-use and dependency-change medians include four samples per binary. Other builds and tests shared the machine, so absolute times vary from the [original profile](aos-performance-2026-12-28.md#package-builds-and-git). Small differences between pinned timings are inconclusive.

The final binary also preserves existing local pins if an imported bundle contains the same ID. The paired binary predates that adjustment. The timed fixtures never import a bundle. A separate verification pair using the final binary measured 699 ms to 0.31 ms for counter builds, 1,323 ms to 14.66 ms for Codex spawns and 1,245 ms to 18.68 ms for scoped sessions. These values are recorded separately and excluded from the tables.
