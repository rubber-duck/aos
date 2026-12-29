//! Messages that wait for their turn. The queue belongs to the conversation,
//! so every screen of its login sees the same one. One goes out each time a
//! turn completes. After a stop, a failure or a restart the ones that wait
//! stay until the user lets them go.
use super::*;
use serde::Serialize;

/// A screen gets the first of them, as many as fit beside a part of a reply in
/// one message. The others move up as these leave.
const VIEW: usize = 6_000;
/// What a conversation takes as one prompt.
const PROMPT: usize = 8_000;
/// A list needs the start of a message. Opening one for editing sends it all.
const PREVIEW: usize = 160;

/// Why a message does not go out by itself.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Held {
    Stopped,
    Failed,
    Restarted,
    /// It would write to a provider's own file, which takes a press of its own.
    Confirm,
    /// It was on its way when the server ended or the agent did not answer.
    Unsure,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Item {
    pub id: String,
    pub prompt: String,
    /// The browser it came from. A package that this turn starts opens there.
    #[serde(skip)]
    pub controller: String,
    #[serde(default)]
    pub answer: bool,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub inbox: Value,
    #[serde(default)]
    pub held: Option<Held>,
    /// Saved before the agent gets it, so that a crash never sends it twice.
    #[serde(default)]
    pub sent: bool,
    /// The provider's own session that the user agreed to write to.
    #[serde(default)]
    pub write_to: Option<String>,
    #[serde(skip)]
    pub editor: Option<String>,
    /// The voice agent wrote it, from what it heard the user say.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub spoken: bool,
    /// Where a voice conversation waits for the one outcome of this message.
    #[serde(skip)]
    pub outcome: Option<voice::Outcome>,
}
impl Item {
    pub fn new(prompt: &str, controller: &str) -> Result<Self> {
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
        Ok(Self {
            id: format!("{:016x}", u64::from_le_bytes(bytes)),
            prompt: prompt.into(),
            controller: controller.into(),
            ..Default::default()
        })
    }
}

#[derive(Default)]
pub(super) struct Queue {
    items: Vec<Item>,
    /// Goes next whatever else waits. The user pressed "Send now".
    next: Option<String>,
}
impl Queue {
    /// Nothing leaves by itself after a restart. The user may be long gone.
    pub fn restore(mut items: Vec<Item>) -> Self {
        // Wake keys and pending access decisions belong to the old execution.
        items.retain(|item| item.inbox.get("origin").is_none() && item.inbox["decision"] != true);
        for item in &mut items {
            item.held = Some(match item.held {
                _ if item.sent => Held::Unsure,
                Some(Held::Confirm) => Held::Confirm,
                _ => Held::Restarted,
            });
        }
        Self { items, next: None }
    }
    pub fn items(&self) -> &[Item] {
        &self.items
    }
    /// Something here goes out as soon as it can, so newer messages wait.
    pub fn flowing(&self) -> bool {
        self.items.iter().any(|item| item.held.is_none())
    }
    pub fn push(&mut self, item: Item) {
        self.items.push(item);
    }
    /// Add to the last message if that is an answer from the same screen that
    /// is still free to go. Returns whether it was.
    fn join(&mut self, controller: &str, prompt: &str, input: &Value) -> bool {
        let Some(last) = self.items.last_mut().filter(|last| {
            last.answer
                && (last.inbox.is_null() && input.is_null()
                    || last.inbox["decision"] == input["decision"]
                        && last.inbox["events"].is_array()
                        && input["events"].is_array()
                        && last.inbox.to_string().len() + input.to_string().len() < 32 * 1024)
                && !last.sent
                && last.editor.is_none()
                && last.controller == controller
                && last.prompt.len() + prompt.len() < PROMPT
        }) else {
            return false;
        };
        if let Some(events) = last.inbox.get_mut("events").and_then(Value::as_array_mut) {
            events.extend_from_slice(input["events"].as_array().unwrap());
        }
        last.prompt.push_str("\n\n");
        last.prompt.push_str(prompt);
        true
    }
    pub fn find(&mut self, id: &Value) -> Option<&mut Item> {
        self.items.iter_mut().find(|item| id == &item.id)
    }
    pub fn remove(&mut self, id: &Value) -> Option<Item> {
        let index = self.items.iter().position(|item| id == &item.id)?;
        if self.next.as_ref().is_some_and(|next| id == next) {
            self.next = None;
        }
        Some(self.items.remove(index))
    }
    pub fn send_next(&mut self, id: &str) {
        self.next = Some(id.into());
    }
    pub fn hurried(&self) -> bool {
        self.next.is_some()
    }
    /// A stop by hand also takes back a "Send now".
    pub fn calm(&mut self) {
        self.next = None;
    }
    pub fn hold(&mut self, why: Held) {
        for item in &mut self.items {
            item.held.get_or_insert(why);
        }
    }
    /// The user lets everything go, except what needs an answer of its own.
    pub fn release(&mut self, controller: &str) {
        for item in &mut self.items {
            if matches!(
                item.held,
                Some(Held::Stopped | Held::Failed | Held::Restarted)
            ) {
                item.held = None;
                if item.inbox["decision"] != true {
                    item.controller = controller.into();
                }
            }
        }
    }
    /// The next one to send. One that is being edited keeps its place.
    pub fn due(&self) -> Option<&str> {
        if let Some(next) = &self.next {
            return Some(next);
        }
        let item = self.items.iter().find(|item| item.held.is_none())?;
        item.editor.is_none().then_some(&item.id)
    }
    /// An editor that has gone does not keep a message back.
    pub fn abandon(&mut self, connected: impl Fn(&str) -> bool) -> bool {
        let mut changed = false;
        for item in &mut self.items {
            if item.editor.as_ref().is_some_and(|who| !connected(who)) {
                item.editor = None;
                changed = true;
            }
        }
        changed
    }
    pub fn view(&self) -> Value {
        let mut room = VIEW;
        self.items
            .iter()
            .map(|item| {
                let text = tools::line(&item.prompt, PREVIEW);
                let mut row = json!({"id":item.id,"text":text});
                for (name, set) in [
                    ("answer", item.answer),
                    ("spoken", item.spoken),
                    ("editing", item.editor.is_some()),
                    ("next", self.next.as_ref() == Some(&item.id)),
                ] {
                    if set {
                        row[name] = json!(true);
                    }
                }
                if let Some(held) = item.held {
                    row["held"] = json!(held);
                }
                row
            })
            .take_while(|row| {
                let size = row.to_string().len();
                let fits = size <= room;
                room = room.saturating_sub(size);
                fits
            })
            .collect()
    }
}

impl Conversation {
    fn original(&self) -> bool {
        self.summary["mode"] == "original"
    }
    /// The user agreed to write to exactly this file, and it is unchanged.
    pub(super) fn may_write(&self, to: Option<&str>) -> bool {
        !self.original()
            || (to.is_some()
                && self.summary["source"].as_str() == to
                && self
                    .source
                    .as_ref()
                    .is_some_and(|s| s.original() && s.unchanged()))
    }
    /// Note a change of the queue for the record and for every screen.
    pub(super) fn touch(&mut self) {
        self.dirty = true;
        self.changed = true;
        let items = self.queue.items();
        self.summary["queued"] = json!(items.len());
        self.summary["held"] = json!(items.iter().any(|item| item.held.is_some()));
    }
    /// What the user did on a Stage waits like any other message. Things that
    /// wait together become one prompt, because each prompt costs a turn.
    pub(super) fn answered(&mut self, (controller, prompt, input): (String, String, Value)) {
        if self.queue.join(&controller, &prompt, &input) {
            return self.touch();
        }
        let Ok(mut item) = Item::new(&prompt, &controller) else {
            return;
        };
        item.answer = true;
        item.inbox = input;
        item.held = self.original().then_some(Held::Confirm);
        self.queue.push(item);
        self.touch();
    }
    pub(super) fn enqueue(&mut self, payload: &Value, prompt: &str, controller: &str) -> Value {
        let write_to = payload["writeTo"].as_str();
        if !self.may_write(write_to) {
            return json!({"status":"conflict"});
        }
        let Ok(mut item) = Item::new(prompt, controller) else {
            return json!({"status":"unavailable"});
        };
        item.write_to = write_to.map(str::to_owned);
        let id = item.id.clone();
        self.queue.push(item);
        self.touch();
        json!({"status":"queued","id":id})
    }
    /// Hand over the next message. It leaves the queue in the same save that
    /// records the turn, so neither a crash nor a second try repeats it.
    pub(super) async fn deliver(&mut self) -> bool {
        if self.pending() || self.summary["status"] == "conflict" {
            return false;
        }
        let Some(id) = self.queue.due().map(|id| json!(id)) else {
            return false;
        };
        let Some(item) = self.queue.find(&id) else {
            return false;
        };
        let (prompt, controller) = (item.prompt.clone(), item.controller.clone());
        let write_to = item.write_to.clone();
        let (input, spoken) = (item.inbox.clone(), item.spoken);
        item.editor = None;
        if !self.may_write(write_to.as_deref()) {
            self.keep(&id, Held::Confirm);
            return true;
        }
        if let Some(item) = self.queue.find(&id) {
            item.sent = true;
        }
        self.dirty = true;
        if self.save().is_err() {
            if let Some(item) = self.queue.find(&id) {
                item.sent = false;
            }
            self.keep(&id, Held::Failed);
            return true;
        }
        if let Some(stages) = &self.stages {
            stages.heard(&self.runtime.agent, &input);
        }
        let sent = self.say(&prompt, &controller, &input, spoken).await;
        if sent["status"] == "accepted" {
            self.outcome = self.queue.remove(&id).and_then(|item| item.outcome);
            self.touch();
        } else {
            self.keep(&id, Held::Unsure);
            let outcome = self.queue.find(&id).and_then(|item| item.outcome.take());
            voice::report(outcome.as_ref(), json!({"outcome":"unsure"}));
            self.over("", false);
        }
        true
    }
    /// A turn has ended. What it did not say about a press stays unknown.
    pub(super) fn over(&self, line: &str, completed: bool) {
        if let Some(stages) = &self.stages {
            let waiting = self.runtime.waiting.clone();
            stages.ended(&self.runtime.agent, line, completed, waiting);
        }
    }
    /// The user keeps this message from the agent.
    fn withdraw(&self, input: &Value) {
        if let Some(stages) = &self.stages {
            stages.withdrawn(&self.runtime.agent, input);
        }
    }
    fn keep(&mut self, id: &Value, why: Held) {
        self.queue.calm();
        if let Some(item) = self.queue.find(id) {
            item.held = Some(why);
        }
        self.touch();
    }
    /// What waits after a turn has ended.
    pub(super) fn settle(&mut self, status: &str) {
        let asked = std::mem::take(&mut self.asked);
        if let Some(summary) = self.summary.as_object_mut() {
            summary.remove("stopping");
        }
        if self.queue.hurried() || self.queue.items().is_empty() {
            return;
        }
        if asked || status == "stopped" {
            self.queue.hold(Held::Stopped);
        } else if status != "completed" {
            self.queue.hold(Held::Failed);
        } else {
            return;
        }
        self.touch();
    }
    /// End the current turn. The agent confirms it with the turn's outcome.
    async fn halt(&mut self) -> Value {
        if self.summary["stopping"] == true {
            return json!({"status":"stopping"});
        }
        if self.runtime.stop().await.is_err() {
            return json!({"status":"unavailable"});
        }
        self.summary["stopping"] = json!(true);
        self.changed = true;
        json!({"status":"stopping"})
    }
    /// Everything a user can do about a turn or a message that waits.
    pub(super) async fn steer(&mut self, request: &Envelope) -> Value {
        let payload = &request.message.payload;
        let id = &payload["id"];
        let subject = &request.from.id;
        match request.message.kind.as_str() {
            // A late press names the turn it was meant for.
            "chat.stop" => {
                if !self.pending() || payload["request"] != self.summary["request"] {
                    return json!({"status":"ended"});
                }
                let result = self.halt().await;
                if result["status"] == "stopping" {
                    self.asked = true;
                    if self.queue.hurried() {
                        self.queue.calm();
                        self.touch();
                    }
                }
                result
            }
            "chat.queue.open" => {
                let Some(item) = self.queue.find(id) else {
                    return json!({"status":"gone"});
                };
                if item.editor.as_ref().is_some_and(|who| who != subject) {
                    return json!({"status":"busy"});
                }
                item.editor = Some(subject.clone());
                let prompt = item.prompt.clone();
                self.touch();
                json!({"status":"editing","id":id,"prompt":prompt})
            }
            "chat.queue.change" => {
                let prompt = payload["prompt"].as_str().map(str::trim);
                let write_to = payload["writeTo"].as_str();
                if prompt == Some("") {
                    return json!({"status":"invalid"});
                }
                if prompt.is_some() && !self.may_write(write_to) {
                    return json!({"status":"conflict"});
                }
                let Some(item) = self
                    .queue
                    .find(id)
                    .filter(|item| item.editor.as_ref() == Some(subject))
                else {
                    return json!({"status":"gone"});
                };
                item.editor = None;
                let mut input = Value::Null;
                if let Some(prompt) = prompt {
                    item.prompt = prompt.into();
                    input = item.inbox.take();
                    item.answer = false;
                    // From here on these are the user's own words.
                    item.spoken = false;
                    item.write_to = write_to.map(str::to_owned);
                    if item.held == Some(Held::Confirm) {
                        item.held = None;
                    }
                }
                self.withdraw(&input);
                self.touch();
                json!({"status":"changed"})
            }
            "chat.queue.remove" => {
                let Some(item) = self.queue.remove(id) else {
                    return json!({"status":"gone"});
                };
                self.withdraw(&item.inbox);
                self.touch();
                json!({"status":"removed"})
            }
            "chat.queue.now" => {
                let write_to = payload["writeTo"].as_str();
                let allowed = self.may_write(write_to);
                let pending = self.pending();
                let Some(item) = self.queue.find(id) else {
                    return json!({"status":"gone"});
                };
                if item.editor.as_ref().is_some_and(|who| who != subject) {
                    return json!({"status":"busy"});
                }
                if self.summary["status"] == "conflict" || !allowed {
                    return json!({"status":"conflict"});
                }
                if pending && self.halt().await["status"] != "stopping" {
                    return json!({"status":"unavailable"});
                }
                if let Some(item) = self.queue.find(id) {
                    if item.inbox["decision"] != true {
                        item.controller = subject.clone();
                    }
                    item.write_to = write_to.map(str::to_owned);
                    item.editor = None;
                    item.held = None;
                    item.sent = false;
                    let id = item.id.clone();
                    self.queue.send_next(&id);
                }
                self.touch();
                json!({"status":"next"})
            }
            "chat.queue.resume" => {
                self.queue.release(subject);
                self.touch();
                json!({"status":"resumed"})
            }
            _ => json!({"status":"unavailable"}),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queue(names: &[&str]) -> Queue {
        let mut queue = Queue::default();
        for name in names {
            let mut item = Item::new(&format!("Say {name}"), "screen").unwrap();
            item.id = (*name).into();
            queue.push(item);
        }
        queue
    }

    #[test]
    fn messages_leave_in_order_and_a_stop_keeps_only_those_that_waited() {
        let mut q = queue(&["a", "b"]);
        assert_eq!(q.due(), Some("a"));
        q.hold(Held::Stopped);
        assert_eq!(q.due(), None);
        assert!(!q.flowing());
        // What the user writes afterwards is meant to go.
        q.push(Item {
            id: "c".into(),
            ..Default::default()
        });
        assert_eq!(q.due(), Some("c"));
        q.release("other");
        assert_eq!(q.due(), Some("a"));
        assert_eq!(q.items()[0].controller, "other");
        q.send_next("b");
        assert_eq!(q.due(), Some("b"));
        assert_eq!(q.remove(&json!("b")).unwrap().prompt, "Say b");
        assert_eq!(q.due(), Some("a"));
    }

    #[test]
    fn an_open_editor_keeps_the_place_until_it_closes_or_disconnects() {
        let mut q = queue(&["a", "b"]);
        q.find(&json!("a")).unwrap().editor = Some("one".into());
        assert_eq!(q.due(), None);
        assert!(!q.abandon(|who| who == "one"));
        assert!(q.abandon(|_| false));
        assert_eq!(q.due(), Some("a"));
    }

    #[test]
    fn nothing_leaves_by_itself_after_a_restart() {
        let mut q = queue(&["a", "b", "c"]);
        q.find(&json!("a")).unwrap().sent = true;
        q.find(&json!("b")).unwrap().held = Some(Held::Confirm);
        let saved: Vec<Item> = serde_json::from_value(json!(q.items)).unwrap();
        let mut q = Queue::restore(saved);
        let held: Vec<_> = q.items().iter().map(|item| item.held.unwrap()).collect();
        assert_eq!(held, [Held::Unsure, Held::Confirm, Held::Restarted]);
        assert_eq!(q.due(), None);
        // Continue answers neither of the two open questions.
        q.release("screen");
        assert_eq!(q.due(), Some("c"));
        assert_eq!(q.items()[0].held, Some(Held::Unsure));
    }

    #[test]
    fn decisions_keep_the_requesting_screen_and_never_replay_on_restart() {
        let mut q = queue(&["a"]);
        q.items[0].answer = true;
        q.items[0].inbox = json!({"decision":true,"events":[{"id":"notice"}]});
        assert!(!q.join("screen", "Pressed", &json!({"events":[{"id":"press"}]})));
        q.hold(Held::Stopped);
        q.release("other");
        assert_eq!(q.items[0].controller, "screen");
        assert!(Queue::restore(q.items).items.is_empty());
    }

    #[test]
    fn what_happens_on_stages_meanwhile_is_told_together() {
        let mut q = queue(&["a"]);
        assert!(!q.join("screen", "Pressed", &Value::Null));
        let mut answer = Item::new("Pressed", "screen").unwrap();
        answer.answer = true;
        q.push(answer);
        assert!(q.join("screen", "Chose", &Value::Null));
        assert!(!q.join("other", "Chose", &Value::Null));
        assert!(!q.join("screen", &"x".repeat(PROMPT), &Value::Null));
        assert_eq!(q.items()[1].prompt, "Pressed\n\nChose");
        q.items[1].editor = Some("screen".into());
        assert!(!q.join("screen", "Chose", &Value::Null));
    }

    #[test]
    fn any_number_can_wait_and_a_screen_gets_those_that_fit() {
        let names: Vec<_> = (0..1000).map(|n| n.to_string()).collect();
        let names: Vec<_> = names.iter().map(String::as_str).collect();
        let mut q = queue(&names);
        let shown = q.view().as_array().unwrap().len();
        assert!(shown > 8 && shown < 1000, "{shown}");
        assert!(q.view().to_string().len() < VIEW + shown + 2);
        q.remove(&json!("0"));
        assert_eq!(q.view()[0]["id"], "1");
        let saved: Vec<Item> = serde_json::from_value(json!(q.items)).unwrap();
        assert_eq!(Queue::restore(saved).items().len(), 999);
    }

    #[test]
    fn a_screen_gets_a_bounded_line_and_no_full_message() {
        let mut q = queue(&["a"]);
        q.find(&json!("a")).unwrap().prompt = format!("One\ntwo {}", "x".repeat(8000));
        let row = &q.view()[0];
        let text = row["text"].as_str().unwrap();
        assert!(text.starts_with("One two x") && text.chars().count() <= PREVIEW);
        assert!(row["held"].is_null() && row["controller"].is_null());
    }
}
