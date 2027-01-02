import { build } from "esbuild";
import { packageAliases } from "../packages.mjs";

/** The code of a module of the Shell, with what the build bundles for it. */
export async function bundledWebModule(name) {
  const { outputFiles } = await build({
    entryPoints: [`apps/ipp/web/${name}`],
    alias: await packageAliases("@aos/stage"),
    bundle: true,
    format: "esm",
    write: false,
    plugins: [
      {
        name: "semantics",
        setup: ({ onResolve }) =>
          onResolve({ filter: /semantics\.mjs$/ }, () => ({
            path: `${process.cwd()}/apps/ipp/semantics.ts`,
          })),
      },
    ],
  });
  return outputFiles[0].text;
}

/**
 * A module of the Shell that reads what the build bundles for it from packages,
 * which Node cannot load from its source.
 */
export async function webModule(name) {
  const code = Buffer.from(await bundledWebModule(name)).toString("base64");
  return import(`data:text/javascript;base64,${code}`);
}
