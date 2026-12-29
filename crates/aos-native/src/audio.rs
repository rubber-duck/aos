//! Native audio devices, explicit channel mapping and codec conversion.
//! Device callbacks only move samples through bounded lock-free queues.
use crate::{
    filesystem::Streams,
    media::queue::{End, Queue},
    runtime::{Context, Host, Result},
};
use aos_core::{
    Envelope,
    media::{Contract, Format, Frame, MediaQueue},
    schema,
};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Deserialize;
use serde_json::{Value, json};
use simulated::{Event, Simulated};
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
mod simulated;
#[cfg(test)]
mod tests;

/// Finds the system's default input (true) or output (false).
type Defaults = Arc<dyn Fn(bool) -> Option<cpal::Device> + Send + Sync>;
#[derive(Clone)]
enum Device {
    Named(cpal::Device),
    /// Often two devices, one per direction. Each open looks them up again,
    /// since the user can choose others while AOS runs.
    Default(Defaults),
}
impl Device {
    fn side(&self, input: bool) -> Result<cpal::Device> {
        match self {
            Self::Named(device) => Ok(device.clone()),
            // CoreAudio returns a device that does not exist if there is none.
            Self::Default(find) => find(input)
                .filter(|device| device.description().is_ok())
                .ok_or_else(|| format!("No default audio {} device", side(input))),
        }
    }
}
fn side(input: bool) -> &'static str {
    if input { "input" } else { "output" }
}
/// How long a device may take before it counts as lost: the wait cpal allows
/// it to open or to deliver, and the silence allowed after an error that does
/// not say whether the stream goes on.
const DEVICE_TIMEOUT: Duration = Duration::from_secs(5);
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Open {
    #[serde(default)]
    capture: Option<Direction>,
    #[serde(default)]
    playback: Option<Direction>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Direction {
    channels: Vec<u16>,
    format: Format,
}
pub struct Audio {
    sessions: Mutex<Vec<Arc<Session>>>,
}
struct Session {
    worker: std::sync::OnceLock<std::thread::Thread>,
    stats: event_listener::Event,
    stop: AtomicBool,
    active: AtomicBool,
    flush: AtomicBool,
    captured: AtomicU64,
    played: AtomicU64,
    underruns: Arc<AtomicU64>,
    overruns: Arc<AtomicU64>,
    glitches: AtomicU64,
    last_glitch: Mutex<Option<String>>,
    error: Mutex<Option<String>>,
    done: smol::channel::Receiver<()>,
}
impl Session {
    fn wake(&self) {
        if let Some(worker) = self.worker.get() {
            worker.unpark();
        }
    }

    fn close(&self) {
        self.stop.store(true, Ordering::Release);
        self.wake();
    }
}
// Failed registration must release a device which already passed its startup probe.
struct Opening<'a> {
    session: Arc<Session>,
    streams: &'a Streams,
    names: Vec<String>,
    actor: Option<Arc<Context>>,
    committed: bool,
}
impl Drop for Opening<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        self.session.close();
        for name in &self.names {
            self.streams.media.remove(name, End::Closed);
        }
        if let Some(actor) = &self.actor {
            let _ = actor.host.remove(&actor.actor);
        }
    }
}
impl Audio {
    pub fn start(
        host: &Arc<Host>,
        streams: Arc<Streams>,
        virtual_device: bool,
    ) -> Result<Arc<Self>> {
        let mut devices = cpal::default_host()
            .devices()
            .map(|d| {
                d.enumerate()
                    .map(|(i, d)| (format!("device-{i}"), d, None))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if virtual_device {
            devices.push(("virtual".into(), Simulated::duplex().device(), None));
        }
        let defaults = |input| {
            let system = cpal::default_host();
            if input {
                system.default_input_device()
            } else {
                system.default_output_device()
            }
        };
        Self::serve(host, streams, devices, Arc::new(defaults))
    }
    /// Virtual devices only. The defaults are a microphone and speakers that
    /// are separate devices, and callers can make them fail.
    pub fn start_fixture(host: &Arc<Host>, streams: Arc<Streams>) -> Result<Arc<Self>> {
        Self::simulate(
            host,
            streams,
            &Simulated::microphone(),
            &Simulated::speakers(),
        )
    }
    fn simulate(
        host: &Arc<Host>,
        streams: Arc<Streams>,
        microphone: &Simulated,
        speakers: &Simulated,
    ) -> Result<Arc<Self>> {
        let devices = [
            ("virtual", Simulated::duplex()),
            ("virtual-microphone", microphone.clone()),
            ("virtual-speakers", speakers.clone()),
        ]
        .map(|(name, device)| (name.into(), device.device(), Some(device)));
        let (input, output) = (microphone.device(), speakers.device());
        let defaults = move |capture| Some(if capture { &input } else { &output }.clone());
        Self::serve(host, streams, devices.into(), Arc::new(defaults))
    }
    fn serve(
        host: &Arc<Host>,
        streams: Arc<Streams>,
        devices: Vec<(String, cpal::Device, Option<Simulated>)>,
        defaults: Defaults,
    ) -> Result<Arc<Self>> {
        let service = Arc::new(Self {
            sessions: Mutex::new(vec![]),
        });
        let mut listing = vec![];
        let devices = std::iter::once(("default".into(), Device::Default(defaults), None)).chain(
            devices
                .into_iter()
                .map(|(name, device, simulated)| (name, Device::Named(device), simulated)),
        );
        for (name, device, simulated) in devices {
            let address = host.address(&format!("os/audio/{name}"));
            let known = match &device {
                Device::Named(_) => capabilities(&device),
                Device::Default(_) => json!({"default":true}),
            };
            let mut operations = vec![
                (
                    "audio.capabilities",
                    "Supported physical channel/rate/sample configurations and PCM/Opus conversion",
                ),
                (
                    "audio.open",
                    "Open capture and/or playback; explicit physical channel indices and negotiated format",
                ),
            ];
            if simulated.is_some() {
                operations.push(("audio.simulate", "Make this virtual device fail or recover"));
            }
            let (actor, inbox) =
                host.register(&address, false, description(&operations), known.clone())?;
            listing.push(json!({"address":address,"name":name,"capabilities":known}));
            let streams = streams.clone();
            let retained = service.clone();
            smol::spawn(async move {
                let mut serial = 0;
                while let Ok(request) = inbox.recv().await {
                    let result: Result<Value> = async {
                        actor.validate(&request)?;
                        if actor.common(&request)? {
                            return Ok(Value::Null);
                        }
                        match request.message.kind.as_str() {
                            "audio.capabilities" => Ok(match &device {
                                Device::Named(_) => known.clone(),
                                Device::Default(_) => {
                                    let device = device.clone();
                                    smol::unblock(move || capabilities(&device)).await
                                }
                            }),
                            "audio.simulate" => {
                                let event = request.message.payload["event"].clone();
                                let event: Event =
                                    serde_json::from_value(event).map_err(|e| e.to_string())?;
                                let device = simulated.as_ref();
                                device.ok_or("not a virtual device")?.simulate(event);
                                Ok(json!({"accepted":true}))
                            }
                            "audio.open" => {
                                serial += 1;
                                let spec: Open =
                                    serde_json::from_value(request.message.payload.clone())
                                        .map_err(|e| e.to_string())?;
                                retained
                                    .open(
                                        &actor,
                                        &request,
                                        streams.clone(),
                                        device.clone(),
                                        spec,
                                        serial,
                                    )
                                    .await
                            }
                            _ => Err("unknown audio device operation".into()),
                        }
                    }
                    .await;
                    match result {
                        Ok(value) if !value.is_null() => {
                            let _ = actor.reply(&request, "audio.result", value);
                        }
                        Err(e) => actor.error(&request, "audio-failed", e),
                        _ => {}
                    }
                }
            })
            .detach();
        }
        let (factory, inbox) = host.register(
            &host.address("os/audio"),
            false,
            description(&[(
                "audio.list",
                "List host audio devices; virtual devices are explicitly marked",
            )]),
            json!({"devices":listing}),
        )?;
        smol::spawn(async move {
            while let Ok(request) = inbox.recv().await {
                let result = (|| -> Result<()> {
                    factory.validate(&request)?;
                    if factory.common(&request)? {
                        return Ok(());
                    }
                    factory.reply(&request, "audio.result", json!({"devices":listing}))
                })();
                if let Err(e) = result {
                    factory.error(&request, "audio-failed", e);
                }
            }
        })
        .detach();
        Ok(service)
    }
    async fn open(
        &self,
        device_actor: &Arc<Context>,
        request: &Envelope,
        streams: Arc<Streams>,
        device: Device,
        spec: Open,
        serial: u64,
    ) -> Result<Value> {
        device_actor
            .host
            .authorization
            .require_host(&request.from.id, "stream.transfer")?;
        if self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|s| !s.stop.load(Ordering::Acquire))
            .count()
            >= 32
        {
            return Err("audio session limit reached".into());
        }
        if spec.capture.is_none() && spec.playback.is_none() {
            return Err("capture or playback required".into());
        }
        for d in [&spec.capture, &spec.playback].into_iter().flatten() {
            d.format.validate()?;
            if d.channels.len() != usize::from(d.format.channels)
                || d.channels.is_empty()
                || d.channels.iter().any(|c| *c >= 32)
                || {
                    let mut c = d.channels.clone();
                    c.sort();
                    c.dedup();
                    c.len() != d.channels.len()
                }
            {
                return Err("explicit unique channel mapping must match format channels".into());
            }
        }
        let queue = |spec: &Option<Direction>| -> Result<Option<Arc<Queue>>> {
            spec.as_ref()
                .map(|d| {
                    Queue::new(Contract::Media {
                        format: d.format.clone(),
                        queue: MediaQueue {
                            max_frames: 10,
                            max_bytes: 262144,
                            max_buffered_duration_ms: 200,
                        },
                    })
                })
                .transpose()
        };
        let capture = queue(&spec.capture)?;
        let playback = queue(&spec.playback)?;
        let (done, finished) = smol::channel::bounded(1);
        let session = Arc::new(Session {
            worker: Default::default(),
            stats: Default::default(),
            stop: AtomicBool::new(false),
            active: AtomicBool::new(false),
            flush: AtomicBool::new(false),
            captured: AtomicU64::new(0),
            played: AtomicU64::new(0),
            underruns: Arc::new(AtomicU64::new(0)),
            overruns: Arc::new(AtomicU64::new(0)),
            glitches: AtomicU64::new(0),
            last_glitch: Mutex::new(None),
            error: Mutex::new(None),
            done: finished,
        });
        let mut opening = Opening {
            session: session.clone(),
            streams: &streams,
            names: vec![],
            actor: None,
            committed: false,
        };
        let (ready, started) = smol::channel::bounded(1);
        let control = session.clone();
        let cq = capture.clone();
        let pq = playback.clone();
        std::thread::Builder::new()
            .name("aos-audio".into())
            .spawn(move || {
                let _ = control.worker.set(std::thread::current());
                let result = run(
                    device,
                    spec,
                    cq.clone(),
                    pq.clone(),
                    control.clone(),
                    ready.clone(),
                );
                if let Err(error) = result {
                    let _ = ready.try_send(Err(error.clone()));
                    *control.error.lock().unwrap() = Some(error.clone());
                    for q in [cq, pq].into_iter().flatten() {
                        q.end(End::Failed(error.clone()));
                    }
                }
                control.stop.store(true, Ordering::Release);
                let _ = done.try_send(());
            })
            .map_err(|e| e.to_string())?;
        if let Err(error) = crate::runtime::deadline(Duration::from_secs(10), async {
            started.recv().await.map_err(|e| e.to_string())?
        })
        .await
        {
            session.close();
            return Err(error);
        }
        let address = format!("{}/_session-{serial}", device_actor.actor.address);
        let endpoints: Vec<_> = capture
            .iter()
            .map(|q| (q.clone(), "read"))
            .chain(playback.iter().map(|q| (q.clone(), "write")))
            .collect();
        opening.names = streams.media.register_many(
            &streams.context,
            &request.from,
            &device_actor.actor,
            "audio.open",
            &endpoints,
        )?;
        let mut names = opening.names.iter().cloned();
        let capture_name = capture.as_ref().and_then(|_| names.next());
        let playback_name = playback.as_ref().and_then(|_| names.next());
        let (actor, inbox) = device_actor.host.register(
            &address,
            true,
            description(&[
                ("audio.start", "Start device processing"),
                ("audio.stop", "Pause device processing"),
                (
                    "audio.flush",
                    "Discard queued playback; already played sound cannot be undone",
                ),
                ("audio.close", "Close device session and streams"),
            ]),
            json!({"phase":"stopped"}),
        )?;
        opening.actor = Some(actor.clone());
        device_actor
            .host
            .authorization
            .grant_instance(&actor.actor, &request.from.id)?;
        let result = json!({"address":address,"capture":capture_name.as_ref().map(|name|json!({"name":name})),"playback":playback_name.as_ref().map(|name|json!({"name":name})),"captureContract":capture.as_ref().map(|q|&q.contract),"playbackContract":playback.as_ref().map(|q|&q.contract)});
        {
            let mut sessions = self.sessions.lock().unwrap();
            sessions.retain(|s| !s.stop.load(Ordering::Acquire));
            sessions.push(session.clone());
        }
        opening.committed = true;
        drop(opening);
        let owner = request.from.clone();
        let factory = device_actor.actor.clone();
        let cause = request.clone();
        smol::spawn(async move {
            let _owner_watch=actor.host.watch_owner(&owner);
            loop {
                let policy = actor.host.authorization.policy.listen();
                let message = if !actor.host.owner_present(&owner)
                    || actor.host.authorization.require_message(&owner.id,&factory,"audio.open").is_err()
                {
                    session.close();
                    for q in [&capture,&playback].into_iter().flatten(){q.end(End::Revoked);}
                    None
                } else {
                    let changed = smol::future::race(policy, session.stats.listen());
                    let ended = async { let _ = session.done.recv().await; };
                    smol::future::race(
                        async { smol::future::race(changed, ended).await; None },
                        async {
                            match inbox.recv().await {
                                Ok(m) => Some(m),
                                Err(_) => { session.close(); None }
                            }
                        },
                    ).await
                };
                if let Some(request)=message {
                    let result=(||->Result<()>{actor.validate(&request)?;if actor.common(&request)?{return Ok(());}
                        if request.from!=owner{return Err("PermissionDenied: audio session belongs to its opener".into());}
                        actor.host.authorization.require_message(&owner.id,&factory,"audio.open")?;
                        match request.message.kind.as_str(){"audio.start"=>{session.active.store(true,Ordering::Release);},"audio.stop"=>{session.active.store(false,Ordering::Release);},"audio.flush"=>{if let Some(p)=&playback{p.flush();}session.flush.store(true,Ordering::Release);},"audio.close"=>{session.close();},_=>return Err("unknown audio session operation".into())}
                        session.wake();
                        crate::filesystem::activity(&actor,&request.message.kind,"Audio operation accepted",&request,None);
                        actor.reply(&request,"audio.result",json!({"accepted":true}))
                    })();if let Err(e)=result{actor.error(&request,"audio-failed",e);}
                }
                actor.change_state(json!({"phase":if session.stop.load(Ordering::Acquire){"closed"}else if session.active.load(Ordering::Acquire){"running"}else{"stopped"},"capturedFrames":session.captured.load(Ordering::Relaxed),"playedFrames":session.played.load(Ordering::Relaxed),"underruns":session.underruns.load(Ordering::Relaxed),"overruns":session.overruns.load(Ordering::Relaxed),"glitches":session.glitches.load(Ordering::Relaxed),"lastGlitch":session.last_glitch.lock().unwrap().clone(),"error":session.error.lock().unwrap().clone(),"capture":capture.as_ref().map(|q|q.stats()),"playback":playback.as_ref().map(|q|q.stats())}),&cause);
                if session.stop.load(Ordering::Acquire){break;}
            }
            let _=session.done.recv().await;
            for name in [capture_name,playback_name].into_iter().flatten(){streams.media.remove(&name,End::Closed);}
            // The session can end by itself while its owner is asking it something.
            while let Ok(request)=inbox.try_recv(){actor.error(&request,"audio-failed","audio session closed");}
            let _=actor.host.remove(&actor.actor);
        }).detach();
        Ok(result)
    }
    pub async fn shutdown(&self) {
        let sessions = self.sessions.lock().unwrap().clone();
        for s in &sessions {
            s.close();
        }
        for s in sessions {
            let _ = s.done.recv().await;
        }
    }
}
fn description(operations: &[(&str, &str)]) -> Value {
    let mut messages = BTreeMap::new();
    messages.insert(
        "activity".into(),
        schema::definition(
            &["outgoing"],
            schema::activity_schema(),
            "Audio device lifecycle outcomes",
        ),
    );
    for (kind, text) in operations {
        let mut payload = schema::object(json!({}), &[]);
        if *kind == "audio.open" {
            let direction = schema::object(
                json!({
                    "channels":{"type":"array","minItems":1,"maxItems":32,"uniqueItems":true,"items":{"type":"integer","minimum":0,"maximum":31},"description":"Ordered physical channel indices"},
                    "format":aos_core::media::format_schema()
                }),
                &["channels", "format"],
            );
            payload = schema::object(json!({"capture":direction,"playback":direction}), &[]);
            payload["anyOf"] = json!([{"required":["capture"]},{"required":["playback"]}]);
        }
        if *kind == "audio.simulate" {
            payload = schema::object(json!({"event":{"enum":Event::NAMES}}), &["event"]);
        }
        messages.insert(
            (*kind).into(),
            schema::definition(&["incoming"], payload, text),
        );
    }
    messages.insert(
        "audio.result".into(),
        schema::definition(
            &["outgoing"],
            json!({"type":"object"}),
            "Audio resources and device state",
        ),
    );
    schema::description(
        "audio",
        "Native audio I/O with explicit channel mapping; no silent resampling or mixing",
        messages,
    )
}
fn capabilities(device: &Device) -> Value {
    let configs = |input| {
        let Ok(device) = device.side(input) else {
            return vec![];
        };
        supported(&device, input).unwrap_or_default().iter().filter(|c|matches!(c.sample_format(),cpal::SampleFormat::F32|cpal::SampleFormat::I16)).map(|c|json!({"channels":c.channels(),"minRate":c.min_sample_rate(),"maxRate":c.max_sample_rate(),"sampleFormat":format!("{:?}",c.sample_format())})).collect::<Vec<_>>()
    };
    let mut result = json!({"capture":configs(true),"playback":configs(false),"codecs":["pcm","opus"],"opusRate":48000,"opusChannels":[1,2]});
    if let Device::Named(device) = device {
        let id = device.id();
        result["virtual"] = json!(id.as_ref().is_ok_and(|i| i.host() == cpal::HostId::Custom));
        result["id"] = json!(id.map(|i| i.to_string()).unwrap_or_default());
    } else {
        result["default"] = json!(true);
    }
    result
}
fn supported(
    device: &cpal::Device,
    input: bool,
) -> std::result::Result<Vec<cpal::SupportedStreamConfigRange>, cpal::Error> {
    Ok(if input {
        device.supported_input_configs()?.collect()
    } else {
        device.supported_output_configs()?.collect()
    })
}

struct Codec {
    format: Format,
    encoder: Option<opus::Encoder>,
    decoder: Option<opus::Decoder>,
}
impl Codec {
    fn new(format: Format) -> Result<Self> {
        let channels = if format.channels == 1 {
            opus::Channels::Mono
        } else {
            opus::Channels::Stereo
        };
        let opus = format.codec == "opus";
        Ok(Self {
            format,
            encoder: if opus {
                Some(
                    opus::Encoder::new(48000, channels, opus::Application::Voip)
                        .map_err(|e| e.to_string())?,
                )
            } else {
                None
            },
            decoder: if opus {
                Some(opus::Decoder::new(48000, channels).map_err(|e| e.to_string())?)
            } else {
                None
            },
        })
    }
    fn encode(&mut self, input: &[f32]) -> Result<Vec<u8>> {
        if let Some(encoder) = &mut self.encoder {
            return encoder
                .encode_vec_float(input, 4000)
                .map_err(|e| e.to_string());
        }
        Ok(if self.format.sample_format.as_deref() == Some("s16le") {
            input
                .iter()
                .flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())
                .collect()
        } else {
            input.iter().flat_map(|s| s.to_le_bytes()).collect()
        })
    }
    fn decode(&mut self, input: &[u8]) -> Result<Vec<f32>> {
        if let Some(decoder) = &mut self.decoder {
            let mut samples = vec![0.0; 5760 * usize::from(self.format.channels)];
            let frames = decoder
                .decode_float(input, &mut samples, false)
                .map_err(|e| e.to_string())?;
            samples.truncate(frames * usize::from(self.format.channels));
            return Ok(samples);
        }
        let size = if self.format.sample_format.as_deref() == Some("s16le") {
            2
        } else {
            4
        };
        if !input
            .len()
            .is_multiple_of(size * usize::from(self.format.channels))
        {
            return Err("partial PCM frame".into());
        }
        let samples: Vec<f32> = input
            .chunks_exact(size)
            .map(|b| {
                if size == 2 {
                    f32::from(i16::from_le_bytes(b.try_into().unwrap())) / 32768.0
                } else {
                    f32::from_le_bytes(b.try_into().unwrap())
                }
            })
            .collect();
        if samples.iter().any(|s| !s.is_finite()) {
            return Err("nonfinite PCM sample".into());
        }
        Ok(samples)
    }
}
fn rate(d: &Direction) -> u32 {
    d.format.sample_rate.unwrap_or(48000)
}
fn configuration(
    device: &cpal::Device,
    direction: &Direction,
    input: bool,
) -> Result<(cpal::StreamConfig, cpal::SampleFormat)> {
    let side = side(input);
    // A lost device has no name either.
    let name = device
        .description()
        .map_or("(unnamed)".into(), |d| d.name().to_owned());
    let channels = direction.channels.iter().max().unwrap() + 1;
    let configs = supported(device, input)
        .map_err(|e| format!("Audio {side} device {name} is not available: {e}"))?;
    if configs.is_empty() {
        return Err(format!("{name} has no audio {side}"));
    }
    let config = configs
        .into_iter()
        .filter(|c| {
            c.channels() >= channels
                && c.contains_rate(rate(direction))
                && matches!(
                    c.sample_format(),
                    cpal::SampleFormat::F32 | cpal::SampleFormat::I16
                )
        })
        .min_by_key(|c| c.channels())
        .ok_or_else(|| {
            format!(
                "{name} does not support audio {side} with {channels} channels at {} Hz",
                rate(direction)
            )
        })?
        .with_sample_rate(rate(direction));
    Ok((config.config(), config.sample_format()))
}
/// cpal reports these for a stream that has stopped for good: the device is
/// gone, its format changed, or there is no sound system. After anything else
/// a stream can go on. ALSA restarts after an underrun or overrun. CoreAudio
/// reports an overload for information and moves to a new default output by
/// itself. Both have one kind for all errors they cannot name.
fn ends_stream(kind: cpal::ErrorKind) -> bool {
    use cpal::ErrorKind::{DeviceNotAvailable, HostUnavailable, StreamInvalidated};
    matches!(
        kind,
        DeviceNotAvailable | HostUnavailable | StreamInvalidated
    )
}
/// One open direction of a session.
struct Line {
    side: &'static str,
    stream: cpal::Stream,
    health: Arc<Health>,
}
/// Shared with the callbacks of one stream.
#[derive(Default)]
struct Health {
    callbacks: AtomicU64,
    report: Mutex<Option<Report>>,
}
struct Report {
    error: cpal::Error,
    /// Data callbacks seen before it.
    callbacks: u64,
    at: Instant,
}
impl Health {
    fn reporter(self: &Arc<Self>, session: &Arc<Session>) -> impl FnMut(cpal::Error) + use<> {
        let (health, session) = (self.clone(), session.clone());
        move |error| {
            let ends = ends_stream(error.kind());
            if !ends {
                session.glitches.fetch_add(1, Ordering::Relaxed);
            }
            let mut slot = health.report.lock().unwrap();
            // A device that keeps failing does not get more time each time.
            if let Some(report) = slot.as_mut() {
                if !ends_stream(report.error.kind()) {
                    report.error = error;
                }
            } else {
                *slot = Some(Report {
                    error,
                    callbacks: health.callbacks.load(Ordering::Relaxed),
                    at: Instant::now(),
                });
            }
            drop(slot);
            session.wake();
        }
    }
}
impl Line {
    fn play(&self, active: bool) -> Result<()> {
        // A paused device delivers nothing, which says nothing about an error.
        if let Some(report) = &mut *self.health.report.lock().unwrap() {
            report.at = Instant::now();
        }
        if active {
            self.stream.play()
        } else {
            self.stream.pause()
        }
        .map_err(|e| format!("Audio {} failed: {e}", self.side))
    }
    /// Fails once the stream has ended. The device decides that for the errors
    /// that say so. After any other, data that keeps coming shows it survived.
    fn check(&self, active: bool, session: &Session) -> Result<()> {
        let mut slot = self.health.report.lock().unwrap();
        let Some(report) = &*slot else {
            return Ok(());
        };
        if !ends_stream(report.error.kind()) {
            // One callback can already be under way when the report arrives.
            let callbacks = self.health.callbacks.load(Ordering::Relaxed);
            if callbacks > report.callbacks + 1 {
                *session.last_glitch.lock().unwrap() =
                    Some(format!("Audio {}: {}", self.side, report.error));
                *slot = None;
                return Ok(());
            }
            if !active || report.at.elapsed() < DEVICE_TIMEOUT {
                return Ok(());
            }
        }
        Err(format!("Audio {} stopped: {}", self.side, report.error))
    }
}
/// Finds audio that waits for no reason. The sender and the device keep their
/// own time, so a slower device falls further behind for as long as a session
/// lasts, and one that stalled stays behind.
struct Backlog {
    lowest: usize,
    since: Instant,
    discard: usize,
}
impl Backlog {
    /// Long enough to include the uneven arrival of packets and several
    /// callbacks of a device with a large buffer.
    const WINDOW: Duration = Duration::from_secs(1);
    fn new() -> Self {
        Self {
            lowest: usize::MAX,
            since: Instant::now(),
            discard: 0,
        }
    }
    /// Samples that waited for a whole window were never needed to bridge a
    /// gap. All but `keep` of them can go.
    fn observe(&mut self, waiting: usize, keep: usize) {
        self.lowest = self.lowest.min(waiting);
        if self.since.elapsed() >= Self::WINDOW {
            *self = Self {
                discard: self.lowest.saturating_sub(keep),
                ..Self::new()
            };
        }
    }
    /// Whether to leave out a packet of this many samples.
    fn skips(&mut self, samples: usize) -> bool {
        let skip = samples <= self.discard;
        if skip {
            self.discard -= samples;
        }
        skip
    }
}
fn run(
    device: Device,
    spec: Open,
    capture: Option<Arc<Queue>>,
    playback: Option<Arc<Queue>>,
    session: Arc<Session>,
    ready: smol::channel::Sender<Result<()>>,
) -> Result<()> {
    let capacity = |d: &Option<Direction>| {
        d.as_ref().map_or(1, |d| {
            (rate(d) as usize / 5) * usize::from(d.format.channels)
        })
    };
    let (mut capture_tx, mut capture_rx) = rtrb::RingBuffer::<f32>::new(capacity(&spec.capture));
    let (mut playback_tx, mut playback_rx) = rtrb::RingBuffer::<f32>::new(capacity(&spec.playback));
    let flush_generation = Arc::new(AtomicU64::new(0));
    let mut native = vec![];
    if let Some(d) = &spec.capture {
        let device = device.side(true)?;
        let (config, format) = configuration(&device, d, true)?;
        let mapping = d.channels.clone();
        let channels = usize::from(config.channels);
        let overruns = session.overruns.clone();
        let health = Arc::new(Health::default());
        let report = health.reporter(&session);
        let delivered = health.clone();
        let callback = move |samples: &[f32]| {
            delivered.callbacks.fetch_add(1, Ordering::Relaxed);
            for frame in samples.chunks_exact(channels) {
                if capture_tx.slots() < mapping.len() {
                    overruns.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                for channel in &mapping {
                    if capture_tx.push(frame[usize::from(*channel)]).is_err() {
                        overruns.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        };
        native.push(Line {
            side: side(true),
            stream: build_input(&device, config, format, callback, report)?,
            health,
        });
    }
    if let Some(d) = &spec.playback {
        let device = device.side(false)?;
        let (config, format) = configuration(&device, d, false)?;
        let mapping = d.channels.clone();
        let channels = usize::from(config.channels);
        let underruns = session.underruns.clone();
        let generation = flush_generation.clone();
        let mut seen = 0;
        let health = Arc::new(Health::default());
        let report = health.reporter(&session);
        let delivered = health.clone();
        let callback = move |samples: &mut [f32]| {
            delivered.callbacks.fetch_add(1, Ordering::Relaxed);
            let current = generation.load(Ordering::Acquire);
            if current != seen {
                while playback_rx.pop().is_ok() {}
                seen = current;
            }
            samples.fill(0.0);
            for frame in samples.chunks_exact_mut(channels) {
                if playback_rx.slots() < mapping.len() {
                    underruns.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                for channel in &mapping {
                    match playback_rx.pop() {
                        Ok(sample) => frame[usize::from(*channel)] = sample,
                        Err(_) => {
                            underruns.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }
        };
        native.push(Line {
            side: side(false),
            stream: build_output(&device, config, format, callback, report)?,
            health,
        });
    }
    let mut encoder = spec
        .capture
        .as_ref()
        .map(|d| Codec::new(d.format.clone()))
        .transpose()?;
    let mut decoder = spec
        .playback
        .as_ref()
        .map(|d| Codec::new(d.format.clone()))
        .transpose()?;
    let mut samples = vec![];
    let mut sample_frames = 0u64;
    let mut pending_playback = std::collections::VecDeque::new();
    let mut backlog = Backlog::new();
    let mut started = false;
    let mut last_stats = Instant::now();
    let mut reported = (0, 0, 0, 0, 0);
    let _ = ready.try_send(Ok(()));
    while !session.stop.load(Ordering::Acquire) {
        let active = session.active.load(Ordering::Acquire);
        if active != started {
            for line in &native {
                line.play(active)?;
            }
            started = active;
            backlog = Backlog::new();
        }
        for line in &native {
            line.check(active, &session)?;
        }
        if session.flush.swap(false, Ordering::AcqRel) {
            flush_generation.fetch_add(1, Ordering::Release);
            pending_playback.clear();
        }
        if active {
            if let (Some(d), Some(q), Some(codec)) = (&spec.capture, &capture, &mut encoder) {
                let channels = usize::from(d.format.channels);
                let width = if d.format.sample_format.as_deref() == Some("s16le") {
                    2
                } else {
                    4
                };
                let frames = if d.format.codec == "opus" {
                    960
                } else {
                    ((rate(d) / 50) as usize).min(32768 / (channels * width))
                };
                let frame_samples = frames * channels;
                let duration = frames as u64 * 1_000_000 / u64::from(rate(d));
                while samples.len() < frame_samples {
                    match capture_rx.pop() {
                        Ok(sample) => samples.push(sample),
                        Err(_) => break,
                    }
                }
                if samples.len() >= frame_samples {
                    let bytes = codec.encode(&samples[..frame_samples])?;
                    samples.drain(..frame_samples);
                    q.try_send(Frame {
                        timestamp_us: sample_frames * 1_000_000 / u64::from(rate(d)),
                        duration_us: Some(duration),
                        keyframe: false,
                        data: bytes,
                    })?;
                    sample_frames += frames as u64;
                    session.captured.fetch_add(1, Ordering::Relaxed);
                }
            }
            if let (Some(d), Some(q), Some(codec)) = (&spec.playback, &playback, &mut decoder) {
                if pending_playback.is_empty()
                    && let Some(frame) = q.read()?
                {
                    let decoded = codec.decode(&frame.data)?;
                    if backlog.skips(decoded.len()) {
                        q.record_drop();
                    } else {
                        pending_playback.extend(decoded);
                        session.played.fetch_add(1, Ordering::Relaxed);
                    }
                }
                while playback_tx.slots() > 0 {
                    let Some(sample) = pending_playback.pop_front() else {
                        break;
                    };
                    playback_tx
                        .push(sample)
                        .map_err(|_| "playback queue capacity exceeded")?;
                }
                // One 20 ms packet stays, in case the next arrives later than
                // any did during the window.
                backlog.observe(
                    playback_tx.buffer().capacity() - playback_tx.slots() + pending_playback.len(),
                    rate(d) as usize / 50 * usize::from(d.format.channels),
                );
            }
        }
        if active {
            // Sample live audio counters at most ten times per second. The
            // device pump paces frames, the actor never polls a silent device.
            if last_stats.elapsed() >= Duration::from_millis(100) {
                let counts = (
                    session.captured.load(Ordering::Relaxed),
                    session.played.load(Ordering::Relaxed),
                    session.underruns.load(Ordering::Relaxed),
                    session.overruns.load(Ordering::Relaxed),
                    session.glitches.load(Ordering::Relaxed),
                );
                if counts != reported {
                    reported = counts;
                    session.stats.notify(usize::MAX);
                }
                last_stats = Instant::now();
            }
            std::thread::park_timeout(Duration::from_millis(2));
        } else {
            std::thread::park();
        }
    }
    drop(native);
    for q in [capture, playback].into_iter().flatten() {
        q.end(End::Closed);
    }
    Ok(())
}
fn build_input(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    format: cpal::SampleFormat,
    mut callback: impl FnMut(&[f32]) + Send + 'static,
    error: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream> {
    let chunk = (32768 / usize::from(config.channels)) * usize::from(config.channels);
    match format {
        cpal::SampleFormat::F32 => device.build_input_stream(
            config,
            move |data: &[f32], _| callback(data),
            error,
            Some(DEVICE_TIMEOUT),
        ),
        cpal::SampleFormat::I16 => {
            let mut buffer = vec![0f32; 32768];
            device.build_input_stream(
                config,
                move |data: &[i16], _| {
                    for chunk in data.chunks(chunk) {
                        for (out, s) in buffer.iter_mut().zip(chunk) {
                            *out = f32::from(*s) / 32768.0;
                        }
                        callback(&buffer[..chunk.len()]);
                    }
                },
                error,
                Some(DEVICE_TIMEOUT),
            )
        }
        _ => return Err("unsupported device sample format".into()),
    }
    .map_err(|e| e.to_string())
}
fn build_output(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    format: cpal::SampleFormat,
    mut callback: impl FnMut(&mut [f32]) + Send + 'static,
    error: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream> {
    let chunk = (32768 / usize::from(config.channels)) * usize::from(config.channels);
    match format {
        cpal::SampleFormat::F32 => device.build_output_stream(
            config,
            move |data: &mut [f32], _| callback(data),
            error,
            Some(DEVICE_TIMEOUT),
        ),
        cpal::SampleFormat::I16 => {
            let mut buffer = vec![0f32; 32768];
            device.build_output_stream(
                config,
                move |data: &mut [i16], _| {
                    for chunk in data.chunks_mut(chunk) {
                        callback(&mut buffer[..chunk.len()]);
                        for (out, s) in chunk.iter_mut().zip(&buffer) {
                            *out = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
                        }
                    }
                },
                error,
                Some(DEVICE_TIMEOUT),
            )
        }
        _ => return Err("unsupported device sample format".into()),
    }
    .map_err(|e| e.to_string())
}
