use super::*;
use crate::{app::actor_role, filesystem, runtime::deadline, transport};
use std::time::Duration;

fn participant(
    host: &Arc<Host>,
    name: &str,
    trusted: bool,
) -> (Arc<Context>, crate::delivery::Inbox) {
    host.register_with_authority(
        &host.address(name),
        false,
        schema::description(
            "participant",
            "Test observer or target",
            BTreeMap::from([(
                lifetime::CHANGED.into(),
                schema::definition(&["incoming"], json!({"type":"object"}), "Observe"),
            )]),
        ),
        json!({}),
        trusted,
    )
    .unwrap()
}

#[test]
fn scoped_observation_rechecks_access_and_never_uses_the_target_inbox() {
    smol::block_on(async {
        let host = Host::new("/local");
        let registry = start(&host).unwrap();
        let (observer, inbox) = participant(&host, "watcher", false);
        let (target, busy) = participant(&host, "busy", false);
        let grant = |target: &Context, name: &str, actions: &[&str]| {
            actor_role(&host, &target.actor, name, actions)
                .unwrap()
                .install(
                    &mut host.authorization.policy.lock().unwrap(),
                    &observer.actor.id,
                )
                .unwrap()
        };
        let call = |action, payload| observer.call(&registry.actor, action, payload, None);
        let query = json!({"target":target.actor});
        assert!(call(lifetime::GET, query.clone()).await.is_err());
        grant(
            &registry,
            "observe",
            &[lifetime::SUBSCRIBE, lifetime::GET, lifetime::UNSUBSCRIBE],
        );
        assert!(call(lifetime::GET, query.clone()).await.is_err());
        assert!(call(lifetime::SUBSCRIBE, query.clone()).await.is_err());
        let access = grant(&target, "view", &["discover"]);
        assert!(
            call(
                lifetime::SUBSCRIBE,
                json!({"target":target.actor,"health":true})
            )
            .await
            .is_err()
        );
        let first = call(lifetime::SUBSCRIBE, query.clone())
            .await
            .unwrap()
            .message
            .payload;
        let second = call(lifetime::SUBSCRIBE, query.clone())
            .await
            .unwrap()
            .message
            .payload;
        assert_ne!(first["subscription"], second["subscription"]);
        for _ in 0..2 {
            call(
                lifetime::UNSUBSCRIBE,
                json!({"subscription":first["subscription"]}),
            )
            .await
            .unwrap();
        }
        assert!(busy.try_recv().is_err());
        host.authorization
            .policy
            .lock()
            .unwrap()
            .revoke_authorized("$host", &access.id, true)
            .unwrap();
        host.remove(&target.actor).unwrap();
        assert!(call(lifetime::GET, query).await.is_err());
        assert!(inbox.try_recv().is_err());
    });
}

#[test]
fn exact_watches_between_native_hosts_do_not_follow_replacements() {
    smol::block_on(async {
        let owner = Host::new_trusted("/owner");
        start(&owner).unwrap();
        let listener = smol::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let root = tempfile::tempdir().unwrap();
        let streams = filesystem::start(&owner, root.path(), endpoint.clone(), false).unwrap();
        let _server = smol::spawn(transport::serve(owner.clone(), listener, streams));
        let client = Host::new_trusted("/client");
        start(&client).unwrap();
        let link = transport::connect(client.clone(), &endpoint, "/project")
            .await
            .unwrap();
        let (observer, inbox) = participant(&client, "observer", true);
        let (other, other_inbox) = participant(&client, "other", true);
        let (target, _busy) = participant(&owner, "target", true);
        let address = "/project/_registry";
        let remote = json!({"id":target.actor.id,"address":"/project/target"});
        let query = json!({"target":remote});
        let call = |action, payload| observer.call(address, action, payload, None);
        let snap = call(lifetime::SUBSCRIBE, query.clone()).await.unwrap();
        let id = snap.message.payload["subscription"].clone();
        assert_eq!(snap.message.payload["target"], remote);
        assert_eq!(snap.from.address, address);
        // Release cannot reach another caller's ticket.
        other
            .call(
                address,
                lifetime::UNSUBSCRIBE,
                json!({"subscription":id}),
                None,
            )
            .await
            .unwrap();
        let release = other
            .call(address, lifetime::SUBSCRIBE, query.clone(), None)
            .await
            .unwrap();
        other
            .call(
                address,
                lifetime::UNSUBSCRIBE,
                json!({"subscription":release.message.payload["subscription"]}),
                None,
            )
            .await
            .unwrap();
        owner.remove(&target.actor).unwrap();
        let (new, replacement) = participant(&owner, "target", true);
        let changed = deadline(Duration::from_secs(5), inbox.recv())
            .await
            .unwrap();
        assert_eq!(changed.from, snap.from);
        assert_eq!(changed.message.kind, lifetime::CHANGED);
        assert_eq!(changed.message.payload["subscription"], id);
        assert_eq!(changed.message.payload["target"], remote);
        assert_eq!(changed.message.payload["status"], "retired");
        let previous: aos_core::ActorRef = serde_json::from_value(remote).unwrap();
        assert_eq!(
            observer
                .send_tracked(&previous, "health", json!({}), None)
                .await
                .unwrap_err(),
            aos_core::ACTOR_GONE
        );
        let late = call(lifetime::SUBSCRIBE, query.clone()).await.unwrap();
        assert_eq!(late.message.payload["status"], "retired");
        assert!(late.message.payload.get("subscription").is_none());
        assert_eq!(
            call(lifetime::GET, query).await.unwrap().message.payload["status"],
            "retired"
        );
        assert!(replacement.try_recv().is_err());
        assert!(other_inbox.try_recv().is_err());
        let current = json!({"target":{"address":previous.address,"id":new.actor.id}});
        assert_eq!(
            call(lifetime::SUBSCRIBE, current)
                .await
                .unwrap()
                .message
                .payload["status"],
            "registered"
        );
        transport::shutdown(&client, link).await.unwrap();
        assert!(inbox.try_recv().is_err());
    });
}

#[test]
fn retirement_can_overtake_the_initial_reply_on_a_live_link() {
    smol::block_on(async {
        // Drive the remote registry's inbox here so we can force wire order.
        let owner = Host::new_trusted("/owner");
        crate::authorization::start(&owner).unwrap();
        let (registry, requests) = owner
            .register(&owner.address("_registry"), true, description(), json!({}))
            .unwrap();
        let listener = smol::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let root = tempfile::tempdir().unwrap();
        let streams = filesystem::start(&owner, root.path(), endpoint.clone(), false).unwrap();
        let _server = smol::spawn(transport::serve(owner.clone(), listener, streams));
        let client = Host::new_trusted("/client");
        start(&client).unwrap();
        let link = transport::connect(client.clone(), &endpoint, "/project")
            .await
            .unwrap();
        let (target, _inbox) = participant(&owner, "target", true);
        let remote = aos_core::ActorRef {
            address: "/project/target".into(),
            id: target.actor.id.clone(),
        };
        let _interest = client.watch_owner(&remote).unwrap();
        let request = deadline(Duration::from_secs(5), requests.recv())
            .await
            .unwrap();
        assert_eq!(request.message.kind, lifetime::SUBSCRIBE);
        assert_eq!(request.message.payload["target"], json!(target.actor));
        registry.validate(&request).unwrap();
        owner.remove(&target.actor).unwrap();
        let mut snapshot = json!({
            "subscription":"watch", "target":target.actor, "revision":1, "status":"retired"
        });
        registry
            .send_tracked(&request.from, lifetime::CHANGED, snapshot.clone(), None)
            .await
            .unwrap();
        // The registry handles its inbox serially. This reply proves the
        // earlier callback ran before we confirmed its subscription ID.
        registry
            .call(&request.from, "health", json!({}), None)
            .await
            .unwrap();
        assert!(client.owner_present(&remote));
        snapshot["status"] = json!("registered");
        snapshot["revision"] = json!(0);
        registry
            .reply(&request, lifetime::SNAPSHOT, snapshot)
            .unwrap();
        deadline(Duration::from_secs(5), async {
            client.owner_gone(&remote).await;
            Ok(())
        })
        .await
        .unwrap();
        assert!(!client.owner_present(&remote));
        transport::shutdown(&client, link).await.unwrap();
    });
}

#[test]
fn pressure_is_observable_while_busy_and_clears_without_erasing_the_last_report() {
    smol::block_on(async {
        let host = Host::new("/local");
        let registry = start(&host).unwrap();
        let (reader, updates) = participant(&host, "reader", true);
        let (target, busy) = participant(&host, "target", false);
        let r = reader
            .call(
                &registry.actor,
                lifetime::SUBSCRIBE,
                json!({"target":target.actor,"health":true}),
                None,
            )
            .await
            .unwrap();
        assert_eq!(r.message.payload["health"], "unknown");
        let caller = reader.clone();
        let address = target.actor.clone();
        let request =
            smol::spawn(async move { caller.call(&address, "health", json!({}), None).await });
        let probe = busy.recv().await.unwrap();
        target
            .reply(&probe, "healthy", json!({"status":"ok","detail":"ready"}))
            .unwrap();
        drop(probe);
        request.await.unwrap();
        let changed = || {
            deadline(Duration::from_secs(5), async {
                loop {
                    let update = updates.recv().await?;
                    if update.message.kind == lifetime::CHANGED {
                        return Ok(update.message.payload.clone());
                    }
                }
            })
        };
        assert_eq!(changed().await.unwrap()["health"], "ok");
        for _ in 0..aos_core::MAILBOX_CAPACITY {
            reader
                .send(&target.actor.address, "health", json!({}), None)
                .unwrap();
        }
        let full = changed().await.unwrap();
        assert_eq!(full["health"], "degraded");
        assert_eq!(full["lastReportedHealth"], "ok");
        assert_eq!(full["inboxFull"], true);
        assert_eq!(full["hostFull"], false);
        drop(busy.recv().await.unwrap());
        let next = changed().await.unwrap();
        assert_eq!(next["health"], "ok");
        assert_eq!(next["inboxFull"], false);
        assert_eq!(next["target"], json!(target.actor));
    });
}
