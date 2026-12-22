import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  compileDevelopmentUI,
  compileUI,
  compileApplications,
  compileAgent,
  compileAuthoringCatalog,
  product,
  ipp,
} from "./compile.mjs";

export async function bundle(platform, target, development = false) {
  const start = performance.now();
  const compileApp = development ? compileDevelopmentUI : compileUI;
  const client = product(platform);
  const [build, world, apps] = await Promise.all([
    compileApp(platform, "apps/ipp/screen"),
    platform === "browser" && compileApp("browser", "apps/ipp/world"),
    platform === "browser" && compileApplications(compileApp),
  ]);
  await mkdir(join(target, "ipp"), { recursive: true });
  await writeFile(join(target, "screen.json"), build);
  for (const name of await readdir(client)) {
    if (
      name.endsWith(".js") ||
      (development && name === "contract.bin") ||
      ["SLUG-NOTICE", "build-identity.json"].includes(name)
    )
      await copyFile(join(client, name), join(target, "ipp", name));
  }
  await copyFile(
    development ? "/font.ippf" : join(ipp, "target/font-assets/noto-sans.ippf"),
    join(target, "font.ippf"),
  );
  await copyFile(
    join(ipp, "licences/fonts/NotoSans-OFL.txt"),
    join(target, "NotoSans-OFL.txt"),
  );
  await mkdir(join(target, "runtime/js"), { recursive: true });
  await copyFile("runtime/js/actor.js", join(target, "runtime/js/actor.js"));
  await copyFile("apps/ipp/presentation.mjs", join(target, "presentation.mjs"));
  if (platform === "browser") {
    await writeFile(join(target, "world.json"), world);
    await writeFile(join(target, "apps.json"), apps);
    const { buildGrid } = await import("./grid/build.mjs");
    await buildGrid(ipp, target, development);
    await copyFile(
      development
        ? "/mono.ippf"
        : join(ipp, "target/font-assets/shure-tech-mono.ippf"),
      join(target, "shure-tech-mono.ippf"),
    );
    for (const name of ["tabler.ippf", "TablerIcons-MIT.txt"])
      await copyFile(join("apps/ipp/assets", name), join(target, name));
    for (const name of [
      "ShureTechMono-OFL.txt",
      "ShureTechMono-Nerd-Font-README.md",
    ])
      await copyFile(join(ipp, "licences/fonts", name), join(target, name));
    await copyFile(
      join(client, "runtime.wasm"),
      join(target, "ipp/runtime.wasm"),
    );
    await cp("apps/ipp/web", target, { recursive: true });
    // Native-only builds have no esbuild, so load it here.
    const { build: bundleModule } = await import("esbuild");
    await bundleModule({
      entryPoints: ["apps/ipp/semantics.ts"],
      outfile: join(target, "semantics.mjs"),
      format: "esm",
      bundle: true,
    });
    await cp("runtime/browser", join(target, "runtime/browser"), {
      recursive: true,
    });
    for (const name of ["aos_browser.js", "aos_browser_bg.wasm"])
      await copyFile(join("work/browser", name), join(target, name));
  } else if (!development) {
    await writeFile(
      join(target, "authoring.json"),
      await compileAuthoringCatalog(),
    );
    const catalog = JSON.parse(await readFile("apps/ipp/chat.json", "utf8"));
    for (const agent of new Set([
      "codex",
      ...catalog.map((entry) => entry.package),
    ])) {
      if (!/^[a-zA-Z0-9_-]+$/.test(agent))
        throw Error("Invalid chat package name");
      await writeFile(join(target, agent + ".json"), await compileAgent(agent));
      if (catalog.some((entry) => entry.package === agent && entry.discover))
        await writeFile(
          join(target, agent + ".catalog.json"),
          await compileAgent(agent, "./catalog"),
        );
    }
    await copyFile("apps/ipp/chat.json", join(target, "chat.json"));
    // The server's package registry compiles authorized publications locally.
    // Keep the compiler and its virtual standard library out of the web root.
    const ts = "node_modules/typescript";
    await mkdir(join(target, ts, "lib"), { recursive: true });
    for (const name of await readdir(join(ts, "lib"))) {
      if (
        name === "typescript.js" ||
        (name.startsWith("lib.") && name.endsWith(".d.ts"))
      )
        await copyFile(join(ts, "lib", name), join(target, ts, "lib", name));
    }
    for (const file of [
      "runtime/js/compiler.js",
      ts + "/LICENSE.txt",
      ts + "/ThirdPartyNoticeText.txt",
      "scripts/agents/bridge.mjs",
      "scripts/agents/mcp.mjs",
      "scripts/agents/agy-mcp.json",
      "scripts/agents/agy-settings.json",
      "scripts/agents/aos-agent.md",
      "scripts/agents/muse-settings.json",
      "scripts/claude/tool-guard.mjs",
      "scripts/codex/deny-tools.mjs",
      "scripts/agent-tools/filesystem.mjs",
    ]) {
      await mkdir(join(target, file, ".."), { recursive: true });
      await copyFile(file, join(target, file));
    }
  }
  if (platform === "native") {
    await copyFile(join(client, "gles_host"), join(target, "gles_host"));
    for (const name of ["aos-native", "aos-window"])
      await copyFile(join("target/debug", name), join(target, name));
    await copyFile("apps/ipp/native.mjs", join(target, "native.mjs"));
  }
  console.log(
    `Built ${platform} ${JSON.parse(build).id} in ${Math.round(performance.now() - start)} ms`,
  );
}
if (import.meta.main) {
  const out = await mkdtemp(resolve("work/ipp-app-build-"));
  try {
    for (const platform of ["browser", "native"])
      await bundle(platform, join(out, platform));
    await rm("work/ipp-app", { recursive: true, force: true });
    await rename(out, "work/ipp-app");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
