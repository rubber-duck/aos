// A running host with packages in a local git repository, and an operator who
// links them with the installed program and looks at them with git.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { connect } from "./semantic-transport.mjs";

const run = promisify(execFile);
const program = "target/debug/aos-native";
const source = (name, version, text, dependencies) => ({
  manifest: {
    manifestVersion: 1,
    name,
    version,
    description: "Git store fixture",
    exports: { ".": "./index.ts" },
    dependencies,
  },
  modules: { "./index.ts": text },
});
const base = (version, value) =>
  source("@test/base", version, `export const value = ${value};\n`, {});
const app = (version, range, type) =>
  source(
    "@test/app",
    version,
    `import { defineActor, message } from "@aos";
import { value } from "@test/base";
const kept: ${type} = value;
export default defineActor({
  description: {
    actorType: "git-store-probe",
    description: "Answers with the value of its dependency",
    messages: { ask: message(["incoming"], "Ask"), result: message(["outgoing"], "Result") },
  },
  initialState: {},
  async receive(m, ctx) {
    if (m.message.type === "ask") await ctx.reply(m, "result", { kept });
  },
});
`,
    { "@aos": "^2.0.0", "@test/base": range },
  );

test("linked packages are published into a git repository and survive a killed host", {
  timeout: 120000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-packages-git-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const catalog = join(state, "packages/catalog.json");
  const repository = join(state, "packages/repositories/apps.git");
  const git = async (...args) =>
    (await run("git", ["-C", repository, ...args])).stdout.trim();
  const list = async () =>
    (await run(program, ["packages", "list", "--state", state])).stdout;

  let child;
  t.after(() => child?.kill("SIGKILL"));
  const start = async () => {
    child = spawn(
      program,
      [
        "js",
        "--state",
        state,
        "--root",
        process.cwd(),
        "--mode",
        "serve-fixture",
        "--shutdown-on-stdin",
        // This needs only @aos. Compiling the rest takes most of the startup.
        ...[
          "@rust",
          "@python",
          "@typescript",
          "@ipp",
          "@aos/voice",
          "@aos/agy",
          "@aos/muse",
          "@aos/codex",
          "@aos/claude",
          "@aos/agent-runtime",
          "@aos/agent-tools",
          "@aos/code-editor",
          "@aos/filesystem",
          "@aos/process",
          "@aos/counter",
        ].flatMap((name) => ["--exclude-package", name]),
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    child.stdin.on("error", () => {});
    const stopped = once(child, "exit");
    for await (const line of createInterface({ input: child.stdout })) {
      const { endpoint } = JSON.parse(line);
      if (endpoint) {
        const peer = await connect(endpoint);
        const publish = (payload) =>
          peer.call("/js/_packages", "packages.publish", payload);
        return { peer, publish, stopped };
      }
    }
    throw new Error("The host stopped during startup");
  };
  const stop = async ({ peer, stopped }) => {
    peer.close();
    child.stdin.end();
    await stopped;
  };
  const ask = async ({ peer }, address, version) => {
    await peer.call("/js/_packages", "packages.spawn", {
      name: "@test/app",
      version,
      address,
    });
    return (await peer.call(address, "ask")).kept;
  };

  let host = await start();
  await host.publish({ package: base("1.0.0", 1) });
  await host.publish({ package: app("1.0.0", "^1.0.0", "number") });
  assert.equal(await ask(host, "/js/first", "1.0.0"), 1);
  await stop(host);

  const link = [
    ...["packages", "link", "--state", state, "--repository", "apps"],
    ...["--author-name", "Test", "--author-email", "test@example.invalid"],
    ...["--package", "@test/base=libraries/base", "--package", "@test/app=app"],
  ];
  await run(program, link);
  await assert.rejects(run(program, link), /already in repository apps/);
  await assert.rejects(
    run(program, [...link.slice(0, -4), "--package", "@aos=aos"]),
    /@aos comes with AOS/,
  );
  assert.match(await list(), /^@test\/app@1\.0\.0\t.*\tgit apps app /m);

  // The application needs the new version of its dependency.
  host = await start();
  // Concurrent requests after a restart should find the same publication
  // even when one uses a range and another launches a real actor.
  const before = statSync(catalog, { bigint: true });
  const build = (version) =>
    host.peer.call("/js/_packages", "packages.build", {
      name: "@test/app",
      version,
    });
  const [exact, ranged, value] = await Promise.all([
    build("1.0.0"),
    build("^1.0.0"),
    ask(host, "/js/linked", "1.0.0"),
  ]);
  assert.equal(value, 1);
  assert.equal(ranged.build, exact.build);
  const after = statSync(catalog, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);

  // Several programs compile one after another. Meanwhile the host serves a
  // saved build and answers for other actors.
  const names = Array.from({ length: 6 }, (_, n) => `@test/program-${n}`);
  let compiling = true;
  const publication = host
    .publish({
      packages: names.map((name) => source(name, "1.0.0", "export {};\n", {})),
    })
    .finally(() => {
      compiling = false;
    });
  for (let n = 0; n < 5; n++) {
    await host.peer.call("/js/_packages", "packages.artifact", {
      build: exact.build,
    });
    await host.peer.call("/js/_registry", "health");
    assert.ok(compiling, `answer ${n} came after the compilation`);
  }
  for (const build of (await publication).builds)
    await host.peer.call("/js/_packages", "packages.artifact", { build });

  const second = [
    app("2.0.0", "^2.0.0", "string"),
    base("2.0.0", '"password-free"'),
  ];
  await assert.rejects(host.publish({ package: second[0] }));
  const published = await host.publish({
    packages: second,
    note: "Use text everywhere.",
  });
  assert.deepEqual(published.packages, ["@test/app@2.0.0", "@test/base@2.0.0"]);
  assert.equal(await ask(host, "/js/second", "2.0.0"), "password-free");
  assert.equal(
    await git("log", "-1", "--format=%B", "main"),
    "Publish @test/app 2.0.0 and @test/base 2.0.0\n\nUse text everywhere.",
  );
  assert.equal(
    await git("show", "@test/base@2.0.0:libraries/base/index.ts"),
    second[1].modules["./index.ts"].trim(),
  );

  // Kill the host at different moments of a publication. Whatever the next
  // start finds, the catalog, the branch and the tags agree.
  const pending = join(repository, "refs/aos/pending/branch");
  const pause = (ms, value) => new Promise((r) => setTimeout(r, ms, value));
  let commits = 2;
  for (const [n, moment] of [
    "answered",
    "checking",
    "committed",
    "saved",
  ].entries()) {
    const version = `2.0.${n + 1}`;
    const { ino } = statSync(catalog);
    const answer = host.publish({ package: base(version, `"${n}"`) }).then(
      () => true,
      () => false,
    );
    if (moment === "answered") assert.equal(await answer, true);
    else if (moment === "checking") await pause(50);
    else {
      while (!existsSync(pending)) await pause(1);
      // The next step takes a few milliseconds, so look without a break.
      if (moment === "saved") while (statSync(catalog).ino === ino);
    }
    child.kill("SIGKILL");
    await host.stopped;
    const confirmed = await Promise.race([answer, pause(200, false)]);
    host.peer.close();
    t.diagnostic(
      `${moment}: ${existsSync(pending) ? "unfinished" : "nothing left"}`,
    );
    host = await start();
    const refs = (await git("for-each-ref", "--format=%(refname)")).split("\n");
    const exists = (await list()).includes(`@test/base@${version}\t`);
    if (confirmed || moment === "saved") assert.ok(exists, moment);
    assert.equal(refs.includes(`refs/tags/@test/base@${version}`), exists);
    assert.ok(!refs.some((name) => name.includes("pending")), refs.join(" "));
    if (exists) {
      commits++;
      assert.equal(
        await git("rev-parse", "main"),
        await git("rev-parse", `@test/base@${version}^{commit}`),
      );
    }
  }
  assert.equal(await git("rev-list", "--count", "main"), String(commits));
  await git("fsck", "--strict");
  assert.match(await ask(host, "/js/last", "2.0.0"), /^\d$/);
  await stop(host);
});
