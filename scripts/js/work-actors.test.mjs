import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect, host } from "./semantic-transport.mjs";
import { reviewRoles } from "./review-roles.mjs";

async function until(check) {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Work observation did not reach expected state");
}

test("Codex and Claude persist work across tasks and host restart through real observation", {
  timeout: 240000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "aos-work-"));
  let runtime, client;
  const ids = new Map();
  const setup = async () => {
    runtime = await host([
      "js",
      "--root",
      directory,
      "--state",
      join(directory, "state"),
      "--mode",
      "serve-fixture",
      ...["@rust", "@python", "@ipp", "@aos/voice"].flatMap((n) => [
        "--exclude-package",
        n,
      ]),
    ]);
    client = await connect(runtime.endpoint);
    const roles = await reviewRoles(client, "fs");
    for (const provider of ["codex", "claude"])
      await client.call("/js/_packages", "packages.spawn", {
        name: `@aos/${provider}`,
        version: "^1.0.0",
        address: `/js/${provider}`,
        authority: roles.authority,
        grants: roles.grants,
        options: {
          fixture: true,
          processService: "/js/os/process",
          filesystem: "/js/filesystem",
        },
      });
  };
  try {
    await writeFile(
      join(directory, "main.ts"),
      "export function answer() { return 42; }\n",
    );
    await setup();
    for (const provider of ["codex", "claude"]) {
      const address = `/js/${provider}`;
      for (const feed of ["_state-changes", "_events"])
        await client.call(`${address}/${feed}`, "subscribe");
      const snapshot = await client.call(address, "get-state");
      const first = await client.call(address, "review", {
        prompt: "work-fixture:first",
      });
      await until(() =>
        client.events.find(
          (e) =>
            e.message?.type === "review-complete" &&
            e.message.payload.request === first.request,
        ),
      );
      const done = await client.call(address, "work.get", {
        id: first.request,
      });
      assert.equal(done.status, "completed");
      assert.match(done.summary, /returns 42/);
      assert.equal(done.summarySource, "provider-output");
      assert.equal(done.lastOperation.tool, "read_file");
      assert.equal(done.lastOperation.status, "succeeded");
      const completedEvent = await until(() =>
        client.events.find(
          (e) =>
            e.from?.address.endsWith(`/${provider}`) &&
            e.message?.type === "activity" &&
            e.message.payload.phase === "work.completed" &&
            e.message.payload.data.workId === first.request,
        ),
      );
      assert.equal(completedEvent.causation, first.request);
      const second = await client.call(address, "review", {
        prompt: "failed-work-fixture:second",
      });
      await until(() =>
        client.events.find(
          (e) =>
            e.message?.type === "review-complete" &&
            e.message.payload.request === second.request,
        ),
      );
      assert.equal(
        (await client.call(address, "work.get", { id: second.request })).status,
        "failed",
      );
      assert.equal(
        (await client.call(address, "work.get", { id: first.request })).summary,
        done.summary,
      );
      const held = await client.call(address, "review", {
        prompt: "hold-work-fixture:third",
      });
      await until(
        async () =>
          (await client.call(address, "get-state")).state.work?.lastOperation
            ?.status === "succeeded",
      );
      const queued = await client.call(address, "review", {
        prompt: "work-fixture:queued",
      });
      const live = await client.call(address, "get-state");
      assert.equal(
        live.state.work.id,
        held.request,
        "queued work must not replace running work",
      );
      assert.equal(live.state.work.status, "running");
      assert.equal(live.state.work.summarySource, "agent");
      assert.match(live.state.work.summary, /Located the answer/);
      assert.equal(live.state.workHistory.active, 2);
      assert.equal((await client.call(address, "health")).status, "ok");
      assert.equal(
        (await client.call(address, "work.get", { id: queued.request })).status,
        "queued",
      );
      const page = await client.call(address, "work.list", { limit: 1 });
      assert.equal(page.items[0].id, queued.request);
      assert.equal(page.nextOffset, 1);
      // Reconstruct the compact view solely from observed deltas.
      await until(() =>
        client.events.some(
          (e) =>
            e.from?.address.endsWith(`/${provider}`) &&
            e.message?.type === "state-changed" &&
            e.message.payload.revision === live.revision,
        ),
      );
      let revision = snapshot.revision;
      const view = structuredClone(snapshot.state);
      const deltas = client.events
        .filter(
          (e) =>
            e.from?.address.endsWith(`/${provider}`) &&
            e.message?.type === "state-changed",
        )
        .map((e) => e.message.payload)
        .filter((d) => d.revision > revision && d.revision <= live.revision);
      for (const delta of deltas) {
        assert.equal(delta.baseRevision, revision);
        assert.equal(
          delta.set.records,
          undefined,
          "history is never re-emitted in state",
        );
        Object.assign(view, delta.set);
        for (const key of delta.remove) delete view[key];
        revision = delta.revision;
      }
      assert.deepEqual(view, live.state);
      assert.ok(
        client.events.some(
          (e) =>
            e.from?.address.endsWith(`/${provider}`) &&
            e.message?.type === "activity" &&
            e.message.payload.phase === "work.progress",
        ),
      );
      ids.set(provider, {
        first: first.request,
        held: held.request,
        queued: queued.request,
        nativeSession: (await client.call(address, "get-state")).state
          .nativeSession,
      });
    }
    client.close();
    await runtime.close();
    client = null;
    runtime = null;
    await setup();
    for (const [provider, saved] of ids) {
      const address = `/js/${provider}`;
      const restored = await client.call(address, "work.get", {
        id: saved.first,
      });
      assert.equal(restored.status, "completed");
      assert.equal(restored.summarySource, "harness");
      assert.doesNotMatch(
        JSON.stringify(restored),
        /work-fixture:first|returns 42/,
      );
      for (const id of [saved.held, saved.queued]) {
        const record = await client.call(address, "work.get", { id });
        assert.equal(record.status, "interrupted");
        assert.match(record.error, /not completed|not resumed/);
      }
      const state = await client.call(address, "get-state");
      assert.ok(saved.nativeSession);
      assert.equal(state.state.nativeSession, saved.nativeSession);
      assert.equal(state.state.workHistory.active, 0);
      assert.equal(state.state.phase, "idle");
    }
  } finally {
    client?.close();
    if (runtime) await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
