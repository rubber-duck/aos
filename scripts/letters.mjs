/**
 * Brings the letters of AOS from IPP, which converts the fonts: what measures
 * text, and the width tables of the faces. Packages run without IPP's own
 * modules, so they keep a copy. The build of the app compares it.
 *
 *     IPP_ROOT=/path/to/ipp node scripts/letters.mjs
 */
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The fonts of IPP that AOS writes with. */
export const fonts = {
  text: "saira-text",
  wide: "saira-wide",
  code: "jetbrains-mono",
};
const measure = "packages/ipp/font-metrics.ts";
const tables = "packages/ipp/faces.ts";
const note = "// Made by scripts/letters.mjs, do not edit.\n";

/** Both files as they have to be for this checkout of IPP. */
async function made(ipp) {
  const source = await readFile(
    join(ipp, "packages/ipp-client/src/font-metrics.ts"),
    "utf8",
  );
  const faces = await Promise.all(
    Object.entries(fonts).map(async ([face, font]) => {
      const path = join(ipp, `target/font-assets/${font}.metrics.json`);
      const table = JSON.stringify(JSON.parse(await readFile(path, "utf8")));
      return `  ${face}: read(${JSON.stringify(table)}),\n`;
    }),
  );
  return {
    [measure]: `${note}${source}`,
    [tables]: `${note}import type { FontMetrics } from "./font-metrics";

const read = (table: string): FontMetrics => JSON.parse(table);
/** How wide the letters of each face are. */
export const faces = {
${faces.join("")}};
`,
  };
}
/** The same text, however a formatter has laid it out. */
const formatted = (path, text) =>
  execFileSync(
    process.execPath,
    [
      "node_modules/@biomejs/biome/bin/biome",
      "format",
      `--stdin-file-path=${path}`,
    ],
    { input: text, maxBuffer: 1 << 24 },
  ).toString();

/** Stops a build whose fonts are not the ones that the packages measure. */
export async function checkLetters(ipp) {
  for (const [path, text] of Object.entries(await made(ipp)))
    if ((await readFile(path, "utf8")) !== formatted(path, text))
      throw Error(
        `${path} does not belong to the fonts in ${ipp}: run node scripts/letters.mjs`,
      );
}

if (import.meta.main) {
  const ipp = process.env.IPP_ROOT;
  if (!ipp) throw Error("Set IPP_ROOT to a checkout of IPP with built fonts");
  for (const [path, text] of Object.entries(await made(ipp)))
    await writeFile(path, formatted(path, text));
}
