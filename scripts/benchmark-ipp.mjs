import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runSession } from "./js/benchmark-session.mjs";

const { values } = parseArgs({
  options: Object.fromEntries(
    [
      "round",
      "output",
      "worktrees",
      "only",
      "profile",
      "target",
      "feature-file",
      "provider",
      "language-guidance",
    ].map((name) => [name, { type: "string" }]),
  ),
});
if (!values.worktrees || !values.output)
  throw new Error("Provide --worktrees and --output for this run");
const round = Number(values.round ?? "1");
const evidence = resolve(values.output);
const worktrees = resolve(values.worktrees);
const only = values.only ?? "all";
const selectedProfile = values.profile;
const selectedTarget = values.target;
const provider = values.provider ?? "codex";
if (!["codex", "claude"].includes(provider))
  throw new Error("Unknown provider");
const languageGuidance = values["language-guidance"]
  ? await readFile(values["language-guidance"], "utf8")
  : "";
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
const sha = (text) => createHash("sha256").update(text).digest("hex");
const feature = await readFile(
  values["feature-file"] ??
    new URL("./benchmarks/ipp-components.txt", import.meta.url),
  "utf8",
);
await mkdir(evidence, { recursive: true });
await writeFile(join(evidence, "feature-prompt.txt"), feature);

async function snapshot(root, output) {
  const tracked = git(root, "diff", "--binary", "HEAD");
  const untracked = git(
    root,
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  )
    .split("\0")
    .filter(Boolean);
  let patch = tracked;
  for (const file of untracked) {
    try {
      patch += git(
        root,
        "diff",
        "--no-index",
        "--binary",
        "--",
        "/dev/null",
        file,
      );
    } catch (error) {
      if (error.status !== 1) throw error;
      patch += error.stdout;
    }
  }
  const changed = [
    ...new Set([
      ...git(root, "diff", "--name-only", "HEAD")
        .trim()
        .split("\n")
        .filter(Boolean),
      ...untracked,
    ]),
  ];
  const files = Object.fromEntries(
    await Promise.all(
      changed.map(async (file) => [
        file,
        {
          sha256: sha(await readFile(join(root, file)).catch(() => "deleted")),
        },
      ]),
    ),
  );
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "implementation.patch"), patch);
  await writeFile(
    join(output, "files.json"),
    JSON.stringify(
      {
        base: git(root, "rev-parse", "HEAD").trim(),
        root,
        changed,
        files,
        patchSha256: sha(patch),
      },
      null,
      2,
    ),
  );
  return { changed, patchSha256: sha(patch) };
}

const profiles = round % 2 ? ["fs", "language"] : ["language", "fs"];
if (only === "all" || only === "implement")
  for (const profile of profiles) {
    if (selectedProfile && selectedProfile !== profile) continue;
    const root = join(worktrees, `r${round}-${profile}`);
    const output = join(evidence, `r${round}-implement-${profile}`);
    console.log(
      JSON.stringify({
        event: "start",
        round,
        task: "implement",
        profile,
        at: new Date().toISOString(),
      }),
    );
    const report = await runSession({
      root,
      output,
      profile,
      provider,
      roleScoped: provider === "claude",
      prebindLanguages: true,
      writable: true,
      prompt:
        feature +
        (profile === "language" && languageGuidance
          ? `\n${languageGuidance}`
          : ""),
    });
    await snapshot(root, output);
    console.log(
      JSON.stringify({
        event: "complete",
        round,
        task: "implement",
        profile,
        status: report.status,
        metrics: report.metrics,
      }),
    );
    if (report.status !== "completed")
      throw new Error(
        `Implementation ${profile} did not complete; evidence retained`,
      );
  }
if (only === "all" || only === "review")
  for (const target of profiles)
    for (const profile of profiles) {
      if (selectedProfile && selectedProfile !== profile) continue;
      if (selectedTarget && selectedTarget !== target) continue;
      const root = join(worktrees, `r${round}-${target}`);
      const implementation = join(evidence, `r${round}-implement-${target}`);
      const before = await snapshot(root, implementation);
      const output = join(evidence, `r${round}-review-${profile}-of-${target}`);
      const prompt = `Review the changes in this worktree for the following request:\n${feature}\nReport bugs or missing requirements with file and line references. Do not modify the implementation.`;
      console.log(
        JSON.stringify({
          event: "start",
          round,
          task: "review",
          profile,
          target,
          at: new Date().toISOString(),
        }),
      );
      const report = await runSession({
        root,
        output,
        profile,
        provider,
        roleScoped: provider === "claude",
        prebindLanguages: true,
        prompt:
          prompt +
          (profile === "language" && languageGuidance
            ? `\n${languageGuidance}`
            : ""),
      });
      const after = await snapshot(root, implementation);
      if (after.patchSha256 !== before.patchSha256)
        throw new Error("Read-only review changed implementation");
      console.log(
        JSON.stringify({
          event: "complete",
          round,
          task: "review",
          profile,
          target,
          status: report.status,
          metrics: report.metrics,
        }),
      );
    }
const summaries = [];
for (const name of await readdir(evidence)) {
  if (!(await stat(join(evidence, name))).isDirectory()) continue;
  try {
    const report = JSON.parse(
      await readFile(join(evidence, name, "report.json"), "utf8"),
    );
    summaries.push({ name, status: report.status, ...report.metrics });
  } catch {
    /* Unfinished runs retain their input/failure evidence. */
  }
}
await writeFile(
  join(evidence, "metrics.json"),
  JSON.stringify(summaries, null, 2),
);
