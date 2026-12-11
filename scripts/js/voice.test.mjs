import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewRoles } from "./review-roles.mjs";
import { connect, host } from "./semantic-transport.mjs";

async function until(check) {
  for (let i = 0; i < 250; i++) {
    const result = await check();
    if (result) return result;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Voice condition timed out");
}
test("voice discovers Codex/Claude, delegates, observes summaries, preserves history and keeps workers running on interruption", {
  timeout: 240000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "aos-voice-"));
  let runtime, client;
  try {
    await writeFile(
      join(directory, "main.ts"),
      "export function answer() { return 42; }\n",
    );
    runtime = await host([
      "js",
      "--root",
      directory,
      "--state",
      join(directory, "state"),
      "--mode",
      "serve-fixture",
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
    await client.call("/js/_packages", "packages.spawn", {
      name: "@aos/voice",
      version: "^1.0.0",
      address: "/js/voice",
      options: {
        fixture: true,
        hosts: ["/js"],
        processService: "/js/os/process",
        streamService: "/js/_streams",
        audioService: "/js/os/audio",
      },
    });
    for (const feed of ["_state-changes", "_events"])
      await client.call(`/js/voice/${feed}`, "subscribe");
    const initial = await client.call("/js/voice", "voice.status");
    assert.equal(initial.workers.length, 2);
    const delegated = [];
    for (const provider of ["codex", "claude"])
      delegated.push(
        await client.call("/js/voice", "voice.delegate", {
          address: `/js/${provider}`,
          prompt: "work-fixture:voice-review",
        }),
      );
    await until(async () => {
      const state = await client.call("/js/voice", "voice.status");
      return (
        state.workers.every((w) => w.work?.status === "completed") && state
      );
    });
    for (const task of delegated) {
      const saved = await client.call("/js/voice", "voice.history", {
        address: task.address,
        workId: task.workId,
      });
      assert.equal(saved.status, "completed");
      assert.match(saved.summary, /returns 42/);
    }
    assert.ok(
      client.events.some(
        (e) =>
          e.from?.address.endsWith("/voice") &&
          e.message?.type === "state-changed" &&
          e.message.payload.set.workers,
      ),
    );
    const held = await client.call("/js/voice", "voice.delegate", {
      address: "/js/codex",
      prompt: "hold-work-fixture:voice-held",
    });
    await until(
      async () =>
        (await client.call("/js/codex", "work.get", { id: held.workId }))
          .status === "running",
    );
    await client.call("/js/voice", "voice.interrupt");
    assert.equal(
      (await client.call("/js/codex", "work.get", { id: held.workId })).status,
      "running",
    );
    const followup = await client.call("/js/voice", "voice.reply", {
      address: "/js/codex",
      workId: held.workId,
      text: "Continue with the same scope",
    });
    assert.equal(followup.parent, held.workId);
    assert.equal(
      (await client.call("/js/codex", "work.get", { id: followup.workId }))
        .status,
      "queued",
    );
    await client.call("/js/voice", "voice.start", {
      device: "/js/os/audio/virtual",
    });
    await client.call("/js/voice", "voice.text", {
      text: JSON.stringify({
        tool: "aos_work_status",
        arguments: { refresh: true },
      }),
    });
    await until(() =>
      client.events.some(
        (e) =>
          e.from?.address.endsWith("/voice") &&
          e.message?.payload?.phase === "voice.transcript",
      ),
    );
    await client.call("/js/voice", "voice.stop");
    assert.equal(
      (await client.call("/js/codex", "work.get", { id: held.workId })).status,
      "running",
    );
  } finally {
    client?.close();
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Voice is opt-in on each native agent and stopping WebRTC leaves a delegated review running", {
  timeout: 240000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "aos-bound-voice-"));
  let runtime, client;
  try {
    await writeFile(
      join(directory, "main.ts"),
      "export function answer() { return 42; }\n",
    );
    runtime = await host([
      "js",
      "--root",
      directory,
      "--state",
      join(directory, "state"),
      "--mode",
      "serve-fixture",
      ...["@rust", "@python", "@ipp", "@typescript"].flatMap((n) => [
        "--exclude-package",
        n,
      ]),
    ]);
    client = await connect(runtime.endpoint);
    const device = "/js/os/audio/virtual";
    const voice = {
      audioService: "/js/os/audio",
      streamService: "/js/_streams",
    };
    const spawn = async (provider, address, binding) => {
      await client.call("/js/_packages", "packages.spawn", {
        name: "@aos/" + provider,
        version: "^1.0.0",
        address,
        options: {
          fixture: true,
          processService: "/js/os/process",
          filesystem: "/js/filesystem",
          voice: binding,
        },
      });
    };
    await spawn("agy", "/js/text");
    await assert.rejects(
      client.call("/js/text", "voice.start", { device }),
      /Voice is disabled/,
    );
    for (const provider of ["codex", "claude", "agy", "muse"]) {
      const address = "/js/" + provider;
      await spawn(provider, address, voice);
      await client.call(address + "/_events", "subscribe");
      const status = () => client.call(address, "voice.status");
      assert.equal((await status()).phase, "idle");
      await client.call(address, "voice.start", { device });
      assert.ok((await status()).media.session);
      const params =
        provider === "codex"
          ? {
              tool: "aos_delegate",
              arguments: { prompt: "hold-work-fixture:voice-bound" },
            }
          : { tool: "aos_work_status", arguments: {} };
      await client.call(address, "voice.text", {
        text: JSON.stringify(params),
      });
      const transcript = await until(() =>
        client.events.find(
          (e) =>
            e.from.address.endsWith("/" + provider) &&
            e.message.payload.phase === "voice.transcript",
        ),
      );
      assert.equal(
        JSON.parse(transcript.message.payload.data.text).success,
        true,
      );
      if (provider === "codex")
        await until(async () => (await status()).work?.status === "running");
      await client.call(address, "voice.interrupt");
      await client.call(address, "voice.stop");
      const state = await status();
      assert.equal(state.phase, "idle");
      assert.equal(state.media, null);
      if (provider === "codex") {
        assert.equal(state.work.status, "running");
        assert.equal(
          (await client.call(address, "get-state")).state.phase,
          "running",
        );
      }
    }
  } finally {
    client?.close();
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
