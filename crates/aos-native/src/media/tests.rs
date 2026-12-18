use super::*;
use crate::runtime::deadline;
use aos_core::media::{DataQueue, Format, MediaQueue, Overflow, Reliability};
use std::time::Duration;
fn data(reliable: bool) -> Contract {
    Contract::Data {
        ordered: true,
        reliability: if reliable {
            Reliability::Reliable
        } else {
            Reliability::BestEffort
        },
        max_message_bytes: 1024,
        queue: DataQueue {
            max_messages: 2,
            max_bytes: 2048,
            overflow: if reliable {
                Overflow::Backpressure
            } else {
                Overflow::DropOldest
            },
        },
    }
}
fn frame(value: u8) -> aos_core::media::Frame {
    aos_core::media::Frame {
        timestamp_us: 0,
        duration_us: None,
        keyframe: false,
        data: vec![value; 100],
    }
}
#[test]
fn memory_limits_terminal_and_independent_connections() {
    let a = Queue::new(data(true)).unwrap();
    let b = Queue::new(data(true)).unwrap();
    assert!(a.try_send(frame(1)).unwrap());
    assert!(a.try_send(frame(2)).unwrap());
    assert!(!a.try_send(frame(3)).unwrap());
    assert!(b.try_send(frame(9)).unwrap());
    assert_eq!(a.read().unwrap().unwrap(), frame(1));
    assert_eq!(b.read().unwrap().unwrap(), frame(9));
    a.end(End::Finished);
    assert_eq!(a.read().unwrap().unwrap(), frame(2));
    assert_eq!(a.terminal(), Some(End::Finished));
    assert!(a.try_send(frame(4)).is_err());
    b.end(End::Revoked);
    b.end(End::Closed);
    assert_eq!(b.terminal(), Some(End::Revoked));
    assert!(b.read().is_err());
    let failed = Queue::new(data(true)).unwrap();
    failed.end(End::Failed("transport lost".into()));
    failed.end(End::Revoked);
    assert_eq!(
        failed.terminal(),
        Some(End::Failed("transport lost".into()))
    );
    let lossy = Queue::new(data(false)).unwrap();
    for n in 1..=3 {
        lossy.try_send(frame(n)).unwrap();
    }
    assert_eq!(lossy.read().unwrap().unwrap(), frame(2));
    assert_eq!(lossy.stats()["dropped"], 1);
    let mut invalid = data(true);
    if let Contract::Data { queue, .. } = &mut invalid {
        queue.overflow = Overflow::DropOldest;
    }
    assert!(Queue::new(invalid).is_err());
}

#[test]
fn media_waiters_wake_on_capacity_flush_abort_and_preexisting_close() {
    smol::block_on(async {
        let q = Queue::new(data(true)).unwrap();
        let cleanup = Arc::new(event_listener::Event::new());
        q.on_end(cleanup.clone());
        q.send(frame(1)).await.unwrap();
        q.send(frame(2)).await.unwrap();
        let mut a = Box::pin(q.send(frame(3)));
        let mut b = Box::pin(q.send(frame(4)));
        assert!(smol::future::poll_once(&mut a).await.is_none());
        assert!(smol::future::poll_once(&mut b).await.is_none());
        q.flush();
        assert_eq!(smol::future::poll_once(&mut a).await, Some(Ok(())));
        assert_eq!(smol::future::poll_once(&mut b).await, Some(Ok(())));
        let mut writer = Box::pin(q.send(frame(5)));
        let mut closed = Box::pin(q.aborted());
        let mut cleanup_event = Box::pin(cleanup.listen());
        assert!(smol::future::poll_once(&mut writer).await.is_none());
        assert!(smol::future::poll_once(&mut closed).await.is_none());
        q.end(End::Revoked);
        assert!(smol::future::poll_once(&mut writer).await.unwrap().is_err());
        assert_eq!(
            smol::future::poll_once(&mut closed).await,
            Some(End::Revoked)
        );
        assert_eq!(smol::future::poll_once(&mut cleanup_event).await, Some(()));
        assert_eq!(smol::future::poll_once(q.ended()).await, Some(End::Revoked));
    });
}

#[test]
fn peer_owner_receives_readiness_and_terminal_events_including_close_during_setup() {
    smol::block_on(async {
        let host = crate::runtime::Host::new("/rtc-watch");
        let directory = tempfile::tempdir().unwrap();
        let streams =
            crate::filesystem::start(&host, directory.path(), "ws://127.0.0.1:1".into(), false)
                .unwrap();
        let (owner, inbox) = host
            .register(
                "/rtc-watch/owner",
                false,
                aos_core::schema::description(
                    "test",
                    "voice watcher",
                    BTreeMap::from([(
                        "stream.webrtc.changed".into(),
                        aos_core::schema::definition(
                            &["incoming"],
                            json!({"type":"object"}),
                            "peer event",
                        ),
                    )]),
                ),
                json!({}),
            )
            .unwrap();
        let service = &streams.context.actor;
        let (other, _inbox) = host
            .register(
                "/rtc-watch/other",
                false,
                aos_core::schema::description("test", "Other caller", BTreeMap::new()),
                json!({}),
            )
            .unwrap();
        let receive = async |session: Value, connected: bool| {
            let notice = deadline(Duration::from_secs(8), inbox.recv())
                .await
                .unwrap();
            owner.validate(&notice).unwrap();
            assert_eq!(notice.from, *service);
            assert_eq!(notice.message.kind, "stream.webrtc.changed");
            assert_eq!(
                notice.message.payload,
                json!({"session":session,"connected":connected})
            );
        };
        for connect in [false, true] {
            let offer = owner
                .call(
                    &service.address,
                    "stream.webrtc.open",
                    json!({"contract":data(true),"watch":true}),
                    None,
                )
                .await
                .unwrap()
                .message
                .payload;
            assert_eq!(offer["watcher"], service.id);
            let session = offer["session"].clone();
            let denied = other
                .call(
                    &service.address,
                    "stream.close",
                    json!({"connection":session}),
                    None,
                )
                .await
                .unwrap_err();
            assert!(denied.contains("session owner required"), "{denied}");
            let remote = if connect {
                let remote = webrtc::Rtc::new(data(true), false, "127.0.0.1:0")
                    .await
                    .unwrap();
                let answer = remote.answer(offer["sdp"].clone()).await.unwrap();
                owner
                    .call(
                        &service.address,
                        "stream.webrtc.answer",
                        json!({"session":session,"sdp":answer}),
                        None,
                    )
                    .await
                    .unwrap();
                receive(session.clone(), true).await;
                Some(remote)
            } else {
                None
            };
            owner
                .call(
                    &service.address,
                    "stream.close",
                    json!({"connection":session}),
                    None,
                )
                .await
                .unwrap();
            receive(session.clone(), false).await;
            let repeated = owner
                .call(
                    &service.address,
                    "stream.close",
                    json!({"connection":session}),
                    None,
                )
                .await
                .unwrap();
            assert_eq!(repeated.message.payload["closed"], true);
            if let Some(remote) = remote {
                remote.close().await.unwrap();
            }
        }
        streams.media.shutdown().await;
    });
}

#[test]
fn endpoint_pair_allocation_is_atomic_at_capacity() {
    let host = crate::runtime::Host::new("/capacity");
    let (ctx, _) = host
        .register(
            "/capacity/caller",
            false,
            aos_core::schema::description("test", "capacity", BTreeMap::new()),
            json!({}),
        )
        .unwrap();
    let media = Media::default();
    let q = Queue::new(data(true)).unwrap();
    let endpoints = vec![(q.clone(), "read"); 255];
    media
        .register_many(&ctx, &ctx.actor, &ctx.actor, "health", &endpoints)
        .unwrap();
    assert!(
        media
            .register_many(
                &ctx,
                &ctx.actor,
                &ctx.actor,
                "health",
                &[(q.clone(), "read"), (q, "write")]
            )
            .is_err()
    );
    assert_eq!(media.resources.lock().unwrap().len(), 255);
}
#[test]
fn media_bounds_and_binary_frame_roundtrip() {
    let q = Queue::new(Contract::Media {
        format: Format {
            media: "audio".into(),
            codec: "pcm".into(),
            sample_format: Some("s16le".into()),
            sample_rate: Some(8000),
            channels: 1,
            layout: Some("interleaved".into()),
            parameters: json!({}),
        },
        queue: MediaQueue {
            max_frames: 10,
            max_bytes: 1000,
            max_buffered_duration_ms: 40,
        },
    })
    .unwrap();
    for n in 0..3 {
        let mut f = frame(n);
        f.data = vec![0; 320];
        f.timestamp_us = u64::from(n) * 20000;
        f.duration_us = Some(20000);
        assert_eq!(aos_core::media::Frame::decode(&f.encode()).unwrap(), f);
        q.try_send(f).unwrap();
    }
    assert_eq!(q.stats()["frames"], 2);
    assert_eq!(q.stats()["dropped"], 1);
    q.flush();
    assert_eq!(q.stats()["frames"], 0);
}
async fn pair(contract: Contract) -> (Arc<webrtc::Rtc>, Arc<webrtc::Rtc>) {
    let a = webrtc::Rtc::new(contract.clone(), true, "127.0.0.1:0")
        .await
        .unwrap();
    let b = webrtc::Rtc::new(contract, false, "127.0.0.1:0")
        .await
        .unwrap();
    let offer = a.offer().await.unwrap();
    let answer = b.answer(offer).await.unwrap();
    a.remote(answer).await.unwrap();
    deadline(Duration::from_secs(10), async {
        a.wait_connected().await?;
        b.wait_connected().await?;
        Ok(())
    })
    .await
    .unwrap();
    (a, b)
}
async fn receive(queue: &Queue) -> aos_core::media::Frame {
    deadline(Duration::from_secs(5), async {
        loop {
            let readable = queue.listen();
            if let Some(f) = queue.read()? {
                return Ok(f);
            }
            readable.await;
        }
    })
    .await
    .unwrap()
}
#[test]
fn real_webrtc_data_and_opus_bidirectional() {
    smol::block_on(async {
        for contract in [data(true), data(false)] {
            let (a, b) = pair(contract).await;
            a.outgoing.send(frame(7)).await.unwrap();
            assert_eq!(receive(&b.incoming).await.data, frame(7).data);
            b.outgoing.send(frame(8)).await.unwrap();
            assert_eq!(receive(&a.incoming).await.data, frame(8).data);
            a.close().await.unwrap();
            b.close().await.unwrap();
        }
        let (a, b) = pair(Contract::opus(1)).await;
        let mut encoder =
            opus::Encoder::new(48000, opus::Channels::Mono, opus::Application::Voip).unwrap();
        let encoded = encoder.encode_vec_float(&vec![0.05; 960], 4000).unwrap();
        let f = aos_core::media::Frame {
            timestamp_us: 0,
            duration_us: Some(20000),
            keyframe: false,
            data: encoded.clone(),
        };
        a.outgoing.send(f.clone()).await.unwrap();
        let incoming = receive(&b.incoming).await;
        assert_eq!(incoming.data, encoded);
        assert_eq!(incoming.duration_us, Some(20000));
        b.outgoing.send(f).await.unwrap();
        assert_eq!(receive(&a.incoming).await.data, encoded);
        a.close().await.unwrap();
        b.close().await.unwrap();
    });
}
#[test]
fn audio_actor_virtual_pcm_and_opus_through_native_connections() {
    smol::block_on(async {
        let host = crate::runtime::Host::new_trusted("/audio-test");
        let directory = tempfile::tempdir().unwrap();
        let streams =
            crate::filesystem::start(&host, directory.path(), "ws://127.0.0.1:1".into(), false)
                .unwrap();
        let audio = crate::audio::Audio::start(&host, streams.clone(), true).unwrap();
        let (caller, inbox) = host
            .register(
                "/audio-test/driver",
                false,
                aos_core::schema::description("test", "audio test", BTreeMap::new()),
                json!({}),
            )
            .unwrap();
        crate::runtime::start_standard(caller.clone(), inbox);
        for format in [
            json!({"media":"audio","codec":"pcm","sampleFormat":"f32le","sampleRate":48000,"channels":2,"layout":"interleaved"}),
            json!({"media":"audio","codec":"opus","channels":2,"parameters":{}}),
        ] {
            let session=caller.call("/audio-test/os/audio/virtual","audio.open",json!({"capture":{"channels":[2,3],"format":format},"playback":{"channels":[0,1],"format":format}}),None).await.unwrap().message.payload;
            let address = session["address"].as_str().unwrap();
            let connected = caller
                .call(
                    "/audio-test/_streams",
                    "stream.connect",
                    json!({"source":session["capture"]["name"],"sink":session["playback"]["name"]}),
                    None,
                )
                .await
                .unwrap()
                .message
                .payload;
            caller
                .call(address, "audio.start", json!({}), None)
                .await
                .unwrap();
            deadline(Duration::from_secs(5), async {
                loop {
                    let state = caller.call(address, "get-state", json!({}), None).await?;
                    if state.message.payload["state"]["playedFrames"]
                        .as_u64()
                        .unwrap_or(0)
                        > 2
                    {
                        return Ok(());
                    }
                    smol::Timer::after(Duration::from_millis(30)).await;
                }
            })
            .await
            .unwrap();
            caller
                .call(address, "audio.flush", json!({}), None)
                .await
                .unwrap();
            caller
                .call(address, "audio.stop", json!({}), None)
                .await
                .unwrap();
            caller
                .call("/audio-test/_streams", "stream.close", connected, None)
                .await
                .unwrap();
            caller
                .call(address, "audio.close", json!({}), None)
                .await
                .unwrap();
        }
        audio.shutdown().await;
        streams.media.shutdown().await;
    });
}

#[test]
fn stream_tickets_and_revocation_stop_resources() {
    smol::block_on(async {
        use aos_core::authorization::{Permission, Scope};
        let host = crate::runtime::Host::new("/secure");
        let dir = tempfile::tempdir().unwrap();
        let streams =
            crate::filesystem::start(&host, dir.path(), "ws://127.0.0.1:1".into(), false).unwrap();
        let audio = crate::audio::Audio::start(&host, streams.clone(), true).unwrap();
        let (caller, inbox) = host
            .register_with_authority(
                "/secure/caller",
                false,
                aos_core::schema::description("test", "restricted caller", BTreeMap::new()),
                json!({}),
                false,
            )
            .unwrap();
        crate::runtime::start_standard(caller.clone(), inbox);
        assert!(
            caller
                .call(
                    "/secure/_streams",
                    "stream.create",
                    json!({"contract":data(true)}),
                    None
                )
                .await
                .is_err()
        );
        let binding = {
            let resource = host.authorization.resource(&streams.context.actor);
            let device = host.record("/secure/os/audio/virtual").unwrap();
            let device_type = host.authorization.resource(&device.actor).resource_type;
            let mut policy = host.authorization.policy.lock().unwrap();
            let host_type = policy.resources[&host.authorization.host_resource]
                .resource_type
                .clone();
            let mut permissions = vec![Permission {
                resource_type: host_type,
                action: "stream.transfer".into(),
            }];
            permissions.push(Permission {
                resource_type: device_type,
                action: "audio.open".into(),
            });
            for action in ["stream.create", "stream.open", "stream.describe"] {
                permissions.push(Permission {
                    resource_type: resource.resource_type.clone(),
                    action: action.into(),
                });
            }
            let role = policy
                .publish_role_authorized("$host", "media-test", permissions, 0, true)
                .unwrap();
            policy
                .activate_authorized("$host", &role.id, 1, None, true)
                .unwrap();
            policy
                .assign_authorized("$host", &caller.actor.id, &role.id, Scope::All, true)
                .unwrap()
        };
        let pair = caller
            .call(
                "/secure/_streams",
                "stream.create",
                json!({"contract":data(true)}),
                None,
            )
            .await
            .unwrap()
            .message
            .payload;
        let name = pair["a"]["source"]["name"].as_str().unwrap();
        let session = caller
            .call(
                "/secure/os/audio/virtual",
                "audio.open",
                json!({"capture":{"channels":[0],"format":Format::opus(1)}}),
                None,
            )
            .await
            .unwrap()
            .message
            .payload;
        let address = session["address"].as_str().unwrap();
        caller
            .call(address, "audio.start", json!({}), None)
            .await
            .unwrap();
        let r = streams.media.resource(name).unwrap();
        let token = streams.access_ticket(name, &caller.actor).unwrap();
        let access = streams.claim_access(name, Some(&token)).unwrap().unwrap();
        assert!(streams.claim_access(name, Some(&token)).is_err());
        assert!(streams.claim_access(name, None).is_err());
        host.authorization
            .policy
            .lock()
            .unwrap()
            .revoke_authorized("$host", &binding.id, true)
            .unwrap();
        assert!(streams.authorize_access(&access).is_err());
        deadline(Duration::from_secs(2), async {
            assert_eq!(r.queue.ended().await, End::Revoked);
            Ok(())
        })
        .await
        .unwrap();
        assert!(streams.media.resource(name).is_err());
        deadline(Duration::from_secs(2), async {
            while host.record(address).is_ok() {
                smol::Timer::after(Duration::from_millis(20)).await;
            }
            Ok(())
        })
        .await
        .unwrap();
        audio.shutdown().await;
        streams.media.shutdown().await;
    });
}
