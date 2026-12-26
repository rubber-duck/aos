import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

/** Import the real IPP generated SDK without adopting the sibling project's build stack. */
export async function sdkPackage(directory) {
  const modules = {};
  for (const name of (await readdir(directory))
    .filter((name) => name.endsWith(".ts"))
    .sort())
    modules[`./${name}`] = await readFile(join(directory, name), "utf8");
  if (!modules["./generated.ts"] || !modules["./host-client.ts"])
    throw new Error(
      "Expected an IPP generated client directory with its copied SDK sources",
    );
  const hash = createHash("sha256")
    .update(JSON.stringify(modules))
    .digest("hex");
  modules["./index.ts"] =
    `/// <reference lib="dom" />\nexport * from "./generated";\nexport const sourceDigest = ${JSON.stringify(hash)};\n`;
  return {
    manifest: {
      manifestVersion: 1,
      name: "@ipp/sdk",
      version: "1.1.0",
      description: `Target-matched official IPP SDK; source SHA-256 ${hash}`,
      exports: { ".": "./index.ts" },
      dependencies: {},
    },
    modules,
  };
}
