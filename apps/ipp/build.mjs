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
import { basename, join, resolve } from "node:path";
import inputs from "../../crates/aos-native/src/dev_inputs.json" with {
  type: "json",
};
import { checkLetters } from "../../scripts/letters.mjs";
import { packageAliases } from "../../scripts/packages.mjs";
import {
  compileAgent,
  compileApplications,
  compileAuthoringCatalog,
  compileDevelopmentUI,
  compileUI,
  ipp,
  product,
} from "./compile.mjs";
import { logoSvg } from "./web/logo.mjs";
import { schemesCss } from "./web/schemes.mjs";

// The native Shell is the browser Shell with other devices around it. Take the
// files that were built for the web, and IPP's client for this machine.
export async function shellClient(web, target, client) {
  const shell = join(target, "shell");
  await cp(web, shell, { recursive: true });
  await rm(join(shell, "ipp"), { recursive: true });
  await mkdir(join(shell, "ipp"));
  for (const name of await readdir(client))
    if (name.endsWith(".js"))
      await copyFile(join(client, name), join(shell, "ipp", name));
  await cp("apps/ipp/shell-native", join(shell, "native"), { recursive: true });
  // Every build holds the renderer SDK as a separate package.
  await copyFile(join(target, "screen.json"), join(shell, "sdk.json"));
}

// A browser loads the files of the Shell one by one. Those in TypeScript lose
// their types on the way, and all others import them by their new name.
async function shellFiles(target, transform) {
  await cp("apps/ipp/web", target, { recursive: true });
  for (const name of await readdir("apps/ipp/web")) {
    const typed = name.endsWith(".ts");
    if (!typed && !name.endsWith(".mjs")) continue;
    const path = join(target, name);
    let code = await readFile(path, "utf8");
    if (typed) {
      code = (await transform(code, { loader: "ts", target: "es2023" })).code;
      await rm(path);
    }
    await writeFile(
      path.replace(/\.ts$/, ".mjs"),
      code.replace(/(\bfrom\s*"\.\/[\w-]+)\.ts"/g, '$1.mjs"'),
    );
  }
}

export async function bundle(platform, target, development = false, web) {
  const start = performance.now();
  const compileApp = development ? compileDevelopmentUI : compileUI;
  const client = product(platform);
  const [build, world, apps] = await Promise.all([
    compileApp(platform, "@app/screen"),
    platform === "browser" && compileApp("browser", "@app/world"),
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
  if (!development) await checkLetters(ipp);
  for (const path of inputs.fonts) {
    const name = basename(path);
    await copyFile(
      development ? join("/fonts", name) : join(ipp, path),
      join(target, name),
    );
  }
  for (const name of ["Saira-OFL.txt", "JetBrainsMono-OFL.txt"])
    await copyFile(join(ipp, "licences/fonts", name), join(target, name));
  await mkdir(join(target, "runtime/js"), { recursive: true });
  await copyFile("runtime/js/actor.js", join(target, "runtime/js/actor.js"));
  await copyFile("apps/ipp/presentation.mjs", join(target, "presentation.mjs"));
  if (platform === "browser") {
    await writeFile(join(target, "world.json"), world);
    await writeFile(join(target, "apps.json"), apps);
    const { buildGrid } = await import("./grid/build.mjs");
    await buildGrid(ipp, target, development);
    await copyFile(
      join(client, "runtime.wasm"),
      join(target, "ipp/runtime.wasm"),
    );
    // Native-only builds have no esbuild, so load it here.
    const { build: bundleModule, transform } = await import("esbuild");
    await shellFiles(target, transform);
    // Both pages show before any script of theirs runs.
    const style = await readFile("apps/ipp/web/login.css", "utf8");
    await writeFile(join(target, "login.css"), schemesCss() + style);
    await writeFile(join(target, "logo.svg"), logoSvg());
    await writeFile(join(target, "logo-name.svg"), logoSvg({ name: true }));
    await bundleModule({
      entryPoints: ["apps/ipp/semantics.ts"],
      outfile: join(target, "semantics.mjs"),
      format: "esm",
      bundle: true,
      alias: await packageAliases("@aos/semantic-ipp"),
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
    // A package's origin only describes its own source. Record the AOS
    // checkout separately so a reviewer can spot a changed working tree.
    const { checkout } = await import("../../scripts/self-dev/checkout.mjs");
    await writeFile(
      join(target, "source.json"),
      JSON.stringify(checkout(process.cwd())),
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
      // The code editor also runs its language service.
      if (
        /^(typescript|_?tsserver|_?typingsInstaller|watchGuard)\.js$/.test(
          name,
        ) ||
        name === "typesMap.json" ||
        (name.startsWith("lib.") && name.endsWith(".d.ts"))
      )
        await copyFile(join(ts, "lib", name), join(target, ts, "lib", name));
    }
    const languages = "node_modules/typescript-language-server";
    for (const file of [
      "runtime/js/compiler.js",
      ts + "/LICENSE.txt",
      ts + "/ThirdPartyNoticeText.txt",
      ts + "/package.json",
      languages + "/lib/cli.mjs",
      languages + "/LICENSE",
      languages + "/package.json",
      "runtime/languages/syntax-service.mjs",
      "runtime/languages/typescript-syntax.mjs",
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
    // IPP builds the window library on macOS only.
    for (const name of await readdir(client))
      if (["gles_host", "libipp-window.dylib"].includes(name))
        await copyFile(join(client, name), join(target, name));
    for (const name of ["aos-native", "aos-window"])
      await copyFile(join("target/debug", name), join(target, name));
    await copyFile("apps/ipp/native.mjs", join(target, "native.mjs"));
    if (web) await shellClient(web, target, client);
  }
  console.log(
    `Built ${platform} ${JSON.parse(build).id} in ${Math.round(performance.now() - start)} ms`,
  );
}
if (import.meta.main) {
  const out = await mkdtemp(resolve("work/ipp-app-build-"));
  try {
    for (const platform of ["browser", "native"])
      await bundle(
        platform,
        join(out, platform),
        false,
        platform === "native" ? join(out, "browser") : undefined,
      );
    await rm("work/ipp-app", { recursive: true, force: true });
    await rename(out, "work/ipp-app");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
