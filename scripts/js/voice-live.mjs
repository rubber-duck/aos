// Opt-in subscription check. The virtual device never captures microphone input.
import { host, connect } from "./semantic-transport.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  await c.call(address, "voice.start", { device: "/js/os/audio/virtual" });
  let ready = false;
  for (let i = 0; i < 130; i++) {
    const { phase, error } = await c.call(address, "voice.status");
    if (phase === "listening") {
      ready = true;
      console.log("Opus/WebRTC ready");
      break;
    }
    if (error || phase !== "connecting") throw Error(error ?? phase);
    await new Promise((r) => setTimeout(r, 200));
  }
  await c.call(address, "voice.interrupt");
  await c.call(address, "voice.stop");
  const final = await c.call(address, "voice.status");
  if (final.phase !== "idle" || final.media !== null)
    throw Error("Voice failed to release media");
  if (!ready) throw Error("No WebRTC connection");
} finally {
  c?.close();
  await h?.close();
  await rm(d, { recursive: true, force: true });
}
