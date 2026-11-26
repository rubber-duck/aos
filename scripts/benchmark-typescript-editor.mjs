import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runSession } from "./js/benchmark-session.mjs";
import { modules, tasks } from "./benchmarks/typescript-quotes.mjs";

import {
  currencyModules,
  currencyTask,
} from "./benchmarks/typescript-currency.mjs";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    task: { type: "string" },
    block: { type: "string" },
    access: { type: "string" },
    "skill-file": { type: "string" },
  },
});
if (!values.output)
  throw new Error("Provide a fresh --output directory for evidence");
const output = resolve(values.output);
const currencyOrder = ["previous", "files", "editor", "tuned"];
if (
  values.block &&
  (values.task !== "currency" || !["1", "2"].includes(values.block))
)
  throw new Error("Use --task currency with --block 1 or 2");
const order = {
  rounding: ["editor", "files", "skilled"],
  express: ["skilled", "files", "editor"],
  ...(values.task === "currency" && {
    currency: values.block === "2" ? currencyOrder.toReversed() : currencyOrder,
  }),
};
if (values.task && !Object.hasOwn(order, values.task))
  throw new Error("Unknown task");
if (
  values.access &&
  !(values.task === "currency" ? currencyOrder : order.rounding).includes(
    values.access,
  )
)
  throw new Error("Unknown access");
const skill = await readFile(
  values["skill-file"] ??
    new URL(
      "../.agents/skills/aos-typescript-editor/SKILL.md",
      import.meta.url,
    ),
  "utf8",
);
const previousSkill =
  values.task === "currency" &&
  (await readFile(
    new URL(
      "./benchmarks/typescript-editor-skill-before-tuning.txt",
      import.meta.url,
    ),
    "utf8",
  ));
async function readSource(root, prefix = "") {
  const result = {};
  for (const item of await readdir(join(root, prefix), {
    withFileTypes: true,
  })) {
    const name = join(prefix, item.name);
    if (item.isDirectory()) Object.assign(result, await readSource(root, name));
    else if (item.isFile())
      result[name] = await readFile(join(root, name), "utf8");
    else throw new Error("Unexpected non-regular project member: " + name);
  }
  return result;
}
await mkdir(output, { recursive: true });
for (const [task, arms] of Object.entries(order)) {
  if (values.task && values.task !== task) continue;
  for (const access of arms) {
    if (values.access && values.access !== access) continue;
    const sources = task === "currency" ? currencyModules : modules;
    const guidance =
      access === "previous"
        ? previousSkill
        : ["skilled", "tuned"].includes(access)
          ? skill
          : null;
    const dir = join(
      output,
      [
        task,
        ...(task === "currency" ? [values.block ?? "1"] : []),
        access,
      ].join("-"),
    );
    await mkdir(dir);
    const root = join(dir, "root");
    await mkdir(root);
    if (access === "files") {
      for (const [name, code] of Object.entries(sources)) {
        await mkdir(dirname(join(root, name)), { recursive: true });
        await writeFile(join(root, name), code);
      }
    }
    const prompt = task === "currency" ? currencyTask : tasks[task];
    await writeFile(
      join(dir, "experiment.json"),
      JSON.stringify(
        {
          task,
          access,
          ...(task === "currency" && { block: Number(values.block ?? "1") }),
          prompt,
          fixtureSha256: createHash("sha256")
            .update(JSON.stringify(sources))
            .digest("hex"),
          skillSha256: guidance
            ? createHash("sha256").update(guidance).digest("hex")
            : null,
        },
        null,
        2,
      ),
    );
    console.log("Starting", task, access);
    const report = await runSession({
      root,
      output: dir,
      prompt: guidance ? guidance + "\n\n## User request\n\n" + prompt : prompt,
      profile: access === "files" ? "fs" : "module-editor",
      writable: true,
      provider: "codex",
      model: "gpt-6-astra",
      moduleSources: sources,
      processProfiles: {
        "module-editor": resolve("scripts/benchmarks/native-editor-stdio.mjs"),
      },
    });
    if (access === "files")
      await writeFile(
        join(dir, "sources.json"),
        JSON.stringify(await readSource(root), null, 2),
      );
    assert.equal(report.config.model, "gpt-6-astra");
    assert.equal(report.config.effort, "high");
    assert.equal(report.status, "completed", report.error);
    assert.ok(report.metrics.tokens?.totalTokens > 0);
    const menu = new Set(report.config.tools.map((t) => t.name));
    assert.equal(menu.has("edit_file"), access === "files");
    assert.equal(menu.has("typescript_preview_edit"), access !== "files");
    console.log(
      "Finished",
      task,
      access,
      report.metrics.toolCalls,
      report.metrics.tokens.totalTokens,
    );
  }
}
