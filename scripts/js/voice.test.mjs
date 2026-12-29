import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewRoles } from "./review-roles.mjs";
import { connect, host } from "./semantic-transport.mjs";

function observe(client, matches) {
  return client.waitForEvent(matches, { timeoutMs: 15000 });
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
      ...["@rust", "@python", "@ipp", "@aos/agy", "@aos/muse"].flatMap((n) => [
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
    for (const signal of ["state", "activity"])
      await client.call("/js/voice", "_observe." + signal);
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
    await observe(client, (e) => {
      const workers = e.message?.payload?.set?.workers;
      return (
        e.from?.address.endsWith("/voice") &&
        workers?.length === 2 &&
        workers.every((w) => w.work?.status === "completed")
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
    await observe(
      client,
      (e) =>
        e.from?.address.endsWith("/voice") &&
        e.message?.payload?.set?.workers?.some(
          (w) => w.work?.id === held.workId && w.work?.status === "running",
        ),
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
    await observe(
      client,
      (e) =>
        e.from?.address.endsWith("/voice") &&
        e.message?.payload?.phase === "voice.transcript",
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
    const offer = {
      sdp: "v=0\r\ns=browser-fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
    };
    const browser = "/js/browser-voice";
    await spawn("codex", browser, { ...voice, browser: true });
    await assert.rejects(
      client.call(browser, "voice.connected"),
      /No browser voice session/,
    );
    await assert.rejects(
      client.call(browser, "voice.offer", {
        sdp: offer.sdp + "m=video 9 RTP/AVP 96\r\n",
      }),
      /Expected one browser Opus audio track/,
    );
    const answer = await client.call(browser, "voice.offer", offer);
    assert.equal(answer.sdp, "v=0\r\ns=fixture-answer\r\n");
    const connecting = await client.call(browser, "voice.status");
    assert.equal(connecting.phase, "connecting");
    assert.equal(connecting.media.transport, "browser-webrtc");
    assert.doesNotMatch(
      JSON.stringify(connecting),
      /fixture-answer|browser-fixture/,
    );
    await client.call(browser, "voice.connected");
    assert.equal(
      (await client.call(browser, "voice.status")).phase,
      "listening",
    );
    await client.call(browser, "voice.stop");
    assert.equal((await client.call(browser, "voice.status")).media, null);
    for (const provider of ["codex", "claude", "agy", "muse"]) {
      const address = "/js/" + provider;
      await spawn(provider, address, voice);
      await client.call(address, "_observe.activity");
      await client.call(address, "_observe.state");
      const status = () => client.call(address, "voice.status");
      assert.equal((await status()).phase, "idle");
      await assert.rejects(
        client.call(address, "voice.offer", offer),
        /Browser audio is disabled/,
      );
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
      const transcript = await observe(
        client,
        (e) =>
          e.from.address.endsWith("/" + provider) &&
          e.message.payload.phase === "voice.transcript",
      );
      assert.equal(
        JSON.parse(transcript.message.payload.data.text).success,
        true,
      );
      if (provider === "codex")
        await observe(
          client,
          (e) =>
            e.from.address.endsWith("/codex") &&
            e.message.payload.set?.work?.status === "running",
        );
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

test("native voice pairs separate devices, leaves nothing open when one is missing and names a lost one", {
  timeout: 120000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "aos-voice-devices-"));
  let runtime, client;
  try {
    runtime = await host([
      "js",
      "--root",
      directory,
      "--state",
      join(directory, "state"),
      "--mode",
      "serve-fixture",
      ...[
        "@rust",
        "@python",
        "@ipp",
        "@typescript",
        "@aos/agy",
        "@aos/muse",
        "@aos/codex",
        "@aos/claude",
      ].flatMap((n) => ["--exclude-package", n]),
    ]);
    client = await connect(runtime.endpoint);
    const voice = "/js/voice";
    const device = (name) => `/js/os/audio/${name}`;
    const simulate = (name, event) =>
      client.call(device(name), "audio.simulate", { event });
    const sessions = async () =>
      (await client.call("/js/_registry", "registry.list")).actors
        .map(({ address }) => /\/os\/audio\/(.+)\/_session-/.exec(address)?.[1])
        .filter(Boolean)
        .sort();
    const start = (payload) => client.call(voice, "voice.start", payload);
    const status = () => client.call(voice, "voice.status");
    await client.call("/js/_packages", "packages.spawn", {
      name: "@aos/voice",
      version: "^1.0.0",
      address: voice,
      options: {
        fixture: true,
        hosts: ["/js"],
        processService: "/js/os/process",
        streamService: "/js/_streams",
        audioService: "/js/os/audio",
      },
    });
    await client.call(voice, "_observe.activity");
    for (const [payload, expected] of [
      [{}, ["default", "default"]],
      [{ device: device("virtual") }, ["virtual", "virtual"]],
      [
        {
          captureDevice: device("virtual-microphone"),
          playbackDevice: device("virtual-speakers"),
        },
        ["virtual-microphone", "virtual-speakers"],
      ],
    ]) {
      await start(payload);
      assert.equal((await status()).phase, "connecting");
      assert.deepEqual(await sessions(), expected);
      await client.call(voice, "voice.stop");
      assert.deepEqual(await sessions(), []);
    }
    await assert.rejects(
      start({ device: device("virtual-microphone") }),
      /Virtual microphone has no audio output/,
    );
    await simulate("virtual-speakers", "unplug");
    await assert.rejects(
      start({}),
      /Audio output device Virtual speakers is not available/,
    );
    assert.equal((await status()).phase, "failed");
    assert.deepEqual(await sessions(), []);
    await simulate("virtual-speakers", "plug");
    await start({});
    const since = client.events.length;
    await simulate("virtual-microphone", "unplug");
    const failed = await client.waitForEvent(
      (e) =>
        e.from?.address.endsWith("/voice") &&
        e.message?.payload?.phase === "voice.failed",
      { since, timeoutMs: 15000 },
    );
    assert.equal(
      failed.message.payload.data.error,
      "Voice media connection lost: Audio input stopped: Device disconnected",
    );
    assert.equal((await status()).phase, "failed");
    assert.deepEqual(await sessions(), []);
  } finally {
    client?.close();
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
