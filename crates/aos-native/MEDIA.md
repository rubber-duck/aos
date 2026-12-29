# Native media and voice

The [architecture](../../docs/architecture/media-voice.md) owns semantics. Portable contract types are in `aos-core/src/media.rs`; native queues, WebRTC and connection ownership are in `src/media/`; `src/audio.rs` owns CPAL and audio codecs. `@aos` exposes `Streams`, `Audio`, audio/data contract types and `opusContract`. `@aos/voice` owns orchestration.

## Device example

Send `audio.list` to `/js/os/audio`, then `audio.capabilities` to a returned address. `/js/os/audio/default` is the system's default input and output at the time of each request, which can be two devices. Open a device:

```json
{
  "capture": {
    "channels": [0],
    "format": { "media": "audio", "codec": "opus", "channels": 1, "parameters": {} }
  },
  "playback": {
    "channels": [0, 1],
    "format": { "media": "audio", "codec": "pcm", "sampleRate": 48000, "sampleFormat": "f32le", "channels": 2, "layout": "interleaved" }
  }
}
```

The result contains `address`, `capture`, `playback`, `captureContract` and `playbackContract`. Either direction can be omitted. The session starts stopped. Send `audio.start`, `audio.stop`, `audio.flush` or `audio.close` to its address. PCM playback and Opus capture in this example are independent, not automatically convertible stream endpoints.

The session state counts `glitches` that the device reported and survived, and `lastGlitch` names the latest. They do not end the session. `underruns` and `overruns` count sample frames that were missing or had no room, which includes the time in which nothing was sent to play. Send audio for playback at the pace it should be heard. Audio sent further ahead counts as delay, and the session [removes delay](../../docs/architecture/media-voice.md#audio-actors) that lasts for a second.

## WebRTC example

Send `stream.webrtc.open` to `/js/_streams`:

```json
{
  "contract": {
    "kind": "media",
    "format": { "media": "audio", "codec": "opus", "channels": 1, "parameters": {} },
    "queue": { "maxFrames": 10, "maxBytes": 65536, "maxBufferedDurationMs": 200 }
  }
}
```

Exchange the returned `sdp` through the intended peer's signaling protocol. Apply its answer with `stream.webrtc.answer`, passing `session` and `sdp`. `stream.webrtc.status` reports readiness. Connect capture to the peer's sink and its source to playback using `stream.connect {source: name, sink: name}`. Close returned connection IDs with `stream.close {connection}`; close the WebRTC session the same way. Closing a connection by ID is idempotent because endpoint shutdown may already have retired it. Only the owner can close a live connection. No PCM or Opus payload belongs in an actor JSON message.

Local actors that accept `stream.webrtc.changed` can add `"watch": true` alongside `contract` to receive readiness and termination. Match the event sender ID against `watcher` in the open result and the event’s `session` against your session ID. A true `connected` means the peer is ready. A false value ends the watch and may arrive during setup.

For data use `kind: "data"`, explicit `ordered`, `reliability`, `maxMessageBytes` and `queue {maxMessages,maxBytes,overflow}`. Browser peers must create a negotiated channel with ID 0 and protocol `aos/data-v1`; set `ordered` to the selected value and `maxRetransmits: 0` only for best effort. Each binary message starts with byte 0 followed by its original payload. A sole byte 1 signals successful end of that direction. Unexpected channel closure is failure.

## Voice package

For voice on an individual text agent, set the [optional voice binding](../../packages/agent-runtime/README.md#optional-voice) and send voice controls to its address.

For the standalone coordinator, spawn `@aos/voice` using the package actor with options `processService`, `streamService`, `audioService`, `hookPath` and optional `hosts`. Service paths are ordinary actor addresses. The process service needs the host-owned `codex-voice` profile. Configure `AOS_VOICE_CODEX_BINARY` if the installed Codex 0.167.0 executable is not on PATH. It remains separate from `AOS_CODEX_BINARY` for the worker adapter. Subscription credentials are mounted through the existing process sandbox; no API key is substituted.

`voice.discover` refreshes the worker catalog. `voice.delegate {address,prompt}` queues work; `voice.status {refresh?}` returns compact work views. `voice.history {address,workId?}` queries retained outcomes; `voice.reply {address,workId,text}` queues a correlated follow-up. `voice.start {device?,captureDevice?,playbackDevice?,captureChannels?,playbackChannels?,channels?}` starts audio connection setup. `device` names one device for both directions. `captureDevice` and `playbackDevice` choose one direction each and take precedence. A direction without a device uses the system default. Voice needs devices that support 48 kHz. `voice.text {text}` supplies text input, `voice.interrupt` flushes playback, and `voice.stop` ends the conversation. Grant the coordinator only its intended worker observation/review/history actions, process profile access, audio operations and stream operations. It is not a bypass of AOS roles.

## Build and tests

Linux builds need ALSA and Opus development libraries, pkg-config, CMake and a C/C++ toolchain. Ubuntu packages: `libasound2-dev libopus-dev pkg-config cmake g++`; Fedora: `alsa-lib-devel opus-devel pkgconf-pkg-config cmake gcc-c++`. CPAL chooses the native platform backend on macOS/Windows; required provider process isolation on those platforms remains unsupported and fails closed.

```sh
cargo test -p aos-native media::tests
cargo test -p aos-native audio::tests
cargo build -p aos-native --locked
node --test scripts/js/media.test.mjs scripts/js/voice.test.mjs
npm run validate
```

The browser integration requires the repository's installed Playwright Chromium. The fixture host has only virtual devices: `/js/os/audio/virtual` for both directions, plus `virtual-microphone` and `virtual-speakers`, which are its defaults. Each accepts `audio.simulate {event}` with `glitch`, `unknown`, `stall`, `unplug` or `plug`. Production hosts enumerate physical devices and add `virtual` if `AOS_AUDIO_VIRTUAL=1` enables the simulator. The virtual driver never captures a real microphone. Resource creation has bounded capacity; close all named endpoints from in-memory pairs when finished. Data creation returns `a` and `b`, each with `source`/`sink`: writing `a.sink` is read from `b.source`, and conversely. Session teardown and permission revocation release native audio and network work.
