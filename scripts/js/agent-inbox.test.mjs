import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect, host } from "./semantic-transport.mjs";

import { publishWorker } from "./agent-worker-fixture.mjs";

async function until(check) {
  for (let i = 0; i < 500; i++) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Missing expected worker or review event");
}
test("Native agents prioritize replies, interrupt where supported and wake the original review", {
  timeout: 240000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-pause-"));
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
      ...["@rust", "@python", "@ipp", "@typescript", "@aos/voice"].flatMap(
        (n) => ["--exclude-package", n],
      ),
    ]);
    client = await connect(runtime.endpoint);
    const registry = "/js/_packages";
    await publishWorker(client);
    for (const address of ["/js/worker", "/js/other"]) {
      await client.call(registry, "packages.spawn", {
        name: "@test/inbox-worker",
        version: "1.0.0",
        address,
      });
    }
    let count = 0;
    for (const provider of ["agy", "muse", "codex", "claude"]) {
      const address = "/js/" + provider;
      await client.call(registry, "packages.spawn", {
        name: "@aos/" + provider,
        version: "^1.0.0",
        address,
        options: {
          filesystem: "/js/filesystem",
          processService: "/js/os/process",
        },
      });
      await client.call(address + "/_events", "subscribe");

      const completion = (id) =>
        client.events.filter(
          (e) =>
            e.message.type === "review-complete" &&
            e.message.payload.request === id,
        );
      for (const mode of ["active", "idle"]) {
        const previous = (await client.call("/js/worker", "get-state")).state
          .marked;
        const accepted = await client.call(address, "review", {
          prompt: "delegate-" + mode,
        });
        const phases = (kind) =>
          client.events.filter(
            (e) =>
              e.causation === accepted.request &&
              e.message.payload.phase === provider + "." + kind,
          );
        if (mode === "active") {
          await until(async () => {
            const early = completion(accepted.request)[0];
            assert.ok(
              !early,
              provider +
                " completed before marker: " +
                JSON.stringify(early?.message.payload),
            );
            return (
              (await client.call("/js/worker", "get-state")).state.marked ===
              previous + 1
            );
          });
          assert.equal(
            (await client.call("/js/other", "get-state")).state.blocked,
            true,
          );
          const since = client.events.length;
          await client.call("/js/worker", "unblock", { answer: "ordinary" });
          await until(() =>
            client.events
              .slice(since)
              .some(
                (e) =>
                  e.message.payload.phase === provider + ".inbox-queued" &&
                  e.message.payload.data.sender === "/js/worker",
              ),
          );
          assert.equal(phases("resumed").length, 0);
          assert.equal(completion(accepted.request).length, 0);
          await client.call("/js/other", "unblock", { answer: "urgent" });
        } else {
          count++;
          await until(
            async () =>
              (await client.call("/js/worker", "get-state")).state.count ===
              count,
          );
          await until(() => phases("waiting").length);
          assert.equal(completion(accepted.request).length, 0);
          await client.call("/js/worker", "release", {
            answer: "normal final",
          });
        }
        const result = await until(() => completion(accepted.request)[0]);
        assert.equal(
          result.message.payload.status,
          "completed",
          JSON.stringify(result.message.payload),
        );
        assert.equal(
          result.message.payload.text,
          mode === "active" ? "urgent ordinary" : "normal final",
        );
        assert.equal(
          (await client.call(address, "work.get", { id: accepted.request }))
            .status,
          "completed",
        );
        assert.equal(completion(accepted.request).length, 1);
        const gen = phases("resumed");
        assert.ok(gen.length);
        assert.ok(
          gen.every(
            (e) =>
              e.message.payload.data.previousStopReason ===
                (mode === "active" && provider !== "agy"
                  ? "cancelled"
                  : "end_turn") &&
              e.message.payload.data.interruptRequested ===
                (mode === "active" && provider !== "agy"),
          ),
        );
        assert.deepEqual(
          phases("tool-request").map((e) => e.message.payload.data.tool),
          mode === "active"
            ? ["aos_send", "aos_send", "aos_send"]
            : ["aos_send"],
        );
      }
      // Revoke the retained original review while the provider is between generations.
      const auth = "/js/_auth";
      const { authorization } = await client.call(
        "/js/_registry",
        "registry.describe",
        { address },
      );
      const resource = authorization.resource;
      const role = await client.call(auth, "auth.roles.publish", {
        name: `pause-${provider}`,
        permissions: [
          { resourceType: resource.resourceType, action: "review" },
        ],
        expectedRevision: 0,
      });
      await client.call(auth, "auth.roles.activate", {
        role: role.id,
        revision: 1,
        expectedActiveRevision: null,
      });
      const binding = await client.call(auth, "auth.roles.assign", {
        expectedRevision: 1,
        role: role.id,
        subject: "semantic-test:1",
        scope: { kind: "resource", id: resource.id, descendants: false },
      });
      const cancelled = await client.call(address, "review", {
        prompt: "delegate-idle",
      });
      count++;
      await until(() =>
        client.events.some(
          (e) =>
            e.causation === cancelled.request &&
            e.message.payload.phase === provider + ".waiting",
        ),
      );
      const revoked = await client.call(auth, "auth.roles.revoke", {
        binding: binding.id,
        mode: "running",
      });
      assert.ok(revoked.cancellationRequested > 0);
      const stopped = await until(() =>
        client.events.find(
          (e) =>
            e.message.type === "review-complete" &&
            e.message.payload.request === cancelled.request,
        ),
      );
      assert.equal(stopped.message.payload.status, "cancelled");
      await client.call("/js/worker", "release", { answer: "late" });
      assert.equal(
        (await client.call(address, "work.get", { id: cancelled.request }))
          .status,
        "cancelled",
      );
    }
  } finally {
    client?.close();
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
