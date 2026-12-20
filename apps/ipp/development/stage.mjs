// Runs inside the offline build sandbox after generation. Both the actor
// compiler and the presentation client consume this build's IPP product.
import { copyFile, writeFile } from "node:fs/promises";
import { bundle } from "../build.mjs";
import { compileBuilder, compileAuthoringCatalog } from "../compile.mjs";

const browser = process.argv.includes("--browser");
await copyFile(
  "crates/aos-native/src/dev_inputs.json",
  "/output/dev_inputs.json",
);
await Promise.all([
  bundle("native", "/output", true),
  compileBuilder().then((build) => writeFile("/output/builder.json", build)),
  browser && bundle("browser", "/output/browser", true),
  browser &&
    compileAuthoringCatalog(true).then((catalog) =>
      writeFile("/output/authoring.json", catalog),
    ),
]);
