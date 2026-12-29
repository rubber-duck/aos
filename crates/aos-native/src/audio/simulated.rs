//! Audio devices without hardware. Each open stream is a timer thread that
//! calls the same cpal callbacks as a real backend.
use cpal::{
    BufferSize, Data, DeviceDescription, DeviceDescriptionBuilder, DeviceId, Error, ErrorKind,
    FrameCount, HostId, InputCallbackInfo, InputStreamTimestamp, OutputCallbackInfo,
    OutputStreamTimestamp, SampleFormat, StreamConfig, StreamInstant, SupportedBufferSize,
    SupportedStreamConfig, SupportedStreamConfigRange,
    traits::{DeviceTrait, StreamTrait},
};
use std::{
    fmt,
    hash::{Hash, Hasher},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

/// What one direction of a device offers.
#[derive(Clone, Copy)]
pub struct Side {
    pub channels: u16,
    pub rates: &'static [u32],
    /// Frames per callback.
    pub period: u32,
    /// How fast the device's own clock runs. 1.0 keeps the nominal rate.
    pub speed: f64,
}
#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Event {
    /// A buffer underrun or overrun. The stream goes on.
    Glitch,
    /// An error the backend cannot name. The stream goes on.
    Unknown,
    /// The same error, and no callback after it.
    Stall,
    Unplug,
    Plug,
}
impl Event {
    pub const NAMES: [&str; 5] = ["glitch", "unknown", "stall", "unplug", "plug"];
}
#[derive(Clone)]
pub struct Simulated(Arc<Device>);
struct Device {
    name: &'static str,
    input: Option<Side>,
    output: Option<Side>,
    unplugged: AtomicBool,
    streams: Mutex<Vec<Weak<Control>>>,
    heard: Mutex<Option<(f32, Instant)>>,
}
struct Control {
    playing: AtomicBool,
    silent: AtomicBool,
    closed: AtomicBool,
    error: Mutex<Box<dyn FnMut(Error) + Send>>,
}
pub struct Stream {
    control: Arc<Control>,
    period: u32,
    started: Instant,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Simulated {
    pub fn new(name: &'static str, input: Option<Side>, output: Option<Side>) -> Self {
        Self(Arc::new(Device {
            name,
            input,
            output,
            unplugged: AtomicBool::new(false),
            streams: Mutex::default(),
            heard: Mutex::default(),
        }))
    }
    /// One device for both directions.
    pub fn duplex() -> Self {
        let side = Some(Side {
            channels: 8,
            rates: &[48000],
            period: 480,
            speed: 1.0,
        });
        Self::new("Virtual device", side, side)
    }
    /// Like a laptop's microphone: one channel and no output.
    pub fn microphone() -> Self {
        let side = Side {
            channels: 1,
            rates: &[16000, 48000],
            period: 512,
            speed: 1.0,
        };
        Self::new("Virtual microphone", Some(side), None)
    }
    /// Like a laptop's speakers: two channels and no input.
    pub fn speakers() -> Self {
        Self::speakers_at(1.0)
    }
    pub fn speakers_at(speed: f64) -> Self {
        let side = Side {
            channels: 2,
            rates: &[44100, 48000],
            period: 1024,
            speed,
        };
        Self::new("Virtual speakers", None, Some(side))
    }
    pub fn device(&self) -> cpal::Device {
        cpal::platform::CustomDevice::from_device(self.clone()).into()
    }
    pub fn simulate(&self, event: Event) {
        let streams: Vec<_> = {
            let mut streams = self.0.streams.lock().unwrap();
            streams.retain(|s| s.strong_count() > 0);
            streams.iter().filter_map(Weak::upgrade).collect()
        };
        if matches!(event, Event::Plug | Event::Unplug) {
            let unplugged = event == Event::Unplug;
            self.0.unplugged.store(unplugged, Ordering::Release);
        }
        let error = match event {
            Event::Glitch => ErrorKind::Xrun.into(),
            Event::Unknown | Event::Stall => {
                Error::with_message(ErrorKind::BackendError, "Unknown backend error")
            }
            Event::Unplug => {
                Error::with_message(ErrorKind::DeviceNotAvailable, "Device disconnected")
            }
            Event::Plug => return,
        };
        for stream in streams {
            if matches!(event, Event::Stall | Event::Unplug) {
                stream.silent.store(true, Ordering::Release);
            }
            (stream.error.lock().unwrap())(error.clone());
        }
    }
    /// Streams that nobody has closed.
    #[cfg(test)]
    pub fn open_streams(&self) -> usize {
        let streams = self.0.streams.lock().unwrap();
        streams.iter().filter(|s| s.strong_count() > 0).count()
    }
    /// The last sound the device played, and when it did.
    #[cfg(test)]
    pub fn heard(&self) -> Option<(f32, Instant)> {
        *self.0.heard.lock().unwrap()
    }
    fn configs(
        &self,
        side: Option<Side>,
    ) -> Result<std::vec::IntoIter<SupportedStreamConfigRange>, Error> {
        if self.0.unplugged.load(Ordering::Acquire) {
            return Err(ErrorKind::DeviceNotAvailable.into());
        }
        let configs = side.map_or(vec![], |side| {
            let size = SupportedBufferSize::Range {
                min: side.period,
                max: side.period,
            };
            let config = |rate: &u32| {
                SupportedStreamConfigRange::new(
                    side.channels,
                    *rate,
                    *rate,
                    size,
                    SampleFormat::F32,
                )
            };
            side.rates.iter().map(config).collect()
        });
        Ok(configs.into_iter())
    }
    fn default_config(&self, side: Option<Side>) -> Result<SupportedStreamConfig, Error> {
        let last = self.configs(side)?.next_back();
        Ok(last
            .ok_or(ErrorKind::UnsupportedConfig)?
            .with_max_sample_rate())
    }
    fn stream(
        &self,
        side: Option<Side>,
        config: StreamConfig,
        format: SampleFormat,
        mut callback: impl FnMut(&mut [f32], StreamInstant) + Send + 'static,
        error: impl FnMut(Error) + Send + 'static,
    ) -> Result<Stream, Error> {
        let offered = self.configs(side)?.any(|c| {
            c.channels() == config.channels
                && c.contains_rate(config.sample_rate)
                && c.sample_format() == format
        });
        let Some(side) = side.filter(|_| offered && config.buffer_size == BufferSize::Default)
        else {
            return Err(ErrorKind::UnsupportedConfig.into());
        };
        let control = Arc::new(Control {
            playing: AtomicBool::new(false),
            silent: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            error: Mutex::new(Box::new(error)),
        });
        self.0
            .streams
            .lock()
            .unwrap()
            .push(Arc::downgrade(&control));
        let started = Instant::now();
        let period = Duration::from_secs_f64(
            f64::from(side.period) / f64::from(config.sample_rate) / side.speed,
        );
        let mut buffer = vec![0f32; side.period as usize * usize::from(config.channels)];
        let state = control.clone();
        let thread = std::thread::Builder::new()
            .name("aos-audio-virtual".into())
            .spawn(move || {
                let mut next = Instant::now();
                while !state.closed.load(Ordering::Acquire) {
                    if !state.playing.load(Ordering::Acquire)
                        || state.silent.load(Ordering::Acquire)
                    {
                        std::thread::park();
                        next = Instant::now() + period;
                        continue;
                    }
                    let wait = next.saturating_duration_since(Instant::now());
                    if !wait.is_zero() {
                        std::thread::park_timeout(wait);
                        continue;
                    }
                    next += period;
                    callback(&mut buffer, instant(started));
                }
            })
            .map_err(|_| ErrorKind::ResourceExhausted)?;
        Ok(Stream {
            control,
            period: side.period,
            started,
            thread: Some(thread),
        })
    }
}
fn instant(started: Instant) -> StreamInstant {
    StreamInstant::from_nanos(started.elapsed().as_nanos() as u64)
}
impl DeviceTrait for Simulated {
    type SupportedInputConfigs = std::vec::IntoIter<SupportedStreamConfigRange>;
    type SupportedOutputConfigs = std::vec::IntoIter<SupportedStreamConfigRange>;
    type Stream = Stream;

    fn description(&self) -> Result<DeviceDescription, Error> {
        Ok(DeviceDescriptionBuilder::new(self.0.name).build())
    }
    fn id(&self) -> Result<DeviceId, Error> {
        Ok(DeviceId::new(HostId::Custom, self.0.name))
    }
    fn supported_input_configs(&self) -> Result<Self::SupportedInputConfigs, Error> {
        self.configs(self.0.input)
    }
    fn supported_output_configs(&self) -> Result<Self::SupportedOutputConfigs, Error> {
        self.configs(self.0.output)
    }
    fn default_input_config(&self) -> Result<SupportedStreamConfig, Error> {
        self.default_config(self.0.input)
    }
    fn default_output_config(&self) -> Result<SupportedStreamConfig, Error> {
        self.default_config(self.0.output)
    }
    /// The microphone hears a quiet tone.
    fn build_input_stream_raw<D, E>(
        &self,
        config: StreamConfig,
        format: SampleFormat,
        mut data: D,
        error: E,
        _: Option<Duration>,
    ) -> Result<Stream, Error>
    where
        D: FnMut(&Data, &InputCallbackInfo) + Send + 'static,
        E: FnMut(Error) + Send + 'static,
    {
        let mut position = 0u32;
        let callback = move |buffer: &mut [f32], now| {
            for frame in buffer.chunks_exact_mut(usize::from(config.channels)) {
                frame.fill((position as f32 * 0.05).sin() * 0.1);
                position = (position + 1) % config.sample_rate;
            }
            // SAFETY: the buffer outlives the call and holds f32 samples, the
            // only format this device offers.
            let samples = unsafe {
                Data::from_parts(buffer.as_mut_ptr().cast(), buffer.len(), SampleFormat::F32)
            };
            let timestamp = InputStreamTimestamp {
                callback: now,
                capture: now,
            };
            data(&samples, &InputCallbackInfo::new(timestamp));
        };
        self.stream(self.0.input, config, format, callback, error)
    }
    fn build_output_stream_raw<D, E>(
        &self,
        config: StreamConfig,
        format: SampleFormat,
        mut data: D,
        error: E,
        _: Option<Duration>,
    ) -> Result<Stream, Error>
    where
        D: FnMut(&mut Data, &OutputCallbackInfo) + Send + 'static,
        E: FnMut(Error) + Send + 'static,
    {
        let device = self.0.clone();
        let callback = move |buffer: &mut [f32], now| {
            buffer.fill(0.0);
            // SAFETY: as for the input.
            let mut samples = unsafe {
                Data::from_parts(buffer.as_mut_ptr().cast(), buffer.len(), SampleFormat::F32)
            };
            let timestamp = OutputStreamTimestamp {
                callback: now,
                playback: now,
            };
            data(&mut samples, &OutputCallbackInfo::new(timestamp));
            if let Some(sound) = buffer.iter().rfind(|s| **s != 0.0) {
                *device.heard.lock().unwrap() = Some((*sound, Instant::now()));
            }
        };
        self.stream(self.0.output, config, format, callback, error)
    }
}
impl StreamTrait for Stream {
    fn play(&self) -> Result<(), Error> {
        self.set(true)
    }
    fn pause(&self) -> Result<(), Error> {
        self.set(false)
    }
    fn now(&self) -> StreamInstant {
        instant(self.started)
    }
    fn buffer_size(&self) -> Result<FrameCount, Error> {
        Ok(self.period)
    }
}
impl Stream {
    fn set(&self, playing: bool) -> Result<(), Error> {
        self.control.playing.store(playing, Ordering::Release);
        self.wake();
        Ok(())
    }
    fn wake(&self) {
        if let Some(thread) = &self.thread {
            thread.thread().unpark();
        }
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        self.control.closed.store(true, Ordering::Release);
        self.wake();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
impl PartialEq for Simulated {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}
impl Eq for Simulated {}
impl Hash for Simulated {
    fn hash<H: Hasher>(&self, state: &mut H) {
        Arc::as_ptr(&self.0).hash(state);
    }
}
impl fmt::Display for Simulated {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0.name)
    }
}
impl fmt::Debug for Simulated {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0.name)
    }
}
