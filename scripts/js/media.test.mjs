import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { connect, host } from "./semantic-transport.mjs";

const contract = (reliable = true) => ({
  kind: "data",
  ordered: true,
  reliability: reliable ? "reliable" : "best-effort",
  maxMessageBytes: 1024,
  queue: {
    maxMessages: 4,
    maxBytes: 4096,
    overflow: reliable ? "backpressure" : "drop-oldest",
  },
});
async function packet(client, name, access, contract, payload) {
  const resolved = await client.call("/js/_streams", "stream.open", {
    name,
    access,
    accept: [contract],
  });
  const socket = new WebSocket(resolved.endpoint);
  socket.binaryType = "arraybuffer";
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("packet timeout")), 5000);
      socket.onerror = (e) => {
        clearTimeout(timer);
        reject(e);
      };
      socket.onopen = () =>
        socket.send(
          JSON.stringify({
            channel: "packet",
            name,
            operation: access,
            ticket: resolved.ticket,
          }),
        );
      socket.onmessage = ({ data }) => {
        if (typeof data !== "string") {
          clearTimeout(timer);
          resolve(Buffer.from(data));
          return;
        }
        const result = JSON.parse(data);
        if (result.ready) {
          const frame = Buffer.alloc(21 + payload.length);
          frame.write("AOS1");
          frame.writeBigUInt64LE(0xffffffffffffffffn, 12);
          payload.copy(frame, 21);
          socket.send(frame);
        } else {
          clearTimeout(timer);
          if (result.error) reject(new Error(result.error));
          else resolve(result);
        }
      };
      socket.onclose = () => {
        clearTimeout(timer);
        reject(new Error("packet closed before response"));
      };
    });
  } finally {
    socket.close();
  }
}
async function until(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("media condition timeout");
}
test("named binary channels negotiate, preserve messages, drain explicit EOF and interoperate with Chromium WebRTC", {
  timeout: 180000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "aos-media-"));
  let runtime, client, browser;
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
        "@aos/voice",
        "@aos/agy",
        "@aos/muse",
        "@aos/codex",
        "@aos/claude",
      ].flatMap((n) => ["--exclude-package", n]),
    ]);
    client = await connect(runtime.endpoint);
    const c = contract();
    const memory = await client.call("/js/_streams", "stream.create", {
      contract: c,
    });
    await assert.rejects(
      client.call("/js/_streams", "stream.open", {
        name: memory.a.source.name,
        access: "read",
        accept: [contract(false)],
      }),
      /no common configuration/,
    );
    assert.equal(
      (
        await packet(
          client,
          memory.b.sink.name,
          "write",
          c,
          Buffer.from("payload"),
        )
      ).accepted,
      true,
    );
    assert.equal(
      (await packet(client, memory.a.source.name, "read", c))
        .subarray(21)
        .toString(),
      "payload",
    );
    await client.call("/js/_streams", "stream.finish", {
      name: memory.b.sink.name,
    });
    assert.equal(
      (await packet(client, memory.a.source.name, "read", c)).eof,
      true,
    );
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    for (const reliable of [true, false]) {
      const c = contract(reliable);
      const rtc = await client.call("/js/_streams", "stream.webrtc.open", {
        contract: c,
      });
      const answer = await page.evaluate(
        async ({ offer, reliable }) => {
          const pc = new RTCPeerConnection();
          globalThis.peer = pc;
          const channel = pc.createDataChannel("aos", {
            negotiated: true,
            id: 0,
            protocol: "aos/data-v1",
            ordered: true,
            ...(reliable ? {} : { maxRetransmits: 0 }),
          });
          globalThis.opened = new Promise((resolve) => {
            channel.onopen = () => resolve(true);
            channel.onclose = () => resolve(false);
          });
          channel.binaryType = "arraybuffer";
          channel.onmessage = ({ data }) => channel.send(data);
          await pc.setRemoteDescription(offer);
          await pc.setLocalDescription(await pc.createAnswer());
          if (pc.iceGatheringState !== "complete")
            await new Promise((r) =>
              pc.addEventListener("icegatheringstatechange", () => {
                if (pc.iceGatheringState === "complete") r();
              }),
            );
          return pc.localDescription.toJSON();
        },
        { offer: rtc.sdp, reliable },
      );
      await client.call("/js/_streams", "stream.webrtc.answer", {
        session: rtc.session,
        sdp: answer,
      });
      assert.equal(await page.evaluate(() => globalThis.opened), true);
      const body = Buffer.from(`native/browser ${reliable}`);
      await packet(client, rtc.sink.name, "write", c, body);
      const received = await until(async () => {
        const r = await packet(client, rtc.source.name, "read", c);
        return Buffer.isBuffer(r) && r;
      });
      assert.deepEqual(received.subarray(21), body);
      await client.call("/js/_streams", "stream.close", {
        connection: rtc.session,
      });
      await page.evaluate(() => globalThis.peer.close());
    }
    // Native virtual capture -> Opus RTP -> browser media track, plus browser audio -> native RTP.
    const media = {
      kind: "media",
      format: { media: "audio", codec: "opus", channels: 1, parameters: {} },
      queue: { maxFrames: 10, maxBytes: 65536, maxBufferedDurationMs: 200 },
    };
    const rtc = await client.call("/js/_streams", "stream.webrtc.open", {
      contract: media,
    });
    const answer = await page.evaluate(async (offer) => {
      const pc = new RTCPeerConnection();
      globalThis.peer = pc;
      const context = new AudioContext({ sampleRate: 48000 });
      globalThis.audio = context;
      const oscillator = context.createOscillator();
      const destination = context.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      await context.resume();
      pc.addTrack(destination.stream.getAudioTracks()[0]);
      await pc.setRemoteDescription(offer);
      await pc.setLocalDescription(await pc.createAnswer());
      if (pc.iceGatheringState !== "complete")
        await new Promise((r) =>
          pc.addEventListener("icegatheringstatechange", () => {
            if (pc.iceGatheringState === "complete") r();
          }),
        );
      return pc.localDescription.toJSON();
    }, rtc.sdp);
    await client.call("/js/_streams", "stream.webrtc.answer", {
      session: rtc.session,
      sdp: answer,
    });
    const audio = await client.call("/js/os/audio/virtual", "audio.open", {
      capture: { channels: [0], format: media.format },
      playback: { channels: [0], format: media.format },
    });
    for (const [source, sink] of [
      [audio.capture.name, rtc.sink.name],
      [rtc.source.name, audio.playback.name],
    ])
      await client.call("/js/_streams", "stream.connect", { source, sink });
    await client.call(audio.address + "/_state-changes", "subscribe");
    await client.call(audio.address, "audio.start");
    await client.waitForEvent(
      (e) =>
        e.from.address.endsWith(
          audio.address.slice(audio.address.lastIndexOf("/audio/")),
        ) &&
        e.message.type === "state-changed" &&
        e.message.payload.set.playedFrames > 2,
      { timeoutMs: 10000 },
    );
    const received = await until(() =>
      page.evaluate(async () => {
        const stats = await globalThis.peer.getStats();
        return [...stats.values()].some(
          (s) =>
            s.type === "inbound-rtp" &&
            s.kind === "audio" &&
            s.packetsReceived > 2,
        );
      }),
    );
    assert.equal(received, true);
    await client.call(audio.address, "audio.close");
    await client.call("/js/_streams", "stream.close", {
      connection: rtc.session,
    });
    await page.evaluate(async () => {
      globalThis.peer.close();
      await globalThis.audio.close();
    });
  } finally {
    await browser?.close();
    client?.close();
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
