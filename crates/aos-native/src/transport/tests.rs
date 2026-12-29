use super::*;
use crate::{
    delivery::Inbox,
    filesystem, registry,
    runtime::{Context, start_standard},
};
use aos_core::{ActorRef, schema};
use async_tungstenite::{WebSocketReceiver, WebSocketSender};
use futures_util::future::join_all;
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

/// One frame of a link as the relay sees it.
#[derive(Clone, Debug)]
struct Seen {
    /// From the client to the owner.
    up: bool,
    auth: String,
    id: String,
    target: String,
    error: bool,
}
impl Seen {
    fn new(up: bool, message: &Message) -> Self {
        let value = match message {
            Message::Text(text) => serde_json::from_str(text).unwrap(),
            _ => Value::Null,
        };
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let envelope = &value["envelope"];
        Self {
            up,
            auth: text(&value["auth"]),
            id: text(value.get("id").unwrap_or(&envelope["id"])),
            target: text(value.get("target").unwrap_or(&envelope["to"])),
            error: !value["error"].is_null(),
        }
    }
    fn is(&self, up: bool, auth: &str) -> bool {
        self.up == up && self.auth == auth
    }
}

type Hold = Box<dyn Fn(&Seen) -> bool + Send>;

/// Carries the frames of one link. It can delay all of them, keep some back,
/// or fall silent with both sockets open.
#[derive(Default)]
struct Relay {
    delay: Duration,
    silent: AtomicBool,
    hold: Mutex<Option<Hold>>,
    queues: [Mutex<VecDeque<(Instant, Seen, Message)>>; 2],
    passed: Mutex<Vec<Seen>>,
    /// The round trip that each unanswered frame belongs to.
    asked: Mutex<HashMap<(bool, String, String), usize>>,
    /// Round trips that each side has completed, one after another.
    trips: Mutex<[usize; 2]>,
    changed: event_listener::Event,
}
impl Relay {
    async fn start(self: &Arc<Self>, owner: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let relay = self.clone();
        smol::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            tcp.set_nodelay(true).unwrap();
            let client = accept_async_with_config(tcp, Some(config())).await.unwrap();
            let owner = dial(&owner).await.unwrap();
            owner.get_ref().set_nodelay(true).unwrap();
            let (to_client, from_client) = client.split();
            let (to_owner, from_owner) = owner.split();
            smol::spawn(relay.clone().read(true, from_client)).detach();
            smol::spawn(relay.clone().write(true, to_owner)).detach();
            smol::spawn(relay.clone().read(false, from_owner)).detach();
            smol::spawn(relay.write(false, to_client)).detach();
        })
        .detach();
        endpoint
    }
    async fn read(self: Arc<Self>, up: bool, mut from: WebSocketReceiver<TcpStream>) {
        while let Some(Ok(message)) = from.next().await {
            if self.silent.load(Ordering::Relaxed) {
                // Leave the socket open and unread.
                return std::future::pending().await;
            }
            let seen = Seen::new(up, &message);
            if matches!(seen.auth.as_str(), "acquire" | "delivery") {
                let trip = self.trips.lock().unwrap()[up as usize] + 1;
                let target = match seen.auth.as_str() {
                    "delivery" => seen.target.clone(),
                    _ => String::new(),
                };
                let key = (up, seen.id.clone(), target);
                self.asked.lock().unwrap().insert(key, trip);
            }
            let due = Instant::now() + self.delay;
            self.queues[up as usize]
                .lock()
                .unwrap()
                .push_back((due, seen, message));
            self.changed.notify(usize::MAX);
        }
    }
    async fn write(self: Arc<Self>, up: bool, mut to: WebSocketSender<TcpStream>) {
        loop {
            let changed = self.changed.listen();
            let next = {
                let mut queue = self.queues[up as usize].lock().unwrap();
                let hold = self.hold.lock().unwrap();
                let free = |seen: &Seen| hold.as_ref().is_none_or(|hold| !hold(seen));
                let at = queue.iter().position(|(_, seen, _)| free(seen));
                at.and_then(|at| queue.remove(at))
            };
            let Some((due, seen, message)) = next else {
                changed.await;
                continue;
            };
            smol::Timer::at(due).await;
            if self.silent.load(Ordering::Relaxed) {
                return std::future::pending().await;
            }
            if matches!(seen.auth.as_str(), "granted" | "accepted") {
                let key = (!up, seen.id.clone(), seen.target.clone());
                if let Some(trip) = self.asked.lock().unwrap().remove(&key) {
                    let done = &mut self.trips.lock().unwrap()[!up as usize];
                    *done = trip.max(*done);
                }
            }
            self.passed.lock().unwrap().push(seen);
            if to.send(message).await.is_err() {
                return;
            }
        }
    }
    fn hold(&self, hold: impl Fn(&Seen) -> bool + Send + 'static) {
        *self.hold.lock().unwrap() = Some(Box::new(hold));
        self.changed.notify(usize::MAX);
    }
    fn release(&self) {
        *self.hold.lock().unwrap() = None;
        self.changed.notify(usize::MAX);
    }
    fn waiting(&self, up: bool, auth: &str) -> usize {
        let queue = self.queues[up as usize].lock().unwrap();
        queue.iter().filter(|(_, s, _)| s.is(up, auth)).count()
    }
    /// IDs of the messages that the owner or the client accepted, in order.
    fn accepted(&self, up: bool) -> Vec<String> {
        let passed = self.passed.lock().unwrap();
        let receipts = passed.iter().filter(|s| s.is(!up, "accepted") && !s.error);
        receipts.map(|s| s.id.clone()).collect()
    }
}

async fn until(what: &str, condition: impl Fn() -> bool) {
    deadline(IO_TIMEOUT, async {
        while !condition() {
            smol::Timer::after(Duration::from_millis(2)).await;
        }
        Ok(())
    })
    .await
    .unwrap_or_else(|_| panic!("{what}"));
}

struct Pair {
    owner: Arc<Host>,
    client: Arc<Host>,
    relay: Arc<Relay>,
    link: Connection,
    streams: Arc<Streams>,
    _root: tempfile::TempDir,
    _server: smol::Task<Result<()>>,
}
/// Two hosts over a real link. The client mounts the owner as `/project`.
async fn pair(delay: Duration) -> Pair {
    let owner = Host::new_trusted("/owner");
    registry::start(&owner).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}", listener.local_addr().unwrap());
    let root = tempfile::tempdir().unwrap();
    let streams = filesystem::start(&owner, root.path(), endpoint.clone(), false).unwrap();
    let server = smol::spawn(serve(owner.clone(), listener, streams.clone()));
    let client = Host::new_trusted("/client");
    registry::start(&client).unwrap();
    let relay = Arc::new(Relay {
        delay,
        ..Default::default()
    });
    let endpoint = relay.start(endpoint).await;
    let link = connect(client.clone(), &endpoint, "/project")
        .await
        .unwrap();
    Pair {
        owner,
        client,
        relay,
        link,
        streams,
        _root: root,
        _server: server,
    }
}
fn actor(host: &Arc<Host>, name: &str) -> (Arc<Context>, Inbox) {
    let any = schema::definition(&["incoming", "outgoing"], json!({"type":"object"}), "Any");
    let messages = ["tick", "tock"].map(|kind| (kind.to_string(), any.clone()));
    let description = schema::description("peer", "Link test", BTreeMap::from(messages));
    host.register(&host.address(name), false, description, json!({}))
        .unwrap()
}
/// The owner's actor as the client addresses it.
fn mounted(actor: &Context) -> ActorRef {
    ActorRef {
        id: actor.actor.id.clone(),
        address: actor.actor.address.replacen("/owner", "/project", 1),
    }
}
fn numbers(inbox: &Inbox) -> Vec<u64> {
    std::iter::from_fn(|| inbox.try_recv().ok())
        .map(|m| m.message.payload["n"].as_u64().unwrap())
        .collect()
}

#[test]
fn queued_messages_cross_a_slow_link_in_a_few_round_trips() {
    smol::block_on(async {
        let p = pair(Duration::from_millis(20)).await;
        let senders = [actor(&p.client, "a"), actor(&p.client, "b")];
        let targets = [actor(&p.owner, "x"), actor(&p.owner, "y")];
        let refs = targets.each_ref().map(|(t, _)| mounted(t));
        let before = *p.relay.trips.lock().unwrap();
        let results = join_all((0..50).map(|n| {
            let (from, to) = (&senders[n % 2].0, &refs[n / 2 % 2]);
            // Two types need two credentials and still share one order.
            let kind = if n % 5 == 0 { "tock" } else { "tick" };
            from.send_tracked(to, kind, json!({"n":n}), None)
        }))
        .await;
        assert!(results.iter().all(Result::is_ok), "{results:?}");
        let trips = p.relay.trips.lock().unwrap()[1] - before[1];
        // One for the credentials and one for the messages. A stalled test
        // machine can add some, but never one for each message.
        assert!(trips < 10, "{trips} round trips");
        for (i, (_, inbox)) in targets.iter().enumerate() {
            let got = numbers(inbox);
            for sender in 0..2 {
                let sent = (0..50).filter(|n| n / 2 % 2 == i as u64 && n % 2 == sender);
                let got = got.iter().copied().filter(|n| n % 2 == sender);
                assert!(got.eq(sent), "order of sender {sender} to target {i}");
            }
        }

        // Each reply needs a credential of its own.
        let (answering, inbox) = actor(&p.owner, "answering");
        let to = mounted(&answering);
        start_standard(answering, inbox);
        let before = *p.relay.trips.lock().unwrap();
        let calls = (0..50).map(|_| senders[0].0.call(&to, "health", json!({}), None));
        let results = join_all(calls).await;
        assert!(results.iter().all(Result::is_ok), "{results:?}");
        let after = *p.relay.trips.lock().unwrap();
        for side in 0..2 {
            let trips = after[side] - before[side];
            assert!(trips < 10, "{trips} round trips of side {side}");
        }
    });
}

#[test]
fn a_pair_does_not_wait_for_the_receipt_of_another() {
    smol::block_on(async {
        let p = pair(Duration::ZERO).await;
        let (a, _inbox) = actor(&p.client, "a");
        let (x, _x) = actor(&p.owner, "x");
        let (y, y_inbox) = actor(&p.owner, "y");
        let (x, y) = (mounted(&x), mounted(&y));
        p.relay
            .hold(|s| s.is(false, "accepted") && s.target.ends_with("/x"));
        let slow = a.send_tracked(&x, "tick", json!({"n":1}), None);
        let mut slow = Box::pin(slow);
        assert!(smol::future::poll_once(slow.as_mut()).await.is_none());
        a.send_tracked(&y, "tick", json!({"n":2}), None)
            .await
            .unwrap();
        assert_eq!(numbers(&y_inbox), [2]);
        assert!(smol::future::poll_once(slow.as_mut()).await.is_none());
        p.relay.release();
        slow.await.unwrap();
    });
}

#[test]
fn nothing_passes_a_message_whose_credential_was_refused() {
    smol::block_on(async {
        let p = pair(Duration::ZERO).await;
        let (a, a_inbox) = actor(&p.client, "a");
        let (x, x_inbox) = actor(&p.owner, "x");
        let to = mounted(&x);
        // The owner mounts the client under its own name.
        let asker = a.actor.clone();
        a.send_tracked(&to, "tick", json!({"n":0}), None)
            .await
            .unwrap();
        let call = smol::spawn(async move { x.call(&asker, "tick", json!({}), None).await });
        let question = a_inbox.recv().await.unwrap();

        // Let the client collect every credential before it sends anything.
        p.relay.hold(|s| s.is(false, "granted"));
        let tock = a.send_tracked(&to, "tock", json!({"n":1}), None);
        let mut tock = Box::pin(tock);
        assert!(smol::future::poll_once(tock.as_mut()).await.is_none());
        a.reply(&question, "tock", json!({"answer":true})).unwrap();
        let ticks = join_all((2..6).map(|n| a.send_tracked(&to, "tick", json!({"n":n}), None)));
        let mut ticks = Box::pin(ticks);
        assert!(smol::future::poll_once(ticks.as_mut()).await.is_none());
        until("two grants", || p.relay.waiting(false, "granted") == 2).await;
        p.relay.hold(|s| s.is(true, "delivery"));
        until("all messages on their way", || {
            p.relay.waiting(true, "delivery") == 6
        })
        .await;

        // The policy change revokes all credentials except that of the reply.
        let _other = actor(&p.owner, "other");
        let start = p.relay.passed.lock().unwrap().len();
        p.relay.release();
        call.await.unwrap();
        assert_eq!(x_inbox.try_recv().unwrap().message.payload["n"], 0);
        assert_eq!(x_inbox.try_recv().unwrap().message.payload["n"], 1);
        tock.await.unwrap();
        for result in ticks.await {
            result.unwrap();
        }
        assert_eq!(numbers(&x_inbox), [2, 3, 4, 5]);
        let refused = p.relay.passed.lock().unwrap()[start..]
            .iter()
            .filter(|s| s.is(false, "accepted") && s.error)
            .count();
        assert_eq!(refused, 6);
        let accepted = p.relay.accepted(true);
        let unique: std::collections::HashSet<_> = accepted.iter().collect();
        assert_eq!((accepted.len(), unique.len()), (7, 7));
    });
}

#[test]
fn a_refusal_reaches_only_the_sender_of_that_message() {
    smol::block_on(async {
        let p = pair(Duration::ZERO).await;
        let senders = [actor(&p.client, "a").0, actor(&p.client, "b").0];
        let (stays, inbox) = actor(&p.owner, "stays");
        let (leaves, _gone) = actor(&p.owner, "leaves");
        let refs = [mounted(&stays), mounted(&leaves)];
        for from in &senders {
            for to in &refs {
                from.send_tracked(to, "tick", json!({"n":0}), None)
                    .await
                    .unwrap();
            }
        }
        numbers(&inbox);
        p.relay.hold(|s| s.is(true, "delivery"));
        let sends = (0..24).map(|n| {
            let (from, to) = (&senders[n % 2], &refs[n / 2 % 2]);
            from.send_tracked(to, "tick", json!({"n":n}), None)
        });
        let mut sends = Box::pin(join_all(sends));
        assert!(smol::future::poll_once(sends.as_mut()).await.is_none());
        // A request to the same target gets its own refusal, not a receipt.
        let mut call = Box::pin(senders[0].call(&refs[1], "health", json!({}), None));
        assert!(smol::future::poll_once(call.as_mut()).await.is_none());
        until("all messages on their way", || {
            p.relay.waiting(true, "delivery") == 25
        })
        .await;
        p.owner.remove(&leaves.actor).unwrap();
        p.relay.release();
        for (n, result) in sends.await.into_iter().enumerate() {
            let expected = match n / 2 % 2 {
                0 => None,
                _ => Some(aos_core::ACTOR_GONE.to_string()),
            };
            assert_eq!(result.err(), expected, "message {n}");
        }
        assert_eq!(call.await.unwrap_err(), aos_core::ACTOR_GONE);
        let got = numbers(&inbox);
        for sender in 0..2 {
            let sent = (0..24).filter(|n| n / 2 % 2 == 0 && n % 2 == sender);
            assert!(got.iter().copied().filter(|n| n % 2 == sender).eq(sent));
        }
    });
}

#[test]
fn a_peer_that_does_not_answer_takes_no_more_than_the_queues_hold() {
    smol::block_on(async {
        let p = pair(Duration::ZERO).await;
        let (a, _inbox) = actor(&p.client, "a");
        let targets: Vec<_> = (0..4).map(|n| actor(&p.owner, &format!("t{n}"))).collect();
        let refs: Vec<_> = targets.iter().map(|(t, _)| mounted(t)).collect();
        p.relay.hold(|s| s.is(false, "accepted"));
        let send = |n: usize| a.send(&refs[n % 4].address, "tick", json!({"n":n}), None);
        let mut sent = 0;
        for unanswered in 1..=MAILBOX_CAPACITY {
            send(sent).unwrap();
            sent += 1;
            until("the message is on its way", || {
                p.relay.waiting(false, "accepted") == unanswered
            })
            .await;
        }
        for _ in 0..MAILBOX_CAPACITY {
            send(sent).unwrap();
            sent += 1;
        }
        assert_eq!(send(sent).unwrap_err(), crate::runtime::OUTBOUND_FULL);
        assert_eq!(p.relay.waiting(false, "accepted"), MAILBOX_CAPACITY);
        p.relay.release();
        until("everything arrives", || {
            targets.iter().map(|(_, i)| i.len()).sum::<usize>() == sent
        })
        .await;
        for (n, (_, inbox)) in targets.iter().enumerate() {
            let expected = (0..sent as u64).filter(|i| i % 4 == n as u64);
            assert!(numbers(inbox).into_iter().eq(expected));
        }
    });
}

/// A trusted fixture peer, which has no snapshots to send.
async fn fixture(p: &Pair, endpoint: &str, instance: &str) -> Socket {
    let mut socket = dial(endpoint).await.unwrap();
    let hello = json!({"channel":"control","version":PROTOCOL_VERSION,
        "namespace":format!("/{instance}"),"instance":instance,"mount_alias":"/owner"});
    send_json(&mut socket, &hello).await.unwrap();
    let _: Value = parse_text(next(&mut socket).await.unwrap()).unwrap();
    until("the fixture is mounted", || {
        p.owner.namespaces().contains(&format!("/{instance}"))
    })
    .await;
    socket
}

#[test]
fn a_silent_peer_is_unmounted_like_a_closed_link_and_a_quiet_one_stays() {
    smol::block_on(async {
        let p = pair(Duration::ZERO).await;
        let endpoint = p.streams.endpoint.clone();
        let mut quiet = fixture(&p, &endpoint, "quiet").await;
        let _stopped = fixture(&p, &endpoint, "stopped").await;
        // Reading is all it does.
        let reading = smol::spawn(async move { next_frame(&mut quiet).await });

        let (a, a_inbox) = actor(&p.client, "a");
        let (x, x_inbox) = actor(&p.owner, "x");
        let to = mounted(&x);
        let long = Duration::from_secs(600);
        let call = a.call_with_timeout(&to, "tick", json!({}), None, long);
        let mut call = Box::pin(call);
        assert!(smol::future::poll_once(call.as_mut()).await.is_none());
        x_inbox.recv().await.unwrap();
        until("the receipt", || !p.relay.accepted(true).is_empty()).await;
        p.relay.silent.store(true, Ordering::Relaxed);
        let started = Instant::now();
        let error = deadline(2 * SILENCE, async { Ok(call.await.unwrap_err()) })
            .await
            .expect("the pending request ends with the link");
        assert!(error.contains("request interrupted"), "{error}");
        assert!(!p.client.owner_present(&to));
        assert_eq!(p.client.namespaces(), ["/client"]);
        p.link.finished.recv().await.unwrap();
        // A lost link ends no sooner than its last snapshot does.
        assert!(started.elapsed() + HEARTBEAT > SILENCE);
        until("the owner lost both silent peers", || {
            p.owner.namespaces() == ["/owner", "/quiet"]
        })
        .await;
        smol::Timer::after(2 * HEARTBEAT).await;
        assert!(started.elapsed() > SILENCE + HEARTBEAT);
        assert_eq!(p.owner.namespaces(), ["/owner", "/quiet"]);
        assert!(!reading.is_finished());
        assert!(a_inbox.is_empty());
    });
}

#[test]
fn a_waiting_read_outlasts_a_quiet_peer_and_not_a_lost_one() {
    smol::block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let connected = async || {
            let (client, server) = smol::future::zip(dial(&endpoint), async {
                let (tcp, _) = listener.accept().await.unwrap();
                accept_async_with_config(tcp, Some(config())).await.unwrap()
            })
            .await;
            (client.unwrap(), server)
        };
        let (mut quiet, mut to_quiet) = connected().await;
        let (_stopped, mut to_stopped) = connected().await;
        let reading = smol::spawn(async move { next_frame(&mut quiet).await });
        let mut waiting = Box::pin(next_unhurried(&mut to_quiet));
        let lost = smol::future::or(async { Err(waiting.as_mut().await) }, async {
            let lost = deadline(2 * SILENCE, async {
                Ok(next_unhurried(&mut to_stopped).await)
            });
            Ok(lost.await.expect("the wait ends"))
        })
        .await
        .expect("the quiet peer stays");
        assert!(lost.unwrap_err().contains("sent nothing"));
        let more = smol::Timer::after(2 * HEARTBEAT);
        let still = smol::future::or(async { Some(waiting.as_mut().await) }, async {
            more.await;
            None
        });
        assert!(still.await.is_none());
        assert!(!reading.is_finished());
    });
}
