// Adapt the native registry's immutable artifact to tsgo's private compiler names.
// Only the supplied root package sources are writable. Dependencies contribute
// their published declarations and the exact export selections in Build.imports.
import { createFileSystem, createFileSystemLayer } from "typescript/fs";
import { ModuleKind, ModuleResolutionKind } from "typescript/sync";
import { ScriptTarget } from "typescript/ast";

export function member(name) {
  if (
    typeof name !== "string" ||
    name.length > 512 ||
    !name.endsWith(".ts") ||
    name.endsWith(".d.ts") ||
    /[\\\p{Cc}]/u.test(name) ||
    name.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw new Error("Expected a TypeScript module name in the open project");
  return name;
}

export class PackageGraph {
  constructor(build, libraries) {
    this.package = build.package;
    this.root = `/${build.package}@${build.version}/`;
    this.imports = new Map();
    this.dependencies = new Map();
    for (const [path, code] of Object.entries(build.files)) {
      if (path.endsWith(".d.ts") && !path.startsWith(this.root))
        this.dependencies.set(path, code);
    }
    // Bare specifiers have identical visibility throughout each pinned package.
    for (const [path, specifiers] of Object.entries(build.imports)) {
      const owner = Object.keys(build.graph).find((id) =>
        path.startsWith(`/${id}/`),
      );
      if (!owner || this.imports.has(owner)) continue;
      this.imports.set(
        owner,
        new Map(
          Object.entries(specifiers).filter(([key]) => !key.startsWith(".")),
        ),
      );
    }
    this.owners = [...this.imports.keys()].sort((a, b) => b.length - a.length);
    this.libraries = new Map(
      Object.entries(libraries).map(([name, text]) => [`/lib/${name}`, text]),
    );
  }
  compilerName(path) {
    return path.startsWith(this.root) ? path : path.replace(/\.ts$/, ".d.ts");
  }
  publicName(path) {
    if (path?.startsWith(this.root)) return path.slice(this.root.length);
    if (this.dependencies.has(path))
      return path.slice(1).replace(/\.d\.ts$/, ".ts");
    return null;
  }
  sourcePath(name, modules) {
    if (typeof name !== "string")
      throw new Error("A module or declaration handle is required");
    if (modules.has(name)) return this.root + name;
    const external = `/${name.replace(/\.ts$/, ".d.ts")}`;
    if (this.dependencies.has(external)) return external;
    const target = this.imports.get(this.root.slice(1, -1))?.get(name);
    if (target) return this.compilerName(target);
    throw new Error(`Unknown module: ${name}`);
  }
  resolve(specifier, directory) {
    const dir = directory.replace(/\/$/, "");
    const owner = this.owners.find(
      (id) => dir === `/${id}` || dir.startsWith(`/${id}/`),
    );
    if (!owner) return;
    if (!specifier.startsWith(".")) {
      const path = this.imports.get(owner).get(specifier);
      return path && this.compilerName(path);
    }
    const parts = dir
      .slice(owner.length + 1)
      .split("/")
      .filter(Boolean);
    for (const part of specifier.split("/")) {
      if (part === ".") continue;
      if (part === "..") {
        if (!parts.length) return;
        parts.pop();
      } else if (part && !part.includes("\\")) parts.push(part);
      else return;
    }
    const name = parts.join("/").replace(/\.js$/, "");
    return this.compilerName(
      `/${owner}/${name}${name.endsWith(".ts") ? "" : ".ts"}`,
    );
  }
  specifier(from, target) {
    const owner = this.root.slice(1, -1);
    for (const [spec, path] of this.imports.get(owner)) {
      if (this.compilerName(path) === target) return spec;
    }
    if (!target.startsWith(this.root))
      throw new Error("Module has no accessible package export");
    const a = from.split("/").slice(0, -1),
      b = target.split("/");
    while (a.length && a[0] === b[0]) {
      a.shift();
      b.shift();
    }
    return (
      (a.length ? "../".repeat(a.length) : "./") +
      b.join("/").replace(/\.ts$/, "")
    );
  }
  compile(api, modules) {
    const rootFiles = [...modules.keys()].map((m) => this.root + m);
    const fileSystem = createFileSystem([
      ...this.libraries,
      ...this.dependencies,
      ...rootFiles.map((path) => [path, modules.get(this.publicName(path))]),
    ]);
    const compilerOptions = {
      noEmitOnError: true,
      noLib: true,
      types: [],
      strict: true,
      skipLibCheck: true,
      target: ScriptTarget.ES2022,
      module: ModuleKind.Node16,
      moduleResolution: ModuleResolutionKind.Node16,
      declaration: true,
      rootDir: "/",
    };
    const members = new Set(modules.keys());
    const resolver = api.createModuleResolver(compilerOptions, {
      resolveModuleName: (name, dir) => {
        const path = this.resolve(name, dir);
        return path &&
          (this.dependencies.has(path) || members.has(this.publicName(path)))
          ? { resolvedFileName: path }
          : {};
      },
    });
    try {
      const snapshot = api.createSnapshot({
        fileSystem,
        createPrograms: [
          {
            // An agent can inspect a declared dependency before importing it.
            rootFiles: [
              ...rootFiles,
              ...this.dependencies.keys(),
              ...this.libraries.keys(),
            ],
            compilerOptions,
            options: { moduleResolver: resolver },
          },
        ],
      });
      // Neighboring snapshots share a resolver for exactly this module set.
      // Changes to the root set compile a new project with its own resolver.
      let views = 0;
      function retain(snapshot, id) {
        views++;
        const project = snapshot.getProject(id);
        return {
          program: project.program,
          project,
          checker: project.checker,
          update(entries) {
            const child = snapshot.update({
              fileSystem: createFileSystemLayer(entries),
              fileNotifications: { changed: entries.map(([path]) => path) },
              ensurePrograms: true,
            });
            return retain(child, id);
          },
          close() {
            snapshot.dispose();
            if (--views === 0) resolver.dispose();
          },
        };
      }
      return retain(snapshot, snapshot.operation.createdPrograms[0].id);
    } catch (e) {
      resolver.dispose();
      throw e;
    }
  }
}
