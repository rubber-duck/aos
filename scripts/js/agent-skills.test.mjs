import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { connect, host } from "./semantic-transport.mjs";

const { outputFiles } = await build({
  stdin: {
    contents:
      'export { Skills } from "./skills"; export { Review } from "./review";',
    resolveDir: "packages/agent-runtime",
  },
  alias: {
    "@aos/agent-tools": "./packages/agent-tools/index.ts",
    "@aos/process": "./packages/os-process/index.ts",
    "@aos/filesystem": "./packages/filesystem/index.ts",
    "@aos": "./packages/aos/index.ts",
  },
  bundle: true,
  format: "esm",
  write: false,
});
const { Skills, Review } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);
const actor = "aos-build-actor";
const app = "aos-build-application";
const custom = {
  name: "test-guide",
  description: "For testing.",
  instructions: "Run the checks.",
  resources: { "examples/a.txt": "local text" },
};

test("a session advertises summaries, expands explicit names once and keeps resources lazy", () => {
  const skills = new Skills();
  const { skills: list } = skills.call("aos_list_skills", {});
  assert.deepEqual(
    list.map((s) => s.name),
    [actor, app],
  );
  for (const entry of list) {
    assert.deepEqual(Object.keys(entry), ["name", "description"]);
    assert.ok(skills.instructions.includes(entry.description));
  }
  const guide = skills.call("aos_read_skill", { name: actor });
  assert.ok(!skills.instructions.includes(guide.instructions));
  assert.deepEqual(guide.resources, ["assets/package.json", "assets/index.ts"]);
  const blocks = skills.forPrompt(
    "Use $aos-build-actor, then $aos-build-actor!",
  );
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0].text.includes(guide.instructions));
  assert.ok(!blocks[0].text.includes("export default defineActor"));
  assert.deepEqual(
    skills.forPrompt(
      "aos-build-actor $aos-build-actor-new old$aos-build-actor $unknown",
    ),
    [],
  );
});
test("launchers can select, extend and disable skills without cross-session reads", () => {
  const skills = new Skills([app, custom]);
  const read = (name, resource) =>
    skills.call("aos_read_skill", { name, resource });
  assert.equal(read(custom.name, "examples/a.txt").text, "local text");
  assert.throws(() => read(actor), /Unknown skill/);
  assert.equal(skills.forPrompt("$aos-build-actor $test-guide").length, 1);
  for (const path of [
    "../index.ts",
    "/etc/passwd",
    "__proto__",
    "constructor",
    "toString",
    null,
  ]) {
    assert.throws(() => read(custom.name, path), /Unknown skill resource/);
  }
  const disabled = new Skills([]);
  assert.deepEqual(disabled.tools, []);
  assert.equal(disabled.instructions, "");
  assert.deepEqual(disabled.forPrompt("$aos-build-application"), []);
  assert.throws(() => disabled.call("aos_list_skills", {}), /disabled/);
});
test("provider skill selection preserves the Chat and language-only tool boundaries", async () => {
  for (const provider of ["codex", "claude", "agy", "muse"]) {
    const open = async (toolProfile, skills) => {
      const review = new Review(provider);
      await review.open({
        address: "/local/" + provider + "/1",
        options: { toolProfile, skills, access: "/local/_auth" },
      });
      return review;
    };
    const chat = await open("chat", [custom]);
    const names = chat.menu.map((t) => t.name);
    const expected = [
      "aos_discover",
      "aos_find",
      "aos_describe",
      "aos_send",
      "aos_list_roles",
      "aos_request_role",
      "aos_role_status",
      "aos_list_skills",
      "aos_read_skill",
    ];
    if (chat.hasDeveloperTools) expected.push("aos_update_work");
    assert.deepEqual(names.sort(), expected.sort());
    assert.match(chat.config.instructions, /test-guide/);
    assert.ok(!chat.config.instructions.includes(actor));
    for (const session of [
      await open("chat", []),
      await open("language-only", [custom]),
    ]) {
      assert.ok(!session.menu.some((t) => t.name.includes("skill")));
      assert.deepEqual(session.skills.forPrompt("$test-guide"), []);
    }
  }
});
test("fail closed on malformed, conflicting or oversized definitions", () => {
  for (const selection of [
    null,
    "not-a-list",
    ["unknown"],
    [actor, actor],
    [custom, custom],
    [{ ...custom, name: app }],
    [{ ...custom, name: "../test" }],
    [{ ...custom, resources: { "../secret": "oops" } }],
    [{ ...custom, instructions: "λ".repeat(8193) }],
    [{ ...custom, resources: { file: 123 } }],
    [
      {
        ...custom,
        resources: Object.fromEntries(
          [1, 2, 3, 4].map((i) => ["file" + i, "x".repeat(65536)]),
        ),
      },
    ],
  ])
    assert.throws(() => new Skills(selection));
});
test("the actor skill starter publishes, runs under scoped authority and rejects invalid increments", {
  timeout: 90000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-skill-"));
  let runtime, client;
  try {
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      join(root, "state"),
      "--mode",
      "serve-fixture",
      ...[
        "@rust",
        "@python",
        "@ipp",
        "@typescript",
        "@aos/voice",
        "@aos/claude",
        "@aos/agy",
        "@aos/muse",
        "@aos/codex",
        "@aos/agent-runtime",
        "@aos/agent-tools",
      ].flatMap((name) => ["--exclude-package", name]),
    ]);
    client = await connect(runtime.endpoint);
    const skills = new Skills();
    const read = (resource) =>
      skills.call("aos_read_skill", { name: actor, resource }).text;
    const manifest = JSON.parse(read("assets/package.json"));
    const { builds } = await client.call("/js/_packages", "packages.publish", {
      package: { manifest, modules: { "./index.ts": read("assets/index.ts") } },
    });
    const address = "/js/tally";
    const launch = await client.call("/js/_packages", "packages.spawn", {
      address,
      name: manifest.name,
      version: manifest.version,
      authority: "scoped",
    });
    assert.ok(builds.includes(launch.build));
    const add = (amount) => client.call(address, "tally.add", { amount });
    assert.deepEqual(await add(2), { count: 2 });
    await assert.rejects(add(0));
    assert.deepEqual((await client.call(address, "get-state")).state, {
      count: 2,
    });
    assert.deepEqual(await add(3), { count: 5 });
  } finally {
    client?.close();
    if (runtime) await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
