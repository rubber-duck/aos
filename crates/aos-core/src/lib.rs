//! Portable actor protocol, host-owned names, descriptions and observation state.
//! Platform I/O and executor integration belong to adapters, not this crate.

pub mod auth_api;
pub mod authorization;
pub mod media;
pub mod protocol;
pub mod schema;
pub mod tokens;
pub mod wire;

pub mod observation;
pub mod routing;
pub use observation::{FeedKind, StateDelta};
pub use protocol::{ActorRef, Envelope, Message, StreamRef};
pub use routing::{ACTOR_GONE, ActorRecord, Pattern, Peer, Router, Selection, valid_address};
use std::collections::BTreeMap;
pub const PROTOCOL_VERSION: &str = "aos/0.3";
pub const MAILBOX_CAPACITY: usize = 128;
pub const MAX_CONTROL_BYTES: usize = 64 * 1024;

/// Source actors track one built-in feed, never the set of observers.
#[derive(Default)]
pub struct Feed {
    destination: Option<ActorRef>,
}
impl Feed {
    pub fn subscribe(
        &mut self,
        source: &str,
        kind: FeedKind,
        subscriber: &ActorRef,
    ) -> Result<(), String> {
        if subscriber.address != format!("{source}/{}", kind.suffix()) {
            return Err("subscribe through the designated source outbox".into());
        }
        self.destination = Some(subscriber.clone());
        Ok(())
    }
    pub fn unsubscribe(&mut self, subscriber: &ActorRef) -> Result<(), String> {
        if self.destination.as_ref().is_some_and(|d| d != subscriber) {
            return Err("subscriber does not own this feed".into());
        }
        self.destination = None;
        Ok(())
    }
    pub fn destination(&self) -> Option<&ActorRef> {
        self.destination.as_ref()
    }
}

#[derive(Default)]
pub struct Observers {
    members: BTreeMap<String, ActorRef>,
}
impl Observers {
    pub fn add(&mut self, actor: ActorRef) {
        self.members.insert(actor.id.clone(), actor);
    }
    pub fn remove(&mut self, actor: &ActorRef) {
        self.members.remove(&actor.id);
    }
    pub fn members(&self) -> Vec<ActorRef> {
        self.members.values().cloned().collect()
    }
    pub fn is_empty(&self) -> bool {
        self.members.is_empty()
    }
    pub fn len(&self) -> usize {
        self.members.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn source_has_one_feed_and_outbox_has_membership() {
        let mut feed = Feed::default();
        let observer = ActorRef {
            id: "listener".into(),
            address: "/client/observer".into(),
        };
        let outbox = ActorRef {
            id: "outbox".into(),
            address: "/source/fs/_events".into(),
        };
        assert!(
            feed.subscribe("/source/fs", FeedKind::Events, &observer)
                .is_err()
        );
        feed.subscribe("/source/fs", FeedKind::Events, &outbox)
            .unwrap();
        assert!(feed.unsubscribe(&observer).is_err());
        let mut observers = Observers::default();
        observers.add(observer.clone());
        observers.add(observer.clone());
        assert_eq!(observers.len(), 1);
        observers.remove(&observer);
        assert!(observers.is_empty());
        feed.unsubscribe(&outbox).unwrap();
        assert!(feed.destination().is_none());
    }
}
