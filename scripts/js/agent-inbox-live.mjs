// Run deliberately against the operator's signed-in CLI(s) using synthetic tasks.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishWorker } from "./agent-worker-fixture.mjs";
import { connect, host } from "./semantic-transport.mjs";

const supported = ["codex", "claude", "agy", "muse"];
const providers = process.argv.length > 2 ? process.argv.slice(2) : supported;
assert.ok(
  providers.every((p) => supported.includes(p)),
  "Unknown provider",
);
const root = await mkdtemp(join(tmpdir(), "aos-live-inbox-"));
let runtime, client;
async function check(provider, mode) {
  const interrupt = mode === "active" && provider !== "agy";
  const agent = "/js/" + provider,
    worker = "/js/worker-" + provider;
  const before = (await client.call(worker, "get-state")).state.count;
  const answer = randomUUID();
  const args = {
    to: worker,
    type: "review",
    payload: { prompt: "hold" },
    expectReply: true,
    priority: mode === "active" ? "urgent" : "normal",
  };
  const instruction =
    "Call aos_send now with " +
    JSON.stringify(args) +
    ". " +
    (mode === "active"
      ? "While waiting, draft a long explanation of the distinction between dispatch and completion. Stop drafting the instant a reply arrives."
      : "Reply SENT and end your turn immediately.") +
    " End a turn on review-accepted. On review-complete, discard the draft. Your entire final response must consist only of the UUID in message.payload.text, with no prose or formatting.";
  const { request } = await client.call(agent, "review", {
    prompt: instruction,
  });
  const deadline = Date.now() + 150000;
  let released = false;
  while (Date.now() < deadline && client.connected) {
    const events = client.events.filter((e) => e.causation === request);
    const completion = client.events.find(
      (e) =>
        e.message.type === "review-complete" &&
        e.message.payload.request === request,
    )?.message.payload;
    if (completion) {
      assert.equal(completion.status, "completed", completion.error);
      assert.equal(
        completion.text.trim(),
        answer,
        provider + " lost the worker reply",
      );
      const resumes = events
        .filter((e) => e.message.payload.phase === provider + ".resumed")
        .map((e) => e.message.payload.data);
      assert.ok(
        resumes.some(
          (r) =>
            r.previousStopReason === (interrupt ? "cancelled" : "end_turn") &&
            r.interruptRequested === interrupt,
        ),
      );
      console.log(JSON.stringify({ provider, mode, verified: true, resumes }));
      return;
    }
    const waiting = events.some(
      (e) => e.message.payload.phase === provider + ".waiting",
    );
    if (
      !released &&
      (mode === "active" || waiting) &&
      (await client.call(worker, "get-state")).state.count > before
    ) {
      await client.call(worker, "release", { answer });
      released = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw Error(provider + " " + mode + " did not complete");
}
try {
  runtime = await host([
    "js",
    "--root",
    root,
    "--state",
    join(root, "state"),
    "--mode",
    "serve",
    ...[
      "@rust",
      "@python",
      "@ipp",
      "@typescript",
      "@aos/voice",
      ...supported
        .filter((p) => !providers.includes(p))
        .map((p) => "@aos/" + p),
    ].flatMap((n) => ["--exclude-package", n]),
  ]);
  client = await connect(runtime.endpoint);
  await publishWorker(client);
  for (const provider of providers) {
    for (const [name, address] of [
      ["@test/inbox-worker", "/js/worker-" + provider],
      ["@aos/" + provider, "/js/" + provider],
    ]) {
      await client.call("/js/_packages", "packages.spawn", {
        name,
        version: "^1.0.0",
        address,
        options: { processService: "/js/os/process" },
      });
    }
    await client.call("/js/" + provider + "/_events", "subscribe");
    for (const mode of ["active", "idle"]) await check(provider, mode);
  }
} finally {
  client?.close();
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
}
