import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { runSession } from "./js/benchmark-session.mjs";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    output: { type: "string" },
    profile: { type: "string" },
    "prompt-file": { type: "string" },
    fixture: { type: "boolean" },
    writable: { type: "boolean" },
  },
});
const report = await runSession({
  root: resolve(values.root ?? "."),
  output: resolve(values.output ?? "work/claude-demo"),
  provider: "claude",
  profile: values.profile ?? "fs",
  roleScoped: true,
  prebindLanguages: true,
  fixture: values.fixture === true,
  writable: values.writable === true,
  prompt: values["prompt-file"]
    ? await readFile(values["prompt-file"], "utf8")
    : "Review this project for correctness bugs. Report actionable findings with file and line references. Do not change the source files.",
});
console.log(
  JSON.stringify(
    { status: report.status, metrics: report.metrics, error: report.error },
    null,
    2,
  ),
);
if (report.status !== "completed") process.exitCode = 1;
