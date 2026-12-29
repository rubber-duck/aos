//! A voice conversation speaks for the conversation in Chat that the message
//! line names. Its words go the way of every message there, and what becomes of
//! them comes back once. Whoever asks has to be able to send there right now.
use super::{directory::Input, *};
use smol::channel::{Receiver, Sender, bounded};

/// Takes what became of a turn. It closes with the conversation.
pub(super) type Outcome = Sender<Value>;

pub(super) fn report(to: Option<&Outcome>, news: Value) {
    if let Some(to) = to {
        let _ = to.try_send(news);
    }
}

/// Words that the voice agent heard from the user.
pub(super) struct Spoken {
    pub controller: String,
    pub prompt: String,
    /// Whether the conversation took them. Nothing comes without access.
    pub taken: Sender<Value>,
    pub outcome: Outcome,
}

impl Conversation {
    /// Words by voice wait like any other message. They go out at once if
    /// nothing runs.
    pub(super) fn hear(&mut self, words: Spoken) {
        let status = if self.summary["status"] == "conflict" {
            "conflict"
        } else if let Ok(mut item) = queue::Item::new(&words.prompt, &words.controller) {
            // Writing to a provider's own file takes a press. Voice has none.
            item.held = (self.summary["mode"] == "original").then_some(queue::Held::Confirm);
            let status = if item.held.is_some() {
                "held"
            } else if self.pending() || self.queue.flowing() {
                "queued"
            } else {
                "accepted"
            };
            item.spoken = true;
            item.outcome = Some(words.outcome);
            self.queue.push(item);
            self.touch();
            status
        } else {
            "unavailable"
        };
        let _ = words.taken.try_send(json!({"status":status}));
    }
}

impl Chat {
    /// The room behind a path like `codex/0123456789abcdef`, for a caller that
    /// may send to it.
    fn partner<T>(
        &self,
        subject: &str,
        path: &str,
        use_it: impl FnOnce(&mut directory::Room) -> T,
    ) -> Result<T> {
        let (_, id) = path.rsplit_once('/').ok_or("Unknown conversation")?;
        if !self.may_send(id, subject) {
            return Err("This conversation is not available".into());
        }
        let mut d = self.directory.lock().unwrap();
        let room = d.rooms.get_mut(id).filter(|r| r.row["path"] == path);
        Ok(use_it(room.ok_or("This conversation is not available")?))
    }

    /// Whether this caller may send to the conversation at this path now.
    pub fn reaches(&self, subject: &str, path: &str) -> bool {
        self.partner(subject, path, |_| ()).is_ok()
    }

    /// The check of `chat.send`: the grant of this caller, and its login.
    pub(super) fn may_send(&self, id: &str, subject: &str) -> bool {
        let d = self.directory.lock().unwrap();
        d.rooms.get(id).is_some_and(|room| {
            let actor = &room.endpoint.actor;
            d.clients.get(subject) == Some(&room.login)
                && actor
                    .host
                    .authorization
                    .require_message(subject, &actor.actor, "chat.send")
                    .is_ok()
        })
    }

    /// Follow a conversation. Every turn that was not spoken reports its end
    /// here, and so does a question to the user. It closes with the room.
    pub fn follow(&self, subject: &str, path: &str) -> Result<Receiver<Value>> {
        let (news, heard) = smol::channel::unbounded();
        self.partner(subject, path, |room| room.voice = Some(news))?;
        Ok(heard)
    }

    /// Send what the user said. The second part gets the one outcome, or
    /// closes if the message goes away before it has one.
    pub async fn speak(
        &self,
        subject: &str,
        path: &str,
        prompt: &str,
    ) -> Result<(Value, Receiver<Value>)> {
        let (taken, answer) = bounded(1);
        let (outcome, news) = bounded(1);
        let words = Spoken {
            controller: subject.into(),
            prompt: prompt.into(),
            taken,
            outcome,
        };
        self.partner(subject, path, |room| {
            room.inputs.try_send(Input::Spoken(words)).is_ok()
        })?;
        let status = answer.recv().await;
        Ok((
            status.map_err(|_| "This conversation is not available")?,
            news,
        ))
    }

    /// What was said there lately, as an agent in Chat gets it in a copy.
    pub async fn recall(&self, subject: &str, path: &str) -> Result<Value> {
        let (to, said) = bounded(1);
        self.partner(subject, path, |room| {
            room.inputs.try_send(Input::Recall(to)).is_ok()
        })?;
        let said = said.recv().await;
        said.map_err(|_| "This conversation is not available".into())
    }

    /// What this agent does, and what it waits for from the user.
    pub fn work(&self, subject: &str, path: &str) -> Result<Value> {
        let (agent, mut work) = self.partner(subject, path, |room| {
            let (row, summary) = (&room.row, &room.summary);
            let mut work = json!({"agent":path,"title":row["title"],"status":row["status"]});
            for (name, value) in [
                ("step", &row["step"]),
                ("queued", &summary["queued"]),
                ("held", &summary["held"]),
            ] {
                if !value.is_null() {
                    work[name] = value.clone();
                }
            }
            (room.endpoint.actor.actor.clone(), work)
        })?;
        let provider = path.split('/').next();
        let entry = self.catalog.iter().find(|e| e["id"].as_str() == provider);
        work["name"] = entry.map_or(json!(provider), |e| e["label"].clone());
        let host = &self.runtime.driver.host;
        let access = host.authorization.access.get();
        let mut asks = access.map(|a| a.asked(&agent)).unwrap_or_default();
        let stages = self.stages.get();
        asks.extend(stages.map(|s| s.asked(&agent)).unwrap_or_default());
        if !asks.is_empty() {
            work["asks"] = json!(asks);
        }
        Ok(work)
    }

    /// This agent has just asked the user for something.
    pub fn asks(&self, agent: &ActorRef) {
        let d = self.directory.lock().unwrap();
        let room = d.rooms.values().find(|r| &r.endpoint.actor.actor == agent);
        report(
            room.and_then(|r| r.voice.as_ref()),
            json!({"outcome":"asks"}),
        );
    }

    /// A turn has ended. Whoever spoke to start it hears of it, and otherwise
    /// the voice that is here now.
    pub(super) fn report(&self, id: &str, conversation: &mut Conversation) {
        let spoken = conversation.outcome.take();
        let Some(last) = conversation.messages.last() else {
            return;
        };
        let part = feed::part(last, 0);
        let mut news = json!({"outcome":part["status"]});
        if part["text"].as_str().is_some_and(|text| !text.is_empty()) {
            news["text"] = part["text"].clone();
            news["truncated"] = json!(part["next"].is_number());
        }
        let d = self.directory.lock().unwrap();
        let here = d.rooms.get(id).and_then(|room| room.voice.as_ref());
        report(spoken.as_ref().or(here), news);
    }
}
