//! What the messages of a login's agents do, so that its screens can show them
//! as light: who sent to whom, whether an answer is awaited, and what became of
//! it. The type and the content stay here.
//!
//! The host reports what it sees through the traces of its router, and some of
//! that can get lost when there is too much at once. What is still open is
//! therefore never derived from the reports alone. The host knows it, and
//! whatever it does not wait for any more has ended, also if nobody heard how.
//! A screen gets everything that is open when it opens, and then what changes.
//! A question keeps its ID on every screen, so one that connects again knows it.
use super::{directory::Directory, *};
use crate::runtime::{Outcome, Passage};
use std::time::Instant;

/// How the host, the Shell and a conversation keep themselves running. What
/// happens on a Stage is reported by `Chat::answer`, which knows whose hand it was.
const QUIET: [&str; 12] = [
    "access.changed",
    "activity",
    "cancel",
    "describe",
    "discover",
    "editor.event",
    "get-state",
    "health",
    "healthy",
    "stage.event",
    "state",
    "state-changed",
];
/// How long the report of an outcome may take after its question has ended.
const LATE: Duration = Duration::from_secs(1);
/// What goes into one message to a screen, in bytes. A control message holds 64 KiB.
const PORTION: usize = 48 * 1024;

/// The path of an actor on this host, or the address of one on a peer.
/// Nothing for the parts of the host itself.
fn party<'a>(namespace: &str, address: &'a str) -> Option<&'a str> {
    let Some(path) = address
        .strip_prefix(namespace)
        .and_then(|path| path.strip_prefix('/'))
    else {
        return Some(address);
    };
    let hidden = path == "session"
        || path.starts_with("os/")
        || path
            .split('/')
            .any(|part| part.starts_with('_') && part != "_packages");
    (!hidden).then_some(path)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Ask,
    Tell,
    Stream,
}
impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Tell => "tell",
            Self::Stream => "stream",
        }
    }
    fn ending(self, outcome: Outcome) -> &'static str {
        match (self, outcome) {
            (Self::Stream, Outcome::Answered) => "close",
            (_, Outcome::Answered) => "answer",
            (_, Outcome::Failed) => "failed",
            (_, Outcome::Unknown) => "lost",
        }
    }
}
/// Between whom, and whether the user caused it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Way {
    kind: Kind,
    from: String,
    to: String,
    you: bool,
}

/// Says nothing about the message, nor about how many there are.
fn opaque() -> String {
    let mut bytes = [0; 8];
    getrandom::fill(&mut bytes).expect("signal identity entropy unavailable");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A question without an answer, or a transfer that runs.
struct Open {
    /// What screens know it by.
    id: String,
    logins: Vec<String>,
    way: Way,
    /// Since when the host does not wait for it any more.
    over: Option<Instant>,
}
#[derive(Default)]
pub(super) struct Traffic {
    /// By the ID of the message.
    open: BTreeMap<String, Open>,
    /// Those that ended before their beginning was reported. The receiver can
    /// answer on another thread while the sender is still reporting.
    early: BTreeMap<String, Instant>,
}

/// Something that a screen has not been told.
struct News {
    id: String,
    /// Its beginning, unless the screen knows that already.
    way: Option<Way>,
    count: usize,
    /// It had begun before the screen was there.
    resting: bool,
    ending: Option<&'static str>,
}
/// What one screen knows and what it does not know yet. Messages on the same
/// way that wait together are one, so this only grows with what is open and
/// with the number of ways.
#[derive(Default)]
pub(super) struct Reports {
    /// It has been told what is open. Whatever else it still shows from an
    /// earlier connection is over.
    told: bool,
    news: Vec<News>,
}
impl Reports {
    fn begin(&mut self, id: &str, way: &Way, resting: bool) {
        if way.kind == Kind::Tell
            && let Some(same) = self
                .news
                .iter_mut()
                .find(|news| news.way.as_ref() == Some(way))
        {
            same.count += 1;
            return;
        }
        self.news.push(News {
            id: id.into(),
            way: Some(way.clone()),
            count: 1,
            resting,
            ending: None,
        });
    }
    fn end(&mut self, id: &str, kind: Kind, outcome: Outcome) {
        let ending = Some(kind.ending(outcome));
        let Some(at) = self.news.iter().position(|news| news.id == id) else {
            self.news.push(News {
                id: id.into(),
                way: None,
                count: 1,
                resting: false,
                ending,
            });
            return;
        };
        self.news[at].ending = ending;
        // It began and ended before the screen heard of it.
        let same = self
            .news
            .iter()
            .position(|news| news.ending == ending && news.way == self.news[at].way)
            .filter(|same| *same != at && kind == Kind::Ask);
        if let Some(same) = same {
            let (first, second) = (at.min(same), at.max(same));
            self.news[first].count += self.news[second].count;
            self.news.remove(second);
        }
    }
    /// What to tell the screen now, in messages that are small enough. The
    /// first one ever has everything that is open, also if that is nothing.
    pub(super) fn take(&mut self) -> Vec<Value> {
        let first = !std::mem::replace(&mut self.told, true);
        let mut portions = vec![vec![]];
        let mut size = 0;
        for news in self.news.drain(..) {
            let begins = news.way.map(|way| {
                let mut signal = json!({
                    "id":news.id, "kind":way.kind.name(), "from":way.from, "to":way.to,
                    "by":if way.you {"you"} else {"agent"}
                });
                if news.count > 1 {
                    signal["count"] = json!(news.count);
                }
                if news.resting {
                    signal["resting"] = json!(true);
                }
                signal
            });
            let ends = news.ending.map(|kind| json!({"id":news.id, "kind":kind}));
            for signal in begins.into_iter().chain(ends) {
                let bytes = signal.to_string().len() + 1;
                if size + bytes > PORTION {
                    portions.push(vec![]);
                    size = 0;
                }
                size += bytes;
                portions.last_mut().unwrap().push(signal);
            }
        }
        portions
            .into_iter()
            .enumerate()
            .map(|(i, messages)| (first && i == 0, messages))
            .filter(|(all, messages)| *all || !messages.is_empty())
            .map(|(all, messages)| {
                let mut portion = json!({"messages":messages});
                if all {
                    portion["all"] = json!(true);
                }
                portion
            })
            .collect()
    }
}

impl Directory {
    /// The logins whose agents take part.
    fn logins(&self, from: &str, to: &str) -> Vec<String> {
        self.rooms
            .values()
            .filter(|room| [from, to].contains(&room.endpoint.actor.actor.address.as_str()))
            .map(|room| room.login.clone())
            .collect()
    }
    fn tell(&mut self, logins: &[String], mut news: impl FnMut(&mut Reports)) {
        for (subject, viewer) in &mut self.viewers {
            if self
                .clients
                .get(subject)
                .is_some_and(|l| logins.contains(l))
            {
                news(&mut viewer.reports);
                let _ = viewer.wake.try_send(());
            }
        }
    }
    /// The message or the transfer `message` has begun.
    fn began(&mut self, message: &str, logins: Vec<String>, way: Way) {
        if logins.is_empty() {
            return;
        }
        let id = opaque();
        self.tell(&logins, |reports| reports.begin(&id, &way, false));
        if way.kind != Kind::Tell {
            let open = Open {
                id,
                logins,
                way,
                over: None,
            };
            self.traffic.open.insert(message.into(), open);
        }
    }
    fn ended(&mut self, message: &str, outcome: Outcome) {
        if let Some(open) = self.traffic.open.remove(message) {
            self.tell(&open.logins, |reports| {
                reports.end(&open.id, open.way.kind, outcome)
            });
        }
    }
    fn show(&mut self, namespace: &str, event: &str, passage: &Passage) {
        let (Some(from), Some(to)) = (
            party(namespace, &passage.from),
            party(namespace, &passage.to),
        ) else {
            return;
        };
        let id = passage.message_id.as_str();
        let ends = matches!(event, "route.settled" | "stream.closed");
        let kind = match event {
            _ if event.starts_with("stream.") => Kind::Stream,
            _ if ends || passage.asks => Kind::Ask,
            _ => Kind::Tell,
        };
        // The end of the question says what the answer to it is.
        if passage.settles || (!ends && self.traffic.early.remove(id).is_some()) {
            return;
        }
        let outcome = passage.outcome.unwrap_or(Outcome::Unknown);
        let known = self.traffic.open.contains_key(id);
        if ends && !known && outcome == Outcome::Unknown {
            // It was over already when its sender gave up.
            return;
        }
        if !known {
            let way = Way {
                kind,
                from: from.into(),
                to: to.into(),
                you: false,
            };
            let logins = self.logins(&passage.from, &passage.to);
            if ends && !logins.is_empty() {
                self.traffic.early.insert(id.into(), Instant::now());
            }
            self.began(id, logins, way);
        }
        if ends {
            self.ended(id, outcome);
        }
    }
    /// Ends what the host waits for no longer, if nobody has told how. Returns
    /// when to look again.
    fn settle(&mut self, awaits: impl Fn(&str) -> bool) -> Option<Instant> {
        let now = Instant::now();
        let recent = |at: &Instant| now.duration_since(*at) < LATE;
        self.traffic.early.retain(|_, at| recent(at));
        let mut lost = Vec::new();
        for (id, open) in &mut self.traffic.open {
            if awaits(id) {
                open.over = None;
            } else if !recent(open.over.get_or_insert(now)) {
                lost.push(id.clone());
            }
        }
        for id in lost {
            self.ended(&id, Outcome::Unknown);
        }
        let over = self.traffic.open.values().filter_map(|open| open.over);
        over.chain(self.traffic.early.values().copied())
            .min()
            .map(|at| at + LATE)
    }
    /// What is open right now, for a screen that has just opened.
    pub(super) fn open_traffic(&self, subject: &str) -> Reports {
        let mut reports = Reports::default();
        let login = self.clients.get(subject);
        for open in self.traffic.open.values() {
            if login.is_some_and(|login| open.logins.contains(login)) {
                reports.begin(&open.id, &open.way, true);
            }
        }
        reports
    }
    /// A Stage has told the agent at `to` what happened on it. That is not a
    /// message for the router, but the next prompt of the conversation.
    pub(super) fn show_answer(&mut self, namespace: &str, from: &str, to: &str, you: bool) {
        if let (Some(stage), Some(agent)) = (party(namespace, from), party(namespace, to)) {
            let way = Way {
                kind: Kind::Tell,
                from: stage.into(),
                to: agent.into(),
                you,
            };
            self.began("", self.logins(from, to), way);
        }
    }
}

/// Delivery must not wait for the directory, so a task of its own looks up
/// whose agent it was.
pub(super) fn watch(chat: &Arc<Chat>, host: &Arc<Host>) {
    let chat = Arc::downgrade(chat);
    let follow = follow(host.clone(), move |change| {
        let chat = chat.upgrade()?;
        change(&mut chat.directory.lock().unwrap());
        Some(())
    });
    smol::spawn(async move {
        if let Err(error) = follow.await {
            eprintln!("traffic observation failed: {error}");
        }
    })
    .detach();
}
/// Keeps a directory up to date for as long as `with` gives access to it.
async fn follow(
    host: Arc<Host>,
    with: impl Fn(&mut dyn FnMut(&mut Directory)) -> Option<()> + Send + Sync,
) -> Result<()> {
    let (viewer, inbox) = host.register(
        &host.address("_traffic"),
        true,
        aos_core::schema::description("traffic", "Chat traffic projection", Default::default()),
        json!({}),
    )?;
    let router = host.record(&host.address("_router"))?.actor;
    let filter = json!({
        "kinds":["route.accepted","route.enqueued","route.settled","stream.opened","stream.closed"],
        "excludeOperations":QUIET
    });
    viewer
        .call(&router, "_observe.traces", json!({"filter":filter}), None)
        .await?;
    loop {
        // Every message on this host may be the one that matters.
        let changed = host.waits_changed();
        let changed = async {
            changed.await;
            smol::Timer::after(LATE / 4).await;
        };
        // Reports that got lost had a full queue in front of them. So whatever
        // they ended is found once that is empty.
        let (mut again, mut waiting) = (None, false);
        let looked = with(&mut |directory| {
            again = directory.settle(|id| host.awaits(id));
            waiting = !directory.traffic.open.is_empty();
        });
        if looked.is_none() {
            return Ok(());
        }
        let look = async {
            let again = crate::runtime::wait_until(again);
            if waiting {
                smol::future::or(changed, again).await;
            } else {
                again.await;
            }
            None
        };
        let mut next = smol::future::or(async { Some(inbox.recv().await) }, look).await;
        while let Some(event) = next {
            let Ok(event) = event else { return Ok(()) };
            if event.message.kind == "_observation" {
                let record = &event.message.payload["record"];
                if let Some(event) = record["type"].as_str()
                    && let Ok(passage) = serde_json::from_value::<Passage>(record.clone())
                    // A browser sees the messages on its own link.
                    && !in_browser(&host, &passage.from)
                    && !in_browser(&host, &passage.to)
                {
                    with(&mut |directory| directory.show(&host.namespace, event, &passage));
                }
            } else {
                let _ = viewer.common(&event);
            }
            next = smol::future::poll_once(inbox.recv()).await;
        }
    }
}
fn in_browser(host: &Host, address: &str) -> bool {
    aos_core::Pattern::parse(address)
        .and_then(|pattern| host.peer(&pattern.host))
        .is_ok_and(|peer| peer.instance.starts_with("browser-"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{delivery::Inbox, runtime::deadline};

    #[test]
    fn the_parts_of_a_host_take_no_part() {
        for (address, path) in [
            ("/home/codex/7", Some("codex/7")),
            ("/home/demo/health", Some("demo/health")),
            ("/home/_packages", Some("_packages")),
            ("/studio/build", Some("/studio/build")),
            // Another host whose name starts the same.
            ("/homes/build", Some("/homes/build")),
            ("/home/_registry", None),
            ("/home/codex/7/_private", None),
            ("/home/os/process", None),
            ("/home/session", None),
        ] {
            assert_eq!(party("/home", address), path, "{address}");
        }
    }

    type Shared = Arc<Mutex<Directory>>;
    fn register(host: &Arc<Host>, name: &str) -> (Arc<Context>, Inbox) {
        host.register(
            &host.address(name),
            false,
            schema::description("fixture", "Takes part in a test", Default::default()),
            json!({}),
        )
        .unwrap()
    }
    fn open_screen(directory: &Shared, subject: &str, login: &str) {
        let mut d = directory.lock().unwrap();
        d.clients.insert(subject.into(), login.into());
        let reports = d.open_traffic(subject);
        d.viewers
            .insert(subject.into(), agents::Viewer::for_test(reports));
    }
    fn signals(reports: &mut Reports) -> Vec<Value> {
        let portions = reports.take();
        let lists = portions.iter().map(|p| p["messages"].as_array().unwrap());
        lists.flatten().cloned().collect()
    }
    fn news(directory: &Shared, subject: &str) -> Vec<Value> {
        let mut d = directory.lock().unwrap();
        signals(&mut d.viewers.get_mut(subject).unwrap().reports)
    }
    /// What a screen is told until it has got `count` signals.
    async fn told(directory: &Shared, subject: &str, count: usize) -> Vec<Value> {
        let mut told = Vec::new();
        for _ in 0..500 {
            told.extend(news(directory, subject));
            if told.len() >= count {
                return told;
            }
            smol::Timer::after(Duration::from_millis(10)).await;
        }
        panic!("{subject} was only told {told:?}");
    }

    /// The agent codex/1 of anna, one screen of hers and one of ben.
    async fn scene() -> (Arc<Host>, Shared, Arc<Context>, Inbox) {
        let host = Host::new_trusted("/home");
        crate::registry::start(&host).unwrap();
        let directory = Shared::default();
        let (agent, inbox) = register(&host, "codex/1");
        let room = directory::Room::for_test("anna", agent.clone());
        directory.lock().unwrap().rooms.insert("1".into(), room);
        open_screen(&directory, "hers", "anna");
        open_screen(&directory, "his", "ben");
        let shared = directory.clone();
        let task = follow(host.clone(), move |change| {
            change(&mut shared.lock().unwrap());
            Some(())
        });
        smol::spawn(async move { task.await.unwrap() }).detach();
        deadline(Duration::from_secs(5), async {
            while !host.routing.get().unwrap().traces() {
                smol::Timer::after(Duration::from_millis(5)).await;
            }
            Ok(())
        })
        .await
        .unwrap();
        (host, directory, agent, inbox)
    }

    #[test]
    fn a_screen_learns_who_asked_whom_and_what_became_of_it() {
        smol::block_on(async {
            let (host, directory, agent, _inbox) = scene().await;
            let (worker, work) = register(&host, "demo/worker");
            smol::spawn(async move {
                while let Ok(request) = work.recv().await {
                    match request.message.kind.as_str() {
                        "good" => worker
                            .reply(&request, "state", json!({"secret":1}))
                            .unwrap(),
                        "bad" => worker.error(&request, "secret", "no"),
                        _ => {}
                    }
                }
            })
            .detach();
            let to = "/home/demo/worker";
            // Nothing else about the message is told.
            let start = |told: &Value, kind: &str| {
                json!({
                    "id":told["id"],"kind":kind,"from":"codex/1","to":"demo/worker","by":"agent"
                })
            };
            agent
                .call(to, "good", json!({"secret":1}), None)
                .await
                .unwrap();
            let good = told(&directory, "hers", 2).await;
            let end = json!({"id":good[0]["id"],"kind":"answer"});
            assert_eq!(good, [start(&good[0], "ask"), end]);
            let _ = agent.call(to, "bad", json!({}), None).await;
            let bad = told(&directory, "hers", 2).await;
            let end = json!({"id":bad[0]["id"],"kind":"failed"});
            assert_eq!(bad, [start(&bad[0], "ask"), end]);
            assert_ne!(bad[0]["id"], good[0]["id"]);
            // Nobody waits for an answer to this one.
            agent.send(to, "note", json!({}), None).unwrap();
            let note = told(&directory, "hers", 1).await;
            assert_eq!(note, [start(&note[0], "tell")]);
            // The deadline passes, and what came of it is not known.
            let (_silent, _kept) = register(&host, "demo/silent");
            let silent = "/home/demo/silent";
            let short = Duration::from_millis(400);
            agent
                .call_with_timeout(silent, "good", json!({}), None, short)
                .await
                .unwrap_err();
            let lost = told(&directory, "hers", 2).await;
            assert_eq!(lost[0]["to"], "demo/silent");
            assert_eq!(lost[1], json!({"id":lost[0]["id"],"kind":"lost"}));
            // Reads that keep a host going are not worth a light.
            agent.send(silent, "get-state", json!({}), None).unwrap();
            smol::Timer::after(Duration::from_millis(200)).await;
            assert!(news(&directory, "hers").is_empty());
            assert!(news(&directory, "his").is_empty());
        });
    }

    #[test]
    fn an_open_question_is_there_for_a_new_screen_and_ends_with_its_receiver() {
        smol::block_on(async {
            let (host, directory, agent, _inbox) = scene().await;
            let (importer, inbox) = register(&host, "importer");
            let (replies, _received) = smol::channel::bounded(8);
            let cause = host.envelope(&agent.actor, &agent.actor, "turn", json!({}), None, false);
            let ask = |to: &ActorRef| {
                let message = json!({"to":to,"type":"import.run","payload":{}});
                agent.dispatch(&message, &cause, &replies).unwrap();
            };
            ask(&importer.actor);
            let id = told(&directory, "hers", 1).await[0]["id"].clone();
            let kept = inbox.recv().await.unwrap();
            // A page that is loaded again finds it, without a light that runs.
            open_screen(&directory, "again", "anna");
            let all = {
                let mut d = directory.lock().unwrap();
                d.viewers.get_mut("again").unwrap().reports.take()
            };
            assert_eq!(
                all,
                [json!({"all":true,"messages":[{
                    "id":id,"kind":"ask","from":"codex/1","to":"importer","by":"agent","resting":true
                }]})]
            );
            // For longer than an outcome may be late.
            smol::Timer::after(LATE + LATE / 2).await;
            assert!(news(&directory, "hers").is_empty());
            // The host tells nobody that the receiver is gone.
            host.remove(&importer.actor).unwrap();
            for screen in ["hers", "again"] {
                let end = told(&directory, screen, 1).await;
                assert_eq!(end, [json!({"id":id,"kind":"lost"})]);
            }
            drop(kept);
            // A receiver that lets go of the message without an answer.
            let (mute, inbox) = register(&host, "mute");
            ask(&mute.actor);
            told(&directory, "hers", 1).await;
            drop(inbox.recv().await.unwrap());
            assert_eq!(told(&directory, "hers", 1).await[0]["kind"], "lost");
            // Its sender still kept a place for the answer. That this goes too
            // is no news.
            host.remove(&agent.actor).unwrap();
            smol::Timer::after(Duration::from_millis(200)).await;
            assert!(news(&directory, "hers").is_empty());
            assert!(directory.lock().unwrap().traffic.open.is_empty());
        });
    }

    #[test]
    fn a_screen_learns_what_the_user_did_themself() {
        smol::block_on(async {
            let (_host, directory, ..) = scene().await;
            for (you, by) in [(true, "you"), (false, "agent")] {
                let (stage, agent) = ("/home/stages/1", "/home/codex/1");
                let mut d = directory.lock().unwrap();
                d.show_answer("/home", stage, agent, you);
                drop(d);
                let told = news(&directory, "hers");
                assert_eq!(told.len(), 1, "{told:?}");
                assert_eq!([&told[0]["kind"], &told[0]["by"]], ["tell", by]);
                assert_eq!(told[0]["from"], "stages/1");
                assert_eq!(told[0]["to"], "codex/1");
                assert_eq!(news(&directory, "his"), Vec::<Value>::new());
            }
        });
    }
    #[test]
    fn a_transfer_lasts_until_it_ends_fails_or_is_given_up() {
        smol::block_on(async {
            let (host, directory, agent, _inbox) = scene().await;
            let to = &agent.actor.address;
            let request =
                host.envelope(&agent.actor, "/home/files", "open", json!({}), None, false);
            let start = || host.transfer(&request, "/home/files", to);
            for (ending, success) in [
                ("close", Some(true)),
                ("failed", Some(false)),
                ("lost", None),
            ] {
                let transfer = start();
                let began = told(&directory, "hers", 1).await;
                assert_eq!(began[0]["kind"], "stream");
                assert_eq!(began[0]["from"], "files");
                assert_eq!(began[0]["to"], "codex/1");
                match success {
                    Some(success) => transfer.end(success),
                    None => drop(transfer),
                }
                assert_eq!(told(&directory, "hers", 1).await[0]["kind"], ending);
            }
        });
    }

    fn way(kind: Kind, to: &str) -> Way {
        Way {
            kind,
            from: "codex/1".into(),
            to: to.into(),
            you: false,
        }
    }

    #[test]
    fn an_outcome_that_nobody_reported_ends_as_unknown() {
        smol::block_on(async {
            let directory = Shared::default();
            open_screen(&directory, "hers", "anna");
            let mut d = directory.lock().unwrap();
            d.began("m1", vec!["anna".into()], way(Kind::Ask, "tests"));
            assert!(d.settle(|_| true).is_none());
            // The host does not wait for it any more. How it ended may still come.
            assert!(d.settle(|_| false).unwrap() > Instant::now());
            assert_eq!(d.traffic.open.len(), 1);
            d.traffic.open.get_mut("m1").unwrap().over = Some(Instant::now() - LATE);
            assert!(d.settle(|_| false).is_none());
            drop(d);
            assert_eq!(news(&directory, "hers")[1]["kind"], "lost");
        });
    }

    #[test]
    fn a_slow_screen_gets_a_number_instead_of_a_queue() {
        let mut reports = Reports::default();
        for n in 0..1000 {
            let id = n.to_string();
            reports.begin(&id, &way(Kind::Tell, "tests"), false);
            let id = format!("ask {n}");
            reports.begin(&id, &way(Kind::Ask, "tests"), false);
            let outcome = if n % 10 == 0 {
                Outcome::Failed
            } else {
                Outcome::Answered
            };
            reports.end(&id, Kind::Ask, outcome);
        }
        reports.begin("open", &way(Kind::Ask, "tests"), false);
        let told: Vec<_> = signals(&mut reports)
            .iter()
            .map(|s| (s["kind"].as_str().unwrap().to_owned(), s["count"].as_u64()))
            .collect();
        let expected = [
            ("tell", Some(1000)),
            ("ask", Some(100)),
            ("failed", None),
            ("ask", Some(900)),
            ("answer", None),
            ("ask", None),
        ];
        assert_eq!(told, expected.map(|(kind, n)| (kind.to_owned(), n)));
        reports.end("open", Kind::Ask, Outcome::Answered);
        assert_eq!(signals(&mut reports)[0]["kind"], "answer");
        // Whatever does not fit into one message takes several.
        for n in 0..1000 {
            reports.begin(
                &n.to_string(),
                &way(Kind::Tell, &format!("demo/{n}")),
                false,
            );
        }
        let portions = reports.take();
        assert!(portions.len() > 1);
        let count = |portion: &Value| portion["messages"].as_array().unwrap().len();
        assert_eq!(portions.iter().map(count).sum::<usize>(), 1000);
        for portion in &portions {
            assert!(portion.to_string().len() < 64 * 1024);
        }
    }
}
