use crate::runtime::Result;
use aos_core::media::{Contract, Frame, Overflow};
use event_listener::{Event, EventListener};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
#[derive(Clone, Debug, PartialEq)]
pub enum End {
    Finished,
    Closed,
    Revoked,
    Failed(String),
}
struct State {
    items: VecDeque<(Frame, Instant)>,
    bytes: usize,
    duration: u64,
    dropped: u64,
    accepted: u64,
    end: Option<End>,
}
pub struct Queue {
    pub contract: Contract,
    state: Mutex<State>,
    changed: Event,
    closed: Event,
    cleanup: OnceLock<Arc<Event>>,
}
impl Queue {
    pub fn new(contract: Contract) -> Result<Arc<Self>> {
        contract.validate()?;
        Ok(Arc::new(Self {
            contract,
            state: Mutex::new(State {
                items: VecDeque::new(),
                bytes: 0,
                duration: 0,
                dropped: 0,
                accepted: 0,
                end: None,
            }),
            changed: Event::new(),
            closed: Event::new(),
            cleanup: OnceLock::new(),
        }))
    }
    fn pop(s: &mut State) -> Option<Frame> {
        s.items.pop_front().map(|(f, _)| {
            s.bytes -= f.data.len();
            s.duration -= f.duration_us.unwrap_or(0);
            f
        })
    }
    fn expire(&self, s: &mut State) {
        if let Contract::Media { queue, .. } = &self.contract {
            while s.items.front().is_some_and(|(_, t)| {
                t.elapsed() > Duration::from_millis(queue.max_buffered_duration_ms)
            }) {
                Self::pop(s);
                s.dropped += 1;
            }
        }
    }
    pub fn try_send(&self, mut frame: Frame) -> Result<bool> {
        if let Contract::Media { format, .. } = &self.contract {
            let duration = if format.codec == "pcm" {
                let width = if format.sample_format.as_deref() == Some("s16le") {
                    2
                } else {
                    4
                };
                let stride = width * usize::from(format.channels);
                if frame.data.is_empty() || !frame.data.len().is_multiple_of(stride) {
                    return Err("partial or empty PCM frame".into());
                }
                (frame.data.len() / stride) as u64 * 1_000_000
                    / u64::from(format.sample_rate.unwrap())
            } else {
                opus::packet::get_nb_samples(&frame.data, 48000).map_err(|e| e.to_string())? as u64
                    * 1_000_000
                    / 48000
            };
            if frame.duration_us.is_some_and(|d| d != duration) {
                return Err("frame duration disagrees with payload".into());
            }
            frame.duration_us = Some(duration);
        }
        let (count, bytes) = self.contract.limits();
        if frame.data.len() > bytes || frame.data.len() > 32768 {
            return Err("frame exceeds queue/message limit".into());
        }
        if let Contract::Data {
            max_message_bytes, ..
        } = &self.contract
            && frame.data.len() > *max_message_bytes
        {
            return Err("message exceeds negotiated maximum".into());
        }
        if let Contract::Media { queue, .. } = &self.contract
            && frame.duration_us.unwrap_or(0) > queue.max_buffered_duration_ms * 1000
        {
            return Err("frame duration exceeds queue capacity".into());
        }
        let mut s = self.state.lock().unwrap();
        self.expire(&mut s);
        if let Some(end) = &s.end {
            return Err(format!("stream ended: {end:?}"));
        }
        let full = |s: &State| {
            s.items.len() >= count
                || s.bytes + frame.data.len() > bytes
                || matches!(&self.contract,Contract::Media{queue,..} if s.duration+frame.duration_us.unwrap_or(0)>queue.max_buffered_duration_ms*1000)
        };
        while full(&s) {
            match self.contract.overflow() {
                Overflow::Backpressure => return Ok(false),
                Overflow::Reject => return Err("stream queue full; not accepted".into()),
                Overflow::DropNewest => {
                    s.dropped += 1;
                    return Ok(true);
                }
                Overflow::DropOldest => {
                    Self::pop(&mut s);
                    s.dropped += 1;
                }
            }
        }
        s.bytes += frame.data.len();
        s.duration += frame.duration_us.unwrap_or(0);
        s.accepted += 1;
        s.items.push_back((frame, Instant::now()));
        self.changed.notify(usize::MAX);
        Ok(true)
    }
    pub async fn send(&self, frame: Frame) -> Result<()> {
        loop {
            let changed = self.listen();
            if self.try_send(frame.clone())? {
                return Ok(());
            }
            changed.await;
        }
    }
    pub fn read(&self) -> Result<Option<Frame>> {
        let mut s = self.state.lock().unwrap();
        self.expire(&mut s);
        if let Some(frame) = Self::pop(&mut s) {
            self.changed.notify(usize::MAX);
            return Ok(Some(frame));
        }
        match &s.end {
            None | Some(End::Finished) => Ok(None),
            Some(end) => Err(format!("stream ended: {end:?}")),
        }
    }
    /// Register before checking readiness. A shared token could be consumed by
    /// the wrong side of a full-duplex transfer, stranding other waiters.
    pub fn listen(&self) -> EventListener {
        self.changed.listen()
    }
    pub async fn ended(&self) -> End {
        loop {
            let closed = self.closed.listen();
            if let Some(end) = self.state.lock().unwrap().end.clone() {
                return end;
            }
            closed.await;
        }
    }
    pub async fn aborted(&self) -> End {
        loop {
            let closed = self.closed.listen();
            if let Some(end) = self.state.lock().unwrap().end.clone()
                && end != End::Finished
            {
                return end;
            }
            closed.await;
        }
    }
    pub fn on_end(&self, wake: Arc<Event>) {
        self.cleanup.get_or_init(|| wake.clone());
        if self.state.lock().unwrap().end.is_some() {
            wake.notify(usize::MAX);
        }
    }
    pub fn end(&self, end: End) {
        let mut s = self.state.lock().unwrap();
        // Cleanup must not replace the original failure/revocation with "closed".
        // An explicit abort may still discard a producer's pending finished data.
        if s.end.is_none()
            || (matches!(s.end, Some(End::Finished)) && !matches!(end, End::Finished))
        {
            if !matches!(end, End::Finished) {
                s.items.clear();
                s.bytes = 0;
                s.duration = 0;
            }
            s.end = Some(end);
            drop(s);
            self.changed.notify(usize::MAX);
            self.closed.notify(usize::MAX);
            if let Some(cleanup) = self.cleanup.get() {
                cleanup.notify(usize::MAX);
            }
        }
    }
    pub fn terminal(&self) -> Option<End> {
        let s = self.state.lock().unwrap();
        if s.items.is_empty() {
            s.end.clone()
        } else {
            None
        }
    }
    pub fn flush(&self) {
        let mut s = self.state.lock().unwrap();
        s.dropped += s.items.len() as u64;
        s.items.clear();
        s.bytes = 0;
        s.duration = 0;
        self.changed.notify(usize::MAX);
    }
    pub fn record_drop(&self) {
        self.state.lock().unwrap().dropped += 1;
    }
    pub fn stats(&self) -> Value {
        let mut s = self.state.lock().unwrap();
        self.expire(&mut s);
        json!({"frames":s.items.len(),"bytes":s.bytes,"bufferedDurationUs":s.duration,"dropped":s.dropped,"accepted":s.accepted,"end":s.end.as_ref().map(|e|format!("{e:?}"))})
    }
}
