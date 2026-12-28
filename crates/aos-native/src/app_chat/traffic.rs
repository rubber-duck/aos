//! Which actors exchange messages with the agents of a login, so that its
//! screens can show them as light. A screen learns who sent to whom, and
//! whether it was an answer or an error. The type and the content stay here. Reports are
//! lossy: with too much at once some are dropped, and none are kept.
use super::{directory::Directory, *};
use crate::runtime::Passage;
use smol::channel::{Receiver, Sender, bounded};

/// What one screen has not been sent yet.
const WAITING: usize = 16;

/// How the host, the Shell and a conversation keep themselves running.
const QUIET: [&str; 10] = [
    "access.changed",
    "activity",
    "cancel",
    "describe",
    "discover",
    "get-state",
    "health",
    "healthy",
    "state",
    "state-changed",
];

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

/// Drops its oldest report when it is full.
pub(super) struct Reports(Sender<Value>, Receiver<Value>);
impl Default for Reports {
    fn default() -> Self {
        let (sender, receiver) = bounded(WAITING);
        Self(sender, receiver)
    }
}
impl Reports {
    fn add(&self, report: Value) {
        let _ = self.0.force_send(report);
    }
    pub(super) fn take(&self) -> Vec<Value> {
        std::iter::from_fn(|| self.1.try_recv().ok())
            .take(WAITING)
            .collect()
    }
}

impl Directory {
    fn show(&self, namespace: &str, passage: &Passage) {
        let (Some(from), Some(to)) = (
            party(namespace, &passage.from),
            party(namespace, &passage.to),
        ) else {
            return;
        };
        let login = |address: &str| {
            self.rooms
                .values()
                .find(|room| room.endpoint.actor.actor.address == address)
                .map(|room| &room.login)
        };
        let logins = [login(&passage.from), login(&passage.to)];
        if logins == [None, None] {
            return;
        }
        let report = json!({
            "from":from, "to":to, "reply":passage.reply,
            "failed":passage.reply && passage.kind == "error"
        });
        for (subject, viewer) in &self.viewers {
            let own = self.clients.get(subject);
            if own.is_some() && logins.contains(&own) {
                viewer.report(&report);
            }
        }
    }
}

impl agents::Viewer {
    fn report(&self, report: &Value) {
        self.passed.add(report.clone());
        let _ = self.wake.try_send(());
    }
}

/// Delivery must not wait for the directory, so a task of its own looks up
/// whose agent it was.
pub(super) fn watch(chat: &Arc<Chat>, host: &Arc<Host>) {
    let Ok((viewer, inbox)) = host.register(
        &host.address("_traffic"),
        true,
        aos_core::schema::description("traffic", "Chat traffic projection", Default::default()),
        json!({}),
    ) else {
        return;
    };
    let chat = Arc::downgrade(chat);
    smol::spawn(async move {
        let host = &viewer.host;
        if let Err(e) = viewer
            .observe(&host.address("_router"), "traces", None)
            .await
        {
            eprintln!("traffic observation failed: {e}");
            return;
        }
        while let Ok(event) = inbox.recv().await {
            let Some(chat) = chat.upgrade() else { return };
            if event.message.kind != "_observation" {
                let _ = viewer.common(&event);
                continue;
            }
            let r = &event.message.payload["record"];
            if !matches!(
                r["type"].as_str(),
                Some("route.accepted" | "route.enqueued")
            ) {
                continue;
            }
            let Ok(passage) = serde_json::from_value::<Passage>(r.clone()) else {
                continue;
            };
            if QUIET.contains(&passage.kind.as_str()) {
                continue;
            }
            // A browser sees the messages on its own link.
            let browser = |alias: &str| {
                host.peer(alias)
                    .is_ok_and(|peer| peer.instance.starts_with("browser-"))
            };
            let sender = aos_core::Pattern::parse(&passage.from).map(|p| p.host);
            if passage.peer.as_deref().is_some_and(browser) || sender.is_ok_and(|s| browser(&s)) {
                continue;
            }
            chat.directory
                .lock()
                .unwrap()
                .show(&host.namespace, &passage);
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn a_slow_screen_loses_the_oldest_reports() {
        let reports = Reports::default();
        for n in 0..WAITING + 3 {
            reports.add(json!(n));
        }
        let left = reports.take();
        assert_eq!(left.len(), WAITING);
        assert_eq!(left[0], 3);
        assert!(reports.take().is_empty());
    }
}
