use super::*;
use crate::runtime::deadline;
use std::path::Path;

struct Rig {
    audio: Arc<Audio>,
    streams: Arc<Streams>,
    caller: Arc<Context>,
    microphone: Simulated,
    speakers: Simulated,
}
impl Rig {
    fn new(directory: &Path, speakers: Simulated) -> Self {
        let host = Host::new_trusted("/audio");
        let streams =
            crate::filesystem::start(&host, directory, "ws://127.0.0.1:1".into(), false).unwrap();
        let microphone = Simulated::microphone();
        let audio = Audio::simulate(&host, streams.clone(), &microphone, &speakers).unwrap();
        let (caller, inbox) = host
            .register(
                "/audio/driver",
                false,
                schema::description("test", "audio test", BTreeMap::new()),
                json!({}),
            )
            .unwrap();
        crate::runtime::start_standard(caller.clone(), inbox);
        Self {
            audio,
            streams,
            caller,
            microphone,
            speakers,
        }
    }
    async fn call(&self, address: &str, kind: &str, payload: Value) -> Result<Value> {
        let reply = self.caller.call(address, kind, payload, None).await?;
        Ok(reply.message.payload)
    }
    /// A started session on the default microphone and speakers.
    async fn start(&self) -> Value {
        let session = self
            .call(
                "/audio/os/audio/default",
                "audio.open",
                json!({"capture":pcm(16000,&[0]),"playback":pcm(44100,&[0,1])}),
            )
            .await
            .unwrap();
        let address = session["address"].as_str().unwrap();
        self.call(address, "audio.start", json!({})).await.unwrap();
        session
    }
    async fn state(&self, session: &Value) -> Result<Value> {
        let address = session["address"].as_str().unwrap();
        let state = self.call(address, "get-state", json!({})).await?;
        Ok(state["state"].clone())
    }
    async fn until(&self, session: &Value, check: impl Fn(&Value) -> bool) -> Value {
        deadline(Duration::from_secs(10), async {
            loop {
                let state = self.state(session).await?;
                if check(&state) {
                    return Ok(state);
                }
                smol::Timer::after(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap()
    }
    fn queue(&self, session: &Value, direction: &str) -> Arc<Queue> {
        let name = session[direction]["name"].as_str().unwrap();
        self.streams.media.resource(name).unwrap().queue.clone()
    }
    async fn stop(self) {
        self.audio.shutdown().await;
        self.streams.media.shutdown().await;
    }
}
fn pcm(rate: u32, channels: &[u16]) -> Value {
    json!({"channels":channels,"format":{"media":"audio","codec":"pcm","sampleFormat":"f32le","sampleRate":rate,"channels":channels.len(),"layout":"interleaved"}})
}
fn frame(samples: usize, value: f32) -> Frame {
    Frame {
        timestamp_us: 0,
        duration_us: None,
        keyframe: false,
        data: value.to_le_bytes().repeat(samples),
    }
}
fn test(speakers: Simulated, run: impl AsyncFnOnce(Rig)) {
    let directory = tempfile::tempdir().unwrap();
    smol::block_on(run(Rig::new(directory.path(), speakers)));
}

#[test]
fn separate_microphone_and_speakers_run_at_their_own_rates() {
    test(Simulated::speakers(), async |rig| {
        let session = rig.start().await;
        // 20 ms of stereo at 44.1 kHz.
        let playback = rig.queue(&session, "playback");
        for _ in 0..5 {
            playback.try_send(frame(882 * 2, 0.5)).unwrap();
        }
        rig.until(&session, |s| s["playedFrames"] == 5).await;
        rig.until(&session, |_| rig.speakers.heard().is_some())
            .await;
        // 20 ms of mono at 16 kHz.
        let capture = rig.queue(&session, "capture");
        deadline(Duration::from_secs(5), async {
            loop {
                let changed = capture.listen();
                if let Some(frame) = capture.read()? {
                    assert_eq!(frame.data.len(), 320 * 4);
                    return Ok(());
                }
                changed.await;
            }
        })
        .await
        .unwrap();
        rig.stop().await;
    });
}

#[test]
fn a_refused_second_device_leaves_nothing_open() {
    test(Simulated::speakers(), async |rig| {
        let open = async |device: &str, payload| {
            let address = format!("/audio/os/audio/{device}");
            rig.call(&address, "audio.open", payload).await
        };
        let both = |channels| json!({"capture":pcm(48000,&[0]),"playback":pcm(48000,channels)});
        let error = open("default", both(&[7])).await.unwrap_err();
        assert!(
            error.contains(
                "Virtual speakers does not support audio output with 8 channels at 48000 Hz"
            ),
            "{error}"
        );
        let error = open("virtual-microphone", both(&[0])).await.unwrap_err();
        assert!(
            error.contains("Virtual microphone has no audio output"),
            "{error}"
        );
        rig.speakers.simulate(Event::Unplug);
        let error = open("default", both(&[0])).await.unwrap_err();
        assert!(
            error.contains("Audio output device Virtual speakers is not available"),
            "{error}"
        );
        assert_eq!(rig.microphone.open_streams(), 0);
        assert!(rig.streams.media.resources.lock().unwrap().is_empty());
        rig.speakers.simulate(Event::Plug);
        open("default", both(&[0])).await.unwrap();
        assert_eq!(rig.microphone.open_streams(), 1);
        rig.stop().await;
    });
}

#[test]
fn a_glitch_is_counted_and_the_session_goes_on() {
    test(Simulated::speakers(), async |rig| {
        let session = rig.start().await;
        for (device, event, text) in [
            (
                &rig.microphone,
                Event::Glitch,
                "Audio input: A buffer underrun or overrun occurred.",
            ),
            (
                &rig.speakers,
                Event::Glitch,
                "Audio output: A buffer underrun or overrun occurred.",
            ),
            (
                &rig.speakers,
                Event::Unknown,
                "Audio output: Unknown backend error",
            ),
        ] {
            device.simulate(event);
            rig.until(&session, |s| s["lastGlitch"] == text).await;
        }
        let state = rig.state(&session).await.unwrap();
        assert_eq!(state["glitches"], 3);
        let captured = state["capturedFrames"].as_u64().unwrap();
        let state = rig
            .until(&session, |s| s["capturedFrames"].as_u64() > Some(captured))
            .await;
        assert_eq!(state["phase"], "running");
        assert_eq!(state["error"], Value::Null);
        rig.stop().await;
    });
}

#[test]
fn a_lost_or_silent_device_ends_the_session_with_its_reason() {
    for (event, reason) in [
        (Event::Unplug, "Audio output stopped: Device disconnected"),
        (Event::Stall, "Audio output stopped: Unknown backend error"),
    ] {
        test(Simulated::speakers(), async |rig| {
            let session = rig.start().await;
            let address = session["address"].as_str().unwrap();
            let capture = rig.queue(&session, "capture");
            rig.speakers.simulate(event);
            let end = deadline(DEVICE_TIMEOUT * 2, async { Ok(capture.ended().await) }).await;
            assert_eq!(end, Ok(End::Failed(reason.into())));
            deadline(Duration::from_secs(5), async {
                while rig.caller.host.record(address).is_ok() {
                    smol::Timer::after(Duration::from_millis(20)).await;
                }
                Ok(())
            })
            .await
            .unwrap();
            assert_eq!(rig.microphone.open_streams(), 0);
            rig.stop().await;
        });
    }
}

#[test]
fn a_slow_device_clock_does_not_add_delay() {
    // A tenth too slow, so a second of sound leaves 100 ms behind. Real clocks
    // differ by some 0.01 %, which takes a quarter of an hour.
    test(Simulated::speakers_at(0.9), async |rig| {
        let session = rig.start().await;
        let playback = rig.queue(&session, "playback");
        let start = Instant::now();
        // The delay that every sound of the last second has.
        let mut delay = Duration::MAX;
        // Each packet carries the time it was sent at.
        for packet in 1..=250u32 {
            let at = Duration::from_millis(20) * packet;
            smol::Timer::at(start + at).await;
            playback.try_send(frame(882 * 2, at.as_secs_f32())).unwrap();
            if let Some((sent, heard)) = rig.speakers.heard()
                && packet > 200
            {
                delay = delay.min((heard - start).saturating_sub(Duration::from_secs_f32(sent)));
            }
        }
        assert!(delay < Duration::from_millis(250), "{delay:?}");
        let state = rig.state(&session).await.unwrap();
        assert_eq!(state["phase"], "running");
        assert!(state["playback"]["dropped"].as_u64() > Some(0), "{state}");
        rig.stop().await;
    });
}
