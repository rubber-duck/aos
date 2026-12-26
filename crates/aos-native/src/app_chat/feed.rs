//! One ordered feed per conversation. A cursor names a position in this
//! incarnation only. A cold or lagging viewer starts with a fresh snapshot.
use super::*;
use smol::channel::{Sender, bounded};
use std::collections::VecDeque;

// Even a control character escaped as six JSON bytes fits, leaving room
// for the bounded tool log, the queue, the summary and authenticated envelopes.
const CHARS: usize = 5000;
pub(super) fn part(message: &Value, offset: usize) -> Value {
    let Some(text) = message["text"].as_str() else {
        return message.clone();
    };
    let Some(tail) = text.get(offset..) else {
        return json!({"status":"invalid"});
    };
    let size = tail
        .char_indices()
        .nth(CHARS)
        .map_or(tail.len(), |(n, _)| n);
    let mut item = Value::Object(
        message
            .as_object()
            .unwrap()
            .iter()
            .filter(|(k, _)| k.as_str() != "text")
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    );
    item["text"] = json!(&tail[..size]);
    if size < tail.len() {
        item["next"] = json!(offset + size);
    }
    item
}

struct Listener {
    wake: Sender<()>,
    _pump: smol::Task<()>,
}
#[derive(Default)]
pub(super) struct Feed {
    position: u64,
    /// The queue as every viewer has it by now.
    queue: Value,
    recent: VecDeque<Arc<Value>>,
    listeners: BTreeMap<String, Listener>,
}
impl Feed {
    pub(super) fn remove(&mut self, subject: &str) {
        self.listeners.remove(subject);
    }
    fn first(&self) -> u64 {
        self.position - self.recent.len() as u64
    }
    fn cursor(&self, epoch: &str) -> String {
        format!("{epoch}/{}", self.position)
    }
    fn resume(&self, epoch: &str, after: &Value) -> Option<u64> {
        let (source, n) = after.as_str()?.rsplit_once('/')?;
        let n = n.parse().ok()?;
        (source == epoch && (self.first()..=self.position).contains(&n)).then_some(n)
    }
    pub(super) fn publish(&mut self, conversation: &Conversation, mut offset: usize) {
        let Some(last) = conversation.messages.last() else {
            return;
        };
        loop {
            let mut reply = part(last, offset);
            let next = reply.as_object_mut().unwrap().remove("next");
            let mut event = json!({"append":offset>0,"reply":reply});
            if last["status"] == "accepted" {
                event["user"] = conversation.messages[conversation.messages.len() - 2].clone();
            }
            if next.is_some() {
                event["reply"]["status"] = json!("streaming");
            }
            self.push(conversation, event, next.is_some());
            let Some(n) = next else { break };
            offset = n.as_u64().unwrap() as usize;
        }
    }
    /// The queue or the state of the turn differs, and the reply does not.
    pub(super) fn refresh(&mut self, conversation: &Conversation) {
        self.push(conversation, json!({}), false);
    }
    fn push(&mut self, conversation: &Conversation, mut event: Value, partial: bool) {
        let epoch = &conversation.runtime.agent.id;
        event["previous"] = json!(self.cursor(epoch));
        self.position += 1;
        event["cursor"] = json!(self.cursor(epoch));
        event["length"] = json!(conversation.messages.len());
        event["chat"] = conversation.summary.clone();
        if partial {
            event["chat"]["status"] = json!("streaming");
        }
        let queue = conversation.queue.view();
        if self.queue != queue {
            event["queue"] = queue.clone();
            self.queue = queue;
        }
        self.recent.push_back(Arc::new(event));
        if self.recent.len() > 512 {
            self.recent.pop_front();
        }
        // Coalescing wakes never drops a delta. Each subscriber advances
        // independently after its own browser acknowledges delivery.
        for listener in self.listeners.values() {
            let _ = listener.wake.try_send(());
        }
    }
}

impl Chat {
    pub(super) fn subscribe(
        self: &Arc<Self>,
        id: &str,
        conversation: &Conversation,
        request: &Envelope,
    ) -> Result<Value> {
        let subject = request.from.id.clone();
        let listener = request.message.payload["listener"].clone();
        let epoch = &conversation.runtime.agent.id;
        let path = format!(
            "{}/{id}",
            conversation.summary["provider"]
                .as_str()
                .ok_or("Missing provider")?
        );
        let source = self.events.get().ok_or("No session endpoint")?.clone();
        let mut d = self.directory.lock().unwrap();
        let room = d.rooms.get_mut(id).ok_or("Chat unavailable")?;
        let feed = &mut room.feed;
        if request.message.kind == "chat.unsubscribe" {
            feed.remove(&subject);
            return Ok(json!({"status":"unsubscribed"}));
        }
        let target = crate::app::browser_callback(&source.host, request, "services/events")?;
        let after = feed.resume(epoch, &request.message.payload["after"]);
        let mut sent = after.unwrap_or(feed.position);
        let mut result = if after.is_some() {
            json!({"status":"resumed"})
        } else {
            conversation.history(&Value::Null)
        };
        result["cursor"] = json!(feed.cursor(epoch));
        let (wake, rx) = bounded(1);
        let _ = wake.try_send(());
        let chat = Arc::downgrade(self);
        let id = id.to_owned();
        let key = subject.clone();
        let current = wake.clone();
        let pump = smol::spawn(async move {
            while rx.recv().await.is_ok() {
                loop {
                    let event = {
                        let Some(chat) = chat.upgrade() else { return };
                        let d = chat.directory.lock().unwrap();
                        let Some(room) = d.rooms.get(&id) else { return };
                        if d.clients.get(&subject) != Some(&room.login)
                            || source
                                .host
                                .authorization
                                .require_message(
                                    &subject,
                                    &room.endpoint.actor.actor,
                                    "chat.subscribe",
                                )
                                .is_err()
                        {
                            return;
                        }
                        let feed = &room.feed;
                        if sent == feed.position {
                            break;
                        }
                        if sent < feed.first() {
                            None
                        } else {
                            feed.recent.get((sent - feed.first()) as usize).cloned()
                        }
                    };
                    let reset = json!({"reset":true});
                    let data = event.as_deref().unwrap_or(&reset);
                    let payload = json!({"app":"chat","action":"chat.subscribe","path":path,"listener":listener,"data":data});
                    if source
                        .call(&target, "app.event", payload, None)
                        .await
                        .is_err()
                        || event.is_none()
                    {
                        // Never remove a later subscription by this controller.
                        if let Some(chat) = chat.upgrade()
                            && let Some(room) = chat.directory.lock().unwrap().rooms.get_mut(&id)
                            && room
                                .feed
                                .listeners
                                .get(&subject)
                                .is_some_and(|entry| entry.wake.same_channel(&current))
                        {
                            room.feed.remove(&subject);
                        }
                        return;
                    }
                    sent += 1;
                }
            }
        });
        feed.listeners.insert(key, Listener { wake, _pump: pump });
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cursor_must_be_retained_and_from_this_actor() {
        let feed = Feed {
            position: 12,
            recent: VecDeque::from([Arc::new(Value::Null), Arc::new(Value::Null)]),
            ..Default::default()
        };
        assert_eq!(feed.resume("a", &json!("a/10")), Some(10));
        assert_eq!(feed.resume("a", &json!("a/12")), Some(12));
        for cursor in ["a/9", "a/13", "b/11", "bad"] {
            assert_eq!(feed.resume("a", &json!(cursor)), None);
        }
    }

    #[test]
    fn chunks_use_utf8_offsets_and_leave_room_for_envelope_and_tools() {
        let text = format!("{}💡{}", "\u{1}".repeat(CHARS - 1), "界".repeat(CHARS + 1));
        let reply = json!({"status":"completed","text":text});
        let mut whole = String::new();
        loop {
            let frame = part(&reply, whole.len());
            assert!(frame.to_string().len() < 49 * 1024);
            whole.push_str(frame["text"].as_str().unwrap());
            let Some(next) = frame["next"].as_u64() else {
                break;
            };
            assert_eq!(next as usize, whole.len());
        }
        assert_eq!(whole, text);
        assert_eq!(part(&reply, CHARS)["status"], "invalid");
    }
}
