// Opt-in subscription check. The virtual device never captures microphone input.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, host } from "./semantic-transport.mjs";

const d = await mkdtemp(join(tmpdir(), "aos-voice-webrtc-live-"));
let h, c;
try {
  h = await host(
    [
      "js",
      "--root",
      d,
      "--state",
      join(d, "state"),
      "--mode",
      "serve",
      ...[
        "@aos/voice",
        "@aos/claude",
        "@aos/codex",
        "@aos/muse",
        "@rust",
        "@python",
        "@ipp",
        "@typescript",
      ].flatMap((n) => ["--exclude-package", n]),
    ],
    { ...process.env, AOS_AUDIO_VIRTUAL: "1" },
  );
  c = await connect(h.endpoint);
  const address = "/js/voice-agent";
  await c.call("/js/_packages", "packages.spawn", {
    name: "@aos/agy",
    version: "^1.0.0",
    address,
    options: {
      processService: "/js/os/process",
      voice: { audioService: "/js/os/audio", streamService: "/js/_streams" },
    },
  });
  await c.call(address + "/_state-changes", "subscribe");
  const since = c.events.length;
  await c.call(address, "voice.start", { device: "/js/os/audio/virtual" });
  let voice = await c.call(address, "voice.status");
  if (voice.phase === "connecting") {
    const event = await c.waitForEvent(
      (e) => {
        if (
          e.message.type !== "state-changed" ||
          !e.from.address.endsWith("/voice-agent")
        )
          return false;
        const state = e.message.payload.set.voice;
        return state && state.phase !== "connecting";
      },
      { since, timeoutMs: 26000 },
    );
    voice = event.message.payload.set.voice;
  }
  if (voice.phase !== "listening") throw Error(voice.error ?? voice.phase);
  console.log("Opus/WebRTC ready");
  await c.call(address, "voice.interrupt");
  await c.call(address, "voice.stop");
  const final = await c.call(address, "voice.status");
  if (final.phase !== "idle" || final.media !== null)
    throw Error("Voice failed to release media");
} finally {
  c?.close();
  await h?.close();
  await rm(d, { recursive: true, force: true });
}
