import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

function harness(record = { version: 0, value: null }) {
  const modules = new Map();
  const views = [],
    events = [];
  let failSave = false;
  const host = {
    async op(op, args) {
      if (op === "restore") return structuredClone(record);
      if (op === "checkpoint") {
        if (failSave) throw new Error("save unavailable");
        assert.equal(args.expectedVersion, record.version);
        record = structuredClone({
          version: record.version + 1,
          value: args.value,
        });
        views.push(structuredClone(args.view));
        return { version: record.version };
      }
      if (op === "view") views.push(structuredClone(args.state));
      else if (op === "event") events.push(structuredClone(args));
      return null;
    },
  };
  function load(name) {
    if (modules.has(name)) return modules.get(name).exports;
    const module = { exports: {} };
    modules.set(name, module);
    const code = ts.transpileModule(
      readFileSync(`packages/aos/${name}.ts`, "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      },
    ).outputText;
    new Function("require", "module", "exports", "__aosHost", code)(
      (path) => load(path.slice(2)),
      module,
      module.exports,
      host,
    );
    return module.exports;
  }
  const { Context, defineActor } = load("index");
  const actor = defineActor({
    description: { actorType: "test", description: "Work test", messages: {} },
    work: { retained: 2 },
    initialState: { count: 0 },
    async receive() {},
  });
  const ctx = new Context("/test/agent", {}, actor);
  return {
    ctx,
    actor,
    views,
    events,
    record: () => structuredClone(record),
    fail: (value) => {
      failSave = value;
    },
  };
}

test("work saves share state transactions and failed saves do not publish or overwrite", async () => {
  const h = harness();
  await h.ctx.restore();
  await h.ctx.work.accept("one", "Find the failure");
  await h.ctx.work.start("one");
  await Promise.all([
    h.ctx.update((s) => {
      s.count++;
    }),
    h.ctx.work.progress("one", {
      summary: "Found the failing branch",
      next: "Test the fix",
      needsInput: null,
    }),
  ]);
  assert.equal(h.ctx.state.count, 1);
  const summary = h.ctx.work.get("one");
  assert.equal(summary.summarySource, "agent");
  await h.ctx.work.operation("one", "read_file", "call-1", "succeeded");
  assert.equal(
    h.ctx.work.get("one").summaryUpdatedAt,
    summary.summaryUpdatedAt,
  );
  const before = h.record(),
    viewCount = h.views.length;
  h.fail(true);
  await assert.rejects(
    h.ctx.work.progress("one", { summary: "Must not become visible" }),
    /save unavailable/,
  );
  assert.deepEqual(h.record(), before);
  assert.equal(h.views.length, viewCount);
  assert.equal(h.ctx.work.get("one").summary, summary.summary);
  h.fail(false);
  await h.ctx.work.finish("one", "completed", { text: "The test passed." });
  const completed = h.ctx.work.get("one");
  await h.ctx.work.finish("one", "failed", { error: "A late duplicate" });
  assert.deepEqual(h.ctx.work.get("one"), completed);
  assert.equal(h.events.filter((e) => e.phase === "work.failed").length, 0);
  await h.ctx.work.accept("two", "Another task");
  await h.ctx.work.start("two");
  await h.ctx.work.accept("queued", "Waiting task");
  assert.equal(h.views.at(-1).work.id, "two");
  assert.equal(h.ctx.work.get("one").summary, "The test passed.");
  assert.equal(h.ctx.work.get("one").summarySource, "provider-output");
  assert.equal(h.views.at(-1).workHistory.active, 2);
  assert.equal(h.views.at(-1).records, undefined);
  assert.equal(h.events.filter((e) => e.phase === "work.progress").length, 1);
});

test("restart preserves outcomes and marks running and queued work interrupted", async () => {
  const h = harness();
  await h.ctx.restore();
  await h.ctx.work.accept("done", "Finished task");
  await h.ctx.work.start("done");
  await h.ctx.work.finish("done", "completed", { text: "Verified result" });
  await h.ctx.work.accept("active", "Unfinished task");
  await h.ctx.work.start("active");
  await h.ctx.work.progress("active", { summary: "A useful checkpoint" });
  await h.ctx.work.accept("queued", "Not started yet");
  const restored = harness(h.record());
  await restored.ctx.restore();
  assert.equal(restored.ctx.work.get("active").status, "interrupted");
  assert.equal(restored.ctx.work.get("active").summary, "A useful checkpoint");
  assert.equal(restored.ctx.work.get("queued").status, "interrupted");
  // The configured limit is two terminal records; the oldest is pruned explicitly.
  assert.throws(() => restored.ctx.work.get("done"), /no longer retained/);
  assert.equal(restored.ctx.work.list().pruned, 1);
  assert.equal(restored.views.at(-1).workHistory.active, 0);
  assert.equal(restored.record().value.work.records.length, 2);
});

test("history pages, bounds and old managed records remain usable", async () => {
  const h = harness({
    version: 3,
    value: { schemaVersion: 1, state: { count: 7 } },
  });
  await h.ctx.restore();
  assert.equal(h.ctx.state.count, 7);
  assert.equal(h.views.at(-1).work, null);
  await h.ctx.work.accept("a", "A");
  await h.ctx.work.start("a");
  await assert.rejects(
    h.ctx.work.progress("a", { summary: "x".repeat(1601) }),
    /at most/,
  );
  await assert.rejects(
    h.ctx.work.progress("a", { summary: "text", status: "completed" }),
    /Unsupported/,
  );
  await h.ctx.work.progress("a", {
    summary: "Need a choice",
    needsInput: "Which target?",
  });
  assert.equal(
    h.ctx.work.get("a").status,
    "running",
    "a request for input does not pretend to suspend the backend",
  );
  await h.ctx.work.finish("a", "failed", { error: "Backend disconnected" });
  await h.ctx.work.accept("b", "B");
  assert.deepEqual(
    h.ctx.work.list(0, 1).items.map((r) => r.id),
    ["b"],
  );
  assert.equal(h.ctx.work.list(0, 1).nextOffset, 1);
  assert.deepEqual(
    h.ctx.work.list(1, 1).items.map((r) => r.id),
    ["a"],
  );
  assert.throws(() => h.ctx.work.list(0, 9), /Invalid/);
  assert.ok(h.actor.description.messages["work.get"]);
});
