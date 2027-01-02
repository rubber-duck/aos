import { loudnessOf } from "./meter.mjs";

// Audio stays between the browser and the realtime peer. Only signaling and
// how loud each side is cross the AOS bridge, a few times per second.
const levels = 4;
/** Louder within this time is still the same syllable, in ms. */
const swelling = 90;
/** While a voice goes on, a syllable starts this often, in ms. */
const pace = 200;
/** A level from which a voice counts as going on, and not as fading. */
const strong = 0.5;

/**
 * Turns the loudness of one side into syllables, as `level` in the `Senses` of
 * world/room.ts. Springs and clips move them on, so nothing is sent while the
 * voice only fades, and one 0 when it is quiet.
 */
export function syllables(who) {
  let at = Number.NEGATIVE_INFINITY,
    peak = 0,
    last = 0,
    quiet = true;
  return (level, now) => {
    if (!level) {
      const ended = !quiet;
      quiet = true;
      last = 0;
      return ended ? { who, level: 0 } : undefined;
    }
    quiet = false;
    last = Math.min(last, level);
    const louder = level > last;
    if (now - at < swelling) {
      if (level <= peak) return;
      last = peak = level;
      return { who, level, lift: true };
    }
    if (now - at < pace || !(louder || level >= strong)) return;
    at = now;
    last = peak = level;
    return { who, level };
  };
}
function meter(context, stream, playback) {
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  const source = context.createMediaStreamSource(stream);
  source.connect(analyser);
  if (playback) analyser.connect(context.destination);
  const samples = new Float32Array(analyser.fftSize);
  let envelope = 0;
  return () => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    const rms = Math.sqrt(sum / samples.length);
    const level = Math.min(1, Math.sqrt(Math.max(0, rms - 0.003) * 8));
    envelope = Math.max(level, envelope * 0.78);
    return {
      level: envelope < 0.02 ? 0 : Math.ceil(envelope * levels) / levels,
      loudness: loudnessOf(rms * rms),
    };
  };
}

/**
 * `display` gets the phase of the conversation, and `hear` how loud each side is
 * on the scale of a meter, many times a second and only in this page.
 */
export function createVoice(call, display, hear = () => {}) {
  let current;
  function end(reason = "idle") {
    const s = current;
    if (!s) return;
    current = undefined;
    clearTimeout(s.timeout);
    clearTimeout(s.timer);
    for (const track of s.mic?.getTracks() ?? []) track.stop();
    s.peer?.close();
    if (s.sink) s.sink.srcObject = null;
    void s.audio?.close().catch(() => {});
    if (s.offered) void call("voice.stop", {}).catch(() => {});
    display(reason);
  }

  async function connect(s) {
    if (
      !navigator.mediaDevices?.getUserMedia ||
      !globalThis.RTCPeerConnection ||
      !globalThis.AudioContext
    ) {
      end("unsupported");
      return;
    }
    const audio = new AudioContext();
    s.audio = audio;
    const resumed = audio.resume().catch(() => {
      if (s === current) end("failed");
    });
    const mic = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    if (s !== current) {
      for (const track of mic.getTracks()) track.stop();
      return;
    }
    s.mic = mic;
    await resumed;
    if (s !== current) return;
    const input = meter(audio, mic, false);
    let output = () => ({ level: 0, loudness: 0 });
    const peer = new RTCPeerConnection();
    s.peer = peer;
    const [track] = mic.getAudioTracks();
    track.onended = () => {
      if (current === s) end("device");
    };
    peer.addTrack(track, mic);
    peer.ontrack = ({ track }) => {
      if (s !== current || track.kind !== "audio") return;
      // Chromium needs a media element consuming the remote stream for
      // Web Audio analysis. Only the AudioContext plays it to the speakers.
      const stream = new MediaStream([track]);
      const sink = new Audio();
      s.sink = sink;
      sink.muted = true;
      sink.srcObject = stream;
      void sink.play().catch(() => {});
      output = meter(audio, stream, true);
      track.onended = () => {
        if (current === s) end("failed");
      };
    };
    const you = syllables("you"),
      agent = syllables("agent");
    async function sample() {
      if (s !== current) return;
      const now = performance.now();
      const [mine, its] = [input(), output()];
      hear("you", mine.loudness);
      hear("agent", its.loudness);
      const heard = [you(mine.level, now), agent(its.level, now)].filter(
        Boolean,
      );
      try {
        // The next sample waits for these, so no old ones can queue up.
        for (const value of heard) await call("screen.level", value);
      } catch {
        if (s === current) end("failed");
      }
      if (s === current) s.timer = setTimeout(sample, 40);
    }
    async function connected() {
      try {
        const result = await call("voice.connected", {});
        if (s !== current) return;
        if (result.phase !== "listening") return end("failed");
        clearTimeout(s.timeout);
        s.live = true;
        display("live");
        void sample();
      } catch {
        if (s === current) end("failed");
      }
    }
    peer.onconnectionstatechange = () => {
      if (s !== current) return;
      if (peer.connectionState === "connected" && !s.ready) {
        s.ready = true;
        void connected();
      }
      if (["failed", "closed", "disconnected"].includes(peer.connectionState))
        end("failed");
    };
    await peer.setLocalDescription(await peer.createOffer());
    if (s !== current) return;
    s.offered = true;
    const answer = await call("voice.offer", {
      sdp: peer.localDescription.sdp,
      session: s.id,
    });
    if (s !== current) return;
    if (answer.phase === "busy") {
      s.offered = false;
      return end("busy");
    }
    if (!answer.sdp) return end("failed");
    await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  }
  return {
    toggle() {
      if (current) return end();
      const session = { id: crypto.randomUUID() };
      current = session;
      display("connecting");
      session.timeout = setTimeout(() => {
        if (session === current) end("failed");
      }, 30000);
      void connect(session).catch((error) => {
        if (session !== current) return;
        end(
          error.name === "NotAllowedError"
            ? "denied"
            : error.name === "NotFoundError"
              ? "device"
              : "failed",
        );
      });
    },
    /** Stop or start to send what the user says. The conversation goes on. */
    mute() {
      if (!current?.live) return;
      const [track] = current.mic.getAudioTracks();
      track.enabled = !track.enabled;
      display(track.enabled ? "live" : "muted");
    },
    ended(id, phase) {
      if (!current || current.id !== id) return;
      current.offered = false;
      end(phase === "idle" ? "idle" : "failed");
    },
    stop: () => end(),
  };
}
