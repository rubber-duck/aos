import { appendFileSync, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { connect, host } from "./semantic-transport.mjs";
import { reviewRoles } from "./review-roles.mjs";

/** One fresh subscription session, through the real native actor transport. */
export async function runSession({
  root,
  output,
  prompt,
  profile = "fs",
  writable = false,
  fixture = false,
  roleScoped = false,
  provider = "codex",
  model,
  moduleSources,
  prebindLanguages = !roleScoped,
  processProfiles = {
    node: "node",
    npm: "npm",
    python: existsSync(resolve(root, ".venv/bin/python"))
      ? resolve(root, ".venv/bin/python")
      : "python3",
    shell: "bash",
  },
}) {
  if (!["fs", "language", "language-only", "module-editor"].includes(profile))
    throw new Error("Unknown benchmark profile");
  if (profile === "module-editor" && (!moduleSources || roleScoped))
    throw new Error(
      "The native module benchmark requires a draft and its benchmark adapter",
    );
  if (profile === "language-only" && !roleScoped)
    throw new Error("Language-only runs require scoped authorization");
  if (!["codex", "claude"].includes(provider))
    throw new Error("Unknown agent provider");
  const address = `/js/${provider}`;
  const excludedPackages =
    ["fs", "module-editor"].includes(profile) && !roleScoped
      ? ["@rust", "@python", "@typescript"]
      : [];
  await mkdir(output, { recursive: true });
  await writeFile(
    resolve(output, "input.json"),
    JSON.stringify(
      {
        root,
        prompt,
        profile,
        writable,
        fixture,
        roleScoped,
        provider,
        model,
        processProfiles,
        excludedPackages,
        harness: "full-aos-v2",
      },
      null,
      2,
    ),
  );
  const started = performance.now();
  let runtime, client, requested, completed;
  let eventIndex = 0;
  const eventLog = [];
  const saveEvents = () => {
    const added = (client?.events.slice(eventIndex) ?? []).map((message) => ({
      elapsedMs: performance.now() - started,
      message,
    }));
    eventLog.push(...added);
    if (added.length)
      appendFileSync(
        resolve(output, "events.jsonl"),
        `${added.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      );
    eventIndex = client?.events.length ?? 0;
  };
  try {
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      resolve(output, "state"),
      "--mode",
      fixture ? "serve-fixture" : "serve",
      ...(writable ? ["--writable"] : []),
      ...Object.entries(processProfiles).flatMap(([name, program]) => [
        "--process-profile",
        `${name}=${program}`,
      ]),
      ...excludedPackages.flatMap((name) => ["--exclude-package", name]),
    ]);
    client = await connect(runtime.endpoint);
    const roles = roleScoped
      ? await reviewRoles(client, profile, { writable })
      : null;
    const languages = [];
    const moduleBenchmark =
      profile === "module-editor" &&
      (await import("../benchmarks/native-editor-project.mjs"));
    if (moduleBenchmark)
      languages.push(
        await moduleBenchmark.openNativeProject(client, moduleSources),
      );
    if (
      (profile === "language" && prebindLanguages) ||
      profile === "language-only"
    ) {
      if (!roleScoped)
        await client.call("/js/_packages", "packages.spawn", {
          name: "@typescript",
          version: "^1.0.0",
          address: "/js/typescript",
          options: {
            processService: "/js/os/process",
            filesystem: "/js/filesystem",
          },
        });
      languages.push({
        language: "typescript",
        factory: "/js/typescript",
        project: ".",
      });
    }
    const spawned = await client.call("/js/_packages", "packages.spawn", {
      name: `@aos/${provider}`,
      version: "^1.0.0",
      address,
      ...(roles ? { authority: roles.authority, grants: roles.grants } : {}),
      options: {
        processService: "/js/os/process",
        ...(["language-only", "module-editor"].includes(profile)
          ? {}
          : { filesystem: "/js/filesystem" }),
        ...(model ? { model } : {}),
        toolProfile: profile === "language-only" ? "language-only" : "full",
        fixture,
        readOnly: !writable,
        captureTrace: true,
        languages,
        hookPath: resolve("scripts/codex/deny-tools.mjs"),
      },
    });
    if (roles && profile !== "language-only")
      await roles.grantInboxRegistration(spawned.actor);
    const authorization = roles ? await roles.inspect(spawned.actor) : null;
    if (authorization)
      await writeFile(
        resolve(output, "authorization.json"),
        JSON.stringify(authorization, null, 2),
      );
    for (const actor of [address, "/js/filesystem"])
      for (const outbox of ["_events", "_state-changes"])
        await client.call(`${actor}/${outbox}`, "subscribe");
    requested = performance.now();
    const accepted = await client.call(address, "review", { prompt });
    while (true) {
      saveEvents();
      const completion = client.events.find(
        (e) =>
          e.message?.type === "review-complete" &&
          e.message.payload.request === accepted.request,
      );
      if (completion) {
        completed = performance.now();
        const report = await collectSessionReport({
          client,
          address,
          output,
          report: {
            completion: completion.message.payload,
            metrics: {
              setupMs: requested - started,
              taskMs: completed - requested,
              totalMs: completed - started,
            },
            environment: {
              harness: "full-aos-v2",
              processProfiles,
              excludedPackages,
              roleScoped,
              provider,
            },
            authorization,
            trace: [],
          },
        });
        // The full administrative catalog grows with process/policy history.
        // Preserve the initial role audit and recheck only the relevant decisions.
        if (roles) {
          report.authorization.finalLanguageAccess =
            await roles.checkLanguageAccess(spawned.actor);
          if (roles.checkRestrictedAccess)
            report.authorization.finalRestrictedAccess =
              await roles.checkRestrictedAccess(spawned.actor);
        }
        saveEvents();
        await writeFile(
          resolve(output, "report.json"),
          JSON.stringify(report, null, 2),
        );
        await writeFile(resolve(output, "answer.txt"), report.text ?? "");
        if (moduleBenchmark)
          await moduleBenchmark.captureNativeProject(client, output);
        return report;
      }
      if (!client.connected) throw new Error("AOS host connection closed");
      await new Promise((r) => setTimeout(r, 100));
    }
  } catch (error) {
    await writeFile(
      resolve(output, "failure.json"),
      JSON.stringify(
        { error: String(error), elapsedMs: performance.now() - started },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    saveEvents();
    await writeFile(resolve(output, "events.json"), JSON.stringify(eventLog));
    client?.close();
    if (runtime) await runtime.close();
  }
}

/** Journal each exported page before asking for another; retain completion on failure. */
export async function collectSessionReport({
  client,
  address,
  output,
  report,
}) {
  const save = () =>
    writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2));
  report.export = { complete: false, nextOffset: 0 };
  await save();
  let offset = 0;
  do {
    const value = await client.call(address, "session-report", { offset });
    const page = JSON.parse(await client.stream(value.stream));
    appendFileSync(
      resolve(output, "report-pages.jsonl"),
      `${JSON.stringify({ offset, page })}\n`,
    );
    if (offset === 0) {
      Object.assign(report, { ...page, trace: [] });
      Object.assign(report.metrics, report.toolMetrics, {
        tokens: report.usage?.total ?? null,
        allToolCalls:
          (report.toolMetrics.toolCalls ?? 0) +
          (report.toolMetrics.nativeHelperCalls ?? 0),
      });
      await writeFile(resolve(output, "answer.txt"), report.text ?? "");
    }
    report.trace.push(...page.trace);
    offset = page.nextOffset;
    report.export.nextOffset = offset;
    if (
      report.export.nextOffset !== null &&
      report.trace.length === page.trace.length
    )
      await save();
  } while (offset !== null);
  report.export.complete = true;
  await save();
  return report;
}
