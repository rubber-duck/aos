//! Native WebRTC adapter. SDP is control data; media is Opus RTP, never a data channel.
use super::queue::{End, Queue};
use crate::runtime::{Result, deadline};
use aos_core::media::{Contract, Frame, Reliability};
use bytes::BytesMut;
use event_listener::Event;
use rtc::{
    media_stream::MediaStreamTrack,
    rtp_transceiver::rtp_sender::{
        RTCRtpCodec, RTCRtpCodecParameters, RTCRtpCodingParameters, RTCRtpEncodingParameters,
        RtpCodecKind,
    },
};
use smol::channel::{Receiver, Sender, bounded};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use webrtc::{
    data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit},
    media_stream::{
        track_local::{TrackLocal, static_rtp::TrackLocalStaticRTP},
        track_remote::{TrackRemote, TrackRemoteEvent},
    },
    peer_connection::*,
};

#[derive(Default)]
struct Connection {
    connected: AtomicBool,
    channel_open: AtomicBool,
    changed: Event,
}
impl Connection {
    fn is_ready(&self) -> bool {
        self.connected.load(Ordering::Acquire) && self.channel_open.load(Ordering::Acquire)
    }
    fn set(&self, connected: bool) {
        if self.connected.swap(connected, Ordering::AcqRel) != connected {
            self.changed.notify(usize::MAX);
        }
    }
    async fn wait(&self, expected: bool) {
        loop {
            let changed = self.changed.listen();
            if self.is_ready() == expected {
                return;
            }
            changed.await;
        }
    }
}

pub struct Rtc {
    pub peer: Arc<dyn PeerConnection>,
    pub incoming: Arc<Queue>,
    pub outgoing: Arc<Queue>,
    gathered: Receiver<()>,
    ready: Arc<Connection>,
    tasks: Arc<Mutex<Vec<smol::Task<()>>>>,
}
struct Handler {
    remote_track: AtomicBool,
    incoming: Arc<Queue>,
    outgoing: Arc<Queue>,
    gathered: Sender<()>,
    ready: Arc<Connection>,
    tasks: Arc<Mutex<Vec<smol::Task<()>>>>,
}
fn data_pump(
    channel: Arc<dyn DataChannel>,
    incoming: Arc<Queue>,
    outgoing: Arc<Queue>,
    tasks: &Mutex<Vec<smol::Task<()>>>,
    ready: Arc<Connection>,
) {
    let send_ready = ready.clone();
    let send_channel = channel.clone();
    let closed = incoming.clone();
    let outgoing_fail = outgoing.clone();
    tasks.lock().unwrap().push(smol::spawn(async move {
        let result: Result<()> = async {
            smol::future::race(
                async {
                    send_ready.wait(true).await;
                    Ok(())
                },
                async {
                    outgoing.aborted().await;
                    Err("stream aborted before opening")
                },
            )
            .await?;
            loop {
                let readable = outgoing.listen();
                match outgoing.read()? {
                    Some(frame) => {
                        let mut bytes = BytesMut::with_capacity(frame.data.len() + 1);
                        bytes.extend_from_slice(&[0]);
                        bytes.extend_from_slice(&frame.data);
                        send_channel.send(bytes).await.map_err(|e| e.to_string())?;
                    }
                    None => {
                        if outgoing.terminal() == Some(End::Finished) {
                            send_channel
                                .send(BytesMut::from(&[1u8][..]))
                                .await
                                .map_err(|e| e.to_string())?;
                            return Ok(());
                        }
                        readable.await;
                    }
                }
            }
        }
        .await;
        if let Err(error) = result {
            closed.end(End::Failed(error));
        }
    }));
    tasks.lock().unwrap().push(smol::spawn(async move {
        let mut finished = false;
        while let Some(event) = channel.poll().await {
            match event {
                DataChannelEvent::OnOpen => {
                    ready.channel_open.store(true, Ordering::Release);
                    ready.changed.notify(usize::MAX);
                }
                DataChannelEvent::OnMessage(msg) => {
                    if msg.data.as_ref() == [1] {
                        incoming.end(End::Finished);
                        finished = true;
                        continue;
                    }
                    if finished || msg.data.first() != Some(&0) || msg.is_string {
                        incoming.end(End::Failed("expected binary data".into()));
                        break;
                    }
                    if let Err(error) = incoming
                        .send(Frame {
                            timestamp_us: 0,
                            duration_us: None,
                            keyframe: false,
                            data: msg.data[1..].to_vec(),
                        })
                        .await
                    {
                        incoming.end(End::Failed(error));
                        break;
                    }
                }
                DataChannelEvent::OnClose | DataChannelEvent::OnError => break,
                _ => {}
            }
        }
        // SCTP closure alone is not successful application EOF.
        if !finished {
            incoming.end(End::Failed("WebRTC data channel closed".into()));
        }
        outgoing_fail.end(End::Closed);
    }));
}
#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gathered.try_send(());
        }
    }
    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        self.ready.set(state == RTCPeerConnectionState::Connected);
        if matches!(
            state,
            RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
        ) {
            self.incoming.end(End::Failed(format!("WebRTC {state:?}")));
            self.outgoing.end(End::Closed);
        }
    }
    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        let _ = channel.close().await;
    }
    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        if self.remote_track.swap(true, Ordering::AcqRel) {
            self.incoming.end(End::Failed(
                "multiple incoming tracks are not negotiated".into(),
            ));
            return;
        }
        let incoming = self.incoming.clone();
        self.tasks.lock().unwrap().push(smol::spawn(async move {
            if track.kind().await != RtpCodecKind::Audio {
                incoming.end(End::Failed("unsupported remote media".into()));
                return;
            }
            let mut previous = None;
            let mut origin = None;
            let mut ticks = 0u64;
            while let Some(event) = track.poll().await {
                match event {
                    TrackRemoteEvent::OnRtpPacket(packet) => {
                        let stamp = packet.header.timestamp;
                        if let Some(prev) = previous {
                            let delta = stamp.wrapping_sub(prev);
                            if delta == 0 || delta > i32::MAX as u32 {
                                incoming.record_drop();
                                continue;
                            }
                            ticks += u64::from(delta);
                        } else {
                            origin = Some(stamp);
                        }
                        previous = Some(stamp);
                        let duration = match opus::packet::get_nb_samples(&packet.payload, 48000) {
                            Ok(n) => n as u64 * 1_000_000 / 48000,
                            Err(e) => {
                                incoming.end(End::Failed(e.to_string()));
                                break;
                            }
                        };
                        let _ = incoming.try_send(Frame {
                            timestamp_us: if origin.is_some() {
                                ticks * 1_000_000 / 48000
                            } else {
                                0
                            },
                            duration_us: Some(duration),
                            keyframe: false,
                            data: packet.payload.to_vec(),
                        });
                    }
                    TrackRemoteEvent::OnError | TrackRemoteEvent::OnEnded => break,
                    _ => {}
                }
            }
            incoming.end(End::Failed("remote media track ended".into()));
        }));
    }
}
impl Rtc {
    pub async fn new(contract: Contract, _offerer: bool, bind: &str) -> Result<Arc<Self>> {
        contract.validate()?;
        if matches!(&contract,Contract::Media{format,..} if format.codec!="opus") {
            return Err(
                "WebRTC media requires Opus; choose explicit audio codec conversion".into(),
            );
        }
        let incoming = Queue::new(contract.clone())?;
        let outgoing = Queue::new(contract.clone())?;
        let (gathered, rx) = bounded(1);
        // SCTP readiness can follow the peer's connected callback.
        let ready = Arc::new(Connection {
            channel_open: AtomicBool::new(matches!(contract, Contract::Media { .. })),
            ..Connection::default()
        });
        let shared_tasks = Arc::new(Mutex::new(vec![]));
        let mut engine = MediaEngine::default();
        engine
            .register_codec(
                RTCRtpCodecParameters {
                    rtp_codec: RTCRtpCodec {
                        mime_type: "audio/opus".into(),
                        clock_rate: 48000,
                        channels: 2,
                        sdp_fmtp_line: String::new(),
                        rtcp_feedback: vec![],
                    },
                    payload_type: 111,
                },
                RtpCodecKind::Audio,
            )
            .map_err(|e| e.to_string())?;
        let pc = PeerConnectionBuilder::new()
            .with_media_engine(engine)
            .with_runtime(webrtc::runtime::default_runtime().unwrap())
            .with_data_channel_send_buffer_limit(contract.limits().1 + 1)
            .with_handler(Arc::new(Handler {
                remote_track: AtomicBool::new(false),
                incoming: incoming.clone(),
                outgoing: outgoing.clone(),
                gathered,
                ready: ready.clone(),
                tasks: shared_tasks.clone(),
            }))
            .with_udp_addrs(vec![bind.to_string()])
            .build()
            .await
            .map_err(|e| e.to_string())?;
        let peer: Arc<dyn PeerConnection> = Arc::new(pc);
        let result = Arc::new(Self {
            peer: peer.clone(),
            incoming,
            outgoing,
            gathered: rx,
            ready,
            tasks: shared_tasks.clone(),
        });
        match contract {
            Contract::Data {
                ordered,
                reliability,
                ..
            } => {
                let channel = peer
                    .create_data_channel(
                        "aos",
                        Some(RTCDataChannelInit {
                            ordered,
                            protocol: "aos/data-v1".into(),
                            negotiated: Some(0),
                            max_retransmits: if reliability == Reliability::BestEffort {
                                Some(0)
                            } else {
                                None
                            },
                            ..Default::default()
                        }),
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                // Sending waits for the connection; event receiver is installed immediately.
                data_pump(
                    channel,
                    result.incoming.clone(),
                    result.outgoing.clone(),
                    &shared_tasks,
                    result.ready.clone(),
                );
            }
            Contract::Media { .. } => {
                let mut random = [0; 4];
                getrandom::fill(&mut random).map_err(|e| e.to_string())?;
                let ssrc = u32::from_le_bytes(random).max(1);
                let track = Arc::new(TrackLocalStaticRTP::new(MediaStreamTrack::new(
                    "aos".into(),
                    "audio".into(),
                    "AOS audio".into(),
                    RtpCodecKind::Audio,
                    vec![RTCRtpEncodingParameters {
                        rtp_coding_parameters: RTCRtpCodingParameters {
                            ssrc: Some(ssrc),
                            ..Default::default()
                        },
                        codec: RTCRtpCodec {
                            mime_type: "audio/opus".into(),
                            clock_rate: 48000,
                            channels: 2,
                            sdp_fmtp_line: String::new(),
                            rtcp_feedback: vec![],
                        },
                        ..Default::default()
                    }],
                )));
                let sender = peer
                    .add_track(track.clone())
                    .await
                    .map_err(|e| e.to_string())?;
                let queue = result.outgoing.clone();
                let failed = result.incoming.clone();
                let ready = result.ready.clone();
                shared_tasks.lock().unwrap().push(smol::spawn(async move {
                    let result: Result<()> = async {
                        let mut sequence = 0u16;
                        loop {
                            let readable = queue.listen();
                            if queue.terminal().is_some() {
                                return Ok(());
                            }
                            if !ready.is_ready() {
                                smol::future::race(ready.wait(true), readable).await;
                                continue;
                            }
                            if let Some(frame) = queue.read()? {
                                let params =
                                    sender.get_parameters().await.map_err(|e| e.to_string())?;
                                let codec = params
                                    .rtp_parameters
                                    .codecs
                                    .iter()
                                    .find(|c| {
                                        c.rtp_codec.mime_type.eq_ignore_ascii_case("audio/opus")
                                    })
                                    .ok_or("Opus was not negotiated")?;
                                let packet = rtc::rtp::Packet {
                                    header: rtc::rtp::Header {
                                        version: 2,
                                        payload_type: codec.payload_type,
                                        sequence_number: sequence,
                                        timestamp: ((u128::from(frame.timestamp_us) * 48000
                                            / 1_000_000)
                                            & u128::from(u32::MAX))
                                            as u32,
                                        ssrc,
                                        marker: sequence == 0,
                                        ..Default::default()
                                    },
                                    payload: frame.data.into(),
                                };
                                sequence = sequence.wrapping_add(1);
                                track.write_rtp(packet).await.map_err(|e| e.to_string())?;
                            } else {
                                readable.await;
                            }
                        }
                    }
                    .await;
                    if let Err(error) = result {
                        failed.end(End::Failed(error));
                    }
                }));
            }
        }
        Ok(result)
    }
    pub async fn offer(&self) -> Result<serde_json::Value> {
        let offer = self
            .peer
            .create_offer(None)
            .await
            .map_err(|e| e.to_string())?;
        self.local(offer).await
    }
    async fn local(&self, description: RTCSessionDescription) -> Result<serde_json::Value> {
        self.peer
            .set_local_description(description)
            .await
            .map_err(|e| e.to_string())?;
        deadline(Duration::from_secs(10), async {
            self.gathered.recv().await.map_err(|e| e.to_string())
        })
        .await?;
        serde_json::to_value(
            self.peer
                .local_description()
                .await
                .ok_or("missing local SDP")?,
        )
        .map_err(|e| e.to_string())
    }
    pub async fn answer(&self, offer: serde_json::Value) -> Result<serde_json::Value> {
        self.remote(offer).await?;
        let answer = self
            .peer
            .create_answer(None)
            .await
            .map_err(|e| e.to_string())?;
        self.local(answer).await
    }
    pub async fn remote(&self, sdp: serde_json::Value) -> Result<()> {
        let sdp = serde_json::from_value(sdp).map_err(|e| e.to_string())?;
        self.peer
            .set_remote_description(sdp)
            .await
            .map_err(|e| e.to_string())
    }
    pub fn connected(&self) -> bool {
        self.ready.is_ready()
    }
    pub async fn wait_connected(&self) -> Result<()> {
        smol::future::race(
            async {
                self.ready.wait(true).await;
                Ok(())
            },
            async {
                self.wait_closed().await;
                Err("WebRTC closed before connecting".into())
            },
        )
        .await
    }
    async fn wait_closed(&self) {
        smol::future::race(self.incoming.aborted(), self.outgoing.aborted()).await;
    }
    pub async fn wait_disconnected(&self) {
        smol::future::race(self.ready.wait(false), self.wait_closed()).await;
    }
    /// Why the session ended, if an attached stream or the peer failed. An
    /// attached stream comes first, since its failure also closes the peer.
    pub fn failure(&self) -> Option<String> {
        [&self.outgoing, &self.incoming]
            .into_iter()
            .find_map(|queue| match queue.terminal()? {
                End::Failed(reason) => Some(reason),
                _ => None,
            })
    }
    pub async fn close(&self) -> Result<()> {
        self.incoming.end(End::Closed);
        self.outgoing.end(End::Closed);
        self.tasks.lock().unwrap().clear();
        self.peer.close().await.map_err(|e| e.to_string())
    }
}
