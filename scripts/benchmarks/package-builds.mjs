// Run from the repository root with a release binary. The same driver can
// measure an older binary against the same packages and TypeScript installation.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, host } from "../js/semantic-transport.mjs";

const binary = process.argv[2] ?? "target/release/aos-native";
const registry = "/js/_packages";
const log = (record) => console.log(JSON.stringify(record));
const now = () => performance.now();
const agents = [
  "@rust",
  "@typescript",
  "@python",
  "@ipp",
  "@aos/voice",
  "@aos/code-editor",
];
const counter = [
  ...agents,
  "@aos/agy",
  "@aos/muse",
  "@aos/codex",
  "@aos/claude",
  "@aos/agent-runtime",
  "@aos/agent-tools",
  "@aos/filesystem",
  "@aos/process",
];

async function measure(fixture, excluded, run) {
  const root = await mkdtemp(join(tmpdir(), "aos-build-"));
  const state = join(root, "state");
  const path = join(state, "packages/catalog.json");
  try {
    for (const phase of ["fresh", "restart"]) {
      const start = now();
      const runtime = await host(
        [
          "js",
          "--root",
          root,
          "--state",
          state,
          "--mode",
          "serve-fixture",
          ...excluded.flatMap((name) => ["--exclude-package", name]),
        ],
        undefined,
        binary,
      );
      const ms = now() - start;
      let client;
      try {
        const original = await readFile(path, "utf8");
        const catalog = JSON.parse(original);
        const builds = Object.values(catalog.builds);
        log({
          fixture,
          phase,
          ms,
          packages: Object.keys(catalog.packages).length,
          builds: builds.length,
        });
        if (!run || phase === "fresh") continue;
        client = await connect(runtime.endpoint);
        let seq = 0;
        async function time(operation, kind, i, call) {
          const before = await stat(path);
          const t = now();
          const result = await call();
          const ms = now() - t;
          const replaced = before.ino !== (await stat(path)).ino;
          log({ fixture, operation, kind, i, ms, replaced });
          return result;
        }
        async function compare(op, named, options) {
          const pin = builds.find(
            (b) =>
              b.package === named.name &&
              b.platform === "native" &&
              b.entry.endsWith("/index.ts"),
          );
          assert.ok(pin);
          for (let i = 0; i < 10; i++) {
            for (const kind of i % 2 ? ["id", "version"] : ["version", "id"]) {
              const args = kind === "id" ? { build: pin.id } : named;
              const launch =
                op === "spawn"
                  ? { address: `/js/bench-${++seq}`, options }
                  : {};
              const result = await time(op, kind, i, () =>
                client.call(registry, `packages.${op}`, { ...args, ...launch }),
              );
              assert.equal(result.build, pin.id);
              if (op === "spawn") {
                if (options)
                  assert.equal(
                    (await client.call(result.actor, "health")).status,
                    "ok",
                  );
                else
                  assert.equal(
                    (await client.call(launch.address, "echo")).count,
                    0,
                  );
              }
            }
          }
        }
        await run({ client, compare, time });
        assert.equal(await readFile(path, "utf8"), original);
        if (fixture === "counter") await changeDependency(client, time);
      } finally {
        client?.close();
        await runtime.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Change one dependency after the warm comparisons. Publication must check
// the consumer before the next named request can reuse the new graph.
async function changeDependency(client, time) {
  function source(name, version, text, dependencies = {}) {
    return {
      manifest: {
        manifestVersion: 1,
        name,
        version,
        description: "Benchmark",
        exports: { ".": "./index.ts" },
        dependencies,
      },
      modules: { "./index.ts": text },
    };
  }
  const consumer = { name: "@bench/app", version: "1.0.0" };
  const base = (version, value) =>
    source("@bench/base", version, `export const n = ${value};`);
  await client.call(registry, "packages.publish", {
    packages: [
      base("1.0.0", 1),
      source(
        consumer.name,
        consumer.version,
        'export { n } from "@bench/base";',
        { "@bench/base": "^1.0.0" },
      ),
    ],
  });
  const get = () => client.call(registry, "packages.build", consumer);
  const old = await get();
  const published = await time("publish", "dependency", 0, () =>
    client.call(registry, "packages.publish", { package: base("1.1.0", 2) }),
  );
  const current = await time("build", "updated", 0, get);
  assert.notEqual(current.build, old.build);
  assert(published.builds.includes(current.build));
  assert.equal(
    current.graph["@bench/app@1.0.0"]["@bench/base"],
    "@bench/base@1.1.0",
  );
  const pinned = await client.call(registry, "packages.build", {
    build: old.build,
  });
  assert.deepEqual(pinned, old);
}

await measure("stock", []);
await measure("counter", counter, async ({ compare }) => {
  const named = { name: "@aos/counter", version: "1.0.1" };
  await compare("build", named);
  await compare("spawn", named);
});
await measure("agents", agents, async ({ client, compare, time }) => {
  const options = { processService: "/js/os/process", toolProfile: "chat" };
  await compare("spawn", { name: "@aos/codex", version: "^1.0.0" }, options);
  const address = "/js/codex";
  await client.call(registry, "packages.spawn", {
    name: "@aos/agent-runtime",
    version: "^1.1.0",
    address,
    export: "./factory",
    options: { ...options, provider: "codex", fixture: true },
  });
  for (let i = 0; i < 7; i++) {
    const actor = await time("session.open", "factory", i, () =>
      client.call(address, "session.open"),
    );
    assert.equal((await client.call(actor, "health")).status, "ok");
    const { bindings } = await client.call("/js/_auth", "auth.catalog", {
      subject: actor.id,
    });
    assert(bindings.length);
    assert(!bindings.some((b) => b.role === "$host::administrator"));
  }
});
