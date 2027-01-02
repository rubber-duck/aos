//! The agents of one login, for the lists on its screens. A screen gets what
//! differs from what it already has. That is everything right after it
//! connects, and one row for each later change.
use super::{
    directory::{Directory, Room},
    *,
};
use smol::channel::{Sender, bounded};
use std::time::Duration;

pub(super) struct Viewer {
    pub(super) wake: Sender<()>,
    pub(super) reports: traffic::Reports,
    _pump: smol::Task<()>,
}

#[cfg(test)]
impl Viewer {
    pub(super) fn for_test(reports: traffic::Reports) -> Self {
        Self {
            wake: bounded(1).0,
            reports,
            _pump: smol::spawn(async {}),
        }
    }
}

/// What a list shows of a conversation. No prompts, replies or arguments.
pub(super) fn row(conversation: &Conversation) -> Value {
    let summary = &conversation.summary;
    let mut row = json!({"path":format!("{}/{}",
        summary["provider"].as_str().unwrap_or_default(), summary["id"].as_str().unwrap_or_default())});
    for name in [
        "id", "provider", "title", "status", "count", "updated", "ended", "queued", "held",
    ] {
        row[name] = summary[name].clone();
    }
    if conversation.pending() {
        let writing = conversation
            .messages
            .last()
            .and_then(|m| m["text"].as_str())
            .is_some_and(|text| !text.is_empty());
        row["step"] = json!(conversation.runtime.tools.running());
        row["writing"] = json!(writing);
        row["stopping"] = json!(summary["stopping"] == true);
    }
    row
}

impl Room {
    /// Keep the row the lists show. Returns whether it differs.
    pub(super) fn describe(&mut self, row: Value, change: &mut u64) -> bool {
        if self.row == row {
            return false;
        }
        *change += 1;
        self.change = *change;
        self.row = row;
        true
    }
}

impl Directory {
    pub(super) fn wake(&self, login: &str) {
        for (subject, viewer) in &self.viewers {
            if self.clients.get(subject).is_some_and(|l| l == login) {
                let _ = viewer.wake.try_send(());
            }
        }
    }
    fn differences(&self, subject: &str, sent: &mut BTreeMap<String, u64>) -> Vec<Value> {
        let Some(login) = self.clients.get(subject) else {
            return vec![];
        };
        let mine = |id: &str| self.rooms.get(id).filter(|r| &r.login == login);
        let mut changes = Vec::new();
        sent.retain(|id, _| {
            let live = mine(id).is_some();
            if !live {
                changes.push(json!({"gone":id}));
            }
            live
        });
        for (id, room) in self.rooms.iter().filter(|(_, r)| &r.login == login) {
            if sent.insert(id.clone(), room.change) != Some(room.change) {
                let mut row = room.row.clone();
                row["unseen"] = json!(self.unseen(id, room));
                changes.push(json!({"agent":row}));
            }
        }
        changes
    }
    /// It has finished and nobody has looked at the result yet.
    fn unseen(&self, id: &str, room: &Room) -> bool {
        room.row["ended"]
            .as_u64()
            .is_some_and(|ended| self.seen.get(id).is_none_or(|seen| *seen < ended))
    }
}

impl Chat {
    pub(super) fn watch_agents(self: &Arc<Self>, request: &Envelope) -> Result<Value> {
        let session = self.events.get().ok_or("Missing session")?.clone();
        let callback = crate::app::browser_callback(&session.host, request, "agents")?;
        let subject = request.from.id.clone();
        let (wake, woken) = bounded(1);
        let (chat, viewer) = (Arc::downgrade(self), subject.clone());
        let pump = smol::spawn(async move {
            let mut sent = BTreeMap::new();
            while woken.recv().await.is_ok() {
                let Some(chat) = chat.upgrade() else { return };
                let (changes, reports) = {
                    let mut d = chat.directory.lock().unwrap();
                    let own = d.viewers.get_mut(&viewer);
                    let reports = own.map(|own| own.reports.take());
                    (d.differences(&viewer, &mut sent), reports)
                };
                drop(chat);
                for change in changes {
                    if session
                        .send_tracked(&callback, "agents.changed", change, None)
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                for report in reports.unwrap_or_default() {
                    if session
                        .send_tracked(&callback, "agents.messages", report, None)
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                // An agent can take many steps in a second. Show a few.
                smol::Timer::after(Duration::from_millis(200)).await;
            }
        });
        let mut d = self.directory.lock().unwrap();
        if !d.clients.contains_key(&subject) {
            return Err("Disconnected".into());
        }
        // Everything that is there now counts as a change.
        let reports = d.open_traffic(&subject);
        let _ = wake.try_send(());
        d.viewers.insert(
            subject,
            Viewer {
                wake,
                reports,
                _pump: pump,
            },
        );
        Ok(json!({}))
    }

    /// The user has looked at a result. It counts on every screen and stays
    /// that way after a restart.
    pub(super) async fn see_agent(
        &self,
        request: &Envelope,
        login: &str,
        workspace: &str,
    ) -> Result<Value> {
        let payload = &request.message.payload;
        let id = payload["id"].as_str().ok_or("Expected an agent")?;
        let ended = payload["ended"].as_u64().ok_or("Expected a time")?;
        // One writer at a time, so no change is lost.
        let _guard = self.resuming.lock().await;
        let seen = {
            let mut d = self.directory.lock().unwrap();
            let room = d
                .rooms
                .get(id)
                .filter(|r| r.login == login)
                .ok_or("Unknown agent")?;
            // A newer result may have come in since the screen was drawn.
            if room.row["ended"] != ended || !d.unseen(id, room) {
                return Ok(json!({}));
            }
            d.seen.insert(id.to_owned(), ended);
            d.changes += 1;
            let change = d.changes;
            d.rooms.get_mut(id).ok_or("Unknown agent")?.change = change;
            d.wake(login);
            let own: BTreeMap<_, _> = d
                .seen
                .iter()
                .filter(|(id, _)| d.rooms.get(*id).is_some_and(|r| r.login == login))
                .collect();
            json!(own)
        };
        let key = format!("seen-{workspace}");
        let version = self.db.load(&key)?["version"].as_u64().unwrap_or(0);
        self.db.save(&key, version, &seen)?;
        Ok(json!({}))
    }

    pub(super) fn recall_seen(&self, workspace: &str) -> Result<()> {
        let saved = self.db.load(&format!("seen-{workspace}"))?;
        let seen: BTreeMap<String, u64> =
            serde_json::from_value(saved["data"].clone()).unwrap_or_default();
        self.directory.lock().unwrap().seen.extend(seen);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_viewer_gets_only_what_changed_and_only_its_own_login() {
        // Rooms need a running host, so the scenario tests cover those. This
        // checks that nothing is sent without a login.
        let d = Directory::default();
        let mut sent = BTreeMap::from([("old".to_owned(), 1)]);
        assert!(d.differences("nobody", &mut sent).is_empty());
        let mut d = Directory::default();
        d.clients.insert("screen".into(), "owner".into());
        assert_eq!(d.differences("screen", &mut sent), [json!({"gone":"old"})]);
        assert!(d.differences("screen", &mut sent).is_empty());
    }
}
